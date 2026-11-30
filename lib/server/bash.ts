// The shell tool: a model-written command handed to `/bin/sh -c`. Port of
// the desktop app's bash.rs.
//
// **Self-hosted only.** On a hosted server this is remote code execution for
// anyone who can sign up, so with `env.selfHosted` false the tool does not exist
// (saturn.ts leaves it out of the surface and refuses it in `dispatch`), and
// `run` / `branch` here refuse on their own as well — the shell is reachable from
// no path at all (contract §5). Everything below describes the self-hosted case,
// where the operator trusts every account with the host machine.
//
// **There is no sandbox.** The command runs as the server's user, with its
// privileges, and can read and write anything that user can — including the
// Saturn server process's own environment and database credentials. It ran under
// a `sandbox-exec` seatbelt profile until 2026-07-31; that boundary is gone —
// `docs/open-decisions.md` §1.7 records why. What stands in its place is the
// grant: `run_command` ships off, and its only "on" position is read+write
// (`saturn.POLICY` declares it write-capable), so turning it on is a deliberate
// act rather than a setting that looked narrow.
//
// Nothing here reads the command, and *that* has not changed. Parsing a shell
// line to decide whether it is safe is a losing game — `$(...)`, `eval`, a
// base64 pipe, a script the command downloads — so a deny-list of `rm` and
// `sudo` would be theatre. The command is always an argv element to `spawn`,
// never interpolated into anything.
//
// The cwd is the chat session's working directory: where the command starts,
// and what the model is told it is working in. It is user-chosen (defaulting to
// `$HOME`) and validated — absolute, creatable — because a path the picker takes
// and `run` later refuses is a setting the user cannot fix from the UI. It is no
// longer a boundary: the model is *asked* to stay inside it by the tool
// description, and nothing enforces that.

import { execFile, spawn } from "node:child_process";
import { mkdir, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { env } from "@/lib/server/env";

/** The command gets a cleared environment; this is the whole `PATH`. Homebrew's
 *  two prefixes are in it because that is where a user's `rg`, `jq` or `gh`
 *  actually lives on a Mac. */
const PATH = "/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin";
/** Wall-clock ceiling for one command. */
const DEADLINE_MS = 60_000;
/** Bytes kept per stream while the command runs. Well above the render cap so
 *  truncation is decided once, at the end, but bounded so `yes` cannot grow the
 *  process without limit. */
const MAX_CAPTURE = 400_000;
/** Chars of rendered result handed back. Mirrors `MAX_TOOL_RESULT` in
 *  `saturn.ts` (20_000) — deliberately duplicated rather than imported, so this
 *  module stays independent of the chat loop; keep the two in step. Exported for
 *  tests. */
export const MAX_OUTPUT = 20_000;

const NO_SHELL = "the shell is not available on this server";

/** `$HOME`, resolved. The default working directory, and what `abbreviate`
 *  measures a path against. `os.homedir()` rather than the env var: nothing
 *  outside env.ts reads `process.env`. */
async function home(): Promise<string> {
    const raw = homedir();
    try {
        return await realpath(raw);
    } catch (e) {
        throw new Error(`cannot resolve home directory ${raw}: ${(e as Error).message}`);
    }
}

/**
 * Is this a shape `cwdDir` will accept? The command that stores a session's
 * directory validates with this instead of keeping its own copy of the rule: a
 * path the picker takes and `run` later refuses is a setting the user cannot fix
 * from the UI.
 *
 * Shape only. Whether the directory can actually be created is `cwdDir`'s
 * answer, at the moment it matters.
 */
export function validCwd(configured: string): boolean {
    configured = configured.trim();
    return configured === "" || configured.startsWith("~/") || path.isAbsolute(configured);
}

/** Resolve a session's stored directory to a real, existing, canonical path.
 *  `configured` is what the session row holds; empty means `$HOME`. */
export async function cwdDir(configured: string): Promise<string> {
    configured = configured.trim();
    let dir: string;
    if (configured === "") {
        dir = await home();
    } else if (configured.startsWith("~/")) {
        // the UI renders stored paths tilde-abbreviated, so the abbreviated
        // spelling has to round-trip. `~` is shell syntax, not path syntax —
        // nothing below this expands it
        dir = path.join(await home(), configured.slice(2));
    } else {
        if (!path.isAbsolute(configured)) {
            throw new Error(`directory must be an absolute path, got "${configured}"`);
        }
        dir = configured;
    }
    try {
        await mkdir(dir, { recursive: true });
    } catch (e) {
        throw new Error(`cannot create directory ${dir}: ${(e as Error).message}`);
    }
    // realpath AFTER mkdir: it fails on a path that does not exist. The resolved
    // spelling is what `abbreviate` strips `$HOME` off, so the composer's `~/…`
    // round trip depends on this.
    try {
        return await realpath(dir);
    } catch (e) {
        throw new Error(`cannot resolve directory ${dir}: ${(e as Error).message}`);
    }
}

/** `$HOME` written back as `~` — how a path is shown in the composer, and the
 *  spelling `cwdDir` reads back. Kept here beside `cwdDir` so the two halves of
 *  the round trip cannot drift. Whole path components only, as Rust's
 *  `strip_prefix` was: `/home/userx` is not under `/home/user`. */
export async function abbreviate(dir: string): Promise<string> {
    let h: string;
    try {
        h = await home();
    } catch {
        return dir;
    }
    if (dir === h) return "~";
    return dir.startsWith(h + path.sep) ? `~/${dir.slice(h.length + 1)}` : dir;
}

/**
 * The git branch checked out in a session's directory, or `""` when there isn't
 * one — not a repository, no `git`, a resolve failure, or a hosted server. The
 * composer shows it under the cwd chip, because two worktrees of one repo render
 * as nearly the same clipped path and the branch is what tells them apart.
 *
 * This is **not** a second `run` and must not grow into one: the argv is fixed,
 * nothing the model or the user wrote is ever interpolated into it, and the
 * command only reads. It shares `cwdDir`'s `~/` expansion rather than keeping a
 * second copy of the rule.
 *
 * `--abbrev-ref` is blank-proof inside a repository: a detached HEAD comes back
 * as the literal `HEAD`, which is worth showing and costs no fallback path.
 */
export async function branch(configured: string): Promise<string> {
    if (!env.selfHosted) return "";
    let dir: string;
    try {
        dir = await cwdDir(configured);
    } catch {
        return "";
    }
    return new Promise((done) =>
        execFile("git", ["-C", dir, "rev-parse", "--abbrev-ref", "HEAD"], (err, stdout) =>
            done(err ? "" : stdout.trim()),
        ),
    );
}

/** Cut the middle, not the tail: the head says what the command did and the
 *  tail carries the error it died on. Losing either loses the answer. Exported
 *  for tests. */
export function cap(text: string): string {
    const total = text.length;
    if (total <= MAX_OUTPUT) return text;
    const budget = MAX_OUTPUT - 80; // leaves room for the marker line
    const head = Math.floor((budget * 2) / 3);
    const tail = budget - head;
    const cut = total - head - tail;
    return `${text.slice(0, head)}\n... [${cut} characters cut from the middle] ...\n${text.slice(total - tail)}`;
}

function render(code: number | null, stdout: string, stderr: string): string {
    const body = (s: string) => (s.trim() === "" ? "(empty)" : s.trimEnd());
    const shown = code === null ? "killed by a signal" : String(code);
    return cap(`exit code: ${shown}\nstdout:\n${body(stdout)}\nstderr:\n${body(stderr)}`);
}

/**
 * Run `command`, starting in the chat session's working directory. There is no
 * confinement — see the header. `configuredCwd` is the session's stored
 * directory; empty means `$HOME`.
 *
 * There is no `write` parameter because there is nothing left for it to switch:
 * `saturn.POLICY` declares this tool write-capable, so `canCallTool` refuses a
 * "read" grant outright and a call that reaches here was granted read+write.
 *
 * A non-zero exit is a normal return — the model reads the code and the stderr
 * and decides what to do. A throw is a harness failure: no directory, no shell,
 * or the deadline.
 */
export async function run(command: string, configuredCwd: string): Promise<string> {
    if (!env.selfHosted) throw new Error(NO_SHELL);
    const cwd = await cwdDir(configuredCwd);
    const HOME = await home();

    return new Promise((resolve, reject) => {
        // the command is an argv element; nothing interpolates it into anything
        const child = spawn("/bin/sh", ["-c", command], {
            cwd,
            // an interactive command must read EOF, not block on a tty that is
            // the server's own terminal
            stdio: ["ignore", "pipe", "pipe"],
            // a cleared environment: nothing of the server's own (its database
            // URL, its secret key) is inherited. The cast is Next's typing,
            // which marks NODE_ENV required
            env: { PATH, HOME, TMPDIR: tmpdir(), LANG: "en_US.UTF-8" } as unknown as NodeJS.ProcessEnv,
        });

        // Both pipes are drained concurrently with the wait: a command that
        // fills the 64KB pipe buffer blocks on `write` forever otherwise. Reading
        // continues past the cap and discards — stopping would block the child on
        // a full pipe instead of letting it finish.
        const drain = (stream: NodeJS.ReadableStream) => {
            const s = { chunks: [] as Buffer[], size: 0, ended: false };
            stream.on("data", (chunk: Buffer) => {
                if (s.size < MAX_CAPTURE) {
                    s.chunks.push(chunk);
                    s.size += chunk.length;
                }
            });
            stream.on("end", () => (s.ended = true));
            stream.on("error", () => (s.ended = true));
            return s;
        };
        const out = drain(child.stdout!);
        const err = drain(child.stderr!);
        const text = (s: ReturnType<typeof drain>) => Buffer.concat(s.chunks).toString("utf8");

        let timedOut = false;
        const timer = setTimeout(() => {
            // ponytail: kill() reaps the leader only — a backgrounded grandchild
            // (`sh -c "sleep 999 &"`) survives the deadline and keeps running.
            // Upgrade path: `detached: true` on the spawn plus
            // `process.kill(-child.pid, "SIGKILL")` (no dependency needed in
            // Node). Not worth it until one leaks.
            timedOut = true;
            child.kill("SIGKILL");
        }, DEADLINE_MS);

        child.on("error", (e) => {
            clearTimeout(timer);
            reject(new Error(`could not start the shell: ${e.message}`));
        });

        // `exit`, not `close`: `close` waits for the pipes, and a grandchild
        // holding the write end keeps them open long after the leader is dead —
        // waiting on that is the same deadlock moved one process along. The
        // drains get a bounded moment to deliver their final chunk instead.
        child.on("exit", async (code) => {
            clearTimeout(timer);
            const until = Date.now() + 250;
            while ((!out.ended || !err.ended) && Date.now() < until) {
                await new Promise((r) => setTimeout(r, 5));
            }
            const stdout = text(out);
            const stderr = text(err);
            if (timedOut) {
                reject(
                    new Error(
                        cap(
                            `the command was killed: it was still running after ${DEADLINE_MS / 1000}s.\nstdout so far:\n${stdout}\nstderr so far:\n${stderr}`,
                        ),
                    ),
                );
                return;
            }
            resolve(render(code, stdout, stderr));
        });
    });
}
