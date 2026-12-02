import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cronMatches } from "@/lib/cron";
import type { Request, Turn } from "@/lib/server/agent";
import { subscribe } from "@/lib/server/bus";
import { db } from "@/lib/server/db";
import { egress } from "@/lib/server/http";
import { ANTHROPIC, OPENROUTER } from "@/lib/server/providers";
import { saveEntry, saveMcpServer, saveVariable } from "@/lib/server/registry";
import {
    executeAgentTurn,
    executeRun,
    executeTool,
    modelKey,
    runDueWorkflows,
    type ScheduledWorkflow,
    scheduledWorkflows,
} from "@/lib/server/runner";
import { listSessions } from "@/lib/server/saturn";
import { has, Secret, set } from "@/lib/server/secrets";
import { createWorkflow, latestRun } from "@/lib/server/store";
import { testUser } from "@/lib/server/testing";

// 2023-11-14T22:15:00Z — minute 15, hour 22, dom 14, month 11, Tuesday (2)
const T = 1_700_000_100_000;

afterEach(() => {
    egress.allowPrivateForTests = false;
});

/** A loopback HTTP peer (the Rust's spawn_test_server). Loopback is refused by
 *  the egress guard, so callers flip its test seam. */
async function serve(handler: RequestListener): Promise<number> {
    const server = createServer(handler);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    server.unref();
    return (server.address() as AddressInfo).port;
}

type J = Record<string, unknown>;
const node = (id: string, type: string, config: J = {}) => ({ id, type, x: 0, y: 0, config });
const flow = (id: string, from: string, fromPort: string, to: string, toPort: string) => ({
    id,
    from: { nodeId: from, portId: fromPort },
    to: { nodeId: to, portId: toPort },
    kind: "flow",
});
const value = (id: string, from: string, fromPort: string, to: string, toPort: string) => ({
    ...flow(id, from, fromPort, to, toPort),
    kind: "value",
});

const texts = (log: unknown[]) => log.map((l) => (l as { text: string }).text);

/** This user's rows of the real cross-user scan — other suites share the
 *  database, and their workflows must not be run by this one. */
const scanned = async (...users: string[]): Promise<ScheduledWorkflow[]> =>
    (await scheduledWorkflows()).filter((w) => users.includes(w.user_id));

async function runLog(userId: string, graph: J): Promise<string[]> {
    const wf = await createWorkflow(userId, "wiring", graph);
    await executeRun(userId, wf, "manual", null, null, null);
    return texts((await latestRun(userId, wf.id))!.log);
}

describe("cron", () => {
    it("matches the builder's grammar against UTC fields", () => {
        // 1970-01-01T00:00Z was a Thursday (getUTCDay() == 4)
        expect(cronMatches("0 0 1 1 4", 0)).toBe(true);
        expect(cronMatches("* * * * *", T)).toBe(true);
        expect(cronMatches("15 22 * * *", T)).toBe(true);
        expect(cronMatches("*/5 * * * *", T)).toBe(true);
        expect(cronMatches("15 22 14 11 2", T)).toBe(true);
        expect(cronMatches(" 15  22 14 11 2 ", T)).toBe(true);
        expect(cronMatches("16 22 * * *", T)).toBe(false);
        expect(cronMatches("*/4 * * * *", T)).toBe(false); // 15 % 4 != 0
        // 2024-02-29 (leap day) 00:00Z, a Thursday
        expect(cronMatches("0 0 29 2 4", Date.UTC(2024, 1, 29))).toBe(true);
        // dom AND dow, not the standard OR: a graph restricting both must match
        // both, which is what the visual builder's grammar means
        expect(cronMatches("15 22 14 11 3", T)).toBe(false);
        // grammar the builder cannot emit never matches, it does not throw
        expect(cronMatches("0-30 * * * *", T)).toBe(false);
        expect(cronMatches("1,2 * * * *", T)).toBe(false);
        expect(cronMatches("*/5 */5 * * *", T)).toBe(false); // steps are minute-only
        expect(cronMatches("60 * * * *", T)).toBe(false); // out of range
        expect(cronMatches("* * * *", T)).toBe(false); // wrong arity
        expect(cronMatches("", T)).toBe(false);
    });
});

describe("modelKey", () => {
    /** BYOK: a turn runs on the user's own key for the slug's provider or not
     *  at all — never on the other provider's key. */
    it("is the user's own key for the slug's provider, and an error without one", async () => {
        const u = await testUser();
        const missing = "no connected provider for this model: connect one in settings";
        await expect(modelKey(u, "openai/gpt-4o-mini")).rejects.toThrow(missing);
        await set(u, Secret.OpenRouterKey, "sk-or-x", false);
        // OpenRouter's own `anthropic/…` slugs stay OpenRouter, sent as stored
        expect(await modelKey(u, "anthropic/claude-sonnet-4.5")).toEqual({
            provider: OPENROUTER,
            model: "anthropic/claude-sonnet-4.5",
            key: "sk-or-x",
        });
        // an Anthropic API slug with only an OpenRouter key stored
        await expect(modelKey(u, "anthropic:claude-x")).rejects.toThrow(missing);
        // and the key is per user
        await expect(modelKey(await testUser(), "openai/gpt-4o-mini")).rejects.toThrow("no connected provider");

        // and vice versa: only an Anthropic key
        const v = await testUser();
        await set(v, Secret.AnthropicKey, "sk-ant-x", false);
        await expect(modelKey(v, "openai/gpt-4o-mini")).rejects.toThrow(missing);
        // the prefix is stripped exactly once on the way to the wire
        expect(await modelKey(v, "anthropic:claude-x")).toEqual({ provider: ANTHROPIC, model: "claude-x", key: "sk-ant-x" });
    });
});

describe("executeRun", () => {
    /** The whole slice: a schedule node the cron tick selects, an http-request
     *  node that really talks to a socket, and a print node rendering its
     *  response — claimed, executed, and persisted as a workflow_run row. */
    it("schedule → http → print, end to end", async () => {
        egress.allowPrivateForTests = true;
        const port = await serve((_req, res) => {
            res.writeHead(200, { "content-type": "application/json" }).end('{"greeting":"hi"}');
        });
        const u = await testUser();
        const wf = await createWorkflow(u, "slice", {
            nodes: [
                node("s", "schedule", { cron: "*/5 * * * *" }),
                node("h", "integration:http-request", { method: "GET", url: `http://127.0.0.1:${port}/` }),
                node("p", "print", { message: "unused" }),
            ],
            edges: [
                flow("e1", "s", "out", "h", "in"),
                flow("e2", "h", "out", "p", "in"),
                value("e3", "h", "response", "p", "message"),
            ],
        });

        expect(await runDueWorkflows(T, await scanned(u))).toEqual([1, 1]);

        const run = (await latestRun(u, wf.id))!;
        expect(run.status, JSON.stringify(run.log)).toBe("success");
        expect(run.error).toBe("");
        expect(run.finished_at).toBeGreaterThanOrEqual(run.started_at);
        expect(run.trigger).toBe("cron");
        const t = texts(run.log);
        expect(t[0]).toBe("▶ run started");
        expect(t[1]).toBe("running http request…");
        expect(t[2]).toMatch(/^http request → \{/);
        // the print node rendered the http node's response value, not its config
        // — in JSON.stringify's key order, which is not alphabetical
        expect(t[3]).toBe('{"status":"200","contentType":"application/json","body":{"greeting":"hi"}}');
        expect(t[4]).toBe("run finished (2 steps)");

        // the 50s claim guard makes a duplicate tick for the same minute a no-op
        expect(await runDueWorkflows(T, await scanned(u))).toEqual([1, 0]);
    });

    /** A failed run still lands, with the error carried onto the row. */
    it("persists a failing node as an error run", async () => {
        const u = await testUser();
        const wf = await createWorkflow(u, "bad scheme", {
            nodes: [node("s", "schedule", { cron: "* * * * *" }), node("h", "integration:http-request", { url: "file:///etc/passwd" })],
            edges: [flow("e1", "s", "out", "h", "in")],
        });
        await executeRun(u, wf, "manual", null, null, null);
        const run = (await latestRun(u, wf.id))!;
        expect(run.status).toBe("error");
        expect(run.trigger).toBe("manual");
        // the interpreter's own last error line wins; the cause is the line above
        expect(run.error).toBe("run aborted");
        // the sender's message keeps the node label prefix on top of the
        // integration's own prefix
        expect(texts(run.log)).toContain("http request: http request: Server URL must be http or https");
    });

    /** An image line is a data URL, and the 2 000-char cap would corrupt its
     *  base64 — so the persisted log keeps a description, while the `run-log`
     *  event carries the URL whole for the designer's <img>. */
    it("persists an image line as a description and streams it whole", async () => {
        const u = await testUser();
        const events: [string, unknown][] = [];
        const off = subscribe(u, (name, payload) => events.push([name, payload]));
        const url = `data:image/png;base64,${"Q".repeat(4001)}`;
        const log = await runLog(u, {
            nodes: [node("s", "schedule"), node("v", "string", { value: url }), node("p", "print", { message: "" })],
            edges: [flow("e1", "s", "out", "p", "in"), value("e2", "v", "out", "p", "message")],
        });
        off();
        expect(log).toContain("[image · image/png · 3 KB]");
        // and not a single byte of the payload reached the row
        expect(log.some((l) => l.includes("QQQ"))).toBe(false);
        const streamed = events.filter(([n]) => n === "run-log").map(([, p]) => p as J);
        expect(streamed.some((p) => p.kind === "image" && p.text === url && p.trigger === "manual")).toBe(true);
        // a manual run's caller refetches for itself
        expect(events.some(([n]) => n === "data-changed")).toBe(false);
        const finished = events.find(([n]) => n === "run-finished")![1] as J;
        expect(finished).toMatchObject({ trigger: "manual", status: "success", error: "" });
        expect(events.at(-1)![0]).toBe("run-finished");
    });

    /** The 2 000-unit cap can split an emoji, and a payload can carry a NUL;
     *  Postgres refuses both in jsonb and text. The run must still finish, with
     *  the Rust's lossy U+FFFD in their place. */
    it("a log line with a split surrogate or a NUL still finishes the run", async () => {
        const u = await testUser();
        const wf = await createWorkflow(u, "lossy", {
            nodes: [
                node("s", "schedule"),
                node("p", "print", { message: `${"a".repeat(1999)}😀tail` }),
                // the NUL only exists once the walk decodes it — a graph cannot store one
                node("v", "string", { value: '{"a":"x\\u0000y"}' }),
                node("x", "extract", { path: "a" }),
                node("q", "print", { message: "" }),
            ],
            edges: [
                flow("e1", "s", "out", "p", "in"),
                flow("e2", "p", "out", "q", "in"),
                value("e3", "v", "out", "x", "value"),
                value("e4", "x", "out", "q", "message"),
            ],
        });
        await executeRun(u, wf, "manual", null, null, null);
        const run = (await latestRun(u, wf.id))!;
        expect(run.status).toBe("success");
        expect(run.finished_at).not.toBeNull();
        expect(texts(run.log)).toContain(`${"a".repeat(1999)}�`);
        expect(texts(run.log)).toContain("x�y");
    });

    /** The `run_workflow` tool's run (the Rust's `app: None`): persisted, but
     *  silent — a "manual" run-finished would end the designer's own test run. */
    it("a quiet run persists its log and emits nothing", async () => {
        const u = await testUser();
        const events: string[] = [];
        const off = subscribe(u, (name) => events.push(name));
        const wf = await createWorkflow(u, "quiet", {
            nodes: [node("s", "schedule"), node("p", "print", { message: "hi" })],
            edges: [flow("e1", "s", "out", "p", "in")],
        });
        await executeRun(u, wf, "manual", null, null, null, true);
        off();
        expect(events).toEqual([]);
        expect(texts((await latestRun(u, wf.id))!.log)).toContain("hi");
    });

    /** A graph must reach the agent and registry modules through the
     *  interpreter's effects, not by calling them directly. Stops at the last
     *  deterministic step before a socket: the missing OpenRouter key. */
    it("reaches the agent and registry modules from a graph", async () => {
        const u = await testUser();
        const memoryId = await saveEntry(u, "memory", null, "notes", "", "");
        const variableId = await saveVariable(u, null, "endpoint", "http://x", false, true);
        expect(await has(u, Secret.Variable(variableId))).toBe(true);

        // the memory chip resolves through buildUserCatalog: without the registry
        // overlay the agent node would warn "memory store unavailable"
        const log = await runLog(u, {
            nodes: [
                node("s", "schedule"),
                node("m", `memory:${memoryId}`),
                node("a", "agent", { model: "anthropic/claude-3.5-haiku", system: "hi" }),
            ],
            edges: [flow("e1", "s", "out", "a", "in"), value("e2", "m", "memory", "a", "memory")],
        });
        expect(log.some((l) => l.includes("memory store unavailable")), log.join("\n")).toBe(false);
        expect(log).toContain("agent: no connected provider for this model: connect one in settings");
    });

    /** The variable sentinel resolves at the point of consumption and nowhere
     *  else: the graph carries `{{var:<uuid>}}`, the secret table holds the URL,
     *  and the http sender receives the plaintext. */
    it("resolves a secret variable only inside the sender", async () => {
        egress.allowPrivateForTests = true;
        const port = await serve((_req, res) => res.writeHead(200, { "content-type": "text/plain" }).end("ok"));
        const u = await testUser();
        const id = await saveVariable(u, null, "endpoint", `http://127.0.0.1:${port}/`, false, true);
        const log = await runLog(u, {
            nodes: [
                node("s", "schedule"),
                node("v", `variable:${id}`),
                node("h", "integration:http-request", { method: "GET" }),
            ],
            edges: [flow("e1", "s", "out", "h", "in"), value("e2", "v", "value", "h", "url")],
        });
        expect(log.some((l) => l.includes('"body":"ok"')), log.join("\n")).toBe(true);
        // the plaintext never entered the log — only the sentinel ever does
        expect(log.some((l) => l.includes("127.0.0.1"))).toBe(false);
    });

    /** The saturn-agent node: claimed, opened with a "u" frame, closed with
     *  `saturn-done` on the failure path too — all to the run's owner. Needs
     *  saturn.ts's full port (sessionByName, claimTurn, runTurn). */
    it("streams a saturn-agent turn into its chat, failure path included", async () => {
        const u = await testUser();
        const events: [string, J][] = [];
        const off = subscribe(u, (name, payload) => events.push([name, payload as J]));
        const log = await runLog(u, {
            nodes: [
                node("s", "schedule"),
                node("t", "string", { value: "hello" }),
                node("a", "saturn-agent", { session: "runner-test", model: "anthropic/claude-3.5-haiku" }),
            ],
            edges: [flow("e1", "s", "out", "a", "in"), value("e2", "t", "out", "a", "prompt")],
        });
        off();
        expect(log.some((l) => l.endsWith(": no connected provider for this model: connect one in settings")), log.join("\n")).toBe(true);
        const session = (await listSessions(u)).find((s) => s.name === "runner-test");
        expect(session).toBeDefined();
        const frames = events.filter(([n]) => n === "saturn-delta" || n === "saturn-done");
        expect(frames[0]).toEqual(["saturn-delta", { sessionId: session!.id, t: "u", d: "hello" }]);
        expect(frames.at(-2)).toEqual([
            "saturn-delta",
            { sessionId: session!.id, t: "e", d: "no connected provider for this model: connect one in settings" },
        ]);
        expect(frames.at(-1)).toEqual(["saturn-done", { sessionId: session!.id }]);
    });
});

describe("executeTool", () => {
    /** Both branches. `isMemory` picks the module, and each one's own first
     *  guard fires — which is only possible if the call arrived. */
    it("reaches memory and MCP", async () => {
        const u = await testUser();
        const memoryId = await saveEntry(u, "memory", null, "notes", "", "");
        await expect(executeTool(u, true, memoryId, "memory_nope", "{}")).rejects.toThrow("unknown memory operation");
        expect(await executeTool(u, true, memoryId, "memory_search", '{"query":"x"}')).toBe("[]");

        // stored past the save-time URL guard, so the fetch-time scheme check is
        // what refuses it — no resolver, no socket
        const mcpId = await saveMcpServer(u, null, "internal", "https://example.com/mcp", "", false, '[{"name":"read","access":"read","enabled":true}]');
        await db.query(
            `update registry_entry set config = jsonb_set(config, '{serverUrl}', '"ws://example.com/mcp"') where user_id = $1 and id = $2`,
            [u, mcpId],
        );
        await expect(executeTool(u, false, mcpId, "read", "{}")).rejects.toThrow("Server URL must be http or https");
        // and the pre-flight checks that never reach the client at all
        await expect(executeTool(u, false, mcpId, "write", "{}")).rejects.toThrow('tool "write" is not enabled');
        for (const bad of ["[1]", "3", "null", "{nope"]) {
            await expect(executeTool(u, false, mcpId, "read", bad)).rejects.toThrow(
                'input must be a JSON object, e.g. {"symbol":"NVDA"}',
            );
        }
        await expect(executeTool(u, false, "nope", "read", "{}")).rejects.toThrow("invalid entry id");
        await expect(executeTool(u, false, mcpId, "", "{}")).rejects.toThrow("no tool selected");
        await expect(executeTool(u, false, mcpId, "read", "x".repeat(65_537))).rejects.toThrow("input too long");
        // another user's server does not exist for this one
        await expect(executeTool(await testUser(), false, mcpId, "read", "{}")).rejects.toThrow("MCP server not found");
    });

    /** A run never starts an interactive authorization: a 401 is a failed step. */
    it("turns an MCP 401 into the connect-in-settings message", async () => {
        egress.allowPrivateForTests = true;
        const port = await serve((_req, res) => res.writeHead(401, { "www-authenticate": "Bearer" }).end());
        const u = await testUser();
        const mcpId = await saveMcpServer(u, null, "locked", `http://127.0.0.1:${port}/mcp`, "", false, '[{"name":"read","access":"read","enabled":true}]');
        await expect(executeTool(u, false, mcpId, "read", "")).rejects.toThrow(
            "authorization required — connect the server in settings",
        );
    });
});

describe("executeAgentTurn", () => {
    it("hands the provider's native content back for the next turn's replay", async () => {
        const u = await testUser();
        await set(u, Secret.AnthropicKey, "sk-ant-runner-native", false);
        const ev = (e: J) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;
        const body = [
            ev({
                type: "message_start",
                message: { id: "m", type: "message", role: "assistant", model: "claude-x", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } },
            }),
            ev({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } }),
            ev({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hmm" } }),
            ev({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } }),
            ev({ type: "content_block_stop", index: 0 }),
            ev({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } }),
            ev({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "ok" } }),
            ev({ type: "content_block_stop", index: 1 }),
            ev({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } }),
            ev({ type: "message_stop" }),
        ].join("");
        vi.stubGlobal("fetch", async (input: string | URL | globalThis.Request) => {
            const url = new URL(input instanceof globalThis.Request ? input.url : input);
            if (url.origin !== "https://api.anthropic.com") throw new Error(`unexpected fetch to ${url.origin}`);
            if (url.pathname.startsWith("/v1/models")) {
                return new Response(JSON.stringify({ data: [], has_more: false, first_id: null, last_id: null }), {
                    headers: { "content-type": "application/json" },
                });
            }
            return new Response(body, { headers: { "content-type": "text/event-stream" } });
        });
        try {
            const turn = await executeAgentTurn(u, [], {
                model: "anthropic:claude-x",
                system: "",
                skillIds: [],
                tools: [],
                memoryId: null,
                messages: [{ role: "user", content: "hi" }],
                outputImage: false,
                reasoning: null,
            });
            if ("error" in turn) throw new Error(turn.error);
            expect(turn.content).toBe("ok");
            expect(turn.native).toEqual([
                { type: "thinking", thinking: "hmm", signature: "sig" },
                expect.objectContaining({ type: "text", text: "ok" }),
            ]);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    /** The validation order and the grant resolution, which is the only thing
     *  standing between a graph and a tool it was never granted. */
    it("validates before it resolves", async () => {
        const u = await testUser();
        const AAA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        const failure = async (patch: Partial<Request>): Promise<string> => {
            const req: Request = {
                model: "anthropic/claude-3.5-haiku",
                system: "",
                skillIds: [],
                tools: [],
                memoryId: null,
                messages: [],
                outputImage: false,
                reasoning: null,
                ...patch,
            };
            const turn: Turn = await executeAgentTurn(u, [], req);
            if (!("error" in turn)) throw new Error("expected a failure");
            return turn.error;
        };
        expect(await failure({ model: "gpt 4" })).toBe("invalid model id");
        expect(await failure({ model: "a".repeat(129) })).toBe("invalid model id");
        expect(await failure({ system: "x".repeat(8193) })).toBe("system prompt too long");
        expect(await failure({ skillIds: Array(11).fill(AAA) })).toBe("too many skills");
        expect(await failure({ skillIds: ["nope"] })).toBe("invalid skill id");
        expect(await failure({ memoryId: "nope" })).toBe("invalid memory store");
        // a grant against an empty registry is an error, never a silent drop
        const grant = (toolName: string) => ({ entryId: AAA, toolName, exclude: [] });
        expect(await failure({ tools: Array(21).fill(grant("read")) })).toBe("too many tools");
        expect(await failure({ tools: [grant("read")] })).toBe('tool "read" is not enabled');
        expect(await failure({ tools: [grant("*")] })).toBe("MCP server not found");
        expect(await failure({ skillIds: [AAA] })).toBe("skill not found");
        expect(await failure({ memoryId: AAA })).toBe("memory store not found");
        // everything resolved: the key gate is the last stop before the socket
        expect(await failure({})).toBe("no connected provider for this model: connect one in settings");
    });
});

describe("runDueWorkflows", () => {
    const printGraph = (cron: string) => ({
        nodes: [node("s", "schedule", { cron }), node("p", "print", { message: "hi" })],
        edges: [flow("e1", "s", "out", "p", "in")],
    });

    it("runs a due workflow as its owner and tells only that owner", async () => {
        const [a, b] = [await testUser(), await testUser()];
        const wfA = await createWorkflow(a, "a", printGraph("* * * * *"));
        const wfB = await createWorkflow(b, "b", printGraph("16 22 * * *")); // not due at T
        const seen: Record<string, string[]> = { [a]: [], [b]: [] };
        const offA = subscribe(a, (name) => seen[a].push(name));
        const offB = subscribe(b, (name) => seen[b].push(name));

        // the scan really is cross-user: both owners' workflows are in it
        const rows = await scanned(a, b);
        expect(rows.map((w) => [w.user_id, w.id]).sort()).toEqual([[a, wfA.id], [b, wfB.id]].sort());
        expect(rows[0]).not.toHaveProperty("webhook_secret");

        expect(await runDueWorkflows(T, rows)).toEqual([1, 1]);
        offA();
        offB();

        const run = (await latestRun(a, wfA.id))!;
        expect(run).toMatchObject({ trigger: "cron", status: "success" });
        expect(texts(run.log)).toContain("hi");
        expect(await latestRun(b, wfA.id)).toBeNull();
        expect(await latestRun(b, wfB.id)).toBeNull();
        // a background run nudges its owner's pages at start and at finish
        expect(seen[a].filter((n) => n === "data-changed")).toHaveLength(2);
        expect(seen[a]).toContain("run-finished");
        expect(seen[b]).toEqual([]);
    });

    it("skips inactive and malformed rows and never overlaps a workflow's own run", async () => {
        egress.allowPrivateForTests = true;
        let release!: () => void;
        const held = new Promise<void>((r) => (release = r));
        let arrived!: () => void;
        const arrival = new Promise<void>((r) => (arrived = r));
        const port = await serve((_req, res) => {
            arrived();
            void held.then(() => res.writeHead(200, { "content-type": "text/plain" }).end("ok"));
        });
        const u = await testUser();
        const slow = await createWorkflow(u, "slow", {
            nodes: [
                node("s", "schedule", { cron: "* * * * *" }),
                node("h", "integration:http-request", { method: "GET", url: `http://127.0.0.1:${port}/` }),
            ],
            edges: [flow("e1", "s", "out", "h", "in")],
        });
        const rows = await scanned(u);
        const inactive = { ...rows[0], id: crypto.randomUUID(), active: false };
        const malformed = { ...rows[0], id: crypto.randomUUID(), graph: { nodes: "nope" } };

        const first = runDueWorkflows(T, [...rows, inactive, malformed]);
        await arrival;
        // past the claim guard, so only the in-flight set can refuse it
        await db.query(`update workflow set last_run_at = 0 where id = $1 and user_id = $2`, [slow.id, u]);
        expect(await runDueWorkflows(T + 60_000, rows)).toEqual([1, 0]);
        release();
        expect(await first).toEqual([1, 1]);
        expect((await latestRun(u, slow.id))!.status).toBe("success");
    });
});
