// The pure half of tailnet.ts: none of it needs tailscale, tailscaled or ssh.
import { describe, expect, it } from "vitest";
import { childEnv, filterLine, isSshUser, isTailnetHost, parsePeers, sshArgs, upArgs } from "@/lib/server/tailnet";

// without it, a userspace tailscaled hands inbound tailnet connections to this
// host's loopback: Postgres, the app, other users' proxy ports
it("tailscale up refuses every inbound connection and keeps the key off argv", () => {
    const args = upArgs("/tmp/x.sock", "saturn-abcd1234");
    expect(args).toContain("--shields-up");
    expect(args).toContain("--auth-key=file:/dev/stdin");
});

describe("tailnet", () => {
    it("parses every peer of status --json, sorted, without the trailing dot", () => {
        const status = {
            BackendState: "Running",
            Self: { HostName: "saturn", DNSName: "saturn.tail1.ts.net.", OS: "linux", Online: true },
            Peer: {
                "nodekey:a": {
                    HostName: "saturn-pi", DNSName: "Saturn-Pi.tail1.ts.net.", OS: "linux", Online: true,
                    TailscaleIPs: ["100.88.186.67", "fd7a::1"],
                },
                "nodekey:b": { HostName: "box", DNSName: "box.tail1.ts.net.", OS: "linux", Online: false, TailscaleIPs: null },
                "nodekey:c": { HostName: "phone", DNSName: "phone.tail1.ts.net.", OS: "iOS", Online: true },
            },
        };
        expect(parsePeers(status)).toEqual([
            { name: "box", dns: "box.tail1.ts.net", os: "linux", online: false, ips: [] },
            { name: "phone", dns: "phone.tail1.ts.net", os: "iOS", online: true, ips: [] },
            { name: "saturn-pi", dns: "saturn-pi.tail1.ts.net", os: "linux", online: true, ips: ["100.88.186.67", "fd7a::1"] },
        ]);
        expect(parsePeers(null)).toEqual([]);
        expect(parsePeers({ Peer: "nope" })).toEqual([]);
    });

    it("accepts only MagicDNS names and plain login names", () => {
        expect(isTailnetHost("pi.tail1.ts.net")).toBe(true);
        for (const h of ["pi.ts.net", "evil.com", "pi.tail1.ts.net.evil.com", "-pi.tail1.ts.net", "PI.tail1.ts.net", "pi.tail1.ts.net "]) {
            expect(isTailnetHost(h), h).toBe(false);
        }
        expect(isSshUser("pi")).toBe(true);
        expect(isSshUser("deploy_bot.1")).toBe(true);
        for (const u of ["", "-oProxyCommand=x", "a b", "root;id", "a@b", "x".repeat(33)]) expect(isSshUser(u), u).toBe(false);
    });

    it("ssh argv is hardened and never carries the password", () => {
        const base = { tailscale: "/usr/bin/tailscale", sock: "/tmp/saturn-tailnet/ab/ts.sock", user: "pi", host: "100.1.2.3", remote: "SATURN_PORT=8443 bash -s" };
        const args = sshArgs({ ...base, batch: false });
        for (const o of [
            "PubkeyAuthentication=no",
            "IdentityAgent=none",
            "UserKnownHostsFile=/dev/null",
            "StrictHostKeyChecking=no",
            "ClearAllForwardings=yes",
            "NumberOfPasswordPrompts=1",
            "ProxyCommand=/usr/bin/tailscale --socket=/tmp/saturn-tailnet/ab/ts.sock nc %h %p",
        ]) {
            expect(args[args.indexOf(o) - 1], o).toBe("-o");
        }
        expect(args.slice(0, 2)).toEqual(["-F", "/dev/null"]);
        expect(args.slice(-4)).toEqual(["pi", "--", "100.1.2.3", "SATURN_PORT=8443 bash -s"]);
        expect(args).not.toContain("BatchMode=yes");
        expect(sshArgs({ ...base, batch: true })).toContain("BatchMode=yes");
        // sshArgs takes no password at all; a stray one must not ride along
        expect(sshArgs({ ...base, password: "hunter2", batch: false } as Parameters<typeof sshArgs>[0]).join(" ")).not.toMatch(/hunter2|askpass/i);
        expect(() => sshArgs({ ...base, user: "-oProxyCommand=x", batch: true })).toThrow("Invalid username");
        expect(() => sshArgs({ ...base, sock: "/tmp/a b;id", batch: true })).toThrow();
    });

    it("drops any line that carries a secret", () => {
        const secrets = ["hunter2", "a".repeat(64)];
        expect(filterLine("[sudo] password for pi: hunter2", secrets)).toBeNull();
        expect(filterLine(`token ${"a".repeat(64)}`, secrets)).toBeNull();
        expect(filterLine("Setting up xvfb", secrets)).toBe("Setting up xvfb");
        expect(filterLine("anything", ["", ""])).toBe("anything");
    });

    it("children get a minimal env, never the server's", () => {
        const env = childEnv("/tmp/x");
        expect(Object.keys(env).sort()).toEqual(["HOME", "LANG", "PATH"]);
        expect(Object.keys(env).some((k) => k.startsWith("SATURN_") || k.startsWith("DATABASE_"))).toBe(false);
        expect(env.PATH).not.toBe(process.env.PATH);
    });
});
