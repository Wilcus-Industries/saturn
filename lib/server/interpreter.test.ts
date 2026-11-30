import { describe, expect, it } from "vitest";

import { type ConsoleLine, compare, type Effects, runWorkflow } from "@/lib/server/interpreter";
import type { WorkflowGraph } from "@/lib/workflow";

// No case here has an agent, saturn or integration send; these refuse loudly
// if one appears. The production wiring of every effect is runner.ts's to test.
const refuse = async (): Promise<never> => {
    throw new Error("no effect in these cases");
};
const effects: Effects = { send: refuse, model: refuse, tool: refuse, saturn: refuse, history: refuse, record: refuse };

const node = (id: string, type: string, config: Record<string, string> = {}) => ({ id, type, x: 0, y: 0, config });
const edge = (from: [string, string], to: [string, string], kind: "flow" | "value") => ({
    id: `${from.join("")}-${to.join("")}`,
    from: { nodeId: from[0], portId: from[1] },
    to: { nodeId: to[0], portId: to[1] },
    kind,
});

async function drain(graph: WorkflowGraph, signal: AbortSignal | null = null): Promise<ConsoleLine[]> {
    const lines: ConsoleLine[] = [];
    await runWorkflow(graph, null, null, null, (l) => lines.push(l), effects, signal);
    return lines;
}

describe("runWorkflow", () => {
    /** The designer's stop button. Three things have to hold together or the
     *  console reads wrong: the walk stops at a step boundary rather than running
     *  to completion, the line is "run stopped", and the generic "run aborted"
     *  line is suppressed — a user who pressed stop must not be shown two errors,
     *  one of which looks like a crash. */
    it("a stopped run says so once and walks no further", async () => {
        const graph = {
            nodes: [node("s", "schedule", { cron: "* * * * *" }), node("a", "print"), node("b", "print")],
            edges: [edge(["s", "out"], ["a", "in"], "flow"), edge(["a", "out"], ["b", "in"], "flow")],
        };
        const stop = new AbortController();
        stop.abort();
        expect(await drain(graph, stop.signal)).toEqual([
            { kind: "info", text: "▶ run started" },
            { kind: "error", text: "run stopped" },
        ]);
        // the same graph, unstopped, walks both prints — otherwise the check
        // above could be passing for the wrong reason
        expect((await drain(graph)).at(-1)?.text).toBe("run finished (2 steps)");
    });

    /** A stop that lands mid-send (runner.ts passes the signal to the http
     *  node's fetch) reads as the stop, not as the send's own abort error. */
    it("a send cut short by a stop says run stopped", async () => {
        const stop = new AbortController();
        const lines: ConsoleLine[] = [];
        const send = async (): Promise<never> => {
            stop.abort();
            throw new Error("http request: aborted");
        };
        await runWorkflow(
            {
                nodes: [node("s", "schedule", { cron: "* * * * *" }), node("h", "integration:http-request", { url: "https://x.test" })],
                edges: [edge(["s", "out"], ["h", "in"], "flow")],
            },
            null, null, null, (l) => lines.push(l), { ...effects, send }, stop.signal,
        );
        expect(lines.map((l) => l.text)).toEqual(["▶ run started", "running http request…", "run stopped"]);
    });

    it("walks flow edges and catches a flow cycle", async () => {
        // the visited set catches the cycle before MAX_STEPS ever could
        const lines = await drain({
            nodes: [
                node("s", "schedule", { cron: "* * * * *" }),
                node("a", "print", { message: "one" }),
                node("b", "print", { message: "two" }),
            ],
            edges: [
                edge(["s", "out"], ["a", "in"], "flow"),
                edge(["a", "out"], ["b", "in"], "flow"),
                edge(["b", "out"], ["a", "in"], "flow"),
            ],
        });
        expect(lines.map((l) => l.text)).toEqual([
            "▶ run started",
            "one",
            "two",
            'flow cycle detected at "print"',
            "run aborted",
        ]);
    });

    it("refuses a graph with no event node", async () => {
        const lines = await drain({ nodes: [node("a", "print")], edges: [] });
        expect(lines).toHaveLength(1);
        expect(lines[0].kind).toBe("error");
        expect(lines[0].text.startsWith("no event node")).toBe(true);
    });

    /** Value resolution: reading an unrun node's stashed output warns once. */
    it("warns once for an output read before its node ran", async () => {
        const lines = await drain({
            nodes: [node("s", "schedule"), node("h", "integration:http-request", { url: "" }), node("p", "print")],
            edges: [edge(["s", "out"], ["p", "in"], "flow"), edge(["h", "response"], ["p", "message"], "value")],
        });
        expect(lines.filter((l) => l.kind === "warn").map((l) => l.text)).toEqual([
            'http request: "response" read before the node ran — using ""',
        ]);
    });

    /** Prototype keys must not resolve: a node typed "constructor" is an
     *  uncatalogued type, and an extract path "toString" is absent. */
    it("never resolves through Object.prototype", async () => {
        const lines = await drain({
            nodes: [
                node("s", "schedule"),
                node("c", "constructor"),
                node("j", "string", { value: '{"a":1}' }),
                node("x", "extract", { path: "toString" }),
                node("p", "print"),
            ],
            edges: [
                edge(["s", "out"], ["c", "in"], "flow"),
                edge(["s", "out"], ["p", "in"], "flow"),
                edge(["j", "out"], ["x", "value"], "value"),
                edge(["x", "out"], ["p", "message"], "value"),
            ],
        });
        expect(lines.filter((l) => l.kind === "warn").map((l) => l.text)).toEqual([
            '"constructor" skipped',
            'extract: path "toString" not found — using ""',
        ]);
    });

    /** A doubling chain reaches 2^n characters in n nodes — the cap stops the
     *  run at the node that crosses it, before the string is built. */
    it("caps a concat chain that doubles", async () => {
        const n = 25;
        const nodes = [node("s", "schedule"), node("c0", "string", { value: "x".repeat(32) }), node("p", "print")];
        const edges = [edge(["s", "out"], ["p", "in"], "flow"), edge([`c${n}`, "out"], ["p", "message"], "value")];
        for (let i = 1; i <= n; i++) {
            nodes.push(node(`c${i}`, "concat"));
            edges.push(edge([`c${i - 1}`, "out"], [`c${i}`, "a"], "value"), edge([`c${i - 1}`, "out"], [`c${i}`, "b"], "value"));
        }
        const lines = await drain({ nodes, edges });
        expect(lines.map((l) => l.text)).toContain("concat: value over 1048576 characters");
        expect(lines.at(-1)).toEqual({ kind: "error", text: "run aborted" });
        expect(lines.some((l) => l.kind === "print")).toBe(false);
    });
});

/** The boolean/number/string split the `if` fixtures exist for. */
describe("compare", () => {
    it("coerces like the original", () => {
        expect(compare(true, 1, "==")).toBe(true);
        expect(compare(true, "true", "==")).toBe(true);
        expect(compare("true", 1, "==")).toBe(false);
        expect(compare("true", 1, ">")).toBe(true); // string branch
        expect(compare(" 5 ", 5, "==")).toBe(true);
        expect(compare("", 0, "==")).toBe(false); // blank is not numeric
        expect(compare("10", "9", ">")).toBe(true); // both numeric
        expect(compare("abc", "abd", "<")).toBe(true);
        expect(compare("a", "b", "nonsense")).toBe(false);
    });
});
