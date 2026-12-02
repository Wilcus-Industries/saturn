// The save-time half of `lib/workflow.ts`: the absolute graph caps and the
// shape guard the designer's autosave has to pass. Port of
// the desktop app's workflow.rs.
//
// The *runtime* graph model lives in `interpreter.ts` and is deliberately
// lenient — it ignores unknown fields, tolerates duplicate node ids and never
// looks at `x`/`y`, because a graph that is already in the database must keep
// running. This module is the other end: it decides what is allowed to get
// *into* the database in the first place, so it is strict about exactly the
// things a designer bug or a hand-written graph could break.
//
// It also owns `validateGraphStrict`, the *deep* validator the designer's issues
// panel and Saturn's `validate_graph` / `save_graph` tools all read, and
// `validateGraph`, which builds its `byKey` from the database (static catalog +
// the user's registry + one chip per chat) rather than taking it from a caller.
// That is what makes the designer and the run pipeline *unable* to disagree
// about one graph; there is no client-side copy. `checkGraph` still gates every
// save on its own — the designer autosaves half-wired graphs constantly, so a
// strict finding is advice, never a rejection.
//
// `fixtures/validation.json` is its frozen specification: 30 cases captured
// from the TypeScript `validateGraphStrict` before it was deleted, asserted
// whole by `workflow.test.ts`. The oracle is gone, so a diff means this port is
// wrong unless the semantics were deliberately changed in the same commit.

import { MAX_GRANTED_SKILLS, MAX_GRANTED_TOOLS, parseToolExclusions } from "@/lib/agent";
import { isValidCron } from "@/lib/cron";
import { buildUserCatalog } from "@/lib/registry";
import { STATIC_VALUE_TYPES } from "@/lib/server/events";
import { getUserRegistry } from "@/lib/server/registry";
import { sessionCatalog } from "@/lib/server/saturn";
import { has, Secret } from "@/lib/server/secrets";
import {
    CATALOG,
    chipKind,
    STAR_EVENT_KEY,
    type CatalogEntry,
    type ValidationIssue,
    type WorkflowGraph,
    type WorkflowNode,
} from "@/lib/workflow";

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

// --- deep validation --------------------------------------------------------

const EVENT_PREFIX = "event:";
const INTEGRATION_PREFIX = "integration:";
const HTTP_REQUEST_KEY = "integration:http-request";

/** The flat `errors`/`warnings` arrays are derived from `issues` in push order,
 *  so every consumer sees the same strings in the same order. */
export type Validation = { errors: string[]; warnings: string[]; issues: ValidationIssue[] };

// `requiredConfig` is generated into catalog.json from lib/integrations.ts's
// descriptors; the client-side CatalogEntry type does not declare it
type Entry = CatalogEntry & { requiredConfig?: string[] };

const finding = (level: ValidationIssue["level"], message: string, nodeId?: string, edgeId?: string): ValidationIssue => ({
    level,
    message,
    ...(nodeId === undefined ? {} : { nodeId }),
    ...(edgeId === undefined ? {} : { edgeId }),
});

const cfg = (node: WorkflowNode, field: string): string => (Object.hasOwn(node.config, field) ? node.config[field] : "");

/**
 * The runtime graph model, i.e. what the interpreter's lenient read accepts:
 * `nodes`/`edges` default to empty, a node needs `id` + `type` and string
 * config values, an edge needs string port refs and a string `kind`, `id`
 * defaults to "". Unknown fields — `x`/`y` included — are ignored.
 */
function asGraph(g: unknown): WorkflowGraph | null {
    if (!isObj(g)) return null;
    // absent defaults; `null` is malformed, as serde's `#[serde(default)]` had it
    const nodes = g.nodes === undefined ? [] : g.nodes;
    const edges = g.edges === undefined ? [] : g.edges;
    if (!Array.isArray(nodes) || !Array.isArray(edges)) return null;
    const configOk = (c: unknown) => c === undefined || (isObj(c) && Object.values(c).every((v) => typeof v === "string"));
    const nodesOk = nodes.every(
        (n) => isObj(n) && typeof n.id === "string" && typeof n.type === "string" && configOk(n.config),
    );
    const edgesOk = edges.every(
        (e) =>
            isObj(e) &&
            (e.id === undefined || typeof e.id === "string") &&
            isPortRef(e.from) &&
            isPortRef(e.to) &&
            typeof e.kind === "string",
    );
    if (!nodesOk || !edgesOk) return null;
    return {
        nodes: nodes.map((n: Obj) => ({ ...n, config: n.config ?? {} }) as WorkflowNode),
        edges: edges.map((e: Obj) => ({ ...e, id: e.id ?? "" }) as WorkflowGraph["edges"][number]),
    };
}

/**
 * Integration and event nodes both fail at run time without their required
 * config; a connected value port overrides the literal, so a port-fed field is
 * fine. One rule, spelled twice in the TypeScript — but the two run at
 * different points in push order, so this is a helper, not a merged pass.
 */
function missingRequiredConfig(
    nodes: WorkflowNode[],
    prefix: string,
    byKey: Map<string, Entry>,
    fedPorts: Set<string>,
): ValidationIssue[] {
    const out: ValidationIssue[] = [];
    for (const node of nodes) {
        if (!node.type.startsWith(prefix)) continue;
        // an unresolvable type is already covered by the unknown-type warning
        const entry = byKey.get(node.type);
        if (!entry) continue;
        for (const field of entry.requiredConfig ?? []) {
            if (cfg(node, field).trim() === "" && !fedPorts.has(`${node.id}:${field}`)) {
                out.push(finding("warning", `${entry.label} "${node.id}" has no ${field} — the run will fail`, node.id));
            }
        }
    }
    return out;
}

/**
 * Deep validation for graphs authored without the designer's UI guardrails.
 * Errors are states the canvas cannot produce (bad ports, kind mismatches,
 * duplicate edges, fan-in on a single-edge value input, a chip wired into a
 * mismatched `accepts` port, more than one event node); warnings are
 * legal-but-probably-unintended states.
 *
 * `githubLinked === false` means no GitHub PAT is stored, which only
 * `github-star` cares about. `null` leaves star nodes unwarned.
 */
export function validateGraphStrict(g: unknown, byKey: Map<string, Entry>, githubLinked: boolean | null): Validation {
    const issues: ValidationIssue[] = [];
    const done = (): Validation => ({
        errors: issues.filter((i) => i.level === "error").map((i) => i.message),
        warnings: issues.filter((i) => i.level === "warning").map((i) => i.message),
        issues,
    });
    // Unreachable from the saturn tools: their graph goes through `checkGraph`
    // first. The designer's `validate_graph` RPC argument is untrusted, so this
    // is its shape guard. Reusing that gate's message rather than inventing a
    // second vocabulary for the same failure.
    const graph = asGraph(g);
    if (!graph) {
        issues.push(finding("error", "Invalid graph"));
        return done();
    }

    // `byKey` minus the "(deleted)" placeholders. An unresolved type is simply
    // absent from the server map — the designer synthesizes a placeholder entry
    // so the node still renders, and `known` rejects it on `missing` anyway, so
    // the two spellings are the same thing here.
    const known = (node: WorkflowNode): Entry | undefined => {
        const e = byKey.get(node.type);
        return e && !e.missing ? e : undefined;
    };

    for (const node of graph.nodes) {
        if (!known(node)) {
            issues.push(
                finding(
                    "warning",
                    `node "${node.id}" has unknown type "${node.type}" — it renders as an inert (deleted) placeholder`,
                    node.id,
                ),
            );
        }
    }

    // entry points are event-category nodes; a workflow must have exactly one —
    // none can never trigger, two+ is disallowed (the designer permits one)
    const eventCount = graph.nodes.filter((n) => known(n)?.category === "events").length;
    if (eventCount === 0) {
        issues.push(finding("warning", "no event node — add a 'scheduled to run' block so the workflow can trigger"));
    } else if (eventCount > 1) {
        issues.push(finding("error", `a workflow may have only one event node, but this graph has ${eventCount}`));
    }

    // a schedule node with a blank/invalid cron never fires
    for (const node of graph.nodes) {
        if (node.type !== "schedule") continue;
        const cron = cfg(node, "cron").trim();
        if (cron === "") {
            issues.push(finding("warning", `schedule node "${node.id}" has no cron — it will never fire`, node.id));
        } else if (!isValidCron(cron.split(/\s+/))) {
            issues.push(
                finding("warning", `schedule node "${node.id}" has an invalid cron "${cron}" — it will never fire`, node.id),
            );
        }
    }

    const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
    const seen = new Set<string>();
    const valueInDegree = new Map<string, number>();
    for (const edge of graph.edges) {
        // DIVERGENCE (docs/open-decisions.md §2.9): the TypeScript asserted both
        // endpoints resolve and threw a TypeError when one did not, so no golden
        // case can arbitrate this. `checkGraph` rejects a dangling edge at save
        // time, so skipping it is the branch that cannot be reached.
        const fromNode = nodeById.get(edge.from.nodeId);
        const toNode = nodeById.get(edge.to.nodeId);
        if (!fromNode || !toNode) continue;
        const label = `edge "${edge.id}" (${edge.from.nodeId}.${edge.from.portId} → ${edge.to.nodeId}.${edge.to.portId})`;

        if (edge.from.nodeId === edge.to.nodeId) {
            issues.push(finding("error", `${label}: a node cannot connect to itself`, undefined, edge.id));
            continue;
        }
        const dupKey = `${edge.from.nodeId}.${edge.from.portId}>${edge.to.nodeId}.${edge.to.portId}`;
        if (seen.has(dupKey)) {
            issues.push(finding("error", `${label}: duplicate edge`, undefined, edge.id));
            continue;
        }
        seen.add(dupKey);

        // edges anchored on unknown-type nodes can't be port-checked
        // (placeholders have no ports) — the unknown-type warning covers them
        const fromEntry = known(fromNode);
        const toEntry = known(toNode);
        if (!fromEntry || !toEntry) continue;
        const fromPort = fromEntry.outputs.find((p) => p.id === edge.from.portId);
        if (!fromPort) {
            issues.push(
                finding("error", `${label}: "${fromNode.type}" has no output port "${edge.from.portId}"`, undefined, edge.id),
            );
            continue;
        }
        const toPort = toEntry.inputs.find((p) => p.id === edge.to.portId);
        if (!toPort) {
            issues.push(
                finding("error", `${label}: "${toNode.type}" has no input port "${edge.to.portId}"`, undefined, edge.id),
            );
            continue;
        }
        if (fromPort.kind !== toPort.kind || edge.kind !== fromPort.kind) {
            issues.push(
                finding(
                    "error",
                    `${label}: port kinds don't match (${fromPort.kind} output → ${toPort.kind} input, edge kind "${edge.kind}")`,
                    undefined,
                    edge.id,
                ),
            );
            continue;
        }
        // grant-chip gating (mirrors canConnect): an accepts port takes only its
        // chip kind (hard error); a chip output wired into an ordinary value
        // input grants nothing (warning — old graphs may carry these)
        const srcChip = chipKind(fromEntry);
        if (toPort.accepts) {
            if (srcChip !== toPort.accepts) {
                issues.push(
                    finding(
                        "error",
                        `${label}: input "${toPort.id}" accepts only ${toPort.accepts} grant-chip nodes`,
                        undefined,
                        edge.id,
                    ),
                );
                continue;
            }
        } else if (srcChip) {
            issues.push(
                finding(
                    "warning",
                    `${label}: ${srcChip} nodes only grant agents — this edge into an ordinary value input is ignored`,
                    undefined,
                    edge.id,
                ),
            );
        }
        if (toPort.kind === "value" && !toPort.multi) {
            const inKey = `${edge.to.nodeId}.${edge.to.portId}`;
            const count = (valueInDegree.get(inKey) ?? 0) + 1;
            valueInDegree.set(inKey, count);
            // ponytail: `== 2`, not `>= 2` — verbatim from the TypeScript. The
            // third edge into an already-reported input adds no information, so
            // one message per over-subscribed port is the intent, not a bug.
            if (count === 2) {
                issues.push(
                    finding(
                        "error",
                        `input ${inKey} has multiple incoming value edges — this value input accepts one edge`,
                        edge.to.nodeId,
                        edge.id,
                    ),
                );
            }
        }
    }

    // grants are edges from chip nodes into the tools/skills ports; config.model
    // stays a fallback when the model port is unwired
    for (const node of graph.nodes) {
        if (node.type !== "agent") continue;
        const hasModelEdge = graph.edges.some(
            (e) => e.to.nodeId === node.id && e.to.portId === "model" && e.kind === "value",
        );
        if (!hasModelEdge && cfg(node, "model").trim() === "") {
            issues.push(finding("warning", `agent "${node.id}" has no model — the run will fail`, node.id));
        }
        const grants = (port: string) => graph.edges.filter((e) => e.to.nodeId === node.id && e.to.portId === port).length;
        for (const [port, cap, what] of [
            ["tools", MAX_GRANTED_TOOLS, "tool"],
            ["skills", MAX_GRANTED_SKILLS, "skill"],
        ] as const) {
            if (grants(port) > cap) {
                issues.push(
                    finding(
                        "warning",
                        `agent "${node.id}" has more than ${cap} ${what} grants — extras are dropped at run time`,
                        node.id,
                    ),
                );
            }
        }
    }

    // mcp server nodes: config.exclude prunes the tool grant per node — a
    // malformed value is ignored at run time (all enabled tools granted), and
    // excluded names the server doesn't have are harmless but likely typos
    for (const node of graph.nodes) {
        const entry = known(node);
        // a computer chip is a "tool" chip too, but has no exclude to prune
        if (!entry || entry.category !== "mcp" || chipKind(entry) !== "tool") continue;
        const exclude = parseToolExclusions(cfg(node, "exclude"));
        if (!exclude) {
            issues.push(
                finding(
                    "warning",
                    `mcp node "${node.id}": exclude is not a JSON array of tool names — ignored, all enabled tools granted`,
                    node.id,
                ),
            );
            continue;
        }
        for (const name of exclude) {
            if (!(entry.tools ?? []).some((t) => t.name === name)) {
                issues.push(
                    finding(
                        "warning",
                        `mcp node "${node.id}": excluded tool "${name}" doesn't exist on ${entry.label} — ignored`,
                        node.id,
                    ),
                );
            }
        }
    }

    // a connected value port overrides the literal, so a port-fed field is fine
    const fedPorts = new Set(graph.edges.filter((e) => e.kind === "value").map((e) => `${e.to.nodeId}:${e.to.portId}`));
    issues.push(...missingRequiredConfig(graph.nodes, INTEGRATION_PREFIX, byKey, fedPorts));

    // http request headers must be a JSON object of strings — a literal that
    // isn't (and no port feeding it) fails the send at run time
    for (const node of graph.nodes) {
        if (node.type !== HTTP_REQUEST_KEY) continue;
        const headers = cfg(node, "headers").trim();
        if (headers === "" || fedPorts.has(`${node.id}:headers`)) continue;
        let ok = false;
        try {
            const v: unknown = JSON.parse(headers);
            ok = isObj(v) && Object.values(v).every((x) => typeof x === "string");
        } catch {
            // not JSON at all — same warning
        }
        if (!ok) {
            // ponytail: a comma where every sibling message uses an em dash —
            // verbatim from the TypeScript, which `validation.json` pins.
            issues.push(
                finding("warning", `http request "${node.id}" headers is not a JSON object of strings, the run will fail`, node.id),
            );
        }
    }

    issues.push(...missingRequiredConfig(graph.nodes, EVENT_PREFIX, byKey, fedPorts));

    // Only star needs the PAT. Its page-1 stargazers fetch deliberately skips
    // if-none-match, so it cannot 304, and ~120 counted requests/hour overruns
    // GitHub's 60/hr unauthenticated budget — which parks every other watch too.
    // github.ts's `Resource` pollable rule is the guard that enforces it.
    if (githubLinked === false) {
        for (const node of graph.nodes) {
            if (node.type !== STAR_EVENT_KEY) continue;
            const label = byKey.get(node.type)?.label ?? node.type;
            issues.push(
                finding(
                    "warning",
                    `${label} "${node.id}" needs a GitHub token — without one it is not polled at all; add one in settings`,
                    node.id,
                ),
            );
        }
    }

    // event config is read statically by the always-on listeners before any run
    // (events.ts), so only variable/string/number sources can feed an event
    // config port — a dynamic source silently resolves to blank
    for (const edge of graph.edges) {
        if (edge.kind !== "value") continue;
        const toNode = nodeById.get(edge.to.nodeId);
        if (!toNode || !toNode.type.startsWith(EVENT_PREFIX) || !byKey.has(toNode.type)) continue;
        const src = nodeById.get(edge.from.nodeId);
        if (!src) continue;
        // unknown-type warning already covers an unresolvable source
        const srcEntry = known(src);
        if (!srcEntry) continue;
        if (srcEntry.category !== "variable" && !STATIC_VALUE_TYPES.includes(src.type)) {
            // ponytail: "a {label}" with no article agreement — "is fed by a
            // agent node" — verbatim from the TypeScript.
            issues.push(
                finding(
                    "warning",
                    `event node "${toNode.id}": port "${edge.to.portId}" is fed by a ${srcEntry.label} node — event config resolves before any run, so only variable/string/number sources apply; this edge is ignored`,
                    toNode.id,
                    edge.id,
                ),
            );
        }
    }

    return done();
}

/**
 * Every `byKey` map: the static catalog, the user's registry entries over it,
 * and one chip per chat. Port of saturn.rs's `by_key` (the same three-way merge
 * main.rs's `validate_graph` command inlined) — built here, from the database,
 * so no caller can hand the validator a different one.
 */
export async function byKey(userId: string): Promise<Map<string, CatalogEntry>> {
    const rows = await getUserRegistry(userId);
    return new Map([
        ...CATALOG.map((e) => [e.key, e] as const),
        ...buildUserCatalog(rows).map((e) => [e.key, e] as const),
        ...(await sessionCatalog(userId)),
    ]);
}

/**
 * The `validate_graph` command body, and what Saturn's `validate_graph` /
 * `save_graph` tools call: deep validation against this user's own `byKey` and
 * whether they have a GitHub PAT. Advisory only — saves keep `checkGraph` and
 * nothing more.
 */
export async function validateGraph(userId: string, graph: unknown): Promise<Validation> {
    return validateGraphStrict(graph, await byKey(userId), await has(userId, Secret.GithubPat));
}

// --- layout -----------------------------------------------------------------

const COL_W = 264;
const ROW_H = 168;

/**
 * Places a graph whose author could not know where anything goes — Saturn's
 * `save_graph` tool, which tells the model to omit `x`/`y`. Column = longest
 * path over all edges, so every node sits right of everything feeding it; row =
 * its index within that column. Mutates `g` in place.
 *
 * **All-or-nothing:** a graph already carrying every coordinate is trusted
 * verbatim, so `get_workflow` → edit → `save_graph` never scrambles an
 * arrangement the user dragged into place.
 */
// ponytail: fixed 264×168 spacing, no node-size measurement. geometry.ts's
// nodeWidth/nodeHeight pull in text metrics, chip sizes and the agent's
// port-count width — porting them makes the server a second source of truth for
// node metrics, which CLAUDE.md gives to geometry.ts alone. Tall nodes can
// overlap; the user drags them. Port the metrics only if it reads badly.
export function fillCoords(g: unknown): void {
    if (!isObj(g) || !Array.isArray(g.nodes)) return;
    const nodes: unknown[] = g.nodes;
    const placed = (n: unknown, k: string) => isObj(n) && Number.isFinite(n[k]);
    if (nodes.every((n) => placed(n, "x") && placed(n, "y"))) return;

    const preds = new Map<string, string[]>();
    for (const e of Array.isArray(g.edges) ? g.edges : []) {
        const from = isObj(e) && isObj(e.from) ? e.from.nodeId : undefined;
        const to = isObj(e) && isObj(e.to) ? e.to.nodeId : undefined;
        if (typeof from === "string" && typeof to === "string") preds.set(to, [...(preds.get(to) ?? []), from]);
    }

    // Longest path to `id`, memoized. A flow cycle breaks even at 0 — the
    // interpreter is what reports it; layout only has to terminate.
    const memo = new Map<string, number>();
    const walking = new Set<string>();
    const depthOf = (id: string): number => {
        const hit = memo.get(id);
        if (hit !== undefined) return hit;
        if (walking.has(id)) return 0;
        walking.add(id);
        const d = Math.max(0, ...(preds.get(id) ?? []).map((p) => depthOf(p) + 1));
        walking.delete(id);
        memo.set(id, d);
        return d;
    };

    const rows = new Map<number, number>();
    for (const n of nodes) {
        const col = depthOf(isObj(n) && typeof n.id === "string" ? n.id : "");
        const row = rows.get(col) ?? 0;
        rows.set(col, row + 1);
        // a non-object node cannot take coordinates; checkGraph rejects it next
        if (isObj(n)) {
            n.x = col * COL_W;
            n.y = row * ROW_H;
        }
    }
}
