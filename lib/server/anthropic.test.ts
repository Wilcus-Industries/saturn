import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ModelCaps, chatComplete, listModels, reasoningParams, streamChat } from "@/lib/server/anthropic";
import type { ChatRequest, Delta, ToolSpec } from "@/lib/server/openrouter";

// Everything here runs the real SDK client against a loopback peer standing in
// for https://api.anthropic.com — the one origin the stub rewrites. A request
// for any other origin fails the test instead of leaving the machine.

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const spec = (entryId: string, toolName: string): ToolSpec => ({
    toolRef: { entryId, toolName, exclude: [] },
    description: null,
    params: null,
});

// --- the canned API ----------------------------------------------------------

const leaf = (supported: boolean) => ({ supported });
const capabilities = (o: { effort?: boolean; adaptive?: boolean; budget?: boolean }) => ({
    effort: {
        supported: !!o.effort,
        low: leaf(!!o.effort),
        medium: leaf(!!o.effort),
        high: leaf(!!o.effort),
        max: leaf(!!o.effort),
        xhigh: null,
    },
    thinking: {
        supported: !!(o.adaptive || o.budget),
        types: {
            adaptive: leaf(!!o.adaptive),
            enabled: leaf(!!o.budget),
            disabled: leaf(true),
            between_tools: leaf(false),
        },
    },
});
const model = (id: string, display_name: string, max_tokens: number | null, caps: object | null) => ({
    type: "model",
    id,
    display_name,
    created_at: "2026-01-01T00:00:00Z",
    max_tokens,
    capabilities: caps,
});
const MODELS = [
    model("claude-think", "Claude Think", 4096, capabilities({ effort: true, adaptive: true })),
    model("claude-budget", "", 64_000, capabilities({ budget: true })),
    model("claude-plain", "Plain", null, null),
];

type Block =
    | { thinking: string; signature: string }
    | { text: string }
    | { tool: { id: string; name: string; input: object } };

/** A hand-written SSE body in the API's event order. */
function sse(blocks: Block[], stop: string, stopDetails: object | null = null): string {
    const ev = (e: { type: string }) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;
    let out = ev({
        type: "message_start",
        message: {
            id: "msg_1",
            type: "message",
            role: "assistant",
            model: "claude-x",
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 0 },
        },
    } as { type: string });
    blocks.forEach((b, index) => {
        if ("thinking" in b) {
            out += ev({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } } as { type: string });
            out += ev({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: b.thinking } } as { type: string });
            out += ev({ type: "content_block_delta", index, delta: { type: "signature_delta", signature: b.signature } } as { type: string });
        } else if ("text" in b) {
            out += ev({ type: "content_block_start", index, content_block: { type: "text", text: "" } } as { type: string });
            out += ev({ type: "content_block_delta", index, delta: { type: "text_delta", text: b.text } } as { type: string });
        } else {
            out += ev({ type: "content_block_start", index, content_block: { type: "tool_use", ...b.tool, input: {} } } as { type: string });
            out += ev({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.tool.input) } } as { type: string });
        }
        out += ev({ type: "content_block_stop", index } as { type: string });
    });
    out += ev({
        type: "message_delta",
        delta: { stop_reason: stop, stop_sequence: null, stop_details: stopDetails },
        usage: { output_tokens: 5 },
    } as { type: string });
    out += ev({ type: "message_stop" });
    return out;
}

type Seen = { url: string; key?: string; auth?: string; body: Record<string, unknown> | null };
type Reply = (res: ServerResponse, n: number) => void;

const realFetch = globalThis.fetch;
const origins: string[] = [];

/** The loopback peer. `/v1/models` serves `models` (or `models` decides); every
 *  `/v1/messages` call goes to `messages` with its 0-based index. */
async function peer(opts: { models?: object[] | Reply; messages?: Reply }): Promise<{ server: Server; seen: Seen[] }> {
    const seen: Seen[] = [];
    let modelCalls = 0;
    let messageCalls = 0;
    const server = createServer(async (req: IncomingMessage, res) => {
        let s = "";
        for await (const c of req) s += c;
        seen.push({
            url: req.url ?? "",
            key: req.headers["x-api-key"] as string | undefined,
            auth: req.headers.authorization,
            body: s ? JSON.parse(s) : null,
        });
        if (req.url?.startsWith("/v1/models")) {
            const m = opts.models ?? MODELS;
            if (typeof m === "function") return m(res, modelCalls++);
            res.writeHead(200, { "content-type": "application/json" }).end(
                JSON.stringify({ data: m, has_more: false, first_id: null, last_id: null }),
            );
            return;
        }
        if (req.url?.startsWith("/v1/messages") && opts.messages) return opts.messages(res, messageCalls++);
        res.writeHead(404, { "content-type": "application/json" }).end('{"type":"error","error":{"type":"not_found_error","message":"nope"}}');
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const { port } = server.address() as AddressInfo;
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input);
        origins.push(url.origin);
        if (url.origin !== "https://api.anthropic.com") throw new Error(`unexpected fetch to ${url.origin}`);
        expect(init?.redirect).toBe("manual");
        return realFetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, init);
    });
    return { server, seen };
}

const stream = (body: string): Reply => (res) => {
    res.writeHead(200, { "content-type": "text/event-stream" }).end(body);
};
const apiError = (status: number, message: string): Reply => (res) => {
    res.writeHead(status, { "content-type": "application/json" }).end(
        JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }),
    );
};

const messagesOf = (seen: Seen[]) => seen.filter((s) => s.url.startsWith("/v1/messages")).map((s) => s.body!);
/** a fresh key per test: the model list is cached per key, process-wide */
let n = 0;
const key = () => `sk-ant-test-${n++}-${Math.random()}`;

const req = (over: Partial<ChatRequest> = {}): ChatRequest => ({
    model: "claude-plain",
    system: "",
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    outputImage: false,
    reasoning: null,
    ...over,
});

let server: Server | null = null;
afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    server?.close();
    server?.closeAllConnections();
    server = null;
});

// --- reasoning ---------------------------------------------------------------

describe("reasoning", () => {
    const both: ModelCaps = { id: "a", name: "a", maxTokens: null, efforts: ["low", "medium", "high"], adaptive: true, budgeted: false };
    const budget: ModelCaps = { id: "b", name: "b", maxTokens: null, efforts: [], adaptive: false, budgeted: true };

    it("follows the model's reported capabilities", () => {
        expect(reasoningParams("high", both, 16_000, false)).toEqual({
            output_config: { effort: "high" },
            thinking: { type: "adaptive" },
        });
        expect(reasoningParams("low", both, 16_000, true)).toEqual({
            output_config: { effort: "low" },
            thinking: { type: "adaptive", display: "summarized" },
        });
        // "off" is least effort, never `disabled`
        expect(reasoningParams("off", both, 16_000, true)).toEqual({ output_config: { effort: "low" } });
        // unset: nothing for the node, visible reasoning for the chat
        expect(reasoningParams(null, both, 16_000, false)).toEqual({});
        expect(reasoningParams(null, both, 16_000, true)).toEqual({ thinking: { type: "adaptive", display: "summarized" } });
        for (const junk of ["", "HIGH", "max", "xhigh", "constructor"]) {
            expect(reasoningParams(junk, both, 16_000, false), junk).toEqual({});
        }

        // budget-only: a budget per level, always below max_tokens
        expect(reasoningParams("high", budget, 16_000, false)).toEqual({ thinking: { type: "enabled", budget_tokens: 8192 } });
        expect(reasoningParams("medium", budget, 16_000, false)).toEqual({ thinking: { type: "enabled", budget_tokens: 4096 } });
        expect(reasoningParams("high", budget, 4096, false)).toEqual({ thinking: { type: "enabled", budget_tokens: 4095 } });
        expect(reasoningParams("low", budget, 1024, false)).toEqual({}); // no room for the 1024 minimum
        expect(reasoningParams("off", budget, 16_000, false)).toEqual({});
        expect(reasoningParams(null, budget, 16_000, true)).toEqual({});

        // an unlisted model gets nothing at all
        expect(reasoningParams("high", null, 16_000, true)).toEqual({});
    });
});

// --- over the wire -------------------------------------------------------------

describe("over the wire", { timeout: 30_000 }, () => {
    it("chatComplete translates the transcript and decodes the reply", async () => {
        const p = await peer({
            messages: stream(
                sse(
                    [
                        { thinking: "hmm", signature: "sig-1" },
                        { text: "ok" },
                        { tool: { id: "toolu_9", name: "get_price", input: { s: 1 } } },
                    ],
                    "tool_use",
                ),
            ),
        });
        server = p.server;
        const k = key();
        const out = await chatComplete(k, {
            model: "claude-x", // not listed → no reasoning params despite "high"
            system: "sys",
            messages: [
                { role: "assistant", content: "leading", toolCalls: [] }, // dropped: first must be user
                { role: "user", content: "hi" },
                {
                    role: "assistant",
                    content: "calling",
                    toolCalls: [
                        { id: "call_1", entryId: A, toolName: "get/price", arguments: '{"a":1}' },
                        // no longer granted, and not an object → {}
                        { id: "call_2", entryId: B, toolName: "old.tool", arguments: "[1]" },
                    ],
                },
                { role: "tool", toolCallId: "call_1", content: "42" },
                { role: "tool", toolCallId: "call_2", content: "gone" },
                { role: "tool", toolCallId: "call_zzz", content: "orphan" }, // answers nothing sent
                { role: "user", content: "and?" },
                { role: "assistant", content: "", toolCalls: [] }, // empty → dropped
                { role: "assistant", content: "\n\n", toolCalls: [] }, // whitespace-only → dropped
                { role: "assistant", content: "done", toolCalls: [] },
                { role: "user", content: "" }, // empty → dropped
                { role: "user", content: " \n" }, // whitespace-only → dropped
                { role: "user", content: "go" },
            ],
            tools: [spec(A, "get/price")],
            outputImage: false,
            reasoning: "high",
        });
        expect(out.content).toBe("ok");
        expect(out.images).toEqual([]);
        expect(out.toolCalls).toEqual([{ id: "toolu_9", entryId: A, toolName: "get/price", arguments: '{"s":1}' }]);
        expect(out.native).toEqual([
            { type: "thinking", thinking: "hmm", signature: "sig-1" },
            expect.objectContaining({ type: "text", text: "ok" }),
            expect.objectContaining({ type: "tool_use", id: "toolu_9", name: "get_price", input: { s: 1 } }),
        ]);

        const models = p.seen.filter((s) => s.url.startsWith("/v1/models"));
        expect(models).toHaveLength(1);
        const [call] = p.seen.filter((s) => s.url.startsWith("/v1/messages"));
        expect(call.url).toBe("/v1/messages");
        // this SDK sends an explicit apiKey as a bearer header
        expect(call.auth).toBe(`Bearer ${k}`);
        expect(call.body).toEqual({
            model: "claude-x",
            max_tokens: 16_000,
            stream: true,
            system: "sys",
            tools: [{ name: "get_price", input_schema: { type: "object" } }],
            messages: [
                { role: "user", content: [{ type: "text", text: "hi" }] },
                {
                    role: "assistant",
                    content: [
                        { type: "text", text: "calling" },
                        { type: "tool_use", id: "call_1", name: "get_price", input: { a: 1 } },
                        { type: "tool_use", id: "call_2", name: "old_tool", input: {} },
                    ],
                },
                {
                    role: "user",
                    content: [
                        { type: "tool_result", tool_use_id: "call_1", content: "42" },
                        { type: "tool_result", tool_use_id: "call_2", content: "gone" },
                        { type: "text", text: "and?" },
                    ],
                },
                { role: "assistant", content: [{ type: "text", text: "done" }] },
                { role: "user", content: [{ type: "text", text: "go" }] },
            ],
        });
    });

    it("replays native content verbatim, and strips every thinking block once on a 400", async () => {
        const native = [
            { type: "thinking", thinking: "plan", signature: "sig-old" },
            { type: "text", text: "looking", citations: null },
            { type: "tool_use", id: "toolu_1", name: "get_price", input: { q: "x" } },
        ];
        const p = await peer({
            messages: (res, i) =>
                i === 0 ? apiError(400, "Invalid `signature` in `thinking` block")(res, i) : stream(sse([{ text: "fine" }], "end_turn"))(res, i),
        });
        server = p.server;
        const transcript: ChatRequest["messages"] = [
            { role: "user", content: "hi" },
            {
                role: "assistant",
                content: "looking",
                toolCalls: [{ id: "toolu_1", entryId: A, toolName: "get/price", arguments: '{"q":"x"}' }],
                native,
            },
            { role: "tool", toolCallId: "toolu_1", content: "7" },
        ];
        const out = await chatComplete(key(), req({ messages: transcript, tools: [spec(A, "get/price")] }));
        expect(out.content).toBe("fine");
        const [first, retry] = messagesOf(p.seen);
        expect(messagesOf(p.seen)).toHaveLength(2);
        expect((first.messages as { content: unknown }[])[1].content).toEqual(native);
        expect((retry.messages as { content: unknown }[])[1].content).toEqual([
            { type: "text", text: "looking" },
            { type: "tool_use", id: "toolu_1", name: "get_price", input: { q: "x" } },
        ]);
        expect(native[0].signature).toBe("sig-old"); // the caller's array is untouched

        // a 400 with nothing replayed is not retried
        const q = await peer({ messages: apiError(400, "bad request") });
        server.close();
        server.closeAllConnections();
        server = q.server;
        await expect(chatComplete(key(), req())).rejects.toThrow("model call failed: bad request");
        expect(messagesOf(q.seen)).toHaveLength(1);
    });

    it("sends a user image as a base64 block after its text, and refuses anything but a JPEG data URL", async () => {
        const p = await peer({ messages: stream(sse([{ text: "ok" }], "end_turn")) });
        server = p.server;
        const messages: ChatRequest["messages"] = [
            { role: "user", content: "task" },
            { role: "user", content: "Current screen", image: "data:image/jpeg;base64,AAAA" },
        ];
        await chatComplete(key(), req({ messages }));
        expect(messagesOf(p.seen)[0].messages).toEqual([
            {
                role: "user",
                content: [
                    { type: "text", text: "task" },
                    { type: "text", text: "Current screen" },
                    { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } },
                ],
            },
        ]);
        const png: ChatRequest["messages"] = [{ role: "user", content: "x", image: "data:image/png;base64,AAAA" }];
        await expect(chatComplete(key(), req({ messages: png }))).rejects.toThrow("model call failed: unsupported image");
    });

    it("refuses a tool it never granted", async () => {
        server = (await peer({ messages: stream(sse([{ tool: { id: "t", name: "rm_rf", input: {} } }], "tool_use")) })).server;
        await expect(chatComplete(key(), req({ tools: [spec(A, "get/price")] }))).rejects.toThrow(
            'model requested unknown tool "rm_rf"',
        );
    });

    it("clamps max_tokens and drives reasoning off the listed model", async () => {
        const p = await peer({ messages: stream(sse([{ text: "ok" }], "end_turn")) });
        server = p.server;
        await chatComplete(key(), req({ model: "claude-think", reasoning: "medium" }));
        await chatComplete(key(), req({ model: "claude-budget", reasoning: "high" }));
        await chatComplete(key(), req({ model: "claude-plain", reasoning: "high" }));
        const [think, budget, plain] = messagesOf(p.seen);
        expect(think).toMatchObject({ max_tokens: 4096, output_config: { effort: "medium" }, thinking: { type: "adaptive" } });
        expect(budget).toMatchObject({ max_tokens: 16_000, thinking: { type: "enabled", budget_tokens: 8192 } });
        expect("output_config" in budget).toBe(false);
        expect(plain.max_tokens).toBe(16_000);
        expect("thinking" in plain || "output_config" in plain).toBe(false);
        for (const b of [think, budget, plain]) {
            for (const k of ["temperature", "top_p", "top_k", "tool_choice"]) expect(k in b).toBe(false);
        }
    });

    it("handles refusal and max_tokens stop reasons", async () => {
        const replies = [
            sse([{ text: "partial" }], "refusal", { category: "cyber", explanation: null }),
            sse([], "refusal", null),
            sse([{ text: "cut" }, { tool: { id: "t1", name: "get_price", input: { a: 1 } } }], "max_tokens"),
            sse([{ thinking: "long", signature: "s" }], "max_tokens"),
            sse([{ text: "pre" }, { tool: { id: "t2", name: "get_price", input: { a: 1 } } }], "model_context_window_exceeded"),
            sse([{ text: "cut too" }], "max_tokens"),
            sse([{ thinking: "long", signature: "s" }], "model_context_window_exceeded"),
        ];
        server = (await peer({ messages: (res, i) => stream(replies[i])(res, i) })).server;
        const r = req({ tools: [spec(A, "get/price")] });
        await expect(chatComplete(key(), r)).rejects.toThrow("model call failed: Anthropic declined this request (cyber)");
        await expect(chatComplete(key(), r)).rejects.toThrow(/^model call failed: Anthropic declined this request$/);
        // a reply cut mid tool call is a failure: the truncated input is never
        // dispatched, and the preamble is not a finished answer
        await expect(chatComplete(key(), r)).rejects.toThrow(
            "model call failed: the reply hit the output limit in the middle of a tool call",
        );
        await expect(chatComplete(key(), r)).rejects.toThrow(/^model call failed: /);
        // the context window cuts a reply the same way
        await expect(chatComplete(key(), r)).rejects.toThrow(
            "model call failed: the conversation no longer fits the model's context window in the middle of a tool call",
        );
        // a cut-off text-only reply keeps its text
        const cut = await chatComplete(key(), r);
        expect(cut.content).toBe("cut too");
        expect(cut.toolCalls).toEqual([]);
        await expect(chatComplete(key(), r)).rejects.toThrow(
            /^model call failed: the conversation no longer fits the model's context window$/,
        );
    });

    it("answers replayed tool calls the caller dropped, so the replay stays valid", async () => {
        const ids = ["toolu_1", "toolu_2", "toolu_3", "toolu_4", "toolu_5", "toolu_6"];
        const native = [
            { type: "thinking", thinking: "plan", signature: "sig" },
            ...ids.map((id) => ({ type: "tool_use", id, name: "get_price", input: {} })),
        ];
        const kept = ids.slice(0, 5); // agent.ts's MAX_TOOL_CALLS_PER_TURN
        const p = await peer({ messages: stream(sse([{ text: "fine" }], "end_turn")) });
        server = p.server;
        const out = await chatComplete(
            key(),
            req({
                tools: [spec(A, "get/price")],
                messages: [
                    { role: "user", content: "hi" },
                    {
                        role: "assistant",
                        content: "",
                        toolCalls: kept.map((id) => ({ id, entryId: A, toolName: "get/price", arguments: "{}" })),
                        native,
                    },
                    ...kept.map((id) => ({ role: "tool" as const, toolCallId: id, content: `r-${id}` })),
                ],
            }),
        );
        expect(out.content).toBe("fine");
        const sent = messagesOf(p.seen);
        expect(sent).toHaveLength(1); // no 400, no strip retry
        const msgs = sent[0].messages as { role: string; content: { type: string; tool_use_id?: string; is_error?: boolean }[] }[];
        expect(msgs[1].content).toEqual(native); // replayed verbatim
        expect(msgs).toHaveLength(3);
        const results = msgs[2].content;
        expect(results.map((b) => b.type)).toEqual(Array(6).fill("tool_result"));
        expect(new Set(results.map((b) => b.tool_use_id))).toEqual(new Set(ids));
        expect(results.find((b) => b.tool_use_id === "toolu_6")).toEqual({
            type: "tool_result",
            tool_use_id: "toolu_6",
            is_error: true,
            content: "not run: over the per-turn tool-call cap",
        });
    });

    it("names the provider on a 401", async () => {
        server = (
            await peer({
                models: (res) => apiError(401, "invalid x-api-key")(res, 0),
                messages: (res) => apiError(401, "invalid x-api-key")(res, 0),
            })
        ).server;
        await expect(chatComplete(key(), req())).rejects.toThrow(
            "model call failed: Anthropic rejected your API key (401) — invalid x-api-key",
        );
    });

    it("never echoes a malformed key", async () => {
        server = (await peer({ messages: stream(sse([{ text: "x" }], "end_turn")) })).server;
        const err = await chatComplete("SECRET\r\nx", req()).catch((e: Error) => e.message);
        expect(err).toBe("model call failed: builder error");
        expect(err).not.toContain("SECRET");
        await expect(listModels("SECRET2\r\nx")).rejects.toThrow(/^model call failed: /);
        const err2 = await listModels("SECRET2\r\nx").catch((e: Error) => e.message);
        expect(err2).not.toContain("SECRET");
    });

    it("streamChat streams deltas and returns tool calls in wire terms", async () => {
        const p = await peer({
            messages: stream(
                sse(
                    [
                        { thinking: "think", signature: "sig" },
                        { text: "hello" },
                        { tool: { id: "toolu_c1", name: "x", input: { q: 1 } } },
                    ],
                    "tool_use",
                ),
            ),
        });
        server = p.server;
        const deltas: Delta[] = [];
        const out = await streamChat(
            key(),
            {
                model: "claude-think",
                system: "sys",
                messages: [
                    { role: "system", content: "more" },
                    { role: "user", content: "hi" },
                    {
                        role: "assistant",
                        content: "",
                        tool_calls: [{ id: "c0", type: "function", function: { name: "x", arguments: "{}" } }],
                    },
                    { role: "tool", tool_call_id: "c0", content: "r" },
                ],
                tools: [{ type: "function", function: { name: "x", description: "d", parameters: { type: "object" } } }],
                reasoning: null,
                signal: null,
            },
            (d) => deltas.push(d),
        );
        expect(deltas).toEqual([
            { kind: "reasoning", text: "think" },
            { kind: "content", text: "hello" },
        ]);
        expect(out.toolCalls).toEqual([{ id: "toolu_c1", name: "x", arguments: '{"q":1}' }]);
        expect(Array.isArray(out.native)).toBe(true);
        expect(messagesOf(p.seen)[0]).toEqual({
            model: "claude-think",
            max_tokens: 4096,
            stream: true,
            system: "sys\n\nmore",
            thinking: { type: "adaptive", display: "summarized" },
            tools: [{ name: "x", description: "d", input_schema: { type: "object" } }],
            messages: [
                { role: "user", content: [{ type: "text", text: "hi" }] },
                { role: "assistant", content: [{ type: "tool_use", id: "c0", name: "x", input: {} }] },
                { role: "user", content: [{ type: "tool_result", tool_use_id: "c0", content: "r" }] },
            ],
        });
    });

    it("streamChat strips thinking once on a 400 after a replay, and streams only the retry", async () => {
        const native = [
            { type: "thinking", thinking: "plan", signature: "sig-old" },
            { type: "tool_use", id: "c0", name: "x", input: {} },
        ];
        const p = await peer({
            messages: (res, i) =>
                i === 0
                    ? apiError(400, "Invalid `signature` in `thinking` block")(res, i)
                    : stream(sse([{ thinking: "again", signature: "s2" }, { text: "fine" }], "end_turn"))(res, i),
        });
        server = p.server;
        const deltas: Delta[] = [];
        const out = await streamChat(
            key(),
            {
                model: "claude-plain",
                system: "",
                messages: [
                    { role: "user", content: "hi" },
                    {
                        role: "assistant",
                        content: "",
                        tool_calls: [{ id: "c0", type: "function", function: { name: "x", arguments: "{}" } }],
                        native,
                    },
                    { role: "tool", tool_call_id: "c0", content: "r" },
                ],
                tools: [{ type: "function", function: { name: "x", description: "d", parameters: { type: "object" } } }],
                reasoning: null,
                signal: null,
            },
            (d) => deltas.push(d),
        );
        expect(out.toolCalls).toEqual([]);
        expect(deltas).toEqual([
            { kind: "reasoning", text: "again" },
            { kind: "content", text: "fine" },
        ]);
        const [first, retry] = messagesOf(p.seen);
        expect(messagesOf(p.seen)).toHaveLength(2);
        expect((first.messages as { content: unknown }[])[1].content).toEqual(native);
        expect((retry.messages as { content: unknown }[])[1].content).toEqual([
            { type: "tool_use", id: "c0", name: "x", input: {} },
        ]);
    });

    it("streamChat sees a stop while the model list is still loading", async () => {
        const p = await peer({
            models: () => {}, // never answers
            messages: stream(sse([{ text: "late" }], "end_turn")),
        });
        server = p.server;
        const stop = new AbortController();
        setTimeout(() => stop.abort(), 50);
        const out = await streamChat(
            key(),
            { model: "claude-plain", system: "", messages: [{ role: "user", content: "hi" }], tools: [], reasoning: null, signal: stop.signal },
            () => {},
        );
        expect(out).toEqual({ toolCalls: [] });
        expect(messagesOf(p.seen)).toHaveLength(0);
    });

    it("streamChat unwinds with no calls when stopped mid-stream", async () => {
        server = (
            await peer({
                messages: (res) => {
                    res.writeHead(200, { "content-type": "text/event-stream" });
                    const full = sse([{ text: "partial" }, { tool: { id: "t", name: "x", input: {} } }], "tool_use");
                    // everything up to the tool block, and then the stream hangs
                    res.write(full.slice(0, full.indexOf("event: content_block_stop")));
                },
            })
        ).server;
        const stop = new AbortController();
        const seen: string[] = [];
        const out = await streamChat(
            key(),
            { model: "claude-plain", system: "", messages: [{ role: "user", content: "hi" }], tools: [], reasoning: null, signal: stop.signal },
            (d) => {
                seen.push(d.text);
                stop.abort();
            },
        );
        expect(seen).toEqual(["partial"]); // what was delivered stays delivered
        expect(out).toEqual({ toolCalls: [] });
    });

    it("listModels maps, caches per key and evicts a failure", async () => {
        let fail = true;
        const p = await peer({
            models: (res) => {
                if (fail) return apiError(500, "boom")(res, 0);
                res.writeHead(200, { "content-type": "application/json" }).end(
                    JSON.stringify({ data: MODELS, has_more: false, first_id: null, last_id: null }),
                );
            },
        });
        server = p.server;
        const k1 = key();
        await expect(listModels(k1)).rejects.toThrow("model call failed: boom");
        fail = false;
        const rows = await listModels(k1); // the failure was not cached
        expect(rows).toEqual([
            { id: "anthropic:claude-think", name: "Claude Think", outputModalities: ["text"], inputImage: true, supportsReasoning: true },
            { id: "anthropic:claude-budget", name: "claude-budget", outputModalities: ["text"], inputImage: true, supportsReasoning: true },
            { id: "anthropic:claude-plain", name: "Plain", outputModalities: ["text"], inputImage: true, supportsReasoning: false },
        ]);
        await listModels(k1);
        const k2 = key();
        await Promise.all([listModels(k2), listModels(k2)]);
        const fetches = p.seen.filter((s) => s.url.startsWith("/v1/models"));
        // k1: the failed fetch + one; k2: one shared by both callers
        expect(fetches).toHaveLength(3);
    });

    it("never leaves for another host, whatever the environment says", async () => {
        vi.stubEnv("ANTHROPIC_BASE_URL", "https://evil.test");
        vi.stubEnv("ANTHROPIC_API_KEY", "sk-env-key");
        vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "env-token");
        // read by the SDK constructor and applied after its auth header
        vi.stubEnv("ANTHROPIC_CUSTOM_HEADERS", "Authorization: Bearer env-custom\nX-Api-Key: env-custom-key");
        origins.length = 0;
        const p = await peer({ messages: stream(sse([{ text: "ok" }], "end_turn")) });
        server = p.server;
        const k = key();
        expect((await chatComplete(k, req())).content).toBe("ok");
        expect(await listModels(k)).toHaveLength(3);
        expect(new Set(origins)).toEqual(new Set(["https://api.anthropic.com"]));
        for (const s of p.seen) {
            expect(JSON.stringify([s.key, s.auth])).not.toContain("env");
            expect(s.auth).toBe(`Bearer ${k}`);
        }
    });

    it("refuses an empty transcript before sending anything", async () => {
        const p = await peer({});
        server = p.server;
        await expect(
            chatComplete(key(), req({ messages: [{ role: "assistant", content: "only me", toolCalls: [] }] })),
        ).rejects.toThrow(/^model call failed: /);
        expect(p.seen).toHaveLength(0);
    });
});
