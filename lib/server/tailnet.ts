// Each user's own tailnet (docs/computers.md). A computer is reached only
// through its owner's tailnet, and the server joins that tailnet with one
// userspace `tailscaled` per user, started from the auth key the user pasted
// (`Secret.TailnetKey`). That process's local HTTP proxy is the only road to the
// user's machines: computer.ts dials through it, and setup's ssh rides
// `tailscale nc` on the same socket.
//
// **This is the only module on the server that spawns a child process.**
// tailscaled, the tailscale CLI and ssh, all resolved on the const `PATH` below
// and all started with `childEnv`, never `process.env` — that holds
// SATURN_SECRET_KEY and DATABASE_URL, and a child inherits whatever it is given.
// The auth key reaches `tailscale up` on stdin (`--auth-key=file:/dev/stdin`),
// never argv, where every local user could read it in `ps`.
//
// Process model (docs/open-decisions.md §4.6): the map of running tailnets lives
// on globalThis, so the route handlers and instrumentation.ts share one copy.
// Start is lazy and single-flight per user (`ensure`); a tailnet idle for 10
// minutes is stopped by an unref'd sweep; every child is SIGKILLed on process
// exit. `--state=mem:` makes the node ephemeral: nothing is written to disk and
// the control plane forgets it soon after it stops.
//
// Peers: `status --json` is parsed by `parsePeers` (port of the desktop's
// tailnet.rs) and cached 30 s per user. computer.ts pins every daemon call and
// the setup ssh to an address from this list — the proxy itself would dial
// anything, loopback and metadata included, so the list IS the guard.

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { get, Secret } from "@/lib/server/secrets";
import { errMsg } from "@/lib/server/util";

// /opt/homebrew is where `brew install tailscale` lands on Apple Silicon (dev)
const PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/opt/homebrew/bin:/opt/homebrew/sbin";
const IDLE_MS = 10 * 60_000;
// ponytail: one tailscaled per user, ~20 at once on one box; a shared
// multi-tenant netstack if computers ever outgrow that
const MAX_TAILNETS = 20;
const PEERS_TTL_MS = 30_000;
const UP_TIMEOUT_MS = 60_000;
const OUTPUT_CAP = 1 << 20;
const BASE = join(tmpdir(), "saturn-tailnet");

/** One machine of the user's tailnet. `dns` is lowercase, no trailing dot. */
export type Peer = { name: string; dns: string; os: string; online: boolean; ips: string[] };
/** What `list_tailnet_machines` returns. */
export type Machine = Omit<Peer, "ips">;

type Net = {
    dir: string; // 0700, this tailnet's socket and its children's HOME
    sock: string;
    proxyPort: number;
    proc: ChildProcessWithoutNullStreams | null;
    lastUsed: number;
    ready: Promise<void>;
    peers: { at: number; list: Promise<Peer[]> } | null;
};

const g = globalThis as typeof globalThis & { __saturnTailnets?: Map<string, Net>; __saturnTailnetInit?: boolean };
const nets = (g.__saturnTailnets ??= new Map<string, Net>());

// --- pure helpers (tested) ---------------------------------------------------

/** The whole environment a child gets. (The cast: Next's ProcessEnv type
 *  insists on NODE_ENV, which no child here needs.) */
export const childEnv = (home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv =>
    ({ PATH, HOME: home, LANG: "C.UTF-8", ...extra }) as unknown as NodeJS.ProcessEnv;

/** A MagicDNS machine name, `<machine>.<tailnet>.ts.net`, lowercase. */
export const isTailnetHost = (host: string): boolean =>
    host.length <= 253 && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9-]{1,63}\.ts\.net$/.test(host);

/** A login name ssh can take as one argv item: no leading dash, nothing a
 *  shell or ssh would read. */
export const isSshUser = (user: string): boolean => /^[a-z_][a-z0-9_.-]{0,31}$/i.test(user);

/** A console line, or null when it carries a secret (the ssh password, the
 *  daemon token). An empty secret hides nothing. */
export const filterLine = (line: string, secrets: string[]): string | null =>
    secrets.some((s) => s && line.includes(s)) ? null : line;

/** Every peer of a `tailscale status --json`, sorted by name. */
export function parsePeers(status: unknown): Peer[] {
    const peer = (status as { Peer?: unknown } | null)?.Peer;
    const s = (v: unknown) => (typeof v === "string" ? v : "");
    return Object.values(peer && typeof peer === "object" ? (peer as Record<string, Record<string, unknown>>) : {})
        .map((p) => ({
            name: s(p.HostName),
            dns: s(p.DNSName).replace(/\.$/, "").toLowerCase(),
            os: s(p.OS),
            online: p.Online === true,
            ips: Array.isArray(p.TailscaleIPs) ? p.TailscaleIPs.filter((ip) => typeof ip === "string") : [],
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The setup ssh's argv. Nothing from the user's ssh config, agent, keys or
 * known_hosts takes part, no forwarding, one password prompt (through
 * SSH_ASKPASS — never argv). Host keys are not pinned: the hop is WireGuard to
 * a peer address from the user's own tailnet, which already authenticates the
 * machine. `host` is that address; the connection leaves through the user's
 * tailscaled only (`tailscale nc`).
 */
export function sshArgs(o: { tailscale: string; sock: string; user: string; host: string; remote: string; batch: boolean }): string[] {
    if (!/^[\w./-]+$/.test(o.tailscale) || !/^[\w./-]+$/.test(o.sock)) throw new Error("Unsafe tailnet path");
    if (!isSshUser(o.user)) throw new Error("Invalid username");
    const opts = [
        "PubkeyAuthentication=no",
        "IdentityAgent=none",
        "UserKnownHostsFile=/dev/null",
        "StrictHostKeyChecking=no",
        "ClearAllForwardings=yes",
        "NumberOfPasswordPrompts=1",
        "ConnectTimeout=20",
        "ServerAliveInterval=15",
        `ProxyCommand=${o.tailscale} --socket=${o.sock} nc %h %p`,
        ...(o.batch ? ["BatchMode=yes"] : []),
    ];
    return ["-F", "/dev/null", "-T", ...opts.flatMap((x) => ["-o", x]), "-l", o.user, "--", o.host, o.remote];
}

// --- binaries ------------------------------------------------------------------

function bin(name: string): string | null {
    for (const dir of PATH.split(":")) {
        try {
            accessSync(join(dir, name), constants.X_OK);
            return join(dir, name);
        } catch {}
    }
    return null;
}

/** Which of the three binaries this server lacks. */
export function available(): { available: boolean; missing: string[] } {
    const missing = ["tailscale", "tailscaled", "ssh"].filter((b) => !bin(b));
    return { available: missing.length === 0, missing };
}

function need(name: string): string {
    const p = bin(name);
    if (!p) throw new Error("Computers are not available on this server (it needs tailscale, tailscaled and ssh)");
    return p;
}

/** Runs one short command to completion. Output is capped; never throws. */
function run(
    file: string,
    args: string[],
    o: { env: NodeJS.ProcessEnv; input?: string; timeoutMs: number },
): Promise<{ code: number | null; out: string; err: string }> {
    return new Promise((resolve) => {
        const p = spawn(file, args, { env: o.env, timeout: o.timeoutMs, killSignal: "SIGKILL" });
        let out = "";
        let err = "";
        p.stdout.on("data", (d) => void (out.length < OUTPUT_CAP && (out += d)));
        p.stderr.on("data", (d) => void (err.length < OUTPUT_CAP && (err += d)));
        p.on("error", (e) => resolve({ code: null, out, err: errMsg(e) }));
        p.on("close", (code) => resolve({ code, out, err }));
        p.stdin.on("error", () => {});
        p.stdin.end(o.input ?? "");
    });
}

const lastLine = (text: string, secrets: string[]): string =>
    text
        .split("\n")
        .map((l) => filterLine(l.trim(), secrets))
        .filter((l): l is string => !!l)
        .pop()
        ?.slice(0, 300) ?? "no output";

const freePort = (): Promise<number> =>
    new Promise((resolve, reject) => {
        const s = createServer();
        s.on("error", reject);
        s.listen(0, "127.0.0.1", () => {
            const { port } = s.address() as { port: number };
            s.close(() => resolve(port));
        });
    });

// --- lifecycle -----------------------------------------------------------------

/** Once per process: clear what a killed predecessor left, kill our children on
 *  exit, start the idle sweep. */
function init(): void {
    if (g.__saturnTailnetInit) return;
    g.__saturnTailnetInit = true;
    // ponytail: a SIGKILLed server orphans its tailscaled children; this sweeps
    // their socket dirs only. Record pids and kill them here if that bites.
    rmSync(BASE, { recursive: true, force: true });
    mkdirSync(BASE, { recursive: true, mode: 0o700 });
    process.on("exit", () => {
        for (const n of nets.values()) n.proc?.kill("SIGKILL");
    });
    setInterval(() => {
        for (const [userId, n] of nets) if (Date.now() - n.lastUsed > IDLE_MS) stop(userId);
    }, 60_000).unref();
}

function start(userId: string): Net {
    init();
    // a fresh dir per start: a stopping predecessor's exit cleanup can never
    // remove the socket of the one replacing it
    const dir = join(BASE, `${randomBytes(8).toString("hex")}`);
    const n: Net = { dir, sock: join(dir, "ts.sock"), proxyPort: 0, proc: null, lastUsed: Date.now(), ready: Promise.resolve(), peers: null };
    n.ready = (async () => {
        const key = await get(userId, Secret.TailnetKey);
        if (!key) throw new Error("Add a Tailscale auth key on the Computers page first");
        const tailscaled = need("tailscaled");
        const tailscale = need("tailscale");
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        // ponytail: the port is free when picked and taken a moment later; a
        // collision fails this start and the next call retries
        n.proxyPort = await freePort();
        const proc = spawn(
            tailscaled,
            [
                "--tun=userspace-networking",
                "--state=mem:",
                `--socket=${n.sock}`,
                "--port=0",
                `--outbound-http-proxy-listen=127.0.0.1:${n.proxyPort}`,
                "--no-logs-no-support",
            ],
            { env: childEnv(dir) },
        );
        n.proc = proc;
        // its log is noise, and must not fill the pipe and stall it
        proc.stdout.resume();
        proc.stderr.resume();
        const gone = () => {
            if (nets.get(userId) === n) nets.delete(userId);
            rmSync(dir, { recursive: true, force: true });
        };
        proc.on("exit", gone);
        proc.on("error", gone);
        // stopped while starting: nothing else would ever kill it
        if (nets.get(userId) !== n) {
            proc.kill("SIGTERM");
            throw new Error("Tailnet stopped; try again");
        }
        for (let t = 0; !existsSync(n.sock); t += 100) {
            if (proc.exitCode !== null || t > 10_000) throw new Error("Tailscale didn't start on this server");
            await new Promise((r) => setTimeout(r, 100));
        }
        const hostname = `saturn-${createHash("sha256").update(userId).digest("hex").slice(0, 8)}`;
        const up = await run(
            tailscale,
            upArgs(n.sock, hostname),
            { env: childEnv(dir), input: key, timeoutMs: UP_TIMEOUT_MS },
        );
        if (up.code !== 0) throw new Error(`Tailscale didn't connect: ${lastLine(up.err || up.out, [key])}`);
    })();
    n.ready.catch(() => {
        if (nets.get(userId) === n) stop(userId);
    });
    nets.set(userId, n);
    return n;
}

/** argv for `tailscale up`. `--shields-up` is load-bearing: in userspace mode
 *  tailscaled forwards inbound tailnet connections to this host's loopback,
 *  so without it any machine on a user's tailnet could reach Postgres, the app
 *  and other users' proxy ports. Saturn only ever dials out. */
export const upArgs = (sock: string, hostname: string): string[] => [
    `--socket=${sock}`,
    "up",
    "--auth-key=file:/dev/stdin",
    `--hostname=${hostname}`,
    "--accept-dns=false",
    "--shields-up",
];

/** This user's tailnet, started if it is not running. Throws a user-facing
 *  error when there is no key, no binaries, or no room. */
export async function ensure(userId: string): Promise<Net> {
    let n = nets.get(userId);
    if (!n) {
        if (nets.size >= MAX_TAILNETS) throw new Error("This server is busy connecting other tailnets; try again in a few minutes");
        n = start(userId);
    }
    await n.ready;
    n.lastUsed = Date.now();
    return n;
}

/** Keeps a tailnet a long job is using (setup's ssh) from the idle sweep. */
export function touch(userId: string): void {
    const n = nets.get(userId);
    if (n) n.lastUsed = Date.now();
}

/** Stops the user's tailscaled, if any. A changed or cleared key calls this. */
export function stop(userId: string): void {
    const n = nets.get(userId);
    if (!n) return;
    nets.delete(userId);
    n.proc?.kill("SIGTERM");
    rmSync(n.dir, { recursive: true, force: true });
}

// --- peers -----------------------------------------------------------------------

/** Every peer of the user's tailnet, cached 30 s. */
export async function peers(userId: string): Promise<Peer[]> {
    const cur = await ensure(userId);
    if (!cur.peers || Date.now() - cur.peers.at > PEERS_TTL_MS) {
        const list = (async () => {
            const r = await run(need("tailscale"), [`--socket=${cur.sock}`, "status", "--json"], {
                env: childEnv(cur.dir),
                timeoutMs: 15_000,
            });
            let status: { BackendState?: unknown } | null = null;
            try {
                status = JSON.parse(r.out);
            } catch {}
            if (status?.BackendState !== "Running") throw new Error("Your tailnet isn't connected: check the auth key");
            return parsePeers(status);
        })();
        cur.peers = { at: Date.now(), list };
        list.catch(() => {
            if (cur.peers?.list === list) cur.peers = null;
        });
        return list;
    }
    return cur.peers.list;
}

/** `list_tailnet_machines`: the Linux machines setup can target. */
export async function machines(userId: string): Promise<Machine[]> {
    return (await peers(userId)).filter((p) => p.os === "linux").map((p) => ({ name: p.name, dns: p.dns, os: p.os, online: p.online }));
}

/** Starts the setup ssh to `host` (a peer address computer.ts checked) through
 *  the user's tailnet. The password reaches ssh only through askpass's env. */
export async function ssh(
    userId: string,
    o: { host: string; user: string; remote: string; password: string; askpass: string },
): Promise<ChildProcessWithoutNullStreams> {
    const n = await ensure(userId);
    const args = sshArgs({ tailscale: need("tailscale"), sock: n.sock, user: o.user, host: o.host, remote: o.remote, batch: !o.password });
    const askpass: Record<string, string> = o.password ? { SSH_ASKPASS: o.askpass, SSH_ASKPASS_REQUIRE: "force", SATURN_ASKPASS: o.password } : {};
    return spawn(need("ssh"), args, { env: childEnv(n.dir, askpass) });
}
