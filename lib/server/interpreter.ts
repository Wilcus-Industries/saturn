// The graph walk. Flow-edge traversal, per-step memoized value resolution,
// per-chain visited-set cycle detection, MAX_STEPS.
//
// Every side effect is an injected parameter (`Effects`): production wires the
// real clients in runner.ts, the golden-fixture oracle in
// interpreter.fixtures.test.ts stubs them exactly as `fixtures/expected/`
// records, which is what makes this port checkable at all. Console lines go to
// the `emit` callback as they are produced.
//
// The walk is async (effects do I/O) but deliberately SEQUENTIAL: fan-out
// branches and entry points run one after another in edge order. That is what
// the original TypeScript's Promise.allSettled over synchronous-until-first-
// await chains produced under the oracle, and the golden fixtures pin that
// ordering; the `suspended` / `branchFailed` pair below reproduces the one
// observable consequence of the original's concurrency (see `fanOut`).
//
// Every catalogued node type is implemented: the event entry points, print,
// if, loop, await, the data nodes (string/number/literal/concat/extract), the
// logic nodes (and/or/not), agent + model, saturn-agent, the registry chips,
// and every integration provider (through the `send` effect). A type with no
// catalog entry at all (a graph from a newer build, a deleted registry chip)
// warns and walks on.
//
// Values are `RunValue` (`string | number | boolean`): the type decides how
// `if` compares and how a number prints. Every cap is a `.length` cap, i.e.
// UTF-16 code units — which is what the golden fixtures count.

import { ALL_TOOLS, DEFAULT_MODEL, MAX_GRANTED_SKILLS, MAX_GRANTED_TOOLS, parseToolExclusions } from "@/lib/agent";
import { integrationProviderId } from "@/lib/integrations";
import type { ConsoleLine } from "@/lib/ipc";
import { variableIdFromNodeType, variableSentinel } from "@/lib/registry";
import {
    describeImage,
    memoryIdFromNodeType,
    type Request,
    runLoop,
    sessionIdFromNodeType,
    skillIdFromNodeType,
    type ToolRef,
    toolRefFromNodeType,
    type Turn,
} from "@/lib/server/agent";
import type { AgentMessage } from "@/lib/server/openrouter";
import { errMsg } from "@/lib/server/util";
import { CATALOG_BY_KEY, type CatalogEntry, type WorkflowGraph, type WorkflowNode } from "@/lib/workflow";

// total work cap — real flow cycles are caught exactly (per-chain visited set),
// so this only stops pathological-but-legal graphs (huge nested loops)
const MAX_STEPS = 10_000;
// integration sends budget per run — keep a hot loop off someone's API
const MAX_INTEGRATION_CALLS = 20;
// long results would drown the console
const MAX_RESULT_CHARS = 2000;
// one concat result: a chain feeding each node's output into both inputs of the
// next doubles per node, and one server process holds every user's runs
const MAX_VALUE_CHARS = 1_048_576;

export type { ConsoleLine };

export type RunValue = string | number | boolean;

export function truncate(s: string): string {
    return s.length > MAX_RESULT_CHARS ? `${s.slice(0, MAX_RESULT_CHARS)}… (truncated)` : s;
}

// --- JS value semantics ------------------------------------------------------

const truthy = (v: RunValue): boolean =>
    typeof v === "string" ? v !== "" && v !== "false" && v !== "0" : Boolean(v);

// a blank string is not numeric — Number("") is 0, which would make `"" == 0` true
const asNumber = (v: RunValue): number => (typeof v === "string" && v.trim() === "" ? NaN : Number(v));

/** The `if` node's comparison: numeric when *both* sides coerce cleanly, string
 *  (UTF-16 code unit order) otherwise. `IF_OPERATORS` is the whole set; anything
 *  else is false. Exported for tests. */
export function compare(a: RunValue, b: RunValue, op: string): boolean {
    if (op === "contains") return String(a).includes(String(b));
    const na = asNumber(a);
    const nb = asNumber(b);
    const numeric = !Number.isNaN(na) && !Number.isNaN(nb);
    const [x, y] = numeric ? [na, nb] : [String(a), String(b)];
    switch (op) {
        case "==": return x === y;
        case "!=": return x !== y;
        case "<": return x < y;
        case ">": return x > y;
        case "<=": return x <= y;
        case ">=": return x >= y;
        default: return false;
    }
}

const isScalar = (x: unknown): x is RunValue =>
    typeof x === "string" || typeof x === "number" || typeof x === "boolean";

// loop items: a JSON array if it parses as one, else comma-separated
function toList(items: RunValue): RunValue[] {
    if (typeof items !== "string") return [items];
    const trimmed = items.trim();
    if (trimmed === "") return [];
    if (trimmed.startsWith("[")) {
        try {
            const parsed: unknown = JSON.parse(trimmed);
            if (Array.isArray(parsed)) return parsed.map((x) => (isScalar(x) ? x : JSON.stringify(x)));
        } catch {
            // malformed — fall through to comma-split
        }
    }
    return trimmed.split(",").map((s) => s.trim());
}

// own properties only: a node type, config key or JSON path segment named
// "constructor" or "toString" must not resolve through Object.prototype
const own = <T>(o: Record<string, T> | null | undefined, k: string): T | undefined =>
    o != null && Object.hasOwn(o, k) ? o[k] : undefined;

// --- effects -----------------------------------------------------------------

/** (providerId, merged config, resolved message) → the sender's result text.
 *  Throws the sender's error message. */
export type SendFn = (provider: string, config: Record<string, string>, message: string) => Promise<string>;
export type ModelFn = (req: Request) => Promise<Turn>;
/** The first argument routes an agent's granted-tool call to the local memory
 *  store instead of an MCP server. Throws the tool's error message. */
export type ToolFn = (isMemory: boolean, entryId: string, toolName: string, input: string) => Promise<string>;

/** One whole Saturn Agent turn — session lookup, tool loop and transcript —
 *  behind one call, so `Request` (whose exact key list six frozen `agent-*`
 *  expected files digest) stays untouched. No signal field: the production
 *  closure captures it, exactly as `send`/`tool` capture the user. */
export type SaturnTurn = {
    /** a chat chip wired into the `session` port — an id, and it wins outright. */
    chat: string | null;
    /** the legacy `config.session` NAME, used only when `chat` is null. The
     *  effect get-or-creates it. */
    session: string;
    /** resolved slug, already defaulted to DEFAULT_MODEL. */
    model: string;
    /** `config.reasoning`, raw. The model client allowlists it (openrouter's
     *  `toReasoningParam`) — anything outside it (including "") leaves the
     *  model default. */
    reasoning: string;
    prompt: string;
};

/** The injected effects. The golden fixtures stub all six; production wires the
 *  real clients in runner.ts.
 *
 *  `history` / `record` are the `agent` node's `session` port, both directions:
 *  (session id) → that chat's window oldest first, and (session id, prompt,
 *  reply) → the exchange appended to it. Two calls rather than one wrapper like
 *  `saturn`, because the agent's own loop — caps, grants, tool routing —
 *  happens BETWEEN them and is graph semantics this file must keep owning. */
export type Effects = {
    send: SendFn;
    model: ModelFn;
    tool: ToolFn;
    saturn: (turn: SaturnTurn) => Promise<string>;
    history: (sessionId: string) => Promise<AgentMessage[]>;
    record: (sessionId: string, prompt: string, reply: string) => Promise<void>;
};

// --- the walk ----------------------------------------------------------------

/** Thrown after the error line is already on the console; unwinds to
 *  runWorkflow. Anything else thrown is a bug and propagates. */
class Abort {}

/** Per-flow-step evaluation state: the memo (a diamond of value edges would
 *  re-evaluate upstream ports exponentially and repeat every warn) and the
 *  value-cycle stack. Local to each step so fan-out branches cannot clobber
 *  each other. */
type EvalCtx = { memo: Map<string, RunValue>; stack: Set<string> };

/** Walks `graph`, streaming console lines into `emit` as they are produced.
 *  `entryNodeIds` is what a cron tick passes (the schedule nodes matching this
 *  minute); null fires every event-category node, which is what a manual/test
 *  run does. Resolves to the value stream [nodeId, portId, text] in evaluation
 *  order, which is the half of the golden fixtures that pins the memo.
 *
 *  `eventPayloads` is the trigger payload per event node, read off its
 *  `payload` port. `registry` is the user's chips (mcp / skill / memory /
 *  variable / session) overlaid on the static catalog; null means "no registry
 *  read", so every chip resolves as deleted — the safe direction. `signal` is
 *  the designer's stop button; null for a cron or event run. */
export async function runWorkflow(
    graph: WorkflowGraph,
    entryNodeIds: string[] | null,
    eventPayloads: Map<string, string> | null,
    registry: Map<string, CatalogEntry> | null,
    emit: (line: ConsoleLine) => void,
    effects: Effects,
    signal: AbortSignal | null,
): Promise<[string, string, string][]> {
    // a graph already in the database must keep running even if some
    // pre-designer writer omitted either list
    const graphNodes = graph.nodes ?? [];
    const edges = graph.edges ?? [];
    const nodes = new Map(graphNodes.map((n) => [n.id, n]));

    let steps = 0;
    let integrationCalls = 0;
    // agent-initiated tool calls, budgeted across the whole run
    const budget = { mcpCalls: 0 };
    // loop nodeId → the item this iteration is on
    const loopValues = new Map<string, RunValue>();
    // await nodeId → flow arrivals so far, in arrival order (the abandoned-
    // barrier warnings are emitted in that order)
    const arrivals = new Map<string, number>();
    let fanOutDepth = 0;
    // a fan-out branch failed. The original set this in a `.catch`, i.e. a
    // microtask, so it stops only a sibling that has *itself* suspended — one
    // that runs straight through never observes it (`fanout-abort-siblings`).
    let branchFailed = false;
    // has the branch now running already suspended? In the original that is
    // "has it awaited a hook"; here it is "has it made an effect call", which is
    // the same set of points. Reset at the start of every branch.
    let suspended = false;
    // "nodeId:portId" → output, for nodes whose value ports are only readable
    // after their flow step ran (an integration's value output, an agent's or
    // await's result)
    const results = new Map<string, string>();
    // every value computed on every output port, in evaluation order — the
    // designer's extract-path picker samples these
    const values: [string, string, string][] = [];

    const warn = (text: string) => emit({ kind: "warn", text });
    const fail = (text: string): Abort => {
        emit({ kind: "error", text });
        return new Abort();
    };
    const cfg = (node: WorkflowNode, field: string): string => own(node.config, field) ?? "";
    // `byKey`: the user's registry entries over the static catalog
    const entry = (type: string): CatalogEntry | undefined => registry?.get(type) ?? own(CATALOG_BY_KEY, type);
    const label = (node: WorkflowNode): string => entry(node.type)?.label ?? node.type;

    // flow outputs may fan out — every edge's target, in graph edge order
    const followFlowAll = (nodeId: string, portId: string): WorkflowNode[] =>
        edges
            .filter((e) => e.kind === "flow" && e.from.nodeId === nodeId && e.from.portId === portId)
            .flatMap((e) => nodes.get(e.to.nodeId) ?? []);
    const incomingValueEdges = (nodeId: string, portId: string) =>
        edges.filter((e) => e.kind === "value" && e.to.nodeId === nodeId && e.to.portId === portId);
    const incomingValueEdge = (nodeId: string, portId: string) =>
        edges.find((e) => e.kind === "value" && e.to.nodeId === nodeId && e.to.portId === portId);
    // an await's join width: every flow edge into its "in" port
    const expectedArrivals = (nodeId: string) =>
        edges.filter((e) => e.kind === "flow" && e.to.nodeId === nodeId && e.to.portId === "in").length;

    function evalInput(node: WorkflowNode, portId: string, ctx: EvalCtx): RunValue {
        const edge = incomingValueEdge(node.id, portId);
        if (!edge) {
            warn(`${label(node)}: input "${portId}" not connected — using ""`);
            return "";
        }
        return evalOutput(edge.from.nodeId, edge.from.portId, ctx);
    }

    function evalOutput(nodeId: string, portId: string, ctx: EvalCtx): RunValue {
        const key = `${nodeId}:${portId}`;
        const hit = ctx.memo.get(key);
        if (hit !== undefined) return hit;
        const value = computeOutput(nodeId, portId, key, ctx);
        ctx.memo.set(key, value);
        values.push([nodeId, portId, String(value)]);
        return value;
    }

    function computeOutput(nodeId: string, portId: string, key: string, ctx: EvalCtx): RunValue {
        const node = nodes.get(nodeId);
        if (!node) return "";
        if (ctx.stack.has(key)) throw fail("value cycle detected");
        ctx.stack.add(key);
        try {
            return computeUncycled(node, portId, key, ctx);
        } finally {
            ctx.stack.delete(key);
        }
    }

    // a port whose value only exists once the node's flow step has run
    function stashed(node: WorkflowNode, portId: string, key: string): string {
        const v = results.get(key);
        if (v !== undefined) return v;
        warn(`${label(node)}: "${portId}" read before the node ran — using ""`);
        return "";
    }

    function computeUncycled(node: WorkflowNode, portId: string, key: string, ctx: EvalCtx): RunValue {
        // the type switch comes first — a node type with value semantics of its
        // own never reaches the category fallbacks
        switch (node.type) {
            case "string":
                return cfg(node, "value");
            case "number": {
                const raw = cfg(node, "value").trim();
                if (raw === "") return 0;
                const n = Number(raw);
                if (Number.isNaN(n)) {
                    warn(`number "${raw}" is not a number — using 0`);
                    return 0;
                }
                return n;
            }
            // legacy: hidden from the toolbox, still resolves for graphs saved
            // before the string/number split
            case "literal": {
                const raw = cfg(node, "value");
                if (cfg(node, "valueType") !== "number") return raw;
                const n = Number(raw);
                if (Number.isNaN(n)) {
                    warn(`literal "${raw}" is not a number — using 0`);
                    return 0;
                }
                return n;
            }
            // && and || short-circuit: b is not evaluated, so it neither warns
            // nor lands in the value stream
            case "and":
                return truthy(evalInput(node, "a", ctx)) && truthy(evalInput(node, "b", ctx));
            case "or":
                return truthy(evalInput(node, "a", ctx)) || truthy(evalInput(node, "b", ctx));
            case "not":
                return !truthy(evalInput(node, "in", ctx));
            case "concat": {
                const a = String(evalInput(node, "a", ctx));
                const b = String(evalInput(node, "b", ctx));
                if (a.length + b.length > MAX_VALUE_CHARS) throw fail(`concat: value over ${MAX_VALUE_CHARS} characters`);
                return a + b;
            }
            case "extract":
                return extract(node, ctx);
            case "loop": {
                const item = loopValues.get(node.id);
                if (item !== undefined) return item;
                warn(`loop "item" read outside an iteration — using ""`);
                return "";
            }
            case "model":
                return cfg(node, "model").trim();
            case "agent":
            case "saturn-agent":
            case "await":
                return stashed(node, portId, key);
        }
        // secret variable boxes emit their opaque sentinel — the real value
        // substitutes server-side at the point of consumption only, so plaintext
        // never enters the interpreter or the logs
        const varId = variableIdFromNodeType(node.type);
        if (varId !== null) {
            const e = entry(node.type);
            if (!e || e.missing) warn(`${label(node)}: variable was deleted — its value will not resolve`);
            return variableSentinel(varId);
        }
        switch (entry(node.type)?.category) {
            // event nodes carry the trigger payload on their sole value output
            case "events":
                return eventPayloads?.get(node.id) ?? "";
            // read-style integration actions stash their result under the
            // declared value output when their flow step runs
            case "integration":
                return stashed(node, portId, key);
            // mcp/skill nodes are grant chips — never evaluated as values
            case "mcp":
            case "skill":
                return "";
            // a memory chip, or a type that is not in the catalog at all (a
            // deleted registry entry, a graph from a newer build)
            default:
                warn(`cannot evaluate output "${portId}" of ${label(node)} — using ""`);
                return "";
        }
    }

    /** Dot-separated path into the JSON on the `value` input. Numbers index
     *  arrays; anything the walk cannot follow (a missing key, a descent into a
     *  scalar, a prototype key) is one warn and "". */
    function extract(node: WorkflowNode, ctx: EvalCtx): RunValue {
        const path = cfg(node, "path").trim();
        const raw = String(evalInput(node, "value", ctx));
        let cur: unknown;
        try {
            cur = JSON.parse(raw);
        } catch {
            warn(`extract: value is not JSON — using ""`);
            return "";
        }
        // an empty path walks nowhere; "".split(".") would yield one empty segment
        for (const seg of path ? path.split(".") : []) {
            // read-only walk, but never traverse prototype chain keys
            if (seg === "__proto__" || seg === "constructor" || seg === "prototype") {
                cur = undefined;
            } else if (Array.isArray(cur)) {
                // a fractional, negative or out-of-range index is simply absent
                cur = cur[Number(seg)];
            } else if (typeof cur === "object" && cur !== null) {
                cur = own(cur as Record<string, unknown>, seg);
            } else {
                cur = undefined;
            }
            if (cur === undefined) {
                warn(`extract: path "${path}" not found — using ""`);
                return "";
            }
        }
        return isScalar(cur) ? cur : JSON.stringify(cur);
    }

    // dispatch a flow output: nothing, one chain, or a fan-out
    async function execFrom(nodeId: string, portId: string, visited: Set<string>): Promise<void> {
        const targets = followFlowAll(nodeId, portId);
        if (targets.length === 1) await execChain(targets[0], new Set(visited));
        else if (targets.length > 1) await fanOut(targets, visited);
    }

    /** Each branch gets a copy of the chain's visited set: a cycle back through
     *  the fan-out is still caught, but branches reconverging on a shared
     *  downstream node are not a false cycle. Branches run sequentially in edge
     *  order — the golden fixtures pin that ordering.
     *
     *  A failing branch does not stop a sibling outright: in the original the
     *  `.catch` that set `branchFailed` was a microtask, and by the time it ran
     *  `.map` had already started every sibling. What it does stop is a sibling
     *  that suspends and comes back — `fanout-abort-siblings` pins the first,
     *  `fanout-suspending-sibling` the second. The first failure unwinds once
     *  they have all run. Fan-out width is uncapped on purpose: the save caps
     *  edge counts and MAX_STEPS bounds total work. */
    async function fanOut(targets: WorkflowNode[], visited: Set<string>): Promise<void> {
        fanOutDepth++;
        let failure: Abort | null = null;
        for (const target of targets) {
            suspended = false; // a branch's synchronous prefix always runs
            try {
                await execChain(target, new Set(visited));
            } catch (e) {
                if (!(e instanceof Abort)) throw e;
                branchFailed = true;
                failure ??= e;
            }
        }
        fanOutDepth--;
        // the enclosing chain awaited this fan-out, so it has suspended too
        suspended = true;
        // once no concurrent chain is left, a partially-arrived await is provably
        // dead (an upstream `if` diverged past it) — warn and reset so a later
        // loop iteration starts a fresh barrier
        if (fanOutDepth === 0 && !branchFailed && !signal?.aborted) {
            for (const [id, arrived] of arrivals) {
                warn(`await never completed (${arrived}/${expectedArrivals(id)} branches)`);
            }
            arrivals.clear();
        }
        if (failure) throw failure;
    }

    async function execChain(start: WorkflowNode, visited: Set<string>): Promise<void> {
        let node: WorkflowNode | undefined = start;
        while (node) {
            if (signal?.aborted) throw fail("run stopped");
            // a sibling branch already failed and printed the error; this branch
            // only notices once it has suspended (see `suspended`)
            if (branchFailed && suspended) throw new Abort();
            if (visited.has(node.id)) throw fail(`flow cycle detected at "${label(node)}"`);
            visited.add(node.id);
            if (++steps > MAX_STEPS) throw fail(`step limit (${MAX_STEPS}) exceeded`);
            const ctx: EvalCtx = { memo: new Map(), stack: new Set() };

            let next: string | null;
            switch (node.type) {
                case "print":
                    execPrint(node, ctx);
                    next = "out";
                    break;
                case "if": {
                    const op = cfg(node, "operator");
                    if (!op) throw fail("if: no operator selected");
                    const a = evalInput(node, "l", ctx);
                    // b_literal is a removed config field kept as a legacy
                    // fallback for pre-rename graphs where r was unconnected
                    const b = incomingValueEdge(node.id, "r") ? evalInput(node, "r", ctx) : cfg(node, "b_literal");
                    next = compare(a, b, op) ? "true" : "false";
                    break;
                }
                case "loop":
                    // each iteration's body walks with a fresh visited set — a
                    // body node is re-entered legitimately, once per item
                    for (const item of toList(evalInput(node, "items", ctx))) {
                        loopValues.set(node.id, item);
                        await execFrom(node.id, "body", new Set());
                        // `await execFrom(…)` suspended in the original even when
                        // the body ran synchronously — an await always yields once
                        suspended = true;
                    }
                    loopValues.delete(node.id);
                    next = "done";
                    break;
                case "await":
                    next = execAwait(node, ctx);
                    break;
                case "agent":
                    await execAgent(node, ctx);
                    next = "out";
                    break;
                case "saturn-agent":
                    await execSaturn(node, ctx);
                    next = "out";
                    break;
                default:
                    switch (entry(node.type)?.category) {
                        // event nodes are entry points; the normal path runs
                        // their "out" via execFrom, so this only fires when a
                        // flow cycle re-enters one
                        case "events":
                            next = "out";
                            break;
                        case "integration":
                            await execIntegration(node, ctx);
                            next = "out";
                            break;
                        // grant chips run only as an agent's grants, never
                        // standalone. A legacy flow edge out of one still
                        // continues the chain.
                        case "mcp":
                        case "skill":
                        case "session":
                            warn(`"${label(node)}" is not executable — skipped`);
                            next = "out";
                            break;
                        // a deleted registry entry, or a node with no flow
                        // semantics at all: nothing to run and nothing to guess
                        // at, so the chain ends — the run itself is fine
                        default:
                            warn(`"${label(node)}" skipped`);
                            next = null;
                    }
            }

            if (next === null) break;
            const targets = followFlowAll(node.id, next);
            if (targets.length > 1) {
                // a fan-out replaces the single-next continuation
                await fanOut(targets, visited);
                node = undefined;
            } else {
                node = targets[0];
            }
        }
    }

    /** Join barrier: every incoming flow edge must arrive. The last arrival
     *  evaluates "values" (edge order) and continues the chain; the others end
     *  there. Returns the next flow port, or null when this branch is done. */
    function execAwait(node: WorkflowNode, ctx: EvalCtx): string | null {
        const expected = expectedArrivals(node.id);
        const arrived = (arrivals.get(node.id) ?? 0) + 1;
        if (arrived < expected) {
            arrivals.set(node.id, arrived);
            return null;
        }
        arrivals.delete(node.id); // a loop re-entry gets a fresh barrier
        const json = JSON.stringify(
            incomingValueEdges(node.id, "values").map((e) => evalOutput(e.from.nodeId, e.from.portId, ctx)),
        );
        results.set(`${node.id}:results`, json);
        values.push([node.id, "results", json]);
        if (expected > 1) emit({ kind: "info", text: `await: ${expected}/${expected} branches — continuing` });
        return "out";
    }

    function execPrint(node: WorkflowNode, ctx: EvalCtx): void {
        const msg = cfg(node, "message");
        // a connected "message" edge overrides the literal; graphs saved before
        // the port/field merge wired a "value" port instead — honor it with the
        // old prefix-concat semantics
        const overridden = !!incomingValueEdge(node.id, "message");
        const legacy = !overridden && !!incomingValueEdge(node.id, "value");
        const value = overridden
            ? String(evalInput(node, "message", ctx))
            : legacy
              ? String(evalInput(node, "value", ctx))
              : "";
        if ((overridden || legacy) && value.startsWith("data:image/")) {
            if (legacy && msg) emit({ kind: "print", text: msg });
            emit({ kind: "image", text: value });
        } else if (legacy) {
            emit({ kind: "print", text: msg ? `${msg} ${value}` : value });
        } else {
            emit({ kind: "print", text: overridden ? value : msg });
        }
    }

    /** A single-edge grant port (`memory`, `session`): the chip's uuid, taken
     *  from the first edge that resolves to a LIVE chip of that category. The
     *  designer replaces the old edge on connect, but a hand-authored graph may
     *  wire several, and the port id doubles as the category — a chip node's
     *  category IS its port name for both of these. */
    function singleGrant(
        node: WorkflowNode,
        port: "memory" | "session",
        parse: (type: string) => string | null,
        what: string,
    ): string | null {
        for (const edge of incomingValueEdges(node.id, port)) {
            const src = nodes.get(edge.from.nodeId);
            const e = src && entry(src.type);
            const id = src && e && !e.missing && e.category === port ? parse(src.type) : null;
            if (id !== null) return id;
            warn(`agent: ${port} edge from "${src ? label(src) : edge.from.nodeId}" — ${what} unavailable, skipping`);
        }
        return null;
    }

    /** The agent node. Grants resolve statically from each connected chip
     *  node's TYPE, never by evaluating it as a value, and there is NO config
     *  fallback — a legacy `config.tools`/`config.skills` grants nothing. The
     *  loop itself is `runLoop`; everything here is edge resolution. */
    async function execAgent(node: WorkflowNode, ctx: EvalCtx): Promise<void> {
        // anything other than "image" (incl. legacy "plan") runs as text
        const outputImage = cfg(node, "output") === "image";

        const tools: ToolRef[] = [];
        const seenTools = new Set<string>();
        for (const edge of incomingValueEdges(node.id, "tools")) {
            const src = nodes.get(edge.from.nodeId);
            // the source must resolve to a LIVE mcp chip entry: retired per-tool
            // types still parse but render "(deleted)" and must grant nothing
            const e = src && entry(src.type);
            const isChip = !!e && !e.missing && e.category === "mcp" && typeof e.toolName === "string";
            const ref = src && isChip ? toolRefFromNodeType(src.type) : null;
            if (!src || !ref) {
                warn(`agent: tool edge from "${src ? label(src) : edge.from.nodeId}" is not an MCP server — ignored`);
                continue;
            }
            if (ref.toolName === ALL_TOOLS) {
                const exclude = parseToolExclusions(cfg(src, "exclude"));
                if (exclude === null) {
                    warn(`agent: "${label(src)}" has an invalid tool selection — granting all enabled tools`);
                } else {
                    ref.exclude = exclude;
                }
            }
            // exclusions belong in the key: two nodes of one server with
            // different prunes must both reach the server, whose per-tool dedup
            // unions them
            const dedupKey = `${ref.entryId}:${ref.toolName}:${[...ref.exclude].sort().join("\0")}`;
            if (seenTools.has(dedupKey)) continue;
            seenTools.add(dedupKey);
            tools.push(ref);
        }
        if (tools.length > MAX_GRANTED_TOOLS) {
            warn(`agent: ${tools.length} tool grants over the cap (${MAX_GRANTED_TOOLS}) — using the first ${MAX_GRANTED_TOOLS}`);
            tools.length = MAX_GRANTED_TOOLS;
        }

        const skillIds: string[] = [];
        for (const edge of incomingValueEdges(node.id, "skills")) {
            const src = nodes.get(edge.from.nodeId);
            const id = src ? skillIdFromNodeType(src.type) : null;
            if (id === null) {
                warn(`agent: skill edge from "${src ? label(src) : edge.from.nodeId}" is not a skill — ignored`);
                continue;
            }
            if (!skillIds.includes(id)) skillIds.push(id);
        }
        if (skillIds.length > MAX_GRANTED_SKILLS) {
            warn(`agent: ${skillIds.length} skill grants over the cap (${MAX_GRANTED_SKILLS}) — using the first ${MAX_GRANTED_SKILLS}`);
            skillIds.length = MAX_GRANTED_SKILLS;
        }

        // both single-edge chip ports: memory (one store) and session (one chat)
        const memoryId = singleGrant(node, "memory", memoryIdFromNodeType, "memory store");
        const sessionId = singleGrant(node, "session", sessionIdFromNodeType, "chat");

        if (outputImage && (tools.length || memoryId !== null)) {
            warn("agent: image output doesn't support tools — grants ignored for this run");
        }
        const userText = String(evalInput(node, "prompt", ctx));
        if (userText.startsWith("data:image/")) {
            warn("agent: prompt is image data — image inputs aren't supported");
        }
        // a connected system node wins over the node's system-prompt button, and
        // a connected model node over the config literal — in THAT order: both
        // land in the value stream, which the golden fixtures pin.
        const system = incomingValueEdge(node.id, "system") ? String(evalInput(node, "system", ctx)) : cfg(node, "system");
        const model = (incomingValueEdge(node.id, "model") ? String(evalInput(node, "model", ctx)) : cfg(node, "model")).trim();
        // a session chip makes this agent's conversation outlive the run: the
        // chat's window seeds the transcript, and `runLoop` appends this turn's
        // user message onto it. Deliberately NOT a field on `Request` — the six
        // frozen `agent-*` expected files digest that object's key list.
        let messages: AgentMessage[] = [];
        if (sessionId !== null) {
            try {
                messages = await effects.history(sessionId);
                emit({ kind: "info", text: `agent: chat has ${messages.length} prior message(s)` });
            } catch (e) {
                warn(`agent: chat unreadable (${errMsg(e)}) — starting fresh`);
            }
        }
        const req: Request = {
            model,
            system,
            skillIds,
            tools: outputImage ? [] : tools,
            // image runs are single-turn — memory tools can't fire
            memoryId: outputImage ? null : memoryId,
            messages,
            outputImage,
            reasoning: own(node.config, "reasoning") ?? null,
        };

        let result: string;
        try {
            result = await runLoop(req, userText, budget, emit, effects.model, effects.tool, signal);
        } catch (e) {
            throw fail(errMsg(e));
        } finally {
            suspended = true; // every model turn is a suspension point
        }
        // the other half of the session port. A failed append is a warning, not
        // an abort: the turn happened and its result is still the node's output.
        // An image result is stored as its description — a data URL in a chat
        // transcript is megabytes the next run would re-send.
        if (sessionId !== null) {
            const stored = result.startsWith("data:image/") ? describeImage(result) : result;
            try {
                await effects.record(sessionId, userText, stored);
            } catch (e) {
                warn(`agent: chat not updated (${errMsg(e)})`);
            }
        }
        results.set(`${node.id}:result`, result);
        values.push([node.id, "result", result]);
    }

    /** Saturn Agent as a node: no system prompt, no grants beyond the chat it
     *  runs in — it *is* the chat, with Saturn's own prompt, tools and memory.
     *  Both defaults live here rather than in the effect so the golden fixtures
     *  pin them (`saturn-agent`'s second node leaves both config fields blank).
     *
     *  Chat and model are both port-first, config-fallback. `config.session` and
     *  `config.model` no longer have inputs on the node — the ports replaced
     *  them — but they are still read, exactly like `if`'s `b_literal`: a graph
     *  saved before the ports existed carries those keys and must keep running.
     *  The chat id resolves statically from the chip's node type through the
     *  same `singleGrant` the `agent` node uses. */
    // ponytail: a graph still carrying config.session binds by NAME, so renaming
    // that chat in its dropdown orphans the node onto a fresh session of the old
    // name; and the console line below prints the chip's uuid rather than its
    // title when the port is wired. Upgrade both by resolving the source chip's
    // catalog label here.
    async function execSaturn(node: WorkflowNode, ctx: EvalCtx): Promise<void> {
        const lbl = label(node);
        const session = cfg(node, "session").trim() || "workflow";
        const chat = singleGrant(node, "session", sessionIdFromNodeType, "chat");
        const prompt = String(evalInput(node, "prompt", ctx));
        // a connected model node wins over the config literal, exactly as it does
        // on the `agent` node — and evaluated AFTER the prompt for the same
        // reason: both land in the value stream, which the golden fixtures pin
        const model =
            (incomingValueEdge(node.id, "model") ? String(evalInput(node, "model", ctx)) : cfg(node, "model")).trim() ||
            DEFAULT_MODEL;

        emit({ kind: "info", text: `${lbl}: calling ${model} (${chat ?? session})…` });
        let text: string;
        try {
            text = await effects.saturn({ chat, session, model, reasoning: cfg(node, "reasoning"), prompt });
        } catch (e) {
            throw fail(`${lbl}: ${errMsg(e)}`);
        } finally {
            suspended = true; // the turn is the branch's suspension point
        }
        emit({ kind: "info", text: truncate(`${lbl} → ${text}`) });
        results.set(`${node.id}:result`, text);
        values.push([node.id, "result", text]);
    }

    async function execIntegration(node: WorkflowNode, ctx: EvalCtx): Promise<void> {
        if (++integrationCalls > MAX_INTEGRATION_CALLS) {
            throw fail(`integration call limit (${MAX_INTEGRATION_CALLS}) exceeded for one run`);
        }
        const e = entry(node.type)!; // the caller matched its category

        // every config field has a same-id value port that overrides the literal
        // when connected; iterate the catalog fields (not node.config) so stale
        // saved keys cannot invent ports. message stays a separate param.
        const config = { ...node.config };
        for (const f of e.config ?? []) {
            if (f.id !== "message" && incomingValueEdge(node.id, f.id)) {
                config[f.id] = String(evalInput(node, f.id, ctx));
            }
        }
        // message is a separate sender argument, not a config key — a connected
        // port overrides the literal exactly as the config fields do
        const message = incomingValueEdge(node.id, "message") ? String(evalInput(node, "message", ctx)) : cfg(node, "message");

        // read-style actions declare a value output; the sender's result is
        // stashed under it
        const valueOut = e.outputs.find((o) => o.kind === "value")?.id;
        emit({ kind: "info", text: `${valueOut ? "running" : "sending via"} ${e.label}…` });

        let text: string;
        try {
            text = await effects.send(integrationProviderId(node.type), config, message);
        } catch (err) {
            // a stop that cut the send short is the stop, not a send failure
            throw fail(signal?.aborted ? "run stopped" : `${e.label}: ${errMsg(err)}`);
        } finally {
            suspended = true; // the send is the branch's suspension point
        }
        emit({ kind: "info", text: truncate(`${e.label} → ${text || "(empty)"}`) });
        if (valueOut !== undefined) {
            results.set(`${node.id}:${valueOut}`, text);
            values.push([node.id, valueOut, text]);
        }
    }

    const entries = entryNodeIds
        ? entryNodeIds.flatMap((id) => nodes.get(id) ?? [])
        : graphNodes.filter((n) => entry(n.type)?.category === "events");
    if (entries.length === 0) {
        emit({ kind: "error", text: "no event node — add a 'scheduled to run' block from the toolbox" });
        return values;
    }

    emit({ kind: "info", text: "▶ run started" });
    // event nodes are independent entry points — like a fan-out, one aborting
    // does not stop the others from running, but it does abort the run
    let aborted = false;
    for (const e of entries) {
        // like a fan-out branch, an entry point's synchronous prefix always runs
        suspended = false;
        try {
            await execFrom(e.id, "out", new Set());
        } catch (err) {
            if (!(err instanceof Abort)) throw err;
            aborted = true;
        }
    }
    if (aborted) {
        // a user stop already printed "run stopped" — skip the extra line
        if (!signal?.aborted) emit({ kind: "error", text: "run aborted" });
        return values;
    }
    emit({ kind: "info", text: `run finished (${steps} steps)` });
    return values;
}
