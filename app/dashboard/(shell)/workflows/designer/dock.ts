import {
    canConnect,
    type CatalogEntry,
    chipKind,
    edgesToReplace,
    type WorkflowGraph,
    type WorkflowNode,
} from "@/lib/workflow";
import { isAgentEntry, isModelEntry } from "./geometry";

// Docking is a VIEW of the saved graph, never stored. A grant chip or model
// "docked" in an agent is still an ordinary node plus a value edge into the
// agent's model / tools / skills / memory / session port — the validator, the
// interpreter and the fixtures see exactly what they always saw. This module
// derives which nodes the canvas folds into their agent's square (and pod), and
// builds the next graph for each docking gesture. Pure: no React, no DOM.
//
// The rule:
// - a CHIP is docked iff it has ≥1 edge into its dock port on an agent (edges
//   to anything else grant nothing — old graphs can carry them as validator
//   warnings — and are ignored here);
// - a MODEL is docked iff it has ≥1 outgoing edge and EVERY one lands on an
//   agent's model port (a model also feeding a print node stays on the canvas,
//   its edges drawn);
// - a node with no edges is loose and drawn as before.
// Docked ⇒ in `hidden`; an edge is hidden iff its `from` node is hidden.

// the agent input port a source entry docks into, or null
export function dockPortFor(agent: CatalogEntry, src: CatalogEntry): string | null {
    if (!isAgentEntry(agent)) return null;
    if (isModelEntry(src)) return agent.inputs.some((p) => p.id === "model") ? "model" : null;
    const kind = chipKind(src);
    return (kind && agent.inputs.find((p) => p.accepts === kind)?.id) || null;
}

export type Docked = { edgeId: string; portId: string; node: WorkflowNode };
export type DockIndex = {
    byAgent: Map<string, Docked[]>; // agent node id -> docked items, edge order
    hidden: Set<string>; // node ids not drawn on the canvas
    agentsOf: Map<string, string[]>; // docked node id -> the agents it is in
};

export function dockIndex(graph: WorkflowGraph, byKey: Record<string, CatalogEntry>): DockIndex {
    const nodes = new Map(graph.nodes.map((n) => [n.id, n]));
    // every edge into a dock port, in edge order, and per source node whether
    // ALL its outgoing edges were such edges (the model rule)
    const items: { agentId: string; d: Docked }[] = [];
    const allDock = new Map<string, boolean>();
    for (const e of graph.edges) {
        const src = nodes.get(e.from.nodeId);
        const agent = nodes.get(e.to.nodeId);
        const srcEntry = src && byKey[src.type];
        const agentEntry = agent && byKey[agent.type];
        const isDock =
            e.kind === "value" &&
            !!srcEntry &&
            !!agentEntry &&
            dockPortFor(agentEntry, srcEntry) === e.to.portId;
        allDock.set(e.from.nodeId, (allDock.get(e.from.nodeId) ?? true) && isDock);
        if (isDock) items.push({ agentId: e.to.nodeId, d: { edgeId: e.id, portId: e.to.portId, node: src! } });
    }
    const byAgent = new Map<string, Docked[]>();
    const agentsOf = new Map<string, string[]>();
    for (const { agentId, d } of items) {
        if (isModelEntry(byKey[d.node.type]) && !allDock.get(d.node.id)) continue;
        byAgent.set(agentId, [...(byAgent.get(agentId) ?? []), d]);
        agentsOf.set(d.node.id, [...(agentsOf.get(d.node.id) ?? []), agentId]);
    }
    return { byAgent, hidden: new Set(agentsOf.keys()), agentsOf };
}

// ids plus every node docked ONLY in agents inside ids — what travels with its
// agent on delete and duplicate
export function withDocked(ids: Iterable<string>, graph: WorkflowGraph, index: DockIndex): string[] {
    const set = new Set(ids);
    const out = [...set];
    for (const n of graph.nodes) {
        const agents = index.agentsOf.get(n.id);
        if (!set.has(n.id) && agents?.every((a) => set.has(a))) out.push(n.id);
    }
    return out;
}

// next graph: wire `node` into agentId's dock port. Adds `node` first when it is
// not in the graph yet (toolbox spawn). A single-slot port replaces: the old edge
// goes, and its source node is deleted iff it was DOCKED and that was its last
// edge (never a string/extract/variable source). null when incompatible (or the
// edge already exists).
export function dock(
    graph: WorkflowGraph,
    byKey: Record<string, CatalogEntry>,
    agentId: string,
    node: WorkflowNode,
): { graph: WorkflowGraph; replaced: boolean } | null {
    const agent = graph.nodes.find((n) => n.id === agentId);
    const agentEntry = agent && byKey[agent.type];
    const srcEntry = byKey[node.type];
    const portId = agentEntry && srcEntry ? dockPortFor(agentEntry, srcEntry) : null;
    const outId = srcEntry?.outputs.find((p) => p.kind === "value")?.id;
    if (!portId || !outId) return null;
    // canConnect / edgesToReplace look the source up in the graph, so add it first
    const g = graph.nodes.some((n) => n.id === node.id)
        ? graph
        : { ...graph, nodes: [...graph.nodes, node] };
    const from = { nodeId: node.id, portId: outId };
    const to = { nodeId: agentId, portId };
    if (!canConnect(g, from, to, byKey)) return null;
    const replacing = new Set(edgesToReplace(g, from, to, byKey));
    const hidden = dockIndex(graph, byKey).hidden;
    const edges = g.edges.filter((e) => !replacing.has(e.id));
    const orphaned = new Set(
        g.edges
            .filter((e) => replacing.has(e.id) && hidden.has(e.from.nodeId))
            .map((e) => e.from.nodeId)
            .filter((id) => !edges.some((e) => e.from.nodeId === id || e.to.nodeId === id)),
    );
    return {
        graph: {
            nodes: g.nodes.filter((n) => !orphaned.has(n.id)),
            edges: [...edges, { id: crypto.randomUUID(), from, to, kind: "value" }],
        },
        replaced: replacing.size > 0,
    };
}

// next graph: remove the edge agentId <- nodeId. If that was the node's last
// edge: delete the node, or when `looseAt` is given keep it and move it there.
export function undock(
    graph: WorkflowGraph,
    agentId: string,
    nodeId: string,
    looseAt?: { x: number; y: number },
): WorkflowGraph {
    const edges = graph.edges.filter((e) => !(e.from.nodeId === nodeId && e.to.nodeId === agentId));
    const last = !edges.some((e) => e.from.nodeId === nodeId || e.to.nodeId === nodeId);
    const nodes = !last
        ? graph.nodes
        : looseAt
          ? graph.nodes.map((n) => (n.id === nodeId ? { ...n, ...looseAt } : n))
          : graph.nodes.filter((n) => n.id !== nodeId);
    return { nodes, edges };
}
