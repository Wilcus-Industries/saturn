// The chat-completions client behind both the agent node (`chatComplete`) and
// the Saturn Agent chat (`streamChat`). OpenAI-compatible wire format, sent to
// the OpenRouter row in `providers.ts`; `listModels` below is its catalogue.
//
// The wire-format function names never leave this module: a tool call comes
// back decoded to `{entryId, toolName}` before any caller sees it. That decode
// is also the only thing that stops a model from naming a tool it was never
// granted — `byWireName` is the allowlist.
//
// BYOK only. The hosted product once asked OpenRouter for per-call cost
// (`usage: {include: true}`) and wrote it to a credits ledger; the ledger, the
// plan tiers and the platform key are all gone, so the key arrives as a
// parameter (the caller reads it via secrets.ts) and nothing is metered.
//
// By default every fetch here goes to OpenRouter's fixed origin, which is why
// those skip assertPublicUrl. The one exception is a `Target` with `custom`
// set: a provider the user added, whose URL is account input (`models.ts` is
// the only caller that passes one). Such a call runs `guardBase` right before
// its fetch, follows no redirect (a 30x is a failed call, so the key and the
// conversation never travel to a second host), reads the response capped, and
// leaves out the request keys only OpenRouter understands.

import type { McpToolParam } from "@/lib/workflow";
import type { ToolRef } from "@/lib/server/agent";
import { netError, readCapped } from "@/lib/server/http"; // never echoes the `Bearer` key
import { guardBase, OPENROUTER } from "@/lib/server/providers";

/** Where a chat call goes. OpenRouter's row is the default everywhere. */
export type Target = { chatUrl: string; name: string; timeoutMs: number; custom?: boolean };

/** Read caps for a custom provider's responses: its host is account-chosen and
 *  one process serves every user. Generous next to any real reply (an 8k-token
 *  completion is well under 100 KiB). */
const MAX_CUSTOM_BODY = 4_194_304;
const MAX_CUSTOM_STREAM = 16_777_216;
/** A provider's error text is echoed into the run log. */
const MAX_ERROR_MESSAGE = 500;

/** Output cap per reply. Bounds what one turn can spend on the user's own key,
 *  and keeps a runaway generation from blowing the transcript budget the agent
 *  loop re-sends every turn (MAX_AGENT_MESSAGES). */
const MAX_COMPLETION_TOKENS = 8192;
/** OpenAI's function-name limit; the API rejects a longer one outright, so the
 *  sanitizer truncates rather than letting a long MCP tool name 400 the call. */
const MAX_WIRE_NAME = 64;

/** Reasoning modes an agent node may ask for. This allowlist is the guard: the
 *  mode is a graph-supplied string, and passing it straight into the request
 *  body would let a graph inject arbitrary keys into OpenRouter's `reasoning`
 *  object. Unknown or blank means "model default", i.e. send nothing. */
const REASONING_MODES = ["off", "low", "medium", "high"];

// --- types -----------------------------------------------------------------

/** A granted tool as the caller resolved it against the registry. `params` is
 *  null for a manually-added tool with no discovered schema — which means
 *  "accepts any object", not "accepts nothing". */
export type ToolSpec = {
    toolRef: ToolRef;
    description: string | null;
    params: McpToolParam[] | null;
};

/** A model-requested tool call decoded back to registry terms. `id` is the wire
 *  call id: the `tool` role message answering this call must carry it back, and
 *  OpenRouter 400s the next turn if any id goes unanswered. `arguments` is the
 *  raw JSON-object string, as the model wrote it. */
export type ToolCall = { id: string; entryId: string; toolName: string; arguments: string };

/** The agent-loop transcript. Distinct from the wire form: it holds
 *  registry-side tool refs, and `chatComplete` re-encodes them to wire names on
 *  every call. `image` (a `data:image/jpeg;base64,…` URL) is only ever set on
 *  computerLoop's ephemeral screenshot turn; `content` stays a string so the
 *  frozen agent transcripts never change shape. */
export type AgentMessage =
    | { role: "user"; content: string; image?: string }
    | { role: "assistant"; content: string; toolCalls: ToolCall[]; native?: unknown }
    | { role: "tool"; toolCallId: string; content: string };

export type WireToolCall = {
    id: string;
    type: "function";
    function: { name: string; arguments: string };
};

/** OpenAI-compatible message. Public because the Saturn Agent chat builds its
 *  own transcripts against `streamChat`. An empty `tool_calls` is dropped from
 *  the request body, never sent as `[]`.
 *
 *  `native` (here, on `AgentMessage` and on `ChatResult`) is another provider's
 *  own verbatim assistant content for that turn — Anthropic's thinking blocks
 *  and their signatures, which must survive a tool loop byte-for-byte. It is
 *  opaque: OpenRouter never sets it and never serializes it. */
export type WireMessage =
    | { role: "system"; content: string }
    | { role: "user"; content: string }
    | { role: "assistant"; content: string; tool_calls?: WireToolCall[]; native?: unknown }
    | { role: "tool"; tool_call_id: string; content: string };

/** `chatComplete`'s own wire form: a user message with an image goes out as
 *  text + image_url parts. Kept off `WireMessage`, whose callers never send one. */
type WireImageMessage = {
    role: "user";
    content: ({ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } })[];
};

export type WireToolDef = {
    type: "function";
    function: { name: string; description?: string; parameters: object };
};

/** `{enabled:false}` is mode "off" — reasoning disabled outright, not merely
 *  un-requested. */
export type Reasoning = { enabled: false } | { effort: string };

/** Allowlist a graph-supplied reasoning mode into OpenRouter's `reasoning`
 *  param. Anything not in `REASONING_MODES` (including null and "") is the model
 *  default, i.e. the key is omitted entirely. Exported for tests. */
export function toReasoningParam(mode: string | null): Reasoning | null {
    if (mode === null || !REASONING_MODES.includes(mode)) return null;
    return mode === "off" ? { enabled: false } : { effort: mode };
}

// --- tool definitions ------------------------------------------------------

/** The decode/encode maps alongside the definitions sent on the wire. */
export type ToolDefs = {
    defs: WireToolDef[];
    /** wire name → registry ref. Also the allowlist: a call naming anything
     *  absent here is refused rather than dispatched. */
    byWireName: Map<string, ToolRef>;
    /** "<entryId>:<toolName>" → wire name, so an assistant message replayed from
     *  an earlier turn re-encodes to the name it was issued under. */
    wireNameOf: Map<string, string>;
};

/** Per UTF-16 code unit (no `u` flag): a non-BMP character becomes two
 *  underscores, and the name is the dedupe key that decides whether two tools
 *  collide. Exported for tests. */
export const wireSafe = (name: string): string => name.replace(/[^a-zA-Z0-9_-]/g, "_");

/** `{type:"object", properties, required}` from the stored param spec. A tool
 *  with no discovered params accepts any object — bare `{type:"object"}` with no
 *  `properties` is JSON Schema for "anything", which is what a manually-added
 *  MCP tool needs. Exported for tests. */
export function toParameters(params: McpToolParam[] | null): object {
    if (!params?.length) return { type: "object" };
    const properties: Record<string, object> = {};
    for (const p of params) {
        // an absent description is omitted, never sent as null
        properties[p.name] = { type: p.type, ...(p.description ? { description: p.description } : {}) };
    }
    return { type: "object", properties, required: params.filter((p) => p.required).map((p) => p.name) };
}

/** Deterministic wire-safe function names: sanitize the tool name, then dedupe
 *  a cross-server collision with an entry-id prefix. Determinism is the point —
 *  the same grant set must produce the same names every turn, or a replayed
 *  assistant message would reference a name this turn's `tools` array no longer
 *  contains. */
export function buildToolDefs(specs: ToolSpec[]): ToolDefs {
    const out: ToolDefs = { defs: [], byWireName: new Map(), wireNameOf: new Map() };
    for (const spec of specs) {
        const base = wireSafe(spec.toolRef.toolName).slice(0, MAX_WIRE_NAME) || "tool";
        let name = base;
        if (out.byWireName.has(name)) {
            name = `${spec.toolRef.entryId.slice(0, 8)}_${base}`.slice(0, MAX_WIRE_NAME);
        }
        if (out.byWireName.has(name)) continue; // same server+tool sent twice — skip the duplicate
        out.byWireName.set(name, spec.toolRef);
        out.wireNameOf.set(`${spec.toolRef.entryId}:${spec.toolRef.toolName}`, name);
        out.defs.push({
            type: "function",
            function: {
                name,
                ...(spec.description ? { description: spec.description } : {}),
                parameters: toParameters(spec.params),
            },
        });
    }
    return out;
}

// --- request body ----------------------------------------------------------

/** The request body. Absent options are omitted keys, never `null`. */
function requestBody(
    model: string,
    messages: (WireMessage | WireImageMessage)[],
    stream: boolean,
    tools: WireToolDef[],
    modalities: boolean,
    reasoning: Reasoning | null,
): string {
    return JSON.stringify({
        model,
        // an assistant turn is rebuilt key by key so an opaque `native` riding
        // on it from another provider never reaches OpenRouter
        messages: messages.map((m) =>
            m.role !== "assistant"
                ? m
                : m.tool_calls?.length
                  ? { role: m.role, content: m.content, tool_calls: m.tool_calls }
                  : { role: m.role, content: m.content },
        ),
        max_tokens: MAX_COMPLETION_TOKENS,
        ...(stream ? { stream: true } : {}),
        ...(tools.length ? { tools } : {}),
        ...(modalities ? { modalities: ["image", "text"] } : {}),
        ...(reasoning ? { reasoning } : {}),
    });
}

const headers = (apiKey: string) => ({ "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` });

const asRecord = (x: unknown): Record<string, unknown> | null =>
    typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Record<string, unknown>) : null;

/** User-renderable error from a non-2xx provider response body.
 *
 *  401 is called out by name: on BYOK a rejected key is the single most common
 *  failure, and OpenRouter's own wording ("No auth credentials found") reads
 *  like a Saturn bug rather than "go fix your key in settings". Every other
 *  status keeps the provider's message verbatim. Exported for tests. */
export function modelError(body: unknown, status: number, provider: string): string {
    const message = asRecord(asRecord(body)?.error)?.message;
    const m = typeof message === "string" ? message.slice(0, MAX_ERROR_MESSAGE) : null;
    if (status === 401) {
        return `model call failed: ${provider} rejected your API key (401) — ${m ?? "check it in settings"}`;
    }
    return m !== null ? `model call failed: ${m}` : `model call failed: HTTP ${status}`;
}

/** A transport failure (DNS, TLS, timeout) never reached the provider, so there
 *  is no body to quote; prefixing it keeps every failure out of this module
 *  reading the same way in a run log. */
const transportError = (e: unknown, timedOut: boolean, timeoutMs: number): string =>
    timedOut ? `model call failed: timed out after ${timeoutMs / 1000}s` : `model call failed: ${netError(e)}`;

// --- chatComplete ----------------------------------------------------------

export type ChatRequest = {
    model: string;
    system: string;
    messages: AgentMessage[];
    tools: ToolSpec[];
    outputImage: boolean;
    /** raw mode off the agent node; allowlisted here, never passed through */
    reasoning: string | null;
};

export type ChatResult = {
    content: string;
    toolCalls: ToolCall[];
    /** generated images as `data:image/…` URLs, only on an image-output turn */
    images: string[];
    /** the provider's verbatim assistant content (see `WireMessage`); unset here */
    native?: unknown;
};

/** One chat-completions turn, on the user's own key (`runner.modelKey`). Throws
 *  a user-renderable message for HTTP/decode failures and for a model calling a
 *  tool it wasn't given. */
export async function chatComplete(apiKey: string, req: ChatRequest, target: Target = OPENROUTER): Promise<ChatResult> {
    const { defs, byWireName, wireNameOf } = buildToolDefs(req.tools);
    // `modalities` and `reasoning` are OpenRouter's own keys; a strict
    // OpenAI-compatible server rejects a body that carries them
    // ponytail: max_tokens stays 8192 for every custom model; make it a
    // per-provider field if one rejects it
    const modalities = !target.custom && req.outputImage;
    const reasoning = target.custom ? null : toReasoningParam(req.reasoning);

    const wire: (WireMessage | WireImageMessage)[] = [{ role: "system", content: req.system }];
    for (const m of req.messages) {
        if (m.role === "assistant") {
            wire.push({
                role: "assistant",
                content: m.content,
                tool_calls: m.toolCalls.map((c) => ({
                    id: c.id,
                    type: "function",
                    function: {
                        // grants can change between turns; a stale replayed
                        // name still round-trips through the sanitizer
                        name: wireNameOf.get(`${c.entryId}:${c.toolName}`) ?? wireSafe(c.toolName),
                        arguments: c.arguments,
                    },
                })),
            });
        } else if (m.role === "tool") {
            wire.push({ role: "tool", tool_call_id: m.toolCallId, content: m.content });
        } else if (m.image) {
            const content: WireImageMessage["content"] = [
                { type: "text", text: m.content },
                { type: "image_url", image_url: { url: m.image } },
            ];
            wire.push({ role: "user", content });
        } else {
            wire.push({ role: "user", content: m.content });
        }
    }

    if (target.custom) await guardBase(target.chatUrl);
    const timeout = AbortSignal.timeout(target.timeoutMs);
    let res: Response;
    try {
        res = await fetch(target.chatUrl, {
            method: "POST",
            headers: headers(apiKey),
            body: requestBody(req.model, wire, false, defs, modalities, reasoning),
            redirect: "manual",
            signal: timeout,
        });
    } catch (e) {
        throw new Error(transportError(e, timeout.aborted, target.timeoutMs));
    }
    const body = await readJson(res, target);
    if (!res.ok) throw new Error(modelError(body, res.status, target.name));
    return parseCompletion(body, byWireName);
}

/** A response body as JSON; one that isn't JSON is simply absent (null). A
 *  custom provider's is read capped, and an over-long one is absent too. */
async function readJson(res: Response, target: Target): Promise<unknown> {
    if (!target.custom) return res.json().catch(() => null);
    try {
        const { bytes, truncated } = await readCapped(res, MAX_CUSTOM_BODY);
        return truncated ? null : JSON.parse(bytes.toString("utf8"));
    } catch {
        return null;
    }
}

/** Exported for tests. */
export function parseCompletion(body: unknown, byWireName: Map<string, ToolRef>): ChatResult {
    const choices = asRecord(body)?.choices;
    const message = asRecord(Array.isArray(choices) ? asRecord(choices[0])?.message : null);
    if (!message) throw new Error("model call failed: malformed response");

    const content = typeof message.content === "string" ? message.content : "";

    // image-output models return generated images as data URLs on
    // message.images — keep only well-formed ones
    const images: string[] = [];
    if (Array.isArray(message.images)) {
        for (const raw of message.images) {
            const url = asRecord(asRecord(raw)?.image_url)?.url;
            if (typeof url === "string" && url.startsWith("data:image/")) images.push(url);
        }
    }

    const toolCalls: ToolCall[] = [];
    if (Array.isArray(message.tool_calls)) {
        for (const raw of message.tool_calls) {
            const fn = asRecord(asRecord(raw)?.function);
            const name = typeof fn?.name === "string" ? fn.name : "";
            // the allowlist: a name absent from the defs we sent means the model
            // invented a tool, and dispatching it would call something the graph
            // never granted
            const ref = byWireName.get(name);
            if (!ref) throw new Error(`model requested unknown tool "${name}"`);
            const id = asRecord(raw)?.id;
            toolCalls.push({
                id: typeof id === "string" && id ? id : crypto.randomUUID(),
                entryId: ref.entryId,
                toolName: ref.toolName,
                arguments: typeof fn?.arguments === "string" && fn.arguments ? fn.arguments : "{}",
            });
        }
    }
    return { content, toolCalls, images };
}

// --- streamChat ------------------------------------------------------------
//
// The Saturn Agent chat. `saturn.runTurn` is its only caller and drives the
// multi-turn tool loop; the agent NODE uses `chatComplete` instead, because a
// workflow run has nowhere to stream to.

/** One incremental delta. Reasoning and content are separate channels because
 *  the Agent page renders them differently (grey vs white); `chatComplete`
 *  discards reasoning entirely. */
export type Delta = { kind: "reasoning" | "content"; text: string };

/** A tool call accumulated off the stream, still in wire terms — the streaming
 *  caller owns dispatch and answers by id, so nothing is decoded here. */
export type StreamToolCall = { id: string; name: string; arguments: string };

export type StreamRequest = {
    model: string;
    system: string;
    messages: WireMessage[];
    tools: WireToolDef[];
    /** raw mode; allowlisted here, same as `chatComplete` */
    reasoning: string | null;
    /** the chat's stop button. Abort it and the stream unwinds with no tool
     *  calls, which ends the caller's turn loop cleanly. */
    signal: AbortSignal | null;
};

/** Incremental SSE decoder. Split out of `streamChat` so frame handling is
 *  testable without a socket — a chunk boundary can fall anywhere, including
 *  mid-`data:`, mid-JSON and mid-UTF-8, and getting that wrong works for short
 *  replies and corrupts long ones. Exported for tests. */
export class SseDecoder {
    /** `stream: true` holds back a multi-byte character split across two chunks
     *  until its tail arrives; only complete lines are ever parsed. */
    private utf8 = new TextDecoder();
    private buf = "";
    /** tool calls arrive as fragments keyed by `index` — the provider splits the
     *  arguments JSON across frames, so every field concatenates in arrival
     *  order. Sorted by index in `finish`. */
    private calls = new Map<number, StreamToolCall>();

    push(chunk: Uint8Array, onDelta: (d: Delta) => void): void {
        this.buf += this.utf8.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = this.buf.indexOf("\n")) !== -1) {
            const line = this.buf.slice(0, nl).trim();
            this.buf = this.buf.slice(nl + 1);
            this.frame(line, onDelta);
        }
    }

    private frame(line: string, onDelta: (d: Delta) => void): void {
        if (!line || line.startsWith(":")) return; // keep-alive comment
        if (!line.startsWith("data:")) return;
        const data = line.slice(5).trim();
        if (data === "[DONE]") return;
        // a partial or garbled frame is skipped, never fatal: one bad frame must
        // not lose the deltas already delivered or the ones still coming
        let json: unknown;
        try {
            json = JSON.parse(data);
        } catch {
            return;
        }
        const choices = asRecord(json)?.choices;
        const delta = asRecord(Array.isArray(choices) ? asRecord(choices[0])?.delta : null);
        if (!delta) return;

        // `reasoning` is OpenRouter's name; other OpenAI-compatible servers
        // stream the same thing as `reasoning_content`
        const thought = delta.reasoning ?? delta.reasoning_content;
        if (typeof thought === "string" && thought) {
            onDelta({ kind: "reasoning", text: thought });
        }
        if (typeof delta.content === "string" && delta.content) {
            onDelta({ kind: "content", text: delta.content });
        }
        if (!Array.isArray(delta.tool_calls)) return;
        for (const raw of delta.tool_calls) {
            const c = asRecord(raw);
            if (!c) continue;
            // truncated, so a provider writing `1.0` cannot fall to another slot
            // and interleave two calls' arguments
            const index = typeof c.index === "number" ? Math.trunc(c.index) : 0;
            const slot = this.calls.get(index) ?? { id: "", name: "", arguments: "" };
            this.calls.set(index, slot);
            if (!slot.id && typeof c.id === "string") slot.id = c.id;
            const fn = asRecord(c.function);
            if (typeof fn?.name === "string") slot.name += fn.name;
            if (typeof fn?.arguments === "string") slot.arguments += fn.arguments;
        }
    }

    /** A fragment that never carried a name is not a call — providers emit
     *  argument-only continuation frames, and a slot with no name at all means
     *  the stream was cut before that call was announced. An unterminated last
     *  line is dropped. */
    finish(): StreamToolCall[] {
        return [...this.calls.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([, c]) => ({ ...c, id: c.id || crypto.randomUUID() }))
            .filter((c) => c.name);
    }
}

/** Bounds the whole request, body included, so it cannot be the ~60s of a
 *  single completion or it would cut a long generation off mid-stream. But it
 *  must not be unbounded either: a read on a black-holed connection never
 *  settles, and the turn holding it would stay claimed forever. 600s is the
 *  whole-run bound (`RUN_TIMEOUT_MS`); a single model call that outlives it is
 *  already pathological. */
const STREAM_DEADLINE_MS = 600_000;

/** Streaming sibling of `chatComplete` for the Saturn Agent chat: surfaces
 *  reasoning tokens and takes wire-shaped messages + tool defs directly — the
 *  caller owns the multi-turn loop and tool dispatch. Deltas go to `onDelta` as
 *  they arrive; the accumulated tool calls come back at the end. Aborting
 *  `req.signal` resolves with `[]`, never throws. */
export async function streamChat(
    apiKey: string,
    req: StreamRequest,
    onDelta: (d: Delta) => void,
    target: Target = OPENROUTER,
): Promise<StreamToolCall[]> {
    const wire: WireMessage[] = [{ role: "system", content: req.system }, ...req.messages];
    const deadline = AbortSignal.timeout(STREAM_DEADLINE_MS);
    const signal = req.signal ? AbortSignal.any([deadline, req.signal]) : deadline;
    // OpenRouter's own key; see `chatComplete`
    const reasoning = target.custom ? null : toReasoningParam(req.reasoning);

    if (target.custom) await guardBase(target.chatUrl);
    let res: Response;
    try {
        res = await fetch(target.chatUrl, {
            method: "POST",
            headers: headers(apiKey),
            body: requestBody(req.model, wire, true, req.tools, false, reasoning),
            redirect: "manual",
            signal,
        });
    } catch (e) {
        if (req.signal?.aborted) return [];
        throw new Error(transportError(e, deadline.aborted, STREAM_DEADLINE_MS));
    }
    if (!res.ok || !res.body) {
        throw new Error(modelError(await readJson(res, target), res.status, target.name));
    }

    const decoder = new SseDecoder();
    const reader = res.body.getReader();
    let received = 0;
    try {
        for (let r = await reader.read(); !r.done; r = await reader.read()) {
            received += r.value.byteLength;
            // bounds the decoder's line buffer and the accumulated tool
            // arguments as well: neither can outgrow the bytes read
            if (target.custom && received > MAX_CUSTOM_STREAM) {
                await reader.cancel().catch(() => {});
                throw new Error("model call failed: the reply is too large");
            }
            decoder.push(r.value, onDelta);
        }
    } catch (e) {
        if (e instanceof Error && e.message.startsWith("model call failed: ")) throw e;
        if (req.signal?.aborted) return [];
        throw new Error(transportError(e, deadline.aborted, STREAM_DEADLINE_MS));
    }
    // a stop that lands after the last chunk still ends the turn, as one that
    // lands between chunks does
    if (req.signal?.aborted) return [];
    return decoder.finish();
}

// --- the model catalogue ---------------------------------------------------

/** One row of the designer's model picker. `outputModalities` is
 *  `architecture.output_modalities` filtered to the two values the designer
 *  understands (it drives the agent node's output select); `supportsReasoning`
 *  comes off `supported_parameters` and drives the reasoning select;
 *  `inputImage` comes off `architecture.input_modalities` and gates a
 *  computer's screen (computerLoop). */
export type Model = {
    id: string;
    name: string;
    outputModalities: string[];
    supportsReasoning: boolean;
    inputImage: boolean;
};

const MODELS_URL = "https://openrouter.ai/api/v1/models";
const MODELS_TTL_MS = 3_600_000;
/** The response is several MB and ~2 000 entries; the designer renders a
 *  toolbox chip per row, so the tail is unreachable UI either way. */
const MAX_MODELS = 1000;
/** `MODEL_ID`'s length cap — a longer id could never be run. */
const MAX_MODEL_ID = 128;

/** The promise is cached, so a designer and a settings page opening together
 *  share one fetch. A failure is NOT cached — the entry is dropped on rejection
 *  and the next call retries. */
let models: { at: number; list: Promise<Model[]> } | null = null;

/** The public models endpoint. Deliberately unauthenticated — the response is
 *  identical for every caller and no key is sent, which is why this is safe to
 *  cache process-wide, across users. */
export function listModels(): Promise<Model[]> {
    if (models && Date.now() - models.at < MODELS_TTL_MS) return models.list;
    const entry = { at: Date.now(), list: loadModels() };
    models = entry;
    entry.list.catch(() => {
        if (models === entry) models = null;
    });
    return entry.list;
}

async function loadModels(): Promise<Model[]> {
    let res: Response;
    try {
        res = await fetch(MODELS_URL, { redirect: "manual", signal: AbortSignal.timeout(OPENROUTER.timeoutMs) });
    } catch (e) {
        throw new Error(netError(e));
    }
    if (!res.ok) throw new Error(`openrouter models: ${res.status}`);
    let body: unknown;
    try {
        body = await res.json();
    } catch (e) {
        throw new Error(netError(e));
    }
    return parseModels(body);
}

/** Exported for tests. */
export function parseModels(body: unknown): Model[] {
    const data = asRecord(body)?.data;
    if (!Array.isArray(data)) return [];
    return (
        data
            // the cap applies AFTER the filter and BEFORE the map — capping
            // first would silently shrink the list below 1 000
            .filter((m) => {
                const id = asRecord(m)?.id;
                return typeof id === "string" && id.length > 0 && id.length <= MAX_MODEL_ID;
            })
            .slice(0, MAX_MODELS)
            .map((raw): Model => {
                const m = asRecord(raw)!;
                const id = m.id as string;
                const mods = asRecord(m.architecture)?.output_modalities;
                const ins = asRecord(m.architecture)?.input_modalities;
                const params = m.supported_parameters;
                return {
                    id,
                    name: typeof m.name === "string" && m.name ? m.name : id,
                    outputModalities: Array.isArray(mods)
                        ? mods.filter((x): x is string => x === "text" || x === "image")
                        : [],
                    supportsReasoning: Array.isArray(params) && params.includes("reasoning"),
                    inputImage: Array.isArray(ins) && ins.includes("image"),
                };
            })
            // lowercase order keeps "Claude" next to "claude" instead of sorting
            // every capitalised name ahead of every lowercase one
            .sort((a, b) => {
                const x = a.name.toLowerCase();
                const y = b.name.toLowerCase();
                return x < y ? -1 : x > y ? 1 : 0;
            })
    );
}
