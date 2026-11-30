// The golden-fixture oracle.
//
// `fixtures/expected/*.json` is the frozen output of the original TypeScript
// interpreter under a set of deterministic stubs. This test replays every case
// through runWorkflow with those stubs reimplemented below, and compares the
// serialized transcript to the committed file byte for byte. When the two
// disagree the interpreter is wrong.
//
// The oracle that produced `expected/` is deleted, so `expected/` cannot be
// regenerated and this test is the only thing that reads it. That is the point:
// see `fixtures/README.md`.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import type { Request, Turn } from "@/lib/server/agent";
import { type ConsoleLine, type Effects, runWorkflow, type SaturnTurn } from "@/lib/server/interpreter";
import type { AgentMessage, ToolCall } from "@/lib/server/openrouter";
import type { CatalogEntry, WorkflowGraph } from "@/lib/workflow";

const DIR = join(import.meta.dirname, "../../fixtures");
// the oracle elided long arrays so a 10k-step case is not a 400 KB expected file
const CAP = 500;

// --- stubs (ported from the deleted oracle) --------------------------------

/** FNV-1a over UTF-16 code units, prefixed with the `.length` the interpreter's
 *  truncation counts. */
function digest(s: string): string {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
    return `${s.length}#${h.toString(16).padStart(8, "0")}`;
}

// a property-list replacer applies at EVERY nesting level: only keys in the
// top-level sorted list survive anywhere, which is what the oracle digested
const canon = (o: object) => JSON.stringify(o, Object.keys(o).sort());

/** `callIntegration`. The provider id and the resolved message are the
 *  interpreter's own arguments, so a port that drops either — or reads the
 *  message out of the config map instead — fails here. */
async function send(provider: string, config: Record<string, string>, message: string): Promise<string> {
    if (config.stub === "error") throw new Error(`stub ${provider} refused`);
    // 3 UTF-16 units per group, so MAX_RESULT_CHARS cuts mid-surrogate-pair
    if (config.stub === "big") return "y🚀".repeat(700);
    return `sent:${provider} cfg=${digest(canon(config))} msg=${digest(message)}`;
}

/** `callMcp` / `callMemory`. The interpreter decides which one a granted tool
 *  call routes to; only the MCP side has the steering tool names. */
async function tool(memory: boolean, entryId: string, name: string, input: string): Promise<string> {
    if (memory) return `mem:${entryId}/${name}(${digest(input)})`;
    if (name === "boom") throw new Error(`stub mcp refused ${entryId}`);
    if (name === "big") return "x".repeat(30_000);
    return `mcp:${entryId}/${name}(${digest(input)})`;
}

/** The `saturn-agent` node's whole turn. Authored, not ported — the node
 *  postdates the oracle — so it reports exactly what the interpreter decides:
 *  the chat it resolved ("#<id>" for a chip, the bare name otherwise), the model
 *  AFTER its default, the reasoning only when set, and the resolved prompt.
 *  Model "stub-error" fails, like the agent stub's. */
async function saturn(turn: SaturnTurn): Promise<string> {
    if (turn.model === "stub-error") throw new Error("stub saturn failure");
    const who = turn.chat !== null ? `#${turn.chat}` : turn.session;
    const reasoning = turn.reasoning ? `/${turn.reasoning}` : "";
    return `saturn[${who}/${turn.model}${reasoning}](${digest(turn.prompt)})`;
}

/** The `agent` node's session port. Authored — chat chips postdate the oracle.
 *  One canned prior turn per session id keeps the seeded transcript visible in
 *  the stub model's shape report; "empty" is the fresh-chat case. */
async function history(sessionId: string): Promise<AgentMessage[]> {
    if (sessionId === "boom") throw new Error("stub chat unreadable");
    return sessionId === "empty" ? [] : [{ role: "user", content: `prior:${sessionId}` }];
}

async function record(sessionId: string): Promise<void> {
    if (sessionId === "readonly") throw new Error("stub chat is read-only");
}

/** `callAgent`. Cases steer it through values they control: the model slug
 *  "stub-error", and a prompt prefixed "TOOL "/"MANY "/"MEM "/"IMG ". */
async function model(req: Request): Promise<Turn> {
    if (req.model === "stub-error") return { error: "stub model failure" };
    const first = req.messages[0].content;
    const fresh = req.messages.at(-1)?.role === "user";
    const call = (i: number): ToolCall => ({
        // the wire call id never reaches the frozen transcripts (a message
        // serializes as `{}` there) — a fixed one keeps the stub deterministic
        id: `call_${i}`,
        entryId: req.tools[0]?.entryId ?? req.memoryId ?? "none",
        toolName: first.slice(first.indexOf(" ") + 1),
        arguments: `{"i":${i}}`,
    });
    const reply = (toolCalls: ToolCall[], image: string | null = null): Turn => ({ content: "", toolCalls, image });
    if (fresh && first.startsWith("TOOL ")) return reply([call(0)]);
    if (fresh && first.startsWith("MANY ")) return reply([0, 1, 2, 3, 4, 5, 6].map(call));
    // an output=image agent whose model returns no image falls back to text, so
    // both paths need steering
    if (req.outputImage && first.startsWith("IMG ")) return reply([], `data:image/png;base64,${"Q".repeat(4001)}`);
    if (fresh && first.startsWith("MEM ")) return reply([{ ...call(0), entryId: req.memoryId ?? "none" }]);
    // the transcript shape is the thing a port most easily gets wrong, so report
    // both readable per-message lengths and a hash of the whole request. The
    // oracle's request left absent optionals undefined, i.e. out of the key list.
    const shape = req.messages.map((m) => `${m.role}:${m.content.length}`).join(",");
    const { memoryId, reasoning, ...rest } = req;
    const asSent = { ...rest, ...(memoryId !== null && { memoryId }), ...(reasoning !== null && { reasoning }) };
    return { content: `agent[${shape}](${digest(canon(asSent))})`, toolCalls: [], image: null };
}

const effects: Effects = { send, model, tool, saturn, history, record };

// --- comparison -------------------------------------------------------------

const elide = <T,>(v: T[]): (T | string)[] =>
    v.length <= CAP ? v : [...v.slice(0, 480), `… ${v.length - CAP} elided …`, ...v.slice(-19)];

type Case = {
    graph: WorkflowGraph;
    entries?: CatalogEntry[];
    entryNodeIds?: string[];
    eventPayloads?: Record<string, string>;
};

const names = readdirSync(join(DIR, "cases"))
    .filter((n) => n.endsWith(".json"))
    .map((n) => n.slice(0, -".json".length))
    .sort();

describe("golden fixtures", () => {
    it("finds all 49 cases", () => expect(names.length).toBe(49));

    it.each(names)("%s", async (name) => {
        const spec = JSON.parse(readFileSync(join(DIR, "cases", `${name}.json`), "utf8")) as Case;
        // a case's `entries` are the user's registry (mcp / skill / memory /
        // variable chips), overlaid on the catalog exactly as `byKey` was
        const registry = new Map((spec.entries ?? []).map((e) => [e.key, e]));
        const lines: ConsoleLine[] = [];
        const values = await runWorkflow(
            spec.graph,
            spec.entryNodeIds ?? null,
            spec.eventPayloads ? new Map(Object.entries(spec.eventPayloads)) : null,
            registry,
            (line) => lines.push(line),
            effects,
            null,
        );
        const got = `${JSON.stringify({ console: elide(lines), values: elide(values) }, null, 2)}\n`;
        expect(got).toBe(readFileSync(join(DIR, "expected", `${name}.json`), "utf8"));
    });
});
