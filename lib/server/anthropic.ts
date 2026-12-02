// The Anthropic API client: the second model provider beside OpenRouter, on the
// user's own key (`Secret.AnthropicKey`). Same three entry points as
// openrouter.ts — `chatComplete` for the agent node, `streamChat` for the
// Saturn Agent chat, `listModels` for the pickers — and the same shared types,
// so `models.ts` can dispatch between the two without either caller knowing
// which one ran. A slug reaches here as `anthropic:<id>` and arrives with the
// prefix already stripped (`providers.resolveModel`).
//
// It runs on the official SDK, never raw fetch and never an OpenAI-compatible
// shim, because the parts that matter here are Anthropic-only: thinking blocks
// with signatures, capability-driven reasoning, typed errors.
//
// The SDK is pinned down per call (`client`): an explicit key, `authToken:
// null` and a const base URL, so no ANTHROPIC_* variable picks the endpoint,
// the key or logging (only env.ts and auth.ts read the environment, and the
// provider URL is never user input — which is why these calls skip the egress
// guard); no retries; its fetch is `globalThis.fetch` looked up at call time
// with `redirect: "manual"`, like every other fetch in the app. One read is
// left that no option turns off: the SDK constructor merges
// `ANTHROPIC_CUSTOM_HEADERS` (operator-set) into its default headers, which it
// applies after the auth header. So the fetch wrapper re-sets `authorization`
// to this user's key on every request and drops any `x-api-key`: that
// variable can add headers, never swap the credential.
//
// Transcript rules the API enforces and this module owns:
// - `system` is a top-level parameter, never a message.
// - Roles alternate and the first message is a user one; every tool result
//   answering one assistant turn rides in ONE user message.
// - An assistant turn's thinking blocks are signed against everything before
//   them. They survive a tool loop only if replayed verbatim (`native`), and a
//   history rebuilt from the database carries none. Removing ALL thinking
//   blocks is always valid, removing some is not — hence the one
//   strip-everything retry on a 400.
// - Every tool_use needs a tool_result in the next message. A replayed
//   `native` can name calls the caller never ran (agent.ts keeps only the
//   first MAX_TOOL_CALLS_PER_TURN); each gets a fixed error result, so the
//   replay stays valid and identical on every later turn of the loop.
// - A text block must hold non-whitespace text.
//
// A custom provider that speaks this API (a `Target` with `custom` set, passed
// only by `models.ts`) runs on the same client pointed at the user's base URL.
// That URL is account input, so those calls differ in five ways: `guardBase`
// runs before the client is built and again inside the fetch wrapper on every
// request the SDK makes; the request carries an allowlist of headers, so
// neither `ANTHROPIC_CUSTOM_HEADERS` nor the SDK's telemetry headers reach the
// host; the key is sent as `x-api-key` too, which compatible servers expect;
// the response body is byte-capped; and the capability lookup is skipped (the
// model list of such a server says nothing about thinking), so no reasoning
// parameter is sent. Two SDK settings are load-bearing there: `maxRetries: 0`
// and `redirect: "manual"`. A 30x is a failed call, never a second request, so
// the key and the conversation cannot be walked to another host.
//
// Every failure is an `Error` whose message starts `model call failed: `,
// phrased like openrouter.ts. No SDK message is ever passed through (one could
// quote the key's header), and nothing here logs.

import Anthropic from "@anthropic-ai/sdk";
import { createHash } from "node:crypto";
import { ANTHROPIC_MODEL_PREFIX } from "@/lib/agent";
import type { ToolRef } from "@/lib/server/agent";
import { netError } from "@/lib/server/http"; // never echoes a header value
import {
    type AgentMessage,
    type ChatRequest,
    type ChatResult,
    type Delta,
    type Model,
    type StreamRequest,
    type StreamToolCall,
    type ToolCall,
    type WireMessage,
    type WireToolDef,
    buildToolDefs,
    modelError,
    toReasoningParam,
    wireSafe,
} from "@/lib/server/openrouter";
import { ANTHROPIC, guardBase, validModelId } from "@/lib/server/providers";

const API_URL = "https://api.anthropic.com";

/** Where a call goes. The const `ANTHROPIC_API` is the default everywhere. */
export type Target = { baseURL: string; name: string; timeoutMs: number; custom?: boolean };
const ANTHROPIC_API: Target = { baseURL: API_URL, name: ANTHROPIC.name, timeoutMs: ANTHROPIC.timeoutMs };

/** The request headers a custom host receives, besides the credential. */
const CUSTOM_HEADERS = ["accept", "content-type", "anthropic-version", "anthropic-beta", "user-agent"];
/** Response cap for a custom host (see openrouter.ts `MAX_CUSTOM_STREAM`). */
const MAX_CUSTOM_RESPONSE = 16_777_216;
/** Output cap per reply, thinking included. Clamped further to the model's own
 *  reported `max_tokens` (sending more is a 400). */
const MAX_OUTPUT_TOKENS = 16_000;
/** Same whole-request bound as openrouter.streamChat (`RUN_TIMEOUT_MS`). */
const STREAM_DEADLINE_MS = 600_000;
/** Budgets for models that only take `{type:"enabled", budget_tokens}`. The API
 *  wants at least 1024 and strictly less than `max_tokens`. */
const THINKING_BUDGET: Record<string, number> = { low: 2048, medium: 4096, high: 8192 };
const MIN_THINKING_BUDGET = 1024;

// --- the model catalogue ---------------------------------------------------

/** What the send path needs to know about one model, from the models API. */
export type ModelCaps = {
    id: string;
    name: string;
    maxTokens: number | null;
    /** effort levels among low/medium/high the model accepts; empty = no effort */
    efforts: string[];
    adaptive: boolean;
    /** `{type:"enabled", budget_tokens}` */
    budgeted: boolean;
};

const MODELS_TTL_MS = 3_600_000;
const MAX_MODELS = 1000;
// ponytail: at most 1000 distinct keys cached, oldest evicted first; enough for
// one instance's users, swap for an LRU if a key ever churns out a live one
const MAX_CACHED_KEYS = 1000;

type CatalogueCache = Map<string, { at: number; list: Promise<ModelCaps[]> }>;
// On globalThis, as bus.ts is: the route handlers and the background loops are
// bundled separately and must share one cache.
const g = globalThis as typeof globalThis & { __saturnAnthropicModels?: CatalogueCache };
const cache: CatalogueCache = (g.__saturnAnthropicModels ??= new Map());

/** The per-key model list. Unlike OpenRouter's public catalogue it is
 *  authenticated, so it is cached per key — keyed by a sha256 of the key, never
 *  the key itself. The promise is cached so concurrent callers share one fetch;
 *  a rejection evicts itself and the next call retries. */
function catalogue(apiKey: string): Promise<ModelCaps[]> {
    const k = createHash("sha256").update(apiKey).digest("hex");
    const hit = cache.get(k);
    if (hit && Date.now() - hit.at < MODELS_TTL_MS) return hit.list;
    cache.delete(k);
    while (cache.size >= MAX_CACHED_KEYS) cache.delete(cache.keys().next().value!);
    const entry = { at: Date.now(), list: loadCatalogue(apiKey) };
    cache.set(k, entry);
    entry.list.catch(() => {
        if (cache.get(k) === entry) cache.delete(k);
    });
    return entry.list;
}

async function loadCatalogue(apiKey: string): Promise<ModelCaps[]> {
    const deadline = AbortSignal.timeout(ANTHROPIC.timeoutMs);
    const out: ModelCaps[] = [];
    try {
        // the page iterator auto-paginates; API order is kept
        for await (const m of client(apiKey, ANTHROPIC.timeoutMs, ANTHROPIC_API).models.list({}, { signal: deadline })) {
            // the stored slug (prefix included) must pass the run path's shape
            // check, or the row could be picked but never run
            if (typeof m.id !== "string" || !validModelId(ANTHROPIC_MODEL_PREFIX + m.id)) continue;
            out.push(toCaps(m));
            if (out.length >= MAX_MODELS) break;
        }
    } catch (e) {
        throw failure(e, deadline, ANTHROPIC.timeoutMs, ANTHROPIC.name);
    }
    return out;
}

/** Every capability leaf is read defensively: `capabilities` is nullable and
 *  the tree grows over time. */
function toCaps(m: Anthropic.ModelInfo): ModelCaps {
    const c = m.capabilities;
    const effort = c?.effort;
    return {
        id: m.id,
        name: m.display_name || m.id,
        maxTokens: typeof m.max_tokens === "number" && m.max_tokens > 0 ? m.max_tokens : null,
        efforts: effort?.supported
            ? (["low", "medium", "high"] as const).filter((l) => effort[l]?.supported === true)
            : [],
        adaptive: c?.thinking?.types?.adaptive?.supported === true,
        budgeted: c?.thinking?.types?.enabled?.supported === true,
    };
}

/** The picker rows for one key, prefixed so the stored slug names its provider. */
export async function listModels(apiKey: string): Promise<Model[]> {
    return (await catalogue(apiKey)).map((m) => ({
        id: ANTHROPIC_MODEL_PREFIX + m.id,
        name: m.name,
        outputModalities: ["text"],
        inputImage: true,
        supportsReasoning: m.efforts.length > 0 || m.adaptive || m.budgeted,
    }));
}

/** One model's capabilities, or null when the list cannot be read or does not
 *  name it — then no reasoning parameter is sent at all. */
async function capsOf(apiKey: string, model: string): Promise<ModelCaps | null> {
    try {
        return (await catalogue(apiKey)).find((m) => m.id === model) ?? null;
    } catch {
        return null;
    }
}

// --- reasoning -------------------------------------------------------------

type ReasoningParams = { thinking?: Anthropic.ThinkingConfigParam; output_config?: Anthropic.OutputConfig };

/** Map a graph-supplied reasoning mode onto what THIS model reports it accepts —
 *  no model-name tables. The mode goes through openrouter's allowlist first, so
 *  an unknown string is "model default". `{type:"disabled"}` is never sent:
 *  several current models reject it. Exported for tests. */
export function reasoningParams(
    mode: string | null,
    caps: ModelCaps | null,
    maxTokens: number,
    streaming: boolean,
): ReasoningParams {
    if (!caps) return {};
    const adaptive: Anthropic.ThinkingConfigAdaptive = streaming
        ? { type: "adaptive", display: "summarized" } // the chat's reasoning panel needs text
        : { type: "adaptive" };
    const r = toReasoningParam(mode);
    if (r === null) {
        // model default; the chat still asks for visible reasoning where it can
        return streaming && caps.adaptive ? { thinking: adaptive } : {};
    }
    if (!("effort" in r)) {
        // ponytail: on always-thinking models "off" means least effort, not
        // none; send `between_tools`/`disabled` per capability if that matters
        return caps.efforts.includes("low") ? { output_config: { effort: "low" } } : {};
    }
    const level = r.effort as "low" | "medium" | "high";
    const out: ReasoningParams = {};
    if (caps.efforts.includes(level)) out.output_config = { effort: level };
    if (caps.adaptive) {
        out.thinking = adaptive;
    } else if (caps.budgeted) {
        const budget = Math.min(THINKING_BUDGET[level], maxTokens - 1);
        if (budget >= MIN_THINKING_BUDGET) out.thinking = { type: "enabled", budget_tokens: budget };
    }
    return out;
}

// --- transcript ------------------------------------------------------------

/** One turn, provider-neutral: both entry points normalize into this, and
 *  `toMessages` is the only place the Anthropic shape is built. */
type Turn =
    | { role: "user"; text: string; image?: string }
    | { role: "assistant"; text: string; calls: { id: string; name: string; input: Record<string, unknown> }[]; native?: unknown }
    | { role: "tool"; id: string; content: string };

/** A tool_use `input` must be an object; the stored arguments string is
 *  model-written, so anything else becomes `{}`. */
function parseInput(args: string): Record<string, unknown> {
    try {
        const v: unknown = JSON.parse(args);
        return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
    } catch {
        return {};
    }
}

const NOT_RUN = "not run: over the per-turn tool-call cap";

/** Build the `messages` array. `replay` sends an assistant turn's `native`
 *  content verbatim; without it every assistant turn is rebuilt from text +
 *  tool calls (no thinking blocks at all). Consecutive same-role turns merge,
 *  so a user text after tool results joins their message; empty text is never
 *  sent (nor whitespace-only); assistant turns before the first user message are dropped, and so is
 *  a tool result answering a call this request does not carry. */
function toMessages(turns: Turn[], replay: boolean): { messages: Anthropic.MessageParam[]; replayed: boolean } {
    const messages: Anthropic.MessageParam[] = [];
    const issued = new Set<string>();
    const answered = new Set(turns.flatMap((t) => (t.role === "tool" ? [t.id] : [])));
    let replayed = false;
    const push = (role: "user" | "assistant", blocks: Anthropic.ContentBlockParam[]) => {
        if (!blocks.length) return;
        const last = messages.at(-1);
        if (last?.role === role) (last.content as Anthropic.ContentBlockParam[]).push(...blocks);
        else messages.push({ role, content: [...blocks] });
    };
    for (const t of turns) {
        if (t.role === "assistant") {
            if (!messages.length) continue; // the first message must be a user one
            let blocks: Anthropic.ContentBlockParam[];
            if (replay && Array.isArray(t.native) && t.native.length) {
                blocks = t.native as Anthropic.ContentBlockParam[];
                replayed = true;
            } else {
                blocks = [
                    ...(t.text.trim() ? [{ type: "text" as const, text: t.text }] : []),
                    ...t.calls.map((c) => ({ type: "tool_use" as const, id: c.id, name: c.name, input: c.input })),
                ];
            }
            for (const b of blocks) if (b.type === "tool_use") issued.add(b.id);
            push("assistant", blocks);
            if (blocks === t.native) {
                // calls the caller dropped (agent.ts's per-turn cap): answered
                // here, the native blocks themselves are never edited
                push(
                    "user",
                    blocks.flatMap((b): Anthropic.ContentBlockParam[] =>
                        b.type === "tool_use" && !answered.has(b.id)
                            ? [{ type: "tool_result", tool_use_id: b.id, is_error: true, content: NOT_RUN }]
                            : [],
                    ),
                );
            }
        } else if (t.role === "tool") {
            if (!issued.has(t.id)) continue;
            push("user", [{ type: "tool_result", tool_use_id: t.id, content: t.content }]);
        } else {
            push("user", [
                ...(t.text.trim() ? [{ type: "text" as const, text: t.text }] : []),
                ...(t.image ? [imageBlock(t.image)] : []),
            ]);
        }
    }
    if (!messages.length) throw new Error("model call failed: there is no user message to send");
    return { messages, replayed };
}

/** A `data:image/jpeg;base64,…` URL (computerLoop's screenshot, the only
 *  setter) as a base64 image block. Anything else is refused, never guessed. */
function imageBlock(url: string): Anthropic.ImageBlockParam {
    const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/]+=*)$/.exec(url);
    if (!m) throw new Error("model call failed: unsupported image");
    return { type: "image", source: { type: "base64", media_type: "image/jpeg", data: m[1] } };
}

const toTool = (d: WireToolDef): Anthropic.Tool => ({
    name: d.function.name,
    ...(d.function.description ? { description: d.function.description } : {}),
    input_schema: d.function.parameters as Anthropic.Tool.InputSchema,
});

// --- the call --------------------------------------------------------------

function client(apiKey: string, timeoutMs: number, target: Target): Anthropic {
    return new Anthropic({
        apiKey,
        authToken: null,
        baseURL: target.baseURL,
        maxRetries: 0,
        timeout: timeoutMs,
        // looked up per call: tests stub globalThis.fetch after module load.
        // The credential is re-set last, over anything ANTHROPIC_CUSTOM_HEADERS
        // put in the SDK's default headers (see the header comment).
        fetch: async (input, init) => {
            const sent = new Headers(init?.headers);
            if (!target.custom) {
                sent.set("authorization", `Bearer ${apiKey}`);
                sent.delete("x-api-key");
                return globalThis.fetch(input, { ...init, headers: sent, redirect: "manual" });
            }
            // an account-chosen host: guarded on every request, sent only the
            // allowlisted headers plus the key, and read under a byte cap
            await guardBase(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
            const headers = new Headers({ authorization: `Bearer ${apiKey}`, "x-api-key": apiKey });
            for (const name of CUSTOM_HEADERS) {
                const value = sent.get(name);
                if (value !== null) headers.set(name, value);
            }
            const res = await globalThis.fetch(input, { ...init, headers, redirect: "manual" });
            if (!res.body) return res;
            let received = 0;
            const capped = res.body.pipeThrough(
                new TransformStream<Uint8Array, Uint8Array>({
                    transform(chunk, controller) {
                        received += chunk.byteLength;
                        if (received > MAX_CUSTOM_RESPONSE) controller.error(new Error("response too large"));
                        else controller.enqueue(chunk);
                    },
                }),
            );
            return new Response(capped, { status: res.status, statusText: res.statusText, headers: res.headers });
        },
        logLevel: "off",
        openTelemetry: false,
    });
}

/** Render any SDK failure. Connection and abort classes come before the
 *  generic APIError (they subclass it); an API error's body goes through
 *  openrouter's `modelError` (same `error.message` path). */
function failure(e: unknown, deadline: AbortSignal, deadlineMs: number, provider: string): Error {
    if (deadline.aborted || e instanceof Anthropic.APIConnectionTimeoutError) {
        return new Error(`model call failed: timed out after ${deadlineMs / 1000}s`);
    }
    if (e instanceof Anthropic.APIUserAbortError) return new Error("model call failed: aborted");
    if (e instanceof Anthropic.APIConnectionError) return new Error(`model call failed: ${netError(e.cause)}`);
    if (e instanceof Anthropic.APIError) {
        // no status: an `error` event mid-stream (e.g. overloaded)
        if (e.status === undefined && !e.apiMessage) return new Error("model call failed: stream interrupted");
        return new Error(modelError(e.error, e.status ?? 0, provider));
    }
    if (e instanceof Anthropic.AnthropicError) {
        // with a cause: the request could not be built (a key with a CR/LF
        // fails header validation, and the SDK's message quotes the header);
        // without one: a stream the SDK could not make sense of
        return new Error(
            e.cause !== undefined ? `model call failed: ${netError(e.cause)}` : "model call failed: malformed response",
        );
    }
    return new Error(`model call failed: ${netError(e)}`);
}

type Send = {
    target: Target;
    apiKey: string;
    model: string;
    system: string;
    turns: Turn[];
    tools: Anthropic.Tool[];
    reasoning: string | null;
    deadlineMs: number;
    signal: AbortSignal | null;
    onDelta: ((d: Delta) => void) | null;
};

/** One request through `messages.stream` + `finalMessage` (also for
 *  `chatComplete`: thinking makes long replies normal, and streaming keeps
 *  them off HTTP timeouts). No sampling params, no tool_choice, no
 *  server-side fallbacks — the user picked this model on their own key. */
async function send(s: Send): Promise<Anthropic.Message> {
    // built first: an empty transcript fails before any request leaves
    const first = toMessages(s.turns, true);
    // the deadline and the user's stop cover the capability lookup too: a
    // stalled models list must not hold a stop, or add its own wait to the
    // call. On the deadline it resolves null and the attempt fails at once as
    // a timeout; the shared cached fetch keeps going for other callers.
    const deadline = AbortSignal.timeout(s.deadlineMs);
    const signal = s.signal ? AbortSignal.any([deadline, s.signal]) : deadline;
    // never for a custom target: `capsOf` asks api.anthropic.com, and this
    // key belongs to another host
    const caps = s.target.custom ? null : await untilAborted(capsOf(s.apiKey, s.model), signal);
    if (s.signal?.aborted) throw new Aborted();
    // outside the try below, so a refusal keeps its own message
    if (s.target.custom) await guardBase(s.target.baseURL);
    const maxTokens = Math.min(MAX_OUTPUT_TOKENS, caps?.maxTokens ?? MAX_OUTPUT_TOKENS);
    const base = {
        model: s.model,
        max_tokens: maxTokens,
        ...(s.system ? { system: s.system } : {}),
        ...(s.tools.length ? { tools: s.tools } : {}),
        ...reasoningParams(s.reasoning, caps, maxTokens, s.onDelta !== null),
    };
    const anthropic = client(s.apiKey, s.deadlineMs, s.target);

    const attempt = async (messages: Anthropic.MessageParam[]) => {
        const stream = anthropic.messages.stream({ ...base, messages }, { signal });
        if (s.onDelta) {
            for await (const ev of stream) {
                if (ev.type !== "content_block_delta") continue;
                if (ev.delta.type === "thinking_delta" && ev.delta.thinking) {
                    s.onDelta({ kind: "reasoning", text: ev.delta.thinking });
                } else if (ev.delta.type === "text_delta" && ev.delta.text) {
                    s.onDelta({ kind: "content", text: ev.delta.text });
                }
            }
        }
        return await stream.finalMessage();
    };

    try {
        try {
            return await attempt(first.messages);
        } catch (e) {
            // a replayed thinking block the API no longer accepts (bound to a
            // conversation that changed, or to another model/account): drop
            // every thinking block and try once more. A 400 fires before any
            // output, so no delta of the failed attempt was delivered.
            if (!first.replayed || !(e instanceof Anthropic.BadRequestError)) throw e;
            return await attempt(toMessages(s.turns, false).messages);
        }
    } catch (e) {
        if (s.signal?.aborted) throw new Aborted();
        throw failure(e, deadline, s.deadlineMs, s.target.name);
    }
}

/** `p`, or null as soon as `signal` aborts. */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T | null> {
    if (signal.aborted) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
        const onAbort = () => resolve(null);
        signal.addEventListener("abort", onAbort, { once: true });
        p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
}

/** A user stop, unwound by `streamChat` into an empty result. */
class Aborted extends Error {}

/** The stop reasons that change what a reply means. A refusal never runs that
 *  turn's tools. A reply cut off — at `max_tokens`, or at the context window
 *  (`model_context_window_exceeded`, a 200 on 4.5+ models) — is a failed
 *  attempt when it was writing a tool call: the input is truncated (the SDK's
 *  tolerant parser still makes an object of it), so it is never dispatched,
 *  and the preamble before it is not a finished answer either. A cut-off
 *  text-only reply keeps its text; with no text at all it is an error. */
function settle(msg: Anthropic.Message): { blocks: Anthropic.ContentBlock[]; text: string } {
    if (msg.stop_reason === "refusal") {
        const category = msg.stop_details?.category;
        throw new Error(`model call failed: Anthropic declined this request${category ? ` (${category})` : ""}`);
    }
    const outOfWindow = msg.stop_reason === "model_context_window_exceeded";
    const truncated = outOfWindow || msg.stop_reason === "max_tokens";
    const cause = outOfWindow
        ? "the conversation no longer fits the model's context window"
        : "the reply hit the output limit";
    if (truncated && msg.content.some((b) => b.type === "tool_use")) {
        throw new Error(`model call failed: ${cause} in the middle of a tool call`);
    }
    const text = msg.content.map((b) => (b.type === "text" ? b.text : "")).join("");
    if (truncated && !text) {
        throw new Error(`model call failed: ${cause}${outOfWindow ? "" : " before it produced any text"}`);
    }
    return { blocks: msg.content, text };
}

// --- chatComplete ----------------------------------------------------------

/** One turn for the agent node. `req.model` is already prefix-free. Tool calls
 *  decode through the same `byWireName` allowlist as openrouter.ts. */
export async function chatComplete(
    apiKey: string,
    req: ChatRequest,
    target: Target = ANTHROPIC_API,
): Promise<ChatResult> {
    const { defs, byWireName, wireNameOf } = buildToolDefs(req.tools);
    const turns: Turn[] = req.messages.map((m: AgentMessage): Turn => {
        if (m.role === "assistant") {
            return {
                role: "assistant",
                text: m.content,
                calls: m.toolCalls.map((c) => ({
                    id: c.id,
                    // a stale replayed name still round-trips through the sanitizer
                    name: wireNameOf.get(`${c.entryId}:${c.toolName}`) ?? wireSafe(c.toolName),
                    input: parseInput(c.arguments),
                })),
                native: m.native,
            };
        }
        if (m.role === "tool") return { role: "tool", id: m.toolCallId, content: m.content };
        return { role: "user", text: m.content, ...(m.image ? { image: m.image } : {}) };
    });

    const msg = await send({
        target,
        apiKey,
        model: req.model,
        system: req.system,
        turns,
        tools: defs.map(toTool),
        reasoning: req.reasoning,
        deadlineMs: target.timeoutMs,
        signal: null,
        onDelta: null,
    });
    const { blocks, text } = settle(msg);
    return { content: text, toolCalls: decodeCalls(blocks, byWireName), images: [], native: blocks };
}

function decodeCalls(blocks: Anthropic.ContentBlock[], byWireName: Map<string, ToolRef>): ToolCall[] {
    const calls: ToolCall[] = [];
    for (const b of blocks) {
        if (b.type !== "tool_use") continue;
        // the allowlist: a name absent from the defs we sent is never dispatched
        const ref = byWireName.get(b.name);
        if (!ref) throw new Error(`model requested unknown tool "${b.name}"`);
        calls.push({
            id: b.id || crypto.randomUUID(),
            entryId: ref.entryId,
            toolName: ref.toolName,
            arguments: JSON.stringify(b.input ?? {}),
        });
    }
    return calls;
}

// --- streamChat ------------------------------------------------------------

/** The Saturn Agent chat's turn. Thinking deltas go out as `reasoning`, text
 *  as `content`; tool calls come back in wire terms with `arguments` as a JSON
 *  string, plus `native` for the next request's replay. Aborting `req.signal`
 *  resolves `{ toolCalls: [] }` and never throws. */
export async function streamChat(
    apiKey: string,
    req: StreamRequest,
    onDelta: (d: Delta) => void,
    target: Target = ANTHROPIC_API,
): Promise<{ toolCalls: StreamToolCall[]; native?: unknown }> {
    const system: string[] = req.system ? [req.system] : [];
    const turns: Turn[] = [];
    for (const m of req.messages as WireMessage[]) {
        if (m.role === "system") {
            if (m.content) system.push(m.content);
        } else if (m.role === "assistant") {
            turns.push({
                role: "assistant",
                text: m.content,
                calls: (m.tool_calls ?? []).map((c) => ({
                    id: c.id,
                    name: c.function.name,
                    input: parseInput(c.function.arguments),
                })),
                native: m.native,
            });
        } else if (m.role === "tool") {
            turns.push({ role: "tool", id: m.tool_call_id, content: m.content });
        } else {
            turns.push({ role: "user", text: m.content });
        }
    }

    let msg: Anthropic.Message;
    try {
        msg = await send({
            target,
            apiKey,
            model: req.model,
            system: system.join("\n\n"),
            turns,
            tools: req.tools.map(toTool),
            reasoning: req.reasoning,
            deadlineMs: STREAM_DEADLINE_MS,
            signal: req.signal,
            onDelta,
        });
    } catch (e) {
        if (e instanceof Aborted || req.signal?.aborted) return { toolCalls: [] };
        throw e;
    }
    // a stop that lands after the last event still ends the turn
    if (req.signal?.aborted) return { toolCalls: [] };
    const { blocks } = settle(msg);
    const toolCalls: StreamToolCall[] = [];
    for (const b of blocks) {
        if (b.type === "tool_use") {
            toolCalls.push({ id: b.id || crypto.randomUUID(), name: b.name, arguments: JSON.stringify(b.input ?? {}) });
        }
    }
    return { toolCalls, native: blocks };
}
