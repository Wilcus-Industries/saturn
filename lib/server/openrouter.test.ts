import { createServer, type IncomingMessage, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { McpToolParam } from "@/lib/workflow";
import {
    type Delta,
    type StreamToolCall,
    type ToolSpec,
    SseDecoder,
    buildToolDefs,
    chatComplete,
    modelError,
    parseCompletion,
    parseModels,
    streamChat,
    toParameters,
    toReasoningParam,
    wireSafe,
} from "@/lib/server/openrouter";

const spec = (entryId: string, toolName: string, params: McpToolParam[] | null = null): ToolSpec => ({
    toolRef: { entryId, toolName, exclude: [] },
    description: null,
    params,
});

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

describe("the model catalogue", () => {
    // The list is parsed from an endpoint nobody in this project owns, so every
    // field is optional in practice. The order of filter/cap/map is the
    // load-bearing part: capping before the filter would hand the picker fewer
    // than 1 000 usable models whenever OpenRouter lists a junk row early.
    it("filters, then caps, then sorts", () => {
        const rows: unknown[] = [
            { id: "", name: "blank id" },
            { id: 7, name: "not a string" },
            { id: "x".repeat(129) },
            {
                id: "zeta/one",
                name: "Zeta",
                architecture: { output_modalities: ["text", "video"], input_modalities: ["text", "image"] },
                supported_parameters: ["reasoning", "tools"],
            },
            // no name → falls back to the id; no architecture → no modalities
            { id: "alpha/two" },
        ];
        const models = parseModels({ data: rows });
        expect(models).toEqual([
            { id: "alpha/two", name: "alpha/two", outputModalities: [], supportsReasoning: false, inputImage: false },
            // "video" is not a modality the designer can render
            { id: "zeta/one", name: "Zeta", outputModalities: ["text"], supportsReasoning: true, inputImage: true },
        ]);

        // the cap counts usable rows, not raw ones: 3 junk rows above + 1005 good
        for (let i = 0; i < 1005; i++) rows.push({ id: `m/${String(i).padStart(4, "0")}` });
        expect(parseModels({ data: rows })).toHaveLength(1000);

        // a body with no `data` array is empty, never a throw
        expect(parseModels({})).toEqual([]);
        expect(parseModels({ data: "nope" })).toEqual([]);
    });

    it("sorts case-insensitively", () => {
        const names = parseModels({ data: [{ id: "a", name: "beta" }, { id: "b", name: "Claude" }, { id: "c", name: "alpha" }] }).map(
            (m) => m.name,
        );
        expect(names).toEqual(["alpha", "beta", "Claude"]);
    });
});

describe("tool definitions", () => {
    it("render the stored schema", () => {
        // no schema at all and an empty list are the same thing: any object.
        // `{type:"object", properties:{}}` would mean "no arguments accepted",
        // which silently breaks every manually-added MCP tool.
        expect(toParameters(null)).toEqual({ type: "object" });
        expect(toParameters([])).toEqual({ type: "object" });
        expect(
            toParameters([
                { name: "symbol", type: "string", required: true, description: "ticker" },
                { name: "limit", type: "number", required: false },
            ]),
        ).toEqual({
            type: "object",
            properties: { symbol: { type: "string", description: "ticker" }, limit: { type: "number" } },
            required: ["symbol"],
        });
        // every param optional still emits `required`, as an empty array
        expect(toParameters([{ name: "x", type: "boolean", required: false }])).toMatchObject({ required: [] });
    });

    it("sanitize, dedupe and cap wire names", () => {
        const defs = buildToolDefs([
            spec(A, "get/price"),
            spec(B, "get/price"), // collision → entry-id prefix
            // A repeat of the FIRST spec is not skipped: the prefixed fallback is
            // still free, so the same tool is defined twice under two names and
            // wireNameOf points at the second. Only a third repeat reaches the
            // skip. Callers dedupe by "<entry>:<tool>" before building.
            spec(A, "get/price"),
            spec(A, "get/price"), // now both names are taken → skipped
            spec(A, ""), // nothing survives sanitizing → "tool"
            spec(A, "z".repeat(80)),
        ]);
        expect(defs.defs.map((d) => d.function.name)).toEqual([
            "get_price",
            "bbbbbbbb_get_price",
            "aaaaaaaa_get_price",
            "tool",
            "z".repeat(64),
        ]);
        expect(defs.byWireName.get("get_price")?.entryId).toBe(A);
        expect(defs.byWireName.get("bbbbbbbb_get_price")?.entryId).toBe(B);
        expect(defs.wireNameOf.get(`${B}:get/price`)).toBe("bbbbbbbb_get_price");
        expect(defs.wireNameOf.get(`${A}:get/price`)).toBe("aaaaaaaa_get_price");
        // a non-BMP char is two UTF-16 units, so two underscores
        expect(wireSafe("a🙂b")).toBe("a__b");

        const json = JSON.parse(JSON.stringify(defs.defs[0]));
        expect(json.type).toBe("function");
        expect(json.function.parameters).toEqual({ type: "object" });
        expect("description" in json.function).toBe(false); // omitted, not null
    });
});

describe("request and response", () => {
    it("allowlists reasoning modes", () => {
        expect(toReasoningParam("off")).toEqual({ enabled: false });
        expect(toReasoningParam("high")).toEqual({ effort: "high" });
        // the guard: a graph-supplied string that isn't a known mode sends nothing
        for (const junk of ["", "HIGH", "maximum", '{"exclude":true}', "constructor"]) {
            expect(toReasoningParam(junk), junk).toBeNull();
        }
        expect(toReasoningParam(null)).toBeNull();
    });

    it("names a rejected key as such", () => {
        const body = { error: { message: "No auth credentials found" } };
        const err = modelError(body, 401, "OpenRouter");
        expect(err).toContain("OpenRouter rejected your API key (401)");
        expect(err).toContain("No auth credentials found");
        expect(modelError(null, 401, "OpenRouter")).toContain("check it in settings");
        // every other status keeps the provider's own wording
        expect(modelError(body, 429, "OpenRouter")).toBe("model call failed: No auth credentials found");
        expect(modelError(null, 502, "OpenRouter")).toBe("model call failed: HTTP 502");
        expect(modelError([], 500, "OpenRouter")).toBe("model call failed: HTTP 500");
    });

    it("decodes completions back to registry terms", () => {
        const defs = buildToolDefs([spec(A, "get/price")]);
        const out = parseCompletion(
            {
                choices: [
                    {
                        message: {
                            content: "here you go",
                            tool_calls: [
                                { id: "call_1", function: { name: "get_price", arguments: '{"s":1}' } },
                                // no id and no arguments — both get defaults
                                { function: { name: "get_price" } },
                            ],
                            images: [
                                { image_url: { url: "data:image/png;base64,QQ==" } },
                                { image_url: { url: "https://evil.test/x.png" } }, // not a data URL
                                { nope: 1 },
                            ],
                        },
                    },
                ],
            },
            defs.byWireName,
        );
        expect(out.content).toBe("here you go");
        expect(out.images).toEqual(["data:image/png;base64,QQ=="]);
        expect(out.toolCalls[0]).toEqual({ id: "call_1", entryId: A, toolName: "get/price", arguments: '{"s":1}' });
        expect(out.toolCalls[1].arguments).toBe("{}");
        expect(out.toolCalls[1].id).toHaveLength(36); // generated

        // a tool the graph never granted must not be dispatchable
        const rogue = { choices: [{ message: { tool_calls: [{ function: { name: "rm_rf" } }] } }] };
        expect(() => parseCompletion(rogue, defs.byWireName)).toThrow('model requested unknown tool "rm_rf"');
        for (const bad of [{}, { choices: [] }, [], null]) {
            expect(() => parseCompletion(bad, defs.byWireName)).toThrow("model call failed: malformed response");
        }
    });
});

describe("the SSE decoder", () => {
    function run(chunks: Uint8Array[]) {
        let reasoning = "";
        let content = "";
        const decoder = new SseDecoder();
        const sink = (d: Delta) => {
            if (d.kind === "reasoning") reasoning += d.text;
            else content += d.text;
        };
        for (const c of chunks) decoder.push(c, sink);
        return { reasoning, content, calls: decoder.finish() };
    }

    // Fed one fixed SSE body at EVERY possible split point — including
    // mid-`data:`, mid-JSON and inside a multi-byte character — and must give
    // identical output each time.
    it("survives hostile chunk boundaries", () => {
        const body = new TextEncoder().encode(
            [
                ": OPENROUTER PROCESSING\n\n",
                'data: {"choices":[{"delta":{"reasoning":"hmm…"}}]}\n\n',
                'data: {"choices":[{"delta":{"content":"héllo "}}]}\n\n',
                'data: {"choices":[{"delta":{"content":"🙂 wörld"}}]}\n\n',
                'data: {"choices":[{"delta":{"content":""}}]}\n\n',
                'data: {"choices":[{"delta":{"tool_calls":[',
                '{"index":0,"id":"call_a","function":{"name":"get_","arguments":"{\\"q\\":"}}]}}]}\n\n',
                'data: {"choices":[{"delta":{"tool_calls":[',
                '{"index":0,"function":{"name":"price","arguments":"1}"}}]}}]}\n\n',
                'data: {"choices":[{"delta":{"tool_calls":[',
                '{"index":1.0,"id":"call_b","function":{"name":"other","arguments":"{}"}}]}}]}\n\n',
                "data: {not json}\n\n",
                'data: {"usage":{"cost":0.01}}\n\n',
                "data: [DONE]\n\n",
            ].join(""),
        );
        const expected: StreamToolCall[] = [
            { id: "call_a", name: "get_price", arguments: '{"q":1}' },
            { id: "call_b", name: "other", arguments: "{}" },
        ];
        const want = { reasoning: "hmm…", content: "héllo 🙂 wörld", calls: expected };

        for (let split = 0; split <= body.length; split++) {
            expect(run([body.slice(0, split), body.slice(split)]), `split at ${split}`).toEqual(want);
        }
        // byte-at-a-time is the worst case a real socket can produce
        expect(run([...body].map((b) => Uint8Array.of(b)))).toEqual(want);
    });

    it("skips stray frames instead of failing", () => {
        // CRLF endings, a comment, an event: line, a malformed frame, a frame
        // with no delta, and [DONE] — then a real delta still lands
        const out = run(
            [
                ": ping\r\n",
                "event: message\r\n",
                "data: nonsense\r\n",
                'data: {"choices":[]}\r\n',
                'data: {"choices":[{"delta":null}]}\r\n',
                "data: [DONE]\r\n",
                "\r\n",
                'data: {"choices":[{"delta":{"content":"ok"}}]}\r\n',
                // never terminated by a newline — dropped
                'data: {"choices":[{"delta":{"content":"lost"}}]}',
            ].map((s) => new TextEncoder().encode(s)),
        );
        expect(out.content).toBe("ok");
        expect(out.calls).toEqual([]);
    });

    it("drops argument-only fragments that never carried a name", () => {
        const frame = 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{}"}}]}}]}\n';
        expect(run([new TextEncoder().encode(frame)]).calls).toEqual([]);
    });
});

// --- against a real socket ---------------------------------------------------
//
// OpenRouter's chat URL is a const, so these run the whole client — body
// dialect, bearer, fetch, stream — by pointing that one origin at a loopback
// peer. Nothing here reaches the network: a request for any other origin fails
// the test instead of leaving the machine.

const realFetch = globalThis.fetch;
const MODEL = "anthropic/claude-opus-4";

async function peer(handler: RequestListener): Promise<Server> {
    const server = createServer(handler);
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const { port } = server.address() as AddressInfo;
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.origin !== "https://openrouter.ai") throw new Error(`unexpected fetch to ${url.origin}`);
        return realFetch(`http://127.0.0.1:${port}${url.pathname}`, init);
    });
    return server;
}

const readBody = async (req: IncomingMessage) => {
    let s = "";
    for await (const c of req) s += c;
    return JSON.parse(s);
};

describe("over the wire", { timeout: 30_000 }, () => {
    let server: Server | null = null;
    afterEach(() => {
        vi.unstubAllGlobals();
        server?.close();
        server?.closeAllConnections();
        server = null;
    });

    it("chatComplete sends the slug as stored, with OpenRouter's own body keys, and decodes the reply", async () => {
        let seen: { auth?: string; url?: string; body?: Record<string, unknown> } = {};
        server = await peer(async (req, res) => {
            seen = { auth: req.headers.authorization, url: req.url, body: await readBody(req) };
            res.writeHead(200, { "content-type": "application/json" }).end(
                JSON.stringify({
                    choices: [
                        { message: { content: "ok", tool_calls: [{ id: "call_9", function: { name: "get_price" } }] } },
                    ],
                }),
            );
        });
        const out = await chatComplete("sk-or-test", {
            model: MODEL,
            system: "sys",
            messages: [
                { role: "user", content: "hi" },
                {
                    role: "assistant",
                    content: "calling",
                    toolCalls: [
                        { id: "call_1", entryId: A, toolName: "get/price", arguments: "{}" },
                        // granted no longer — still round-trips through the sanitizer
                        { id: "call_2", entryId: B, toolName: "old.tool", arguments: "{}" },
                    ],
                },
                { role: "tool", toolCallId: "call_1", content: "42" },
                { role: "tool", toolCallId: "call_2", content: "gone" },
                { role: "assistant", content: "done", toolCalls: [] },
            ],
            tools: [spec(A, "get/price")],
            outputImage: true,
            reasoning: "high",
        });
        expect(out).toEqual({
            content: "ok",
            images: [],
            toolCalls: [{ id: "call_9", entryId: A, toolName: "get/price", arguments: "{}" }],
        });
        expect(seen.url).toBe("/api/v1/chat/completions");
        expect(seen.auth).toBe("Bearer sk-or-test");
        expect(seen.body).toEqual({
            model: MODEL, // exactly as the graph stored it
            max_tokens: 8192,
            modalities: ["image", "text"],
            reasoning: toReasoningParam("high"),
            tools: [{ type: "function", function: { name: "get_price", parameters: { type: "object" } } }],
            messages: [
                { role: "system", content: "sys" },
                { role: "user", content: "hi" },
                {
                    role: "assistant",
                    content: "calling",
                    tool_calls: [
                        { id: "call_1", type: "function", function: { name: "get_price", arguments: "{}" } },
                        { id: "call_2", type: "function", function: { name: "old_tool", arguments: "{}" } },
                    ],
                },
                { role: "tool", tool_call_id: "call_1", content: "42" },
                { role: "tool", tool_call_id: "call_2", content: "gone" },
                // no tool calls → the key is absent, not an empty array
                { role: "assistant", content: "done" },
            ],
        });
    });

    it("chatComplete sends a user image as text + image_url parts, and only there", async () => {
        let body: { messages?: unknown[] } = {};
        server = await peer(async (req, res) => {
            body = await readBody(req);
            res.writeHead(200, { "content-type": "application/json" }).end('{"choices":[{"message":{"content":"ok"}}]}');
        });
        const url = "data:image/jpeg;base64,AAAA";
        await chatComplete("k", {
            model: MODEL,
            system: "s",
            messages: [
                { role: "user", content: "task" },
                { role: "user", content: "Current screen", image: url },
            ],
            tools: [],
            outputImage: false,
            reasoning: null,
        });
        expect(body.messages).toEqual([
            { role: "system", content: "s" },
            { role: "user", content: "task" },
            {
                role: "user",
                content: [
                    { type: "text", text: "Current screen" },
                    { type: "image_url", image_url: { url } },
                ],
            },
        ]);
    });

    it("chatComplete names the provider on a 401", async () => {
        server = await peer((_req, res) => {
            res.writeHead(401, { "content-type": "application/json" }).end('{"error":{"message":"bad key"}}');
        });
        await expect(
            chatComplete("x", { model: MODEL, system: "", messages: [], tools: [], outputImage: false, reasoning: null }),
        ).rejects.toThrow("model call failed: OpenRouter rejected your API key (401) — bad key");
    });

    // a key with a CR/LF in it makes fetch throw before sending, and that
    // TypeError quotes the header value; the error reaches run logs and the client
    it("never echoes a malformed key", async () => {
        server = await peer((_req, res) => void res.end());
        const err = await chatComplete("SECRET\r\nx", {
            model: MODEL, system: "", messages: [], tools: [], outputImage: false, reasoning: null,
        }).catch((e: Error) => e.message);
        expect(err).toMatch(/^model call failed: /);
        expect(err).not.toContain("SECRET");
    });

    it("streamChat streams deltas and returns the accumulated calls", async () => {
        let body: Record<string, unknown> = {};
        server = await peer(async (req, res) => {
            body = await readBody(req);
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write('data: {"choices":[{"delta":{"reasoning":"think"}}]}\n\n');
            res.write('data: {"choices":[{"delta":{"content":"he');
            res.write('llo"}}]}\n\ndata: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"x","arguments":"{}"}}]}}]}\n\n');
            res.end("data: [DONE]\n\n");
        });
        const deltas: Delta[] = [];
        const calls = await streamChat(
            "sk-or-test",
            {
                model: MODEL,
                system: "sys",
                messages: [{ role: "assistant", content: "prev", tool_calls: [] }],
                tools: [],
                reasoning: "low",
                signal: null,
            },
            (d) => deltas.push(d),
        );
        expect(deltas).toEqual([
            { kind: "reasoning", text: "think" },
            { kind: "content", text: "hello" },
        ]);
        expect(calls).toEqual([{ id: "c1", name: "x", arguments: "{}" }]);
        expect(body).toEqual({
            model: MODEL,
            max_tokens: 8192,
            stream: true,
            reasoning: toReasoningParam("low"),
            messages: [
                { role: "system", content: "sys" },
                { role: "assistant", content: "prev" },
            ],
        });
    });

    it("streamChat unwinds with no calls when stopped mid-stream", async () => {
        server = await peer((_req, res) => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
            res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"x"}}]}}]}\n\n');
            // ...and never ends
        });
        const stop = new AbortController();
        const seen: string[] = [];
        const calls = await streamChat(
            "sk-or-test",
            { model: MODEL, system: "", messages: [], tools: [], reasoning: null, signal: stop.signal },
            (d) => {
                seen.push(d.text);
                stop.abort();
            },
        );
        expect(seen).toEqual(["partial"]); // what was delivered stays delivered
        expect(calls).toEqual([]);
    });
});
