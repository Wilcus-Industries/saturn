// The server's side of a paired computer (docs/computers.md): the one guarded
// connection to a computer's daemon, and the setup job that installs it.
//
// **Daemon calls.** `daemonJson` and `daemonScreen` both go through the single
// private `connect`; adding a second way to reach a daemon is how the guard
// gets skipped. Every call:
//   1. reads the row with `user_id` (`registry.computerRow`), so a foreign id is
//      "Not found";
//   2. requires the stored host to be a MagicDNS name in THAT user's peer list
//      with an IPv4 inside 100.64.0.0/10 (`checkTarget`). The tailnet proxy
//      itself would dial loopback or a metadata address; the peer list is the
//      real guard, and `http.assertPublicUrl` is not involved at all;
//   3. dials that pinned address with an HTTP CONNECT to the user's own
//      tailscaled proxy (tailnet.ts), then TLS with servername = the host, so
//      the `tailscale serve` certificate is verified against the name;
//   4. sends one request built from the host, the port and a const path set,
//      with the bearer token from `Secret.ComputerToken`. No redirect is ever
//      followed — any non-200 is an error. The body is capped, the call timed.
// Nothing here logs; errors name neither the token nor the path
// (`http.netError`).
//
// **Setup** (`startSetup`): one ssh invocation through the user's tailnet to
// a peer address from the same list. Its stdin is computer/setup.sh, then the
// password line, a token minted here, computer/saturnd.py and an EOF line
// (setup.sh's header). The password reaches ssh only through askpass's env
// (tailnet.ts) and sudo only on stdin; it is never stored. Each output line is
// filtered for both secrets before it reaches the browser as `computer-setup`.
// One job per user, killed after 10 minutes. On `SATURN_OK` the row is saved,
// then the token is sealed — row first, so a refused save leaves no orphan.

import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { request } from "node:http";
import { BlockList, isIP, type Socket } from "node:net";
import { join } from "node:path";
import { connect as tlsConnect } from "node:tls";
import { COMPUTER_SESSION_RE, type ComputerConfig } from "@/lib/registry";
import { emit } from "@/lib/server/bus";
import { netError } from "@/lib/server/http";
import { computerRow, saveComputer } from "@/lib/server/registry";
import { get, Secret, set } from "@/lib/server/secrets";
import { ensure, filterLine, isSshUser, isTailnetHost, type Peer, peers, ssh, touch } from "@/lib/server/tailnet";
import { errMsg } from "@/lib/server/util";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_BODY = 2 << 20;
const JSON_PATHS = ["/status", "/act", "/reset", "/disable"] as const;
type JsonPath = (typeof JSON_PATHS)[number];
/** The `tailscale serve` port a first setup asks for; a re-run keeps the stored one. */
const DEFAULT_PORT = 8443;
const SETUP_TIMEOUT_MS = 10 * 60_000;
const MAX_LINE = 2000;
// the remote end is the user's own machine: a line that never ends must not
// grow in this process's memory, so setup is killed past this
const MAX_LINE_BYTES = 64 * 1024;

/**
 * A test seam, like `http.egress`: when set, `daemonJson` / `daemonScreen` call
 * it instead of the network, after the row check. For "/screen" the path is
 * "/screen?session=<name>" and it returns a Buffer. Nothing but a test file may
 * set it.
 */
export const seam: { daemon: null | ((computerId: string, method: string, path: string, body?: unknown) => Promise<unknown>) } = {
    daemon: null,
};

const CGNAT = new BlockList();
CGNAT.addSubnet("100.64.0.0", 10, "ipv4");

/** The address a call to `host:port` may dial, or a user-facing error: the host
 *  must be a MagicDNS name in `peers` with a tailnet (100.64.0.0/10) IPv4. */
export function checkTarget(host: string, port: number, list: Peer[]): string {
    if (!isTailnetHost(host)) throw new Error("This computer's address isn't a tailnet machine name");
    if (!(Number.isInteger(port) && port > 0 && port < 65536)) throw new Error("This computer has no valid port: run setup");
    const peer = list.find((p) => p.dns === host);
    if (!peer) throw new Error("This computer isn't in your tailnet");
    const ip = peer.ips.find((a) => isIP(a) === 4 && CGNAT.check(a, "ipv4"));
    if (!ip) throw new Error("This computer has no tailnet address");
    return ip;
}

// --- the one connection -----------------------------------------------------

async function connect(
    userId: string,
    computerId: string,
    config: ComputerConfig,
    method: "GET" | "POST",
    path: string,
    body: unknown,
    timeoutMs: number,
): Promise<{ status: number; bytes: Buffer }> {
    const token = await get(userId, Secret.ComputerToken(computerId.toLowerCase()));
    if (!token) throw new Error("This computer has no token: run setup again");
    const ip = checkTarget(config.host, config.port, await peers(userId));
    const { proxyPort } = await ensure(userId);
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));

    return new Promise((resolve, reject) => {
        const open: { destroy(): unknown }[] = [];
        let settled = false;
        const finish = (err: string | null, value?: { status: number; bytes: Buffer }) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            for (const s of open) s.destroy();
            if (err === null) resolve(value!);
            else reject(new Error(`computer: ${err}`));
        };
        const fail = (e: unknown) => finish(netError({ cause: e }));
        const timer = setTimeout(() => finish("timed out"), timeoutMs);

        const tunnel = request({ host: "127.0.0.1", port: proxyPort, method: "CONNECT", path: `${ip}:${config.port}` });
        open.push(tunnel);
        tunnel.on("error", fail);
        tunnel.on("connect", (res, socket: Socket) => {
            open.push(socket);
            if (res.statusCode !== 200) return finish(`unreachable (the tailnet answered ${res.statusCode})`);
            const tls = tlsConnect({ socket, servername: config.host });
            open.push(tls);
            tls.on("error", fail);
            const req = request({
                method,
                path,
                createConnection: () => tls,
                headers: {
                    host: `${config.host}:${config.port}`,
                    authorization: `Bearer ${token}`,
                    ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}),
                },
            });
            req.on("error", fail);
            req.on("response", (r) => {
                const chunks: Buffer[] = [];
                let n = 0;
                r.on("data", (c: Buffer) => {
                    n += c.length;
                    if (n > MAX_BODY) finish("answer too large");
                    else chunks.push(c);
                });
                r.on("error", fail);
                r.on("end", () => finish(null, { status: r.statusCode ?? 0, bytes: Buffer.concat(chunks) }));
            });
            req.end(payload ?? undefined);
        });
        tunnel.end();
    });
}

/** A non-200 as the user should read it. The daemon is the user's own
 *  machine, so its `{error}` text is shown, capped. */
function daemonError(status: number, bytes: Buffer): Error {
    if (status === 401) return new Error("The computer refused Saturn's token: run setup again");
    let msg = "";
    try {
        const e = JSON.parse(bytes.toString("utf8"))?.error;
        if (typeof e === "string") msg = e.slice(0, 500);
    } catch {}
    return new Error(msg ? `computer: ${msg}` : `computer answered ${status}`);
}

/** One JSON call to the computer's daemon. Throws a user-facing Error. */
export async function daemonJson(
    userId: string,
    computerId: string,
    method: "GET" | "POST",
    path: JsonPath,
    body?: unknown,
    timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<unknown> {
    if (!JSON_PATHS.includes(path)) throw new Error("Invalid daemon path");
    const { config } = await computerRow(userId, computerId);
    if (seam.daemon) return seam.daemon(computerId, method, path, body);
    const res = await connect(userId, computerId, config, method, path, body, timeoutMs);
    if (res.status !== 200) throw daemonError(res.status, res.bytes);
    try {
        return JSON.parse(res.bytes.toString("utf8"));
    } catch {
        throw new Error("computer: unreadable answer");
    }
}

/** One session's screen, as JPEG bytes. Only a session the computer's settings
 *  list may be named. */
export async function daemonScreen(userId: string, computerId: string, session: string): Promise<Buffer> {
    const { config } = await computerRow(userId, computerId);
    if (!COMPUTER_SESSION_RE.test(session) || !config.sessions.includes(session)) throw new Error("Unknown session");
    const path = `/screen?session=${session}`; // the pattern leaves nothing to escape
    if (seam.daemon) return (await seam.daemon(computerId, "GET", path)) as Buffer;
    const res = await connect(userId, computerId, config, "GET", path, undefined, DEFAULT_TIMEOUT_MS);
    if (res.status !== 200) throw daemonError(res.status, res.bytes);
    return res.bytes;
}

// --- setup -------------------------------------------------------------------

/** setup.sh's stdin after the script itself: the reads in its main(). */
export const setupFeed = (script: string, password: string, token: string, daemon: string): string =>
    `${script.endsWith("\n") ? script : `${script}\n`}${password}\n${token}\n${daemon.endsWith("\n") ? daemon : `${daemon}\n`}__SATURND_EOF__\n`;

// one job per user; on globalThis, as every per-process map here is (§4.6)
const gs = globalThis as typeof globalThis & { __saturnComputerSetups?: Set<string> };
const setups = (gs.__saturnComputerSetups ??= new Set<string>());

/**
 * `setup_computer`: validates, then starts the job and returns its run id at
 * once. Progress arrives as `computer-setup {runId, line}`, then one
 * `{runId, done: true, ok, error?, computerId?}`. `id` re-runs setup for an
 * existing computer (upgrade, new token), keeping its port.
 */
export async function startSetup(
    userId: string,
    input: { dns: string; sshUser: string; password: string; id?: string | null },
): Promise<{ runId: string }> {
    const dns = input.dns.trim().toLowerCase();
    if (!isTailnetHost(dns)) throw new Error("Pick a machine from your tailnet");
    const user = input.sshUser.trim();
    if (!isSshUser(user)) throw new Error("Invalid username");
    const password = input.password;
    if (password.length > 1024 || /[\r\n\0]/.test(password)) throw new Error("The password can't contain a line break");
    const port = input.id ? (await computerRow(userId, input.id)).config.port || DEFAULT_PORT : DEFAULT_PORT;

    if (setups.has(userId)) throw new Error("A computer setup is already running");
    setups.add(userId);
    let job: { child: Awaited<ReturnType<typeof ssh>>; feed: string; token: string };
    try {
        const ip = checkTarget(dns, port, await peers(userId));
        const dir = join(process.cwd(), "computer");
        const [script, daemon] = await Promise.all([
            readFile(join(dir, "setup.sh"), "utf8"),
            readFile(join(dir, "saturnd.py"), "utf8"),
        ]).catch(() => {
            throw new Error("This server is missing computer/setup.sh or computer/saturnd.py");
        });
        const token = randomBytes(32).toString("hex");
        const child = await ssh(userId, {
            host: ip,
            user,
            remote: `SATURN_PORT=${port} bash -s`,
            password,
            askpass: join(dir, "askpass.sh"),
        });
        job = { child, token, feed: setupFeed(script, password, token, daemon) };
    } catch (e) {
        setups.delete(userId);
        throw e;
    }

    const runId = crypto.randomUUID();
    void runSetup(userId, runId, job, { dns, user, password, id: input.id ?? null })
        .catch((e) => ({ ok: false, error: errMsg(e) }))
        .then((done) => {
            setups.delete(userId);
            emit(userId, "computer-setup", { runId, done: true, ...done });
        });
    return { runId };
}

async function runSetup(
    userId: string,
    runId: string,
    job: { child: Awaited<ReturnType<typeof ssh>>; feed: string; token: string },
    o: { dns: string; user: string; password: string; id: string | null },
): Promise<{ ok: boolean; error?: string; computerId?: string }> {
    const { child } = job;
    const secrets = [o.password, job.token];
    const seen = { port: 0, lastErr: "", timedOut: false, tooLong: false };
    const kill = setTimeout(() => {
        seen.timedOut = true;
        child.kill("SIGKILL");
    }, SETUP_TIMEOUT_MS);
    const onLine = (raw: string, isErr: boolean) => {
        touch(userId);
        const ok = /^SATURN_OK \S+ (\d{1,5})\s*$/.exec(raw);
        if (ok) {
            seen.port = Number(ok[1]);
            return;
        }
        // filter the whole line first: slicing or trimming before it could
        // cut a secret in two and let the rest through
        const line = filterLine(raw, secrets)?.slice(0, MAX_LINE).trimEnd();
        // ssh's log level stays at its default so the peer's banner shows:
        // Tailscale SSH says there why it refused, or which URL approves the
        // login. Its own known-hosts notice is noise (the file is /dev/null).
        if (!line || line.startsWith("SATURN_") || line.startsWith("Warning: Permanently added")) return;
        // "Connection closed by…" follows the real reason; never let it replace one
        if (isErr && !(seen.lastErr && line.startsWith("Connection closed by"))) seen.lastErr = line;
        emit(userId, "computer-setup", { runId, line });
    };
    const watch = (stream: NodeJS.ReadableStream, isErr: boolean) => {
        let buf = "";
        stream.setEncoding("utf8");
        stream.on("data", (chunk: string) => {
            const parts = (buf + chunk).split("\n");
            buf = parts.pop() ?? "";
            for (const part of parts) onLine(part, isErr);
            if (buf.length > MAX_LINE_BYTES) {
                buf = "";
                seen.tooLong = true;
                child.kill("SIGKILL");
            }
        });
        stream.on("end", () => {
            if (buf) onLine(buf, isErr);
        });
    };
    watch(child.stdout, false);
    watch(child.stderr, true);
    child.stdin.on("error", () => {}); // a dead pipe shows up as the exit code
    child.stdin.end(job.feed);
    const code = await new Promise<number | null>((resolve) => {
        child.on("close", resolve);
        child.on("error", () => resolve(null));
    });
    clearTimeout(kill);

    if (code !== 0 || !seen.port) {
        const error = seen.timedOut
            ? "Setup took longer than 10 minutes"
            : seen.tooLong
              ? "Setup output line too long"
              : seen.lastErr || (code === null ? "ssh didn't start" : `Setup stopped (exit ${code})`);
        return { ok: false, error };
    }
    const computerId = await saveComputer(userId, o.id, { host: o.dns, port: seen.port, sshUser: o.user });
    await set(userId, Secret.ComputerToken(computerId), job.token, false);
    // nobody awaits this job, so the computer list is told to refetch
    emit(userId, "data-changed", null);
    return { ok: true, computerId };
}
