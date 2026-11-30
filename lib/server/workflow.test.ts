// Port of the shape-guard tests in src-tauri/src/workflow.rs. PARTIAL like the
// module: `validation_golden` and `fill_coords_*` land with the rest of it.
import { describe, it, expect } from "vitest";
import { isWorkflowGraph } from "@/lib/server/workflow";

const graph = () => ({
    nodes: [
        { id: "a", type: "schedule", x: 0, y: 0, config: { cron: "* * * * *" } },
        { id: "b", type: "print", x: 10.5, y: -20.0, config: {} },
    ] as unknown[],
    edges: [
        { id: "e1", from: { nodeId: "a", portId: "out" }, to: { nodeId: "b", portId: "in" }, kind: "flow" },
    ] as unknown[],
});

describe("isWorkflowGraph", () => {
    it("accepts a designer graph", () => {
        expect(isWorkflowGraph(graph())).toBe(true);
        expect(isWorkflowGraph({ nodes: [], edges: [] })).toBe(true);
    });

    // Every rejection rule, one mutation each. A shape guard that silently stops
    // enforcing one of these lets a graph into the database that the interpreter
    // then cannot walk.
    it("rejects each broken shape", () => {
        const cases: [string, unknown][] = [
            ["not an object", []],
            ["no nodes", { edges: [] }],
            ["no edges", { nodes: [] }],
            ["nodes not an array", { nodes: {}, edges: [] }],
            ["node not an object", { nodes: ["x"], edges: [] }],
            ["node id missing", { nodes: [{ type: "print", x: 0, y: 0, config: {} }], edges: [] }],
            ["duplicate node id", { nodes: [
                { id: "a", type: "print", x: 0, y: 0, config: {} },
                { id: "a", type: "print", x: 1, y: 1, config: {} },
            ], edges: [] }],
            ["type too long", { nodes: [{ id: "a", type: "x".repeat(129), x: 0, y: 0, config: {} }], edges: [] }],
            ["x not a number", { nodes: [{ id: "a", type: "print", x: "0", y: 0, config: {} }], edges: [] }],
            ["config value not a string", { nodes: [{ id: "a", type: "print", x: 0, y: 0, config: { n: 20 } }], edges: [] }],
            ["config not an object", { nodes: [{ id: "a", type: "print", x: 0, y: 0, config: [] }], edges: [] }],
        ];
        for (const [why, g] of cases) expect(isWorkflowGraph(g), why).toBe(false);

        // edge rules, mutated off the good graph so only one thing is wrong
        const edgeCases: [string, unknown][] = [
            ["edge id missing", { from: { nodeId: "a", portId: "out" }, to: { nodeId: "b", portId: "in" }, kind: "flow" }],
            ["from not a port ref", { id: "e", from: "a", to: { nodeId: "b", portId: "in" }, kind: "flow" }],
            ["portId missing", { id: "e", from: { nodeId: "a" }, to: { nodeId: "b", portId: "in" }, kind: "flow" }],
            ["dangling from", { id: "e", from: { nodeId: "ghost", portId: "out" }, to: { nodeId: "b", portId: "in" }, kind: "flow" }],
            ["dangling to", { id: "e", from: { nodeId: "a", portId: "out" }, to: { nodeId: "ghost", portId: "in" }, kind: "flow" }],
            ["unknown kind", { id: "e", from: { nodeId: "a", portId: "out" }, to: { nodeId: "b", portId: "in" }, kind: "grant" }],
        ];
        for (const [why, edge] of edgeCases) {
            const g = graph();
            g.edges = [edge];
            expect(isWorkflowGraph(g), why).toBe(false);
        }
    });
});
