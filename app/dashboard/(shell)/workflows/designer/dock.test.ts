import { describe, expect, it } from "vitest";
import {
    CATALOG_BY_KEY,
    type CatalogEntry,
    valuePort,
    type WorkflowEdge,
    type WorkflowGraph,
    type WorkflowNode,
} from "@/lib/workflow";
import { dock, dockIndex, dockPortFor, undock, withDocked } from "./dock";

const byKey: Record<string, CatalogEntry> = {
    ...CATALOG_BY_KEY,
    "mcp:a:*": { key: "mcp:a:*", category: "mcp", label: "a", toolName: "*", inputs: [], outputs: [valuePort("tool")] },
    "memory:m": { key: "memory:m", category: "memory", label: "m", inputs: [], outputs: [valuePort("memory")] },
    "computer:c": { key: "computer:c", category: "computer", label: "c", inputs: [], outputs: [valuePort("computer")] },
};
const n = (id: string, type: string): WorkflowNode => ({ id, type, x: 0, y: 0, config: {} });
const e = (id: string, from: string, fromPort: string, to: string, toPort: string): WorkflowEdge => ({
    id,
    from: { nodeId: from, portId: fromPort },
    to: { nodeId: to, portId: toPort },
    kind: "value",
});
const ids = (g: WorkflowGraph) => g.nodes.map((x) => x.id).sort();

describe("dock", () => {
    it("maps a source entry to its agent port", () => {
        const agent = byKey.agent;
        expect(dockPortFor(agent, byKey.model)).toBe("model");
        expect(dockPortFor(agent, byKey["mcp:a:*"])).toBe("tools");
        expect(dockPortFor(agent, byKey["memory:m"])).toBe("memory");
        expect(dockPortFor(agent, byKey["computer:c"])).toBe("tools");
        expect(dockPortFor(agent, byKey.string)).toBeNull();
        expect(dockPortFor(byKey.print, byKey.model)).toBeNull();
    });

    it("hides a docked chip and lists a shared one under both agents", () => {
        const g: WorkflowGraph = {
            nodes: [n("A", "agent"), n("B", "agent"), n("t", "mcp:a:*"), n("loose", "mcp:a:*")],
            edges: [e("1", "t", "tool", "A", "tools"), e("2", "t", "tool", "B", "tools")],
        };
        const ix = dockIndex(g, byKey);
        expect([...ix.hidden]).toEqual(["t"]);
        expect(ix.byAgent.get("A")?.map((d) => d.edgeId)).toEqual(["1"]);
        expect(ix.byAgent.get("B")?.map((d) => d.node.id)).toEqual(["t"]);
    });

    it("keeps a model that also feeds another node on the canvas", () => {
        const g: WorkflowGraph = {
            nodes: [n("A", "agent"), n("m", "model"), n("p", "print")],
            edges: [e("1", "m", "model", "A", "model"), e("2", "m", "model", "p", "message")],
        };
        const ix = dockIndex(g, byKey);
        expect(ix.hidden.size).toBe(0);
        expect(ix.byAgent.size).toBe(0);
    });

    it("replaces a single slot and deletes only a docked source", () => {
        const g: WorkflowGraph = {
            nodes: [n("A", "agent"), n("m1", "model"), n("s", "string")],
            edges: [e("1", "m1", "model", "A", "model")],
        };
        const r = dock(g, byKey, "A", n("m2", "model"))!;
        expect(r.replaced).toBe(true);
        expect(ids(r.graph)).toEqual(["A", "m2", "s"]);
        expect(r.graph.edges.map((x) => x.from.nodeId)).toEqual(["m2"]);
        // a string source feeding the model port is replaced but never deleted
        const g2: WorkflowGraph = { nodes: g.nodes, edges: [e("1", "s", "out", "A", "model")] };
        const r2 = dock(g2, byKey, "A", n("m2", "model"))!;
        expect(ids(r2.graph)).toEqual(["A", "m1", "m2", "s"]);
        // incompatible source, and a duplicate edge
        expect(dock(g, byKey, "A", n("x", "string"))).toBeNull();
        expect(dock(g, byKey, "A", g.nodes[1])).toBeNull();
    });

    it("docks a not-yet-present node into a single slot", () => {
        const g: WorkflowGraph = {
            nodes: [n("A", "agent"), n("mem", "memory:m")],
            edges: [e("1", "mem", "memory", "A", "memory")],
        };
        const r = dock(g, byKey, "A", n("mem2", "memory:m"))!;
        expect(r.replaced).toBe(true);
        expect(ids(r.graph)).toEqual(["A", "mem2"]);
        expect(r.graph.edges).toHaveLength(1);
        expect(r.graph.edges[0].to.portId).toBe("memory");
    });

    it("docks a computer chip into tools beside an MCP chip", () => {
        const g: WorkflowGraph = {
            nodes: [n("A", "agent"), n("t", "mcp:a:*")],
            edges: [e("1", "t", "tool", "A", "tools")],
        };
        const r = dock(g, byKey, "A", n("c", "computer:c"))!;
        expect(r.replaced).toBe(false);
        expect(r.graph.edges.map((x) => [x.from.nodeId, x.to.portId])).toEqual([
            ["t", "tools"],
            ["c", "tools"],
        ]);
        expect([...dockIndex(r.graph, byKey).hidden].sort()).toEqual(["c", "t"]);
    });

    it("undocks: last edge deletes, looseAt keeps, shared stays", () => {
        const g: WorkflowGraph = {
            nodes: [n("A", "agent"), n("B", "agent"), n("t", "mcp:a:*")],
            edges: [e("1", "t", "tool", "A", "tools")],
        };
        expect(ids(undock(g, "A", "t"))).toEqual(["A", "B"]);
        const loose = undock(g, "A", "t", { x: 5, y: 6 });
        expect(loose.edges).toHaveLength(0);
        expect(loose.nodes.find((x) => x.id === "t")).toMatchObject({ x: 5, y: 6 });
        const shared = { ...g, edges: [...g.edges, e("2", "t", "tool", "B", "tools")] };
        const r = undock(shared, "A", "t");
        expect(ids(r)).toEqual(["A", "B", "t"]);
        expect(r.edges.map((x) => x.id)).toEqual(["2"]);
    });

    it("withDocked adds only what is docked solely inside the set", () => {
        const g: WorkflowGraph = {
            nodes: [n("A", "agent"), n("B", "agent"), n("t", "mcp:a:*"), n("u", "mcp:a:*")],
            edges: [
                e("1", "t", "tool", "A", "tools"),
                e("2", "u", "tool", "A", "tools"),
                e("3", "u", "tool", "B", "tools"),
            ],
        };
        const ix = dockIndex(g, byKey);
        expect(withDocked(["A"], g, ix).sort()).toEqual(["A", "t"]);
        expect(withDocked(["A", "B"], g, ix).sort()).toEqual(["A", "B", "t", "u"]);
    });
});
