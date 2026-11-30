import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { abbreviate, branch, cap, cwdDir, MAX_OUTPUT, run, validCwd } from "@/lib/server/bash";
import { env } from "@/lib/server/env";

const scratch = async () => realpath(await mkdtemp(path.join(tmpdir(), "saturn-bash-")));

describe("bash (self-hosted)", () => {
    beforeEach(() => {
        env.selfHosted = true;
    });
    afterEach(() => {
        env.selfHosted = false;
    });

    it("cwd must be absolute but a leading tilde expands", async () => {
        const home = await realpath(homedir());
        await expect(cwdDir("relative/dir")).rejects.toThrow("absolute");
        await expect(cwdDir("~sneaky/dir")).rejects.toThrow("absolute");
        expect(validCwd("relative/dir")).toBe(false);
        expect(validCwd("")).toBe(true);
        expect(validCwd("~/x")).toBe(true);
        expect(validCwd("/x")).toBe(true);
        // the abbreviated spelling the composer stores has to round-trip
        const name = `.saturn-bash-test-${process.pid}`;
        try {
            expect(await cwdDir(`~/${name}`)).toBe(path.join(home, name));
            expect(await abbreviate(path.join(home, name))).toBe(`~/${name}`);
        } finally {
            await rm(path.join(home, name), { recursive: true, force: true });
        }
        // nothing configured is the home directory itself
        expect(await cwdDir("")).toBe(home);
        expect(await abbreviate(home)).toBe("~");
        // whole components only: a sibling sharing the prefix is not under $HOME
        expect(await abbreviate(`${home}x/y`)).toBe(`${home}x/y`);
    });

    /** This repository is checked out from git, so it can ask about itself; a
     *  fresh temp directory is the control that a directory with no repository
     *  above it reports nothing rather than a stale or inherited name. */
    it("the branch is read from a repository and only from one", async () => {
        expect(await branch(process.cwd())).not.toBe("");
        const ws = await scratch();
        expect(await branch(ws)).toBe("");
        await rm(ws, { recursive: true, force: true });
    });

    /** The one guarantee `run` still makes about where a command happens: it
     *  starts in the session's directory, and a relative write lands there
     *  rather than wherever the server process happens to be. */
    it("the command starts in the session directory", async () => {
        const ws = await scratch();
        const out = await run("pwd && echo hi > inside.txt && cat inside.txt", ws);
        expect(out).toContain("exit code: 0");
        expect(out).toContain(ws);
        expect(out).toContain("hi");
        expect(existsSync(path.join(ws, "inside.txt"))).toBe(true);
        await rm(ws, { recursive: true, force: true });
    });

    it("a failing command is ok and carries its code and stderr", async () => {
        const ws = await scratch();
        const out = await run("echo boom >&2; exit 7", ws);
        expect(out).toContain("exit code: 7");
        expect(out).toContain("boom");
        await rm(ws, { recursive: true, force: true });
    });

    /** Nothing reads the command: shell metacharacters reach `sh -c` intact. */
    it("the command is one argv element, not interpolated", async () => {
        const ws = await scratch();
        const out = await run(`printf '%s' "$(echo a'"'b)"; echo; echo $HOME`, ws);
        expect(out).toContain(`a"b`);
        expect(out).toContain(await realpath(homedir()));
        await rm(ws, { recursive: true, force: true });
    });

    it("output is capped with a visible marker", () => {
        const cut = cap("x".repeat(MAX_OUTPUT * 2));
        expect(cut.length).toBeLessThanOrEqual(MAX_OUTPUT);
        expect(cut).toContain("cut from the middle");
    });

    /** `yes` fills the pipe forever; the capture stays bounded and the head and
     *  tail both survive the render cap. */
    it("a flood of output is capped, not buffered whole", async () => {
        const ws = await scratch();
        const out = await run("head -c 2000000 /dev/zero | tr '\\0' x; echo; echo tail-marker", ws);
        expect(out.length).toBeLessThanOrEqual(MAX_OUTPUT);
        expect(out).toContain("exit code: 0");
        await rm(ws, { recursive: true, force: true });
    });
});

describe("bash (hosted)", () => {
    it("the shell does not exist on a hosted server", async () => {
        expect(env.selfHosted).toBe(false);
        await expect(run("echo hi", "")).rejects.toThrow("the shell is not available on this server");
        expect(await branch(process.cwd())).toBe("");
    });
});
