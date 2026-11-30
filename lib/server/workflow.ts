// The save-time half of `lib/workflow.ts`: the absolute graph caps and the
// shape guard the designer's autosave has to pass. Port of
// src-tauri/src/workflow.rs.
//
// PARTIAL — wave 1 ports ONLY the save-time gate below (`checkGraph`,
// `isWorkflowGraph`, the caps), because store.ts calls it on every graph write
// and that must work today. `validateGraphStrict`, `fillCoords` and the
// `fixtures/validation.json` golden test are ported into THIS file in a later
// wave; `STAR_EVENT_KEY` already lives in lib/workflow.ts — import it.
//
// The *runtime* graph model lives in `interpreter.ts` and is deliberately
// lenient — it ignores unknown fields, tolerates duplicate node ids and never
// looks at `x`/`y`, because a graph that is already in the database must keep
// running. This module is the other end: it decides what is allowed to get
// *into* the database in the first place, so it is strict about exactly the
// things a designer bug or a hand-written graph could break.
//
// It also owns `validateGraphStrict`, the *deep* validator the designer's issues
// panel and Saturn's `save_graph` tool both read. `checkGraph` still gates every
// save on its own — the designer autosaves half-wired graphs constantly, so a
// strict finding is advice, never a rejection.

// absolute caps — they were never per-plan, so the tier deletion leaves them
export const MAX_NODES = 300;
export const MAX_EDGES = 600;
export const MAX_GRAPH_JSON = 262_144;
const MAX_NODE_TYPE_LENGTH = 128;

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => typeof x === "object" && x !== null && !Array.isArray(x);

/** `{nodeId, portId}`, both strings. Port *ids* are not checked: registry node
 *  types resolve per-user at read time, so nothing here can know their port
 *  lists. */
const isPortRef = (x: unknown) =>
    isObj(x) && typeof x.nodeId === "string" && typeof x.portId === "string";

/**
 * The whole save-time gate — shape, then the two count caps, then the
 * serialized-size cap — returning the JSON to store. Every write to
 * `workflow.graph` goes through this: `setGraph` for the designer's autosave and
 * `createWorkflowWith` for a create that carries one. A path that skipped it
 * would land a row the runner cannot walk.
 */
export function checkGraph(g: unknown): string {
    if (!isWorkflowGraph(g)) throw new Error("Invalid graph");
    if (g.nodes.length > MAX_NODES || g.edges.length > MAX_EDGES) throw new Error("Graph too large");
    const json = JSON.stringify(g);
    if (json.length > MAX_GRAPH_JSON) throw new Error("Graph too large");
    return json;
}

/**
 * Port of `isWorkflowGraph`. Node *types* are not validated against the catalog
 * on purpose — an unknown type renders as an inert "(deleted)" placeholder, and
 * rejecting them would brick every saved graph the moment a registry entry is
 * removed or a catalog entry is retired.
 */
export function isWorkflowGraph(g: unknown): g is { nodes: unknown[]; edges: unknown[] } {
    if (!isObj(g) || !Array.isArray(g.nodes) || !Array.isArray(g.edges)) return false;

    const nodeIds = new Set<string>();
    for (const n of g.nodes) {
        if (!isObj(n) || typeof n.id !== "string") return false;
        if (nodeIds.has(n.id)) return false; // duplicate node id
        nodeIds.add(n.id);
        if (typeof n.type !== "string" || n.type.length > MAX_NODE_TYPE_LENGTH) return false;
        // finite, not merely present: JSON cannot carry NaN, but a graph can
        // also arrive from an MCP tool call one day
        if (!Number.isFinite(n.x) || !Number.isFinite(n.y)) return false;
        // every config value is a string — numbers and booleans are written as
        // "20" / "true", and the interpreter reads config values as strings
        if (!isObj(n.config) || Object.values(n.config).some((v) => typeof v !== "string")) return false;
    }

    for (const e of g.edges) {
        if (!isObj(e) || typeof e.id !== "string") return false;
        if (!isPortRef(e.from) || !isPortRef(e.to)) return false;
        // dangling edge
        if (!nodeIds.has((e.from as Obj).nodeId as string) || !nodeIds.has((e.to as Obj).nodeId as string)) return false;
        if (e.kind !== "flow" && e.kind !== "value") return false;
    }
    return true;
}
