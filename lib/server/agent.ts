// The agent half of the interpreter: the model/tool loop an `agent` node runs,
// plus the node-type parsers that resolve its grants. The caps and helpers the
// designer also needs (MAX_GRANTED_*, ALL_TOOLS, parseToolExclusions) live in
// lib/agent.ts; the variable-sentinel helpers in lib/registry.ts.
//
// GRAPH SEMANTICS ONLY. The model turn and the tool call are injected: the
// golden fixtures wire the deterministic stubs in interpreter.fixtures.test.ts,
// production wires runner.ts's `executeAgentTurn` and `executeTool`. That split
// is the whole reason this file is checkable — the loop, the caps and the grant
// resolution are exercised for real against the frozen transcripts, with
// nothing on the network.

import type { AgentMessage, ToolCall } from "@/lib/server/openrouter";
import { type ConsoleLine, type ModelFn, type ToolFn, truncate } from "@/lib/server/interpreter";
import { errMsg } from "@/lib/server/util";

export const MAX_AGENT_TURNS = 8; // LLM calls per agent loop
export const MAX_AGENT_MESSAGES = 60; // transcript length cap per model call
export const MAX_TOOL_CALLS_PER_TURN = 5;
// agent-initiated MCP calls (the only MCP execution path) — keep a busy agent
// loop from hammering an MCP server
export const MAX_AGENT_MCP_CALLS = 40;
// tool output fed back to the model — larger than the console cap, the model
// usually needs more of the result than a human skimming a log
const MAX_MODEL_RESULT_CHARS = 24_000;

/** A granted MCP tool, resolved to its registry entry. `exclude` is meaningful
 *  only on an ALL_TOOLS ref (empty = grant everything the server enables). */
export type ToolRef = { entryId: string; toolName: string; exclude: string[] };

/** The model-call payload — `CallAgentRequest` in the original TypeScript.
 *  Built by the interpreter, validated and resolved against the registry by
 *  `runner.executeAgentTurn`. The six frozen `agent-*` expected files digest
 *  this object's key list, so do not add a key. */
export type Request = {
    model: string;
    system: string;
    skillIds: string[];
    tools: ToolRef[];
    /** the attached memory store, if any — its three tools are prepended
     *  server-side, and a tool call naming it routes to the local store */
    memoryId: string | null;
    messages: AgentMessage[];
    outputImage: boolean;
    /** raw mode from the agent node ("off"|"low"|"medium"|"high"); the model
     *  client allowlists it */
    reasoning: string | null;
};

/** One model turn. A failure is a value, not a throw: `runLoop` turns it into
 *  the "agent: <error>" line. `image` is a data:image/… URL, only ever set on an
 *  output=image turn. `native` is the provider's own verbatim reply (Anthropic
 *  sets it, OpenRouter and the fixture stubs never do); the loop hands it back
 *  on the transcript untouched. */
export type Turn =
    | { content: string; toolCalls: ToolCall[]; image: string | null; native?: unknown }
    | { error: string };

/** "[image · image/png · 154 KB]" — log-safe stand-in for a data URL. */
export function describeImage(url: string): string {
    const semi = url.indexOf(";");
    const mime = semi > 5 ? url.slice(5, semi) : "image";
    // indexOf is -1 when absent, and the arithmetic keeps going
    const kb = Math.round(((url.length - url.indexOf(",") - 1) * 3) / 4 / 1024);
    return `[image · ${mime} · ${kb} KB]`;
}

// --- node-type parsers ------------------------------------------------------
// Grants resolve statically from the source chip node's TYPE, never by
// evaluating it as a value. Fixed-offset slices, never split: an MCP tool name
// may contain ":".

/** `mcp:` is 4 chars, so the uuid spans [4,40) and ":" sits at 40; a valid tool
 *  name is the non-empty remainder from 41. Retired per-tool types still parse —
 *  the interpreter's catalog-entry gate drops those grants, not the parser. */
export function toolRefFromNodeType(type: string): ToolRef | null {
    if (!type.startsWith("mcp:") || type[40] !== ":" || type.length <= 41) return null;
    return { entryId: type.slice(4, 40), toolName: type.slice(41), exclude: [] };
}

/** `skill:` is 6 chars; the whole type is exactly the prefix + a 36-char uuid */
export const skillIdFromNodeType = (type: string): string | null =>
    type.startsWith("skill:") && type.length === 42 ? type.slice(6) : null;

/** `memory:` is 7 chars, so 43 total */
export const memoryIdFromNodeType = (type: string): string | null =>
    type.startsWith("memory:") && type.length === 43 ? type.slice(7) : null;

/** `session:` is 8 chars, so 44 total. A chat chip — the only grant whose
 *  subject is a `saturn_session` row rather than a registry entry. */
export const sessionIdFromNodeType = (type: string): string | null =>
    type.startsWith("session:") && type.length === 44 ? type.slice(8) : null;

/** `computer:` is 9 chars, so 45 total. A computer chip grants USE_COMPUTER. */
export const computerIdFromNodeType = (type: string): string | null =>
    type.startsWith("computer:") && type.length === 45 ? type.slice(9) : null;

// --- the loop ---------------------------------------------------------------

/** One LLM agent loop: call the model, execute its tool calls, feed the results
 *  back, repeat until it answers without tools or a cap trips.
 *
 *  Resolves to the agent's result (text, or a data URL on an image run). Throws
 *  a message the caller must `fail()` with — the loop has already emitted every
 *  line up to that point, so the error line lands in order.
 *
 *  `budget.mcpCalls` is the run-scoped budget, shared across every agent node in
 *  the graph. `callTool`'s first argument routes to the local memory store
 *  instead of an MCP server.
 *
 *  `signal` is the designer's stop button. It is checked here and not only in
 *  the interpreter's step loop because one agent node can burn eight model turns
 *  and forty tool calls without ever returning to that loop — a stop that only
 *  took effect between flow steps would look broken. */
export async function runLoop(
    req: Request,
    userText: string,
    budget: { mcpCalls: number },
    emit: (line: ConsoleLine) => void,
    callModel: ModelFn,
    callTool: ToolFn,
    signal: AbortSignal | null,
): Promise<string> {
    if (!req.model) throw new Error("agent: no model set");
    req.messages.push({ role: "user", content: userText || "(no input)" });
    let content = "";
    for (let turn = 0; turn < MAX_AGENT_TURNS; turn++) {
        if (signal?.aborted) throw new Error("run stopped");
        emit({ kind: "info", text: `agent: calling ${req.model}…` });
        const res = await callModel(req);
        if ("error" in res) throw new Error(`agent: ${res.error}`);
        content = res.content;
        const calls = res.toolCalls.slice(0, MAX_TOOL_CALLS_PER_TURN);
        const dropped = res.toolCalls.length - calls.length;
        if (dropped > 0) {
            emit({
                kind: "warn",
                text: `agent: ${dropped} tool call(s) over the per-turn cap (${MAX_TOOL_CALLS_PER_TURN}) dropped`,
            });
        }
        if (!calls.length) {
            if (req.outputImage) {
                if (res.image !== null) {
                    // the data URL never goes through truncate — return it whole
                    emit({ kind: "info", text: `agent → ${describeImage(res.image)}` });
                    return res.image;
                }
                emit({ kind: "warn", text: "agent: model returned no image — falling back to text" });
            }
            emit({ kind: "info", text: truncate(`agent → ${content || "(empty)"}`) });
            return content;
        }
        // the assistant message must carry this turn's calls: the provider
        // rejects the next turn if a `tool` message answers an id the transcript
        // never shows the assistant making. `native` rides along only when the
        // provider set it (thinking blocks must be replayed verbatim), so the
        // key is absent, not undefined, everywhere else.
        req.messages.push({
            role: "assistant",
            content,
            toolCalls: calls,
            ...(res.native !== undefined ? { native: res.native } : {}),
        });
        for (const call of calls) {
            if (signal?.aborted) throw new Error("run stopped");
            // memory tools ride the same wire as MCP tools; the decoded call's
            // entryId is the store id, so route to the local store instead
            const isMemory = req.memoryId === call.entryId;
            if (++budget.mcpCalls > MAX_AGENT_MCP_CALLS) {
                throw new Error(`agent MCP call limit (${MAX_AGENT_MCP_CALLS}) exceeded for one run`);
            }
            emit({ kind: "info", text: `agent: → ${call.toolName}…` });
            let text: string;
            try {
                text = await callTool(isMemory, call.entryId, call.toolName, call.arguments, req.model);
                emit({ kind: "info", text: truncate(`agent: ${call.toolName} → ${text || "(empty)"}`) });
            } catch (e) {
                // feed the error back — the model can often recover
                emit({ kind: "warn", text: `agent: ${call.toolName}: ${errMsg(e)}` });
                text = `Error: ${errMsg(e)}`;
            }
            req.messages.push({
                role: "tool",
                toolCallId: call.id,
                content:
                    text.length > MAX_MODEL_RESULT_CHARS
                        ? `${text.slice(0, MAX_MODEL_RESULT_CHARS)}… (truncated)`
                        : text,
            });
        }
        // keep headroom for next turn's assistant + tool messages
        if (req.messages.length > MAX_AGENT_MESSAGES - MAX_TOOL_CALLS_PER_TURN - 1) {
            emit({ kind: "warn", text: "agent: transcript limit reached" });
            return content;
        }
    }
    emit({ kind: "warn", text: `agent: turn limit (${MAX_AGENT_TURNS}) reached` });
    return content;
}
