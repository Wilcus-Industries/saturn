// The webhook door and the OAuth redirect. The webhook must not be an oracle
// (every failure the same 404, and nothing runs), and a good delivery must run
// as the workflow's OWNER. The OAuth pending state must be single-use, bound to
// the user who started it, and expire. MCP peers are loopback servers, so those
// tests flip the egress guard's test seam (it would refuse 127.0.0.1 otherwise).
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/server/db";
import { env } from "@/lib/server/env";
import { egress } from "@/lib/server/http";
import { MAX_EVENT_PAYLOAD, samplePayload } from "@/lib/server/events";
import {
    beginMcpConnect,
    deliverWebhook,
    finishMcpConnect,
    rotateWebhookSecret,
    webhookPayload,
    webhookUrl,
} from "@/lib/server/inbound";
import { PENDING_TTL_MS } from "@/lib/server/mcp";
import { mcpSecrets, saveMcpServer } from "@/lib/server/registry";
import { createWorkflow, latestRun } from "@/lib/server/store";
import { testUser } from "@/lib/server/testing";

const node = (id: string, type: string, config: Record<string, string> = {}) => ({ id, type, x: 0, y: 0, config });
const edge = (from: string, fromPort: string, to: string, toPort: string, kind: "flow" | "value") => ({
    id: `${from}-${to}-${toPort}`,
    from: { nodeId: from, portId: fromPort },
    to: { nodeId: to, portId: toPort },
    kind,
});
const HOOK_GRAPH = {
    nodes: [node("w", "event:webhook"), node("p", "print")],
    edges: [edge("w", "out", "p", "in", "flow"), edge("w", "payload", "p", "message", "value")],
};
const post = (body: string, query = "", contentType = "application/json") =>
    new Request(`http://localhost:3000/api/hooks/x/y${query}`, {
        method: "POST",
        headers: { "content-type": contentType },
        body,
    });
const secretOf = (url: string) => url.split("/").pop()!;
const runs = async (userId: string) =>
    (await db.query<{ n: number }>("select count(*)::int as n from workflow_run where user_id = $1", [userId])).rows[0]
        .n;

describe("webhook url", () => {
    it("provisions once, is owner-only, and rotates", async () => {
        const u = await testUser();
        const wf = await createWorkflow(u, "hook", HOOK_GRAPH);
        const url = await webhookUrl(u, wf.id);
        expect(url).toMatch(new RegExp(`^${env.baseUrl}/api/hooks/${wf.id}/[A-Za-z0-9_-]{32}$`));
        expect(await webhookUrl(u, wf.id)).toBe(url);

        const other = await testUser();
        await expect(webhookUrl(other, wf.id)).rejects.toThrow("Not found");
        await expect(rotateWebhookSecret(other, wf.id)).rejects.toThrow("Not found");
        await expect(webhookUrl(u, "not-a-uuid")).rejects.toThrow("Not found");

        const rotated = await rotateWebhookSecret(u, wf.id);
        expect(rotated).not.toBe(url);
        expect(await deliverWebhook(wf.id, secretOf(url), post("{}"))).toBe(404);
    });
});

describe("deliverWebhook", () => {
    it("every failure is the same 404 and runs nothing", async () => {
        const u = await testUser();
        const wf = await createWorkflow(u, "hook", HOOK_GRAPH);
        const secret = secretOf(await webhookUrl(u, wf.id));
        const wrong = secret.replace(/^./, (c) => (c === "A" ? "B" : "A"));

        const noNode = await createWorkflow(u, "no webhook node", { nodes: [node("p", "print")], edges: [] });
        const noNodeSecret = secretOf(await webhookUrl(u, noNode.id));

        const inactive = await createWorkflow(u, "inactive", HOOK_GRAPH);
        const inactiveSecret = secretOf(await webhookUrl(u, inactive.id));
        await db.query("update workflow set active = false where id = $1 and user_id = $2", [inactive.id, u]);

        const unprovisioned = await createWorkflow(u, "never asked for a url", HOOK_GRAPH);

        const statuses = await Promise.all([
            deliverWebhook(crypto.randomUUID(), secret, post("{}")), // unknown workflow
            deliverWebhook(wf.id, wrong, post("{}")), // wrong secret, same length
            deliverWebhook(wf.id, `${secret}x`, post("{}")), // wrong length
            deliverWebhook(noNode.id, noNodeSecret, post("{}")),
            deliverWebhook(inactive.id, inactiveSecret, post("{}")),
            deliverWebhook(unprovisioned.id, secret, post("{}")),
            deliverWebhook("not-a-uuid", secret, post("{}")),
            deliverWebhook(wf.id, "short", post("{}")),
        ]);
        expect(statuses).toEqual(Array(statuses.length).fill(404));
        expect(await runs(u)).toBe(0);
    });

    it("a good delivery answers 202 and runs as the owner", async () => {
        const u = await testUser();
        const wf = await createWorkflow(u, "hook", HOOK_GRAPH);
        const secret = secretOf(await webhookUrl(u, wf.id));

        expect(await deliverWebhook(wf.id, secret, post(`{"marker":"m-123"}`, "?a=1"))).toBe(202);
        const run = await vi.waitFor(
            async () => {
                const r = await latestRun(u, wf.id);
                if (!r || r.status === "running") throw new Error("not done");
                return r;
            },
            { timeout: 5_000, interval: 50 },
        );
        expect(run.trigger).toBe("event");
        expect(run.status, JSON.stringify(run.log)).toBe("success");
        expect(JSON.stringify(run.log)).toContain("m-123");
    });
});

describe("webhook payload", () => {
    it("parses JSON bodies, keeps anything else raw", () => {
        const q = new URLSearchParams("a=1&a=2&b=x");
        expect(JSON.parse(webhookPayload("Application/JSON; charset=utf-8", q, ` {"x":[1]} `, "T"))).toEqual({
            method: "POST",
            contentType: "application/json",
            query: { a: "2", b: "x" },
            receivedAt: "T",
            body: { x: [1] },
        });
        expect(JSON.parse(webhookPayload("text/plain", q, "42", "T")).body).toBe("42");
        expect(JSON.parse(webhookPayload("", q, "{oops", "T")).body).toBe("{oops");
    });

    it("cuts an oversized delivery to fit the ingest cap", () => {
        const big = JSON.stringify({ s: "é\"".repeat(20_000) });
        const out = webhookPayload("application/json", new URLSearchParams(), big, "T");
        expect(out.length).toBeLessThanOrEqual(MAX_EVENT_PAYLOAD);
        expect(out.length).toBeGreaterThan(MAX_EVENT_PAYLOAD - 10);
        const parsed = JSON.parse(out);
        expect(parsed.truncated).toBe("true");
        expect(big.startsWith(parsed.body)).toBe(true);

        // a query too big for even an empty body is dropped too
        const hugeQuery = new URLSearchParams();
        for (let i = 0; i < 50; i++) hugeQuery.set(`k${i}`, "v".repeat(2048));
        const out2 = webhookPayload("", hugeQuery, "x", "T");
        expect(out2.length).toBeLessThanOrEqual(MAX_EVENT_PAYLOAD);
        expect(JSON.parse(out2)).toMatchObject({ query: {}, body: "", truncated: "true" });
    });

    it("is what a designer test run seeds", () => {
        const sample = samplePayload("event:webhook")!;
        expect(JSON.parse(sample)).toMatchObject({ method: "POST", body: { user: { id: "ada" } } });
    });
});

// --- MCP OAuth -----------------------------------------------------------------

const servers: Server[] = [];
afterEach(() => {
    for (const s of servers.splice(0)) s.close();
});

/** One loopback peer that is the MCP server, its authorization server and its
 *  token endpoint at once. */
async function oauthPeer(): Promise<{ origin: string; tokens: string[] }> {
    const tokens: string[] = [];
    const server = createServer((req, res) => {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
            const json = (v: unknown, status = 200) => {
                res.writeHead(status, { "content-type": "application/json" });
                res.end(JSON.stringify(v));
            };
            const path = req.url ?? "";
            if (path === "/.well-known/oauth-protected-resource/mcp") return json({ authorization_servers: [origin] });
            if (path === "/.well-known/oauth-authorization-server")
                return json({
                    authorization_endpoint: `${origin}/authorize`,
                    token_endpoint: `${origin}/token`,
                    registration_endpoint: `${origin}/register`,
                });
            if (path === "/register") return json({ client_id: "cid" }, 201);
            if (path === "/token") return json({ access_token: "at-1", expires_in: 60 });
            if (path === "/mcp") {
                tokens.push(req.headers.authorization ?? "");
                const msg = JSON.parse(body) as { id?: number; method: string };
                if (msg.id === undefined) return void res.writeHead(202).end();
                const result = msg.method === "tools/list" ? { tools: [{ name: "search" }] } : {};
                return json({ jsonrpc: "2.0", id: msg.id, result });
            }
            json({}, 404);
        });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { origin, tokens };
}

describe("mcp connect", () => {
    beforeEach(() => {
        egress.allowPrivateForTests = true;
        return () => {
            egress.allowPrivateForTests = false;
            vi.useRealTimers();
        };
    });

    async function started() {
        const peer = await oauthPeer();
        const u = await testUser();
        const entryId = await saveMcpServer(u, null, "S", `${peer.origin}/mcp`, "", false, "[]");
        const url = new URL(await beginMcpConnect(u, entryId, ""));
        expect(url.searchParams.get("redirect_uri")).toBe(`${env.baseUrl}/api/mcp/oauth/callback`);
        return { peer, u, entryId, state: url.searchParams.get("state")! };
    }

    it("finishes once: stores the token and discovers tools", async () => {
        const { peer, u, entryId, state } = await started();
        expect(await finishMcpConnect(u, state, "the-code")).toBe(entryId);
        const entry = (await mcpSecrets(u, entryId))!;
        expect(entry.oauth.accessToken).toBe("at-1");
        expect(entry.tools.map((t) => t.name)).toEqual(["search"]);
        expect(peer.tokens).toContain("Bearer at-1");
        // single use
        await expect(finishMcpConnect(u, state, "the-code")).rejects.toThrow("Authorization state did not match");
    });

    it("is bound to the user who started it", async () => {
        const { u, state } = await started();
        const intruder = await testUser();
        await expect(finishMcpConnect(intruder, state, "c")).rejects.toThrow("Authorization state did not match");
        // …and the intruder's attempt burned it
        await expect(finishMcpConnect(u, state, "c")).rejects.toThrow("Authorization state did not match");
        await expect(finishMcpConnect(u, "never-issued", "c")).rejects.toThrow("Authorization state did not match");
    });

    it("expires", async () => {
        const { u, entryId, state } = await started();
        vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + PENDING_TTL_MS + 1 });
        await expect(finishMcpConnect(u, state, "c")).rejects.toThrow("Authorization state did not match");
        vi.useRealTimers();
        expect((await mcpSecrets(u, entryId))!.oauth.accessToken).toBeUndefined();
    });

    it("a new attempt at an entry replaces the one before", async () => {
        const { u, entryId, state } = await started();
        const again = new URL(await beginMcpConnect(u, entryId, "")).searchParams.get("state")!;
        await expect(finishMcpConnect(u, state, "c")).rejects.toThrow("Authorization state did not match");
        expect(await finishMcpConnect(u, again, "c")).toBe(entryId);
    });

    it("parks at most ten flows per user", async () => {
        const { peer, u } = await started();
        for (let i = 1; i < 10; i++) {
            const id = await saveMcpServer(u, null, `S${i}`, `${peer.origin}/mcp`, "", false, "[]");
            await beginMcpConnect(u, id, "");
        }
        const id = await saveMcpServer(u, null, "S10", `${peer.origin}/mcp`, "", false, "[]");
        await expect(beginMcpConnect(u, id, "")).rejects.toThrow("Too many authorizations in progress");
        // another user is unaffected
        expect((await started()).state).toBeTruthy();
    });

    it("refuses a token for a server the entry no longer points at", async () => {
        const { u, entryId, state } = await started();
        await saveMcpServer(u, entryId, "S", "http://127.0.0.1:9/mcp", "", false, "[]");
        await expect(finishMcpConnect(u, state, "c")).rejects.toThrow("changed during authorization");
    });
});
