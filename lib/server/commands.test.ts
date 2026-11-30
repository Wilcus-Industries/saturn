// The command layer is the network trust boundary now: every argument is
// untrusted JSON, and every handler must scope to the caller. These check the
// surface is whole, that malformed args die with a curated message before SQL,
// that another user's ids look exactly like unknown ones, and the two commands
// with logic of their own (test_run's per-user run, discover_mcp_tools' OAuth
// hand-off).
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { subscribe } from "@/lib/server/bus";
import { commands } from "@/lib/server/commands";
import { env } from "@/lib/server/env";
import { createWorkflow } from "@/lib/server/store";
import { testUser } from "@/lib/server/testing";

// main.rs's generate_handler! list, minus autostart_enabled / set_autostart
// (a macOS login item — not ported)
const MAIN_RS = [
    "list_workflows", "get_workflow", "create_workflow", "update_workflow", "save_workflow", "validate_graph",
    "set_workflow_active", "delete_workflow", "list_runs", "test_run", "stop_run", "saturn_send", "saturn_stop",
    "saturn_list_sessions", "saturn_create_session", "saturn_rename_session", "saturn_delete_session",
    "saturn_get_messages", "saturn_save_tools", "saturn_cwd", "saturn_branch", "saturn_set_cwd",
    "has_openrouter_key", "set_openrouter_key", "has_github_pat", "set_github_pat", "list_models",
    "provider_status", "list_registry", "save_mcp_server", "save_skill", "import_skill", "save_memory_store",
    "save_variable", "delete_registry_entry", "discover_mcp_tools", "list_memory_items", "count_memory_items",
    "delete_memory_item", "wipe_memory_store",
];

const call = (u: string, cmd: string, args: Record<string, unknown> = {}) => commands[cmd](u, args);
const UNKNOWN = "00000000-0000-4000-8000-0000000000ff";
const PRINT_GRAPH = {
    nodes: [
        { id: "s", type: "schedule", x: 0, y: 0, config: {} },
        { id: "p", type: "print", x: 0, y: 0, config: { message: "hello" } },
    ],
    edges: [{ id: "e", from: { nodeId: "s", portId: "out" }, to: { nodeId: "p", portId: "in" }, kind: "flow" }],
};

describe("surface", () => {
    it("has every main.rs command, plus server_info and the webhook pair", () => {
        expect(Object.keys(commands).sort()).toEqual(
            [...MAIN_RS, "server_info", "webhook_url", "rotate_webhook_secret"].sort(),
        );
    });
});

describe("malformed args", () => {
    it("die with a curated message, never a pg error", async () => {
        const u = await testUser();
        await expect(call(u, "get_workflow", { id: 5 })).rejects.toThrow("Invalid argument: id");
        await expect(call(u, "get_workflow", {})).rejects.toThrow("Invalid argument: id");
        await expect(call(u, "get_workflow", { id: "nope" })).rejects.toThrow("Invalid id");
        await expect(call(u, "delete_workflow", { id: "x'; drop table workflow; --" })).rejects.toThrow("Invalid id");
        await expect(call(u, "wipe_memory_store", { entryId: "nope" })).rejects.toThrow("Invalid id");
        await expect(call(u, "update_workflow", { id: UNKNOWN, emoji: "", description: "" })).rejects.toThrow(
            "Invalid argument: name",
        );
        await expect(call(u, "set_workflow_active", { id: UNKNOWN, active: "yes" })).rejects.toThrow(
            "Invalid argument: active",
        );
        await expect(call(u, "list_runs", { workflowId: UNKNOWN, limit: "10" })).rejects.toThrow(
            "Invalid argument: limit",
        );
        await expect(call(u, "save_workflow", { id: UNKNOWN })).rejects.toThrow("Invalid argument: graph");
        await expect(call(u, "test_run", { workflowId: UNKNOWN, entryNodeIds: [1] })).rejects.toThrow(
            "Invalid argument: entryNodeIds",
        );
        await expect(call(u, "set_openrouter_key", { value: "k" })).rejects.toThrow("Invalid argument: clear");
        await expect(call(u, "set_openrouter_key", { value: "x".repeat(4097), clear: false })).rejects.toThrow(
            "Key too long",
        );
        await expect(call(u, "saturn_send", { sessionId: UNKNOWN, model: 1, text: "hi" })).rejects.toThrow(
            "Invalid argument: model",
        );
        await expect(call(u, "create_workflow", { name: "   " })).rejects.toThrow("Name is required");
        // and the unknown-but-valid id is an ordinary "Not found"
        await expect(call(u, "get_workflow", { id: UNKNOWN })).rejects.toThrow("Not found");
    });

    it("create_workflow trims and defaults like parse_meta", async () => {
        const u = await testUser();
        const wf = (await call(u, "create_workflow", { name: "  w  ", emoji: " ", description: " d " })) as {
            name: string;
            emoji: string;
            description: string;
            graph: unknown;
        };
        expect([wf.name, wf.emoji, wf.description]).toEqual(["w", "⚙️", "d"]);
        expect(wf.graph).toEqual({ nodes: [], edges: [] });
    });

    it("a blank secret keeps, clear removes", async () => {
        const u = await testUser();
        await call(u, "set_openrouter_key", { value: " sk-1 \n", clear: false });
        expect(await call(u, "has_openrouter_key")).toBe(true);
        await call(u, "set_openrouter_key", { value: "   ", clear: false });
        expect(await call(u, "has_openrouter_key")).toBe(true);
        await call(u, "set_openrouter_key", { value: null, clear: true });
        expect(await call(u, "has_openrouter_key")).toBe(false);
    });

    it("hides the local provider when hosted", async () => {
        const u = await testUser();
        expect(await call(u, "provider_status", { refresh: false })).toEqual([
            { id: "openrouter", name: "OpenRouter", enabled: false },
        ]);
        expect(await call(u, "list_models")).toEqual([]);
    });
});

describe("tenancy", () => {
    it("another user's ids fail exactly as unknown ones do", async () => {
        const a = await testUser();
        const b = await testUser();
        const wf = (await call(a, "create_workflow", { name: "mine", graph: PRINT_GRAPH })) as { id: string };
        const chat = (await call(a, "saturn_create_session", { name: null })) as { id: string };

        for (const id of [wf.id, UNKNOWN]) {
            await expect(call(b, "get_workflow", { id })).rejects.toThrow("Not found");
            await expect(call(b, "save_workflow", { id, graph: { nodes: [], edges: [] } })).rejects.toThrow(
                "Not found",
            );
            await expect(call(b, "update_workflow", { id, name: "x", emoji: "", description: "" })).rejects.toThrow(
                "Not found",
            );
            await expect(call(b, "set_workflow_active", { id, active: false })).rejects.toThrow("Not found");
            await expect(call(b, "test_run", { workflowId: id })).rejects.toThrow("workflow not found");
            expect(await call(b, "delete_workflow", { id })).toBeUndefined();
            expect(await call(b, "list_runs", { workflowId: id })).toEqual([]);
            await expect(call(b, "webhook_url", { workflowId: id })).rejects.toThrow("Not found");
            await expect(call(b, "rotate_webhook_secret", { workflowId: id })).rejects.toThrow("Not found");
        }
        for (const sessionId of [chat.id, UNKNOWN]) {
            expect(await call(b, "saturn_get_messages", { sessionId })).toEqual([]);
            await expect(
                call(b, "saturn_send", { sessionId, model: "anthropic/x", reasoning: null, text: "hi", workflowId: null }),
            ).rejects.toThrow("Not found");
        }

        // and A's rows are untouched
        const kept = (await call(a, "get_workflow", { id: wf.id })) as { name: string; graph: unknown; active: boolean };
        expect([kept.name, kept.active]).toEqual(["mine", true]);
        expect(kept.graph).toEqual(PRINT_GRAPH);
        expect(await call(a, "saturn_list_sessions")).toHaveLength(1);
    });
});

describe("test_run", () => {
    /** Resolves with every event the user receives up to their `runs`th `run-finished`. */
    function untilFinished(u: string, runs = 1): Promise<[string, Record<string, unknown>][]> {
        return new Promise((resolve) => {
            const seen: [string, Record<string, unknown>][] = [];
            const off = subscribe(u, (name, payload) => {
                seen.push([name, payload as Record<string, unknown>]);
                if (name === "run-finished" && --runs === 0) {
                    off();
                    resolve(seen);
                }
            });
        });
    }

    it("returns at once and streams to the owner only", async () => {
        const u = await testUser();
        const other = await testUser();
        const leaked: string[] = [];
        const off = subscribe(other, (name) => leaked.push(name));
        const wf = (await call(u, "create_workflow", { name: "t", graph: PRINT_GRAPH })) as { id: string };
        const done = untilFinished(u);
        expect(await call(u, "test_run", { workflowId: wf.id })).toBeUndefined();
        const seen = await done;
        off();
        expect(seen).toContainEqual(["run-log", expect.objectContaining({ trigger: "manual", text: "hello" })]);
        expect(seen.at(-1)).toEqual([
            "run-finished",
            expect.objectContaining({ trigger: "manual", status: "success", error: "" }),
        ]);
        // a command's caller refetches for itself — no data-changed for a manual run
        expect(seen.map(([n]) => n)).not.toContain("data-changed");
        expect(leaked).toEqual([]);
        expect(await call(u, "list_runs", { workflowId: wf.id, limit: 0 })).toHaveLength(1);
    });

    it("closes out a run that fails before it starts", async () => {
        const u = await testUser();
        // the unvalidated insert — a graph the save path would refuse
        const wf = await createWorkflow(u, "broken", { nodes: "nope" });
        const done = untilFinished(u);
        await call(u, "test_run", { workflowId: wf.id });
        expect((await done).at(-1)).toEqual([
            "run-finished",
            { runId: null, trigger: "manual", status: "error", error: "workflow graph is malformed" },
        ]);
    });

    it("stop_run with nothing running is a no-op", async () => {
        const u = await testUser();
        expect(await call(u, "stop_run")).toBeUndefined();
    });

    // a peer that answers after 300ms, so a run is mid-step when stopped
    async function slowRun(): Promise<{ u: string; wf: { id: string }; server: Server }> {
        const server = createServer((_req, res) => void setTimeout(() => res.end("ok"), 300));
        await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
        const port = (server.address() as AddressInfo).port;
        env.selfHosted = true; // loopback
        const u = await testUser();
        const wf = (await call(u, "create_workflow", {
            name: "slow",
            graph: {
                nodes: [
                    { id: "s", type: "schedule", x: 0, y: 0, config: {} },
                    {
                        id: "h",
                        type: "integration:http-request",
                        x: 0,
                        y: 0,
                        config: { method: "GET", url: `http://127.0.0.1:${port}/` },
                    },
                    { id: "p", type: "print", x: 0, y: 0, config: { message: "reached" } },
                ],
                edges: [
                    { id: "e1", from: { nodeId: "s", portId: "out" }, to: { nodeId: "h", portId: "in" }, kind: "flow" },
                    { id: "e2", from: { nodeId: "h", portId: "out" }, to: { nodeId: "p", portId: "in" }, kind: "flow" },
                ],
            },
        })) as { id: string };
        return { u, wf, server };
    }

    /** As on the desktop, a stop ends every test run the user has in flight
     *  (two tabs) and nobody else's. */
    it("stop_run stops the caller's runs", async () => {
        const { u, wf, server } = await slowRun();
        try {
            const done = untilFinished(u, 2);
            await call(u, "test_run", { workflowId: wf.id });
            await call(u, "test_run", { workflowId: wf.id });
            await call(await testUser(), "stop_run");
            await call(u, "stop_run");
            const seen = await done;
            const finished = seen.filter(([n]) => n === "run-finished").map(([, p]) => p);
            expect(finished).toEqual([
                expect.objectContaining({ trigger: "manual", status: "error" }),
                expect.objectContaining({ trigger: "manual", status: "error" }),
            ]);
            const texts = seen.filter(([n]) => n === "run-log").map(([, p]) => p.text);
            expect(texts).not.toContain("reached");
        } finally {
            env.selfHosted = false;
            server.close();
        }
    });

    /** …and a start ends none: the desktop's start only cleared the flag. */
    it("a second test run leaves the first one running", async () => {
        const { u, wf, server } = await slowRun();
        try {
            const done = untilFinished(u, 2);
            await call(u, "test_run", { workflowId: wf.id });
            await call(u, "test_run", { workflowId: wf.id });
            const seen = await done;
            const finished = seen.filter(([n]) => n === "run-finished").map(([, p]) => p.status);
            expect(finished).toEqual(["success", "success"]);
        } finally {
            env.selfHosted = false;
            server.close();
        }
    });
});

describe("discover_mcp_tools", () => {
    const servers: Server[] = [];
    afterEach(() => {
        for (const s of servers.splice(0)) s.close();
        env.selfHosted = false;
    });

    /** An MCP server that serves "Bearer good" and 401s everything else, and is
     *  its own authorization server. */
    async function peer(): Promise<string> {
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
                if (path === "/mcp") {
                    if (req.headers.authorization !== "Bearer good") return json({}, 401);
                    const msg = JSON.parse(body) as { id?: number; method: string };
                    if (msg.id === undefined) return void res.writeHead(202).end();
                    const result = msg.method === "tools/list" ? { tools: [{ name: "a" }, { name: "b" }] } : {};
                    return json({ jsonrpc: "2.0", id: msg.id, result });
                }
                json({}, 404);
            });
        });
        servers.push(server);
        await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        return origin;
    }

    const save = (u: string, origin: string, authToken: string) =>
        call(u, "save_mcp_server", {
            id: null,
            name: "S",
            serverUrl: `${origin}/mcp`,
            authToken,
            clearToken: false,
            tools: "[]",
        }) as Promise<string>;

    it("counts, hands off to OAuth, or reports a rejected manual token", async () => {
        env.selfHosted = true; // the peer is loopback
        const origin = await peer();
        const u = await testUser();

        expect(await call(u, "discover_mcp_tools", { id: await save(u, origin, "good") })).toBe(2);

        const r = (await call(u, "discover_mcp_tools", { id: await save(u, origin, "") })) as { authorizeUrl: string };
        expect(r.authorizeUrl.startsWith(`${origin}/authorize?`)).toBe(true);

        await expect(call(u, "discover_mcp_tools", { id: await save(u, origin, "bad") })).rejects.toThrow(
            "MCP server requires authorization",
        );

        await expect(call(await testUser(), "discover_mcp_tools", { id: UNKNOWN })).rejects.toThrow("Not found");
    });
});
