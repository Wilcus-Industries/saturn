import { describe, expect, it } from "vitest";

import { parseToolExclusions } from "@/lib/agent";
import {
    describeImage,
    MAX_AGENT_MCP_CALLS,
    MAX_AGENT_TURNS,
    memoryIdFromNodeType,
    type Request,
    runLoop,
    sessionIdFromNodeType,
    skillIdFromNodeType,
    type Turn,
    toolRefFromNodeType,
} from "@/lib/server/agent";
import type { ConsoleLine } from "@/lib/server/interpreter";

const uuid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

/** The fixed-offset parsers, at the offsets that decide a grant. The golden
 *  fixtures cover the happy paths; these pin the off-by-ones a graph cannot
 *  easily reach. */
it("node-type parsers slice at fixed offsets", () => {
    expect(toolRefFromNodeType(`mcp:${uuid}:*`)).toEqual({ entryId: uuid, toolName: "*", exclude: [] });
    // a tool name may contain ":" — splitting on ":" would truncate it here
    expect(toolRefFromNodeType(`mcp:${uuid}:a:b`)?.toolName).toBe("a:b");
    expect(toolRefFromNodeType(`mcp:${uuid}:`)).toBeNull(); // empty name
    expect(toolRefFromNodeType(`mcp:${uuid}`)).toBeNull();
    expect(toolRefFromNodeType(`skill:${uuid}`)).toBeNull();

    expect(skillIdFromNodeType(`skill:${uuid}`)).toBe(uuid);
    expect(skillIdFromNodeType(`skill:${uuid}x`)).toBeNull();
    expect(memoryIdFromNodeType(`memory:${uuid}`)).toBe(uuid);
    expect(memoryIdFromNodeType(`memory:${uuid}x`)).toBeNull();
    expect(sessionIdFromNodeType(`session:${uuid}`)).toBe(uuid);
    expect(sessionIdFromNodeType(`session:${uuid}x`)).toBeNull();
});

it("tool exclusions fail open on junk", () => {
    expect(parseToolExclusions("")).toEqual([]);
    expect(parseToolExclusions("  ")).toEqual([]);
    expect(parseToolExclusions('["a"]')).toEqual(["a"]);
    expect(parseToolExclusions("not json")).toBeNull();
    expect(parseToolExclusions("{}")).toBeNull();
    expect(parseToolExclusions('[""]')).toBeNull(); // empty name
    expect(parseToolExclusions("[1]")).toBeNull();
    expect(parseToolExclusions(`[${Array(41).fill('"a"').join(",")}]`)).toBeNull();
});

describe("runLoop", () => {
    const request = (model: string): Request => ({
        model,
        system: "",
        skillIds: [],
        tools: [],
        memoryId: null,
        messages: [],
        outputImage: false,
        reasoning: null,
    });
    const alwaysCallsATool = async (): Promise<Turn> => ({
        content: "thinking",
        toolCalls: [{ id: "call_1", entryId: "e", toolName: "t", arguments: "{}" }],
        image: null,
    });
    const okTool = async () => "ok";

    /** The two caps no graph in `fixtures/` can reach: eight turns is more than
     *  any case drives, and the 40-call MCP budget is run-scoped, so a single
     *  agent (5 calls × 8 turns = exactly 40) can never trip it on its own. */
    it("stops at its caps", async () => {
        const req = request("m");
        const budget = { mcpCalls: 0 };
        const lines: ConsoleLine[] = [];
        const content = await runLoop(req, "go", budget, (l) => lines.push(l), alwaysCallsATool, okTool, null);
        expect(content).toBe("thinking");
        expect(budget.mcpCalls).toBe(MAX_AGENT_TURNS); // one tool call per turn, all eight
        expect(lines.at(-1)?.text).toBe(`agent: turn limit (${MAX_AGENT_TURNS}) reached`);
        // the user seed, then assistant + tool per turn
        expect(req.messages).toHaveLength(1 + 2 * MAX_AGENT_TURNS);

        // an earlier agent node in the same run having spent the budget
        await expect(
            runLoop(request("m"), "go", { mcpCalls: MAX_AGENT_MCP_CALLS }, () => {}, alwaysCallsATool, okTool, null),
        ).rejects.toThrow(`agent MCP call limit (${MAX_AGENT_MCP_CALLS}) exceeded for one run`);

        // a blank model is refused before any turn, so nothing is appended
        const blank = request("");
        await expect(runLoop(blank, "go", { mcpCalls: 0 }, () => {}, alwaysCallsATool, okTool, null)).rejects.toThrow(
            "agent: no model set",
        );
        expect(blank.messages).toHaveLength(0);
    });

    /** A provider's verbatim reply rides the transcript back to it; a turn
     *  without one leaves no `native` key at all (the fixtures digest it). */
    it("carries a turn's native content onto the transcript, and only then", async () => {
        const native = [{ type: "thinking", thinking: "t", signature: "s" }];
        let n = 0;
        const model = async (): Promise<Turn> =>
            n++ === 0
                ? { content: "a", toolCalls: [{ id: "c1", entryId: "e", toolName: "t", arguments: "{}" }], image: null, native }
                : n === 2
                  ? { content: "b", toolCalls: [{ id: "c2", entryId: "e", toolName: "t", arguments: "{}" }], image: null }
                  : { content: "done", toolCalls: [], image: null };
        const req = request("m");
        expect(await runLoop(req, "go", { mcpCalls: 0 }, () => {}, model, okTool, null)).toBe("done");
        const assistants = req.messages.filter((m) => m.role === "assistant");
        expect(assistants[0]).toEqual({ role: "assistant", content: "a", toolCalls: [expect.anything()], native });
        expect("native" in assistants[1]).toBe(false);
    });

    it("stops at its next check once the run is cancelled", async () => {
        const stop = new AbortController();
        const tool = async () => {
            stop.abort();
            return "ok";
        };
        await expect(
            runLoop(request("m"), "go", { mcpCalls: 0 }, () => {}, alwaysCallsATool, tool, stop.signal),
        ).rejects.toThrow("run stopped");
    });
});

/** `data:image/png;base64,` + 4001 payload chars is exactly the fixture's
 *  image, and 3 KB is what the frozen transcript says. */
it("describes an image with the original arithmetic", () => {
    expect(describeImage(`data:image/png;base64,${"Q".repeat(4001)}`)).toBe("[image · image/png · 3 KB]");
    expect(describeImage("nonsense")).toBe("[image · image · 0 KB]");
});
