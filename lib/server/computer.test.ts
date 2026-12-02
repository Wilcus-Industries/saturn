// computer.ts without a network: the target check is pure, and the test seam
// stands in for the daemon after the row check. No tailscale needed.
import { afterEach, describe, expect, it } from "vitest";
import { checkTarget, daemonJson, daemonScreen, seam, setupFeed } from "@/lib/server/computer";
import { saveComputer } from "@/lib/server/registry";
import type { Peer } from "@/lib/server/tailnet";
import { testUser } from "@/lib/server/testing";

const peer = (dns: string, ips: string[]): Peer => ({ name: dns.split(".")[0], dns, os: "linux", online: true, ips });
const list = [peer("pi.tail1.ts.net", ["fd7a::1", "100.88.186.67"]), peer("lan.tail1.ts.net", ["192.168.1.5"])];

afterEach(() => {
    seam.daemon = null;
});

describe("computer", () => {
    it("dials only a peer's own tailnet address", () => {
        expect(checkTarget("pi.tail1.ts.net", 8443, list)).toBe("100.88.186.67");
        expect(() => checkTarget("other.tail1.ts.net", 8443, list)).toThrow("isn't in your tailnet");
        expect(() => checkTarget("metadata.google.internal", 80, list)).toThrow("tailnet machine name");
        expect(() => checkTarget("127.0.0.1", 80, list)).toThrow("tailnet machine name");
        expect(() => checkTarget("lan.tail1.ts.net", 8443, list)).toThrow("no tailnet address");
        expect(() => checkTarget("pi.tail1.ts.net", 0, list)).toThrow("port");
        // 100.128.0.0 is just outside 100.64.0.0/10
        expect(() => checkTarget("x.tail1.ts.net", 1, [peer("x.tail1.ts.net", ["100.128.0.1"])])).toThrow("no tailnet address");
    });

    it("another user's computer is Not found, before any daemon is reached", async () => {
        const [a, b] = await Promise.all([testUser(), testUser()]);
        const id = await saveComputer(a, null, { host: "pi.tail1.ts.net", port: 8443, sshUser: "pi" });
        const calls: string[] = [];
        seam.daemon = async (_id, _m, path) => void calls.push(path);
        await expect(daemonJson(b, id, "GET", "/status")).rejects.toThrow("Not found");
        await expect(daemonScreen(b, id, "main")).rejects.toThrow("Not found");
        await expect(daemonJson(a, "not-a-uuid", "GET", "/status")).rejects.toThrow("Not found");
        expect(calls).toEqual([]);
    });

    it("routes through the seam, and only configured sessions reach /screen", async () => {
        const u = await testUser();
        const id = await saveComputer(u, null, { host: "pi.tail1.ts.net", port: 8443, sshUser: "pi" });
        const calls: [string, string, string, unknown][] = [];
        seam.daemon = async (cid, method, path, body) => {
            calls.push([cid, method, path, body]);
            return path.startsWith("/screen") ? Buffer.from([0xff, 0xd8]) : { ok: true };
        };
        expect(await daemonJson(u, id, "POST", "/act", { session: "main", action: "wait", args: { seconds: 1 } })).toEqual({ ok: true });
        expect(await daemonScreen(u, id, "main")).toEqual(Buffer.from([0xff, 0xd8]));
        await expect(daemonScreen(u, id, "other")).rejects.toThrow("Unknown session");
        await expect(daemonScreen(u, id, "../x")).rejects.toThrow("Unknown session");
        await expect(daemonJson(u, id, "GET", "/screen" as "/status")).rejects.toThrow("Invalid daemon path");
        expect(calls).toEqual([
            [id, "POST", "/act", { session: "main", action: "wait", args: { seconds: 1 } }],
            [id, "GET", "/screen?session=main", undefined],
        ]);
    });

    it("setup feeds the script, then the password, the token and the daemon", () => {
        expect(setupFeed("main; exit", "pw", "tok", "print(1)")).toBe("main; exit\npw\ntok\nprint(1)\n__SATURND_EOF__\n");
        expect(setupFeed("s\n", "", "t", "d\n")).toBe("s\n\nt\nd\n__SATURND_EOF__\n");
    });
});
