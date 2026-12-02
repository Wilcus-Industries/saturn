// Port of the tests in the desktop app's workflow.rs.
import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { fillCoords, isWorkflowGraph, validateGraph, validateGraphStrict } from "@/lib/server/workflow";
import { testUser } from "@/lib/server/testing";
import { CATALOG, type CatalogEntry } from "@/lib/workflow";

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

type Case = { name: string; graph: unknown; entries?: CatalogEntry[]; githubLinked?: boolean; expected: unknown };

describe("validateGraphStrict", () => {
    // The first 30 cases in fixtures/validation.json were captured from the
    // live TypeScript validateGraphStrict before it was deleted, so this is the
    // only thing standing between the port and a silent behaviour change; the
    // two computer-chip cases after them are hand-written. The whole
    // Validation is compared — flat arrays, issue order, and each issue's
    // node/edge ref (an absent ref must be absent, not `undefined`).
    const cases: Case[] = JSON.parse(readFileSync("fixtures/validation.json", "utf8"));
    it("still has all 30 oracle cases plus 2 computer cases", () => expect(cases).toHaveLength(32));

    it.each(cases.map((c) => [c.name, c] as const))("golden: %s", (_, c) => {
        // byKey exactly as the designer builds it: the static catalog with the
        // user's registry entries over it. An absent key and a "(deleted)"
        // placeholder are the same input here — `known` rejects both.
        const byKey = new Map(CATALOG.map((e) => [e.key, e]));
        for (const e of c.entries ?? []) byKey.set(e.key, e);
        const got = validateGraphStrict(c.graph, byKey, c.githubLinked ?? null);
        expect(JSON.parse(JSON.stringify(got))).toStrictEqual(c.expected);
    });

    it("refuses a malformed RPC argument instead of throwing", () => {
        const invalid = { errors: ["Invalid graph"], warnings: [], issues: [{ level: "error", message: "Invalid graph" }] };
        for (const g of [null, "x", { nodes: [{ id: "a" }] }, { nodes: [], edges: [{ from: "a" }] }]) {
            expect(validateGraphStrict(g, new Map(), null)).toStrictEqual(invalid);
        }
        // the lenient runtime model: no edges, no config, no x/y is fine
        expect(validateGraphStrict({ nodes: [{ id: "r", type: "run" }] }, new Map(CATALOG.map((e) => [e.key, e])), null).errors).toEqual([]);
    });

    it("builds byKey from the user's own data", async () => {
        const userId = await testUser();
        const g = { nodes: [{ id: "s", type: "event:github-star", x: 0, y: 0, config: { repo: "a/b" } }], edges: [] };
        // no PAT stored → the star warning appears, with the catalog's label
        const v = await validateGraph(userId, g);
        expect(v.warnings.some((w) => w.includes("needs a GitHub token"))).toBe(true);
        // a chat chip resolves through sessionCatalog, not as "(deleted)"
        const sid = crypto.randomUUID();
        const { db } = await import("@/lib/server/db");
        await db.query(
            `insert into saturn_session (id, user_id, name, created_at, updated_at) values ($1, $2, 'c', 0, 0)`,
            [sid, userId],
        );
        const chip = await validateGraph(userId, { nodes: [{ id: "c", type: `session:${sid}`, x: 0, y: 0, config: {} }], edges: [] });
        expect(chip.warnings.some((w) => w.includes("unknown type"))).toBe(false);
    });
});

describe("fillCoords", () => {
    it("lays out only an unplaced graph", () => {
        const g = {
            nodes: [
                { id: "c", type: "print", config: {} },
                { id: "a", type: "run", config: {} },
                { id: "b", type: "string", config: {} },
            ] as Record<string, unknown>[],
            edges: [
                { id: "e1", from: { nodeId: "a", portId: "out" }, to: { nodeId: "c", portId: "in" }, kind: "flow" },
                { id: "e2", from: { nodeId: "b", portId: "out" }, to: { nodeId: "c", portId: "message" }, kind: "value" },
            ],
        };
        fillCoords(g);
        // a and b are roots (column 0, stacked); c is downstream of both
        const at = (i: number) => [g.nodes[i].x, g.nodes[i].y];
        expect(at(1)).toEqual([0, 0]);
        expect(at(2)).toEqual([0, 168]);
        expect(at(0)).toEqual([264, 0]);

        // all-or-nothing: a fully placed graph is trusted verbatim
        const placed = structuredClone(g);
        placed.nodes[0].x = 999;
        const before = structuredClone(placed);
        fillCoords(placed);
        expect(placed).toEqual(before);

        // a cycle terminates rather than recursing forever
        const cyclic = {
            nodes: [
                { id: "a", type: "print", config: {} },
                { id: "b", type: "print", config: {} },
            ] as Record<string, unknown>[],
            edges: [
                { id: "e1", from: { nodeId: "a", portId: "out" }, to: { nodeId: "b", portId: "in" }, kind: "flow" },
                { id: "e2", from: { nodeId: "b", portId: "out" }, to: { nodeId: "a", portId: "in" }, kind: "flow" },
            ],
        };
        fillCoords(cyclic);
        expect(typeof cyclic.nodes[0].x).toBe("number");
    });
});
