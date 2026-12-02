import { beforeEach, expect, it, vi } from "vitest";
import * as anthropic from "@/lib/server/anthropic";
import { chatComplete, streamChat } from "@/lib/server/models";
import * as openrouter from "@/lib/server/openrouter";
import type { ChatRequest, StreamRequest } from "@/lib/server/openrouter";
import { ANTHROPIC, OPENROUTER, resolveModel } from "@/lib/server/providers";

vi.mock("@/lib/server/anthropic", () => ({
    chatComplete: vi.fn(async () => ({ content: "a", toolCalls: [], images: [], native: [] })),
    streamChat: vi.fn(async () => ({ toolCalls: [], native: [] })),
}));
vi.mock("@/lib/server/openrouter", () => ({
    chatComplete: vi.fn(async () => ({ content: "o", toolCalls: [], images: [] })),
    streamChat: vi.fn(async () => [{ id: "c1", name: "x", arguments: "{}" }]),
}));

const chatReq: ChatRequest = { model: "stale", system: "", messages: [], tools: [], outputImage: false, reasoning: null };
const streamReq: StreamRequest = { model: "stale", system: "", messages: [], tools: [], reasoning: null, signal: null };

beforeEach(() => vi.clearAllMocks());

/** The credential decides the provider and the wire id; the slug in the request is overwritten. */
it("routes on the credential's provider with its wire model id", async () => {
    const ant = { ...resolveModel("anthropic:claude-x"), key: "sk-ant" };
    expect(ant.provider).toBe(ANTHROPIC);
    expect((await chatComplete(ant, chatReq)).content).toBe("a");
    expect(anthropic.chatComplete).toHaveBeenCalledWith("sk-ant", { ...chatReq, model: "claude-x" });
    expect(openrouter.chatComplete).not.toHaveBeenCalled();

    const or = { ...resolveModel("anthropic/claude-x"), key: "sk-or" };
    expect(or.provider).toBe(OPENROUTER);
    expect((await chatComplete(or, chatReq)).content).toBe("o");
    expect(openrouter.chatComplete).toHaveBeenCalledWith("sk-or", { ...chatReq, model: "anthropic/claude-x" });
    expect(chatReq.model).toBe("stale"); // the caller's object is left alone
});

it("wraps OpenRouter's stream result into the shared shape", async () => {
    const sink = () => {};
    const or = { provider: OPENROUTER, model: "m/x", key: "k" };
    expect(await streamChat(or, streamReq, sink)).toEqual({ toolCalls: [{ id: "c1", name: "x", arguments: "{}" }] });
    expect(openrouter.streamChat).toHaveBeenCalledWith("k", { ...streamReq, model: "m/x" }, sink);

    const ant = { provider: ANTHROPIC, model: "claude-x", key: "k2" };
    expect(await streamChat(ant, streamReq, sink)).toEqual({ toolCalls: [], native: [] });
    expect(anthropic.streamChat).toHaveBeenCalledWith("k2", { ...streamReq, model: "claude-x" }, sink);

    const bogus = { provider: { id: "nope", name: "Nope", timeoutMs: 1 }, model: "x", key: "k" };
    await expect(chatComplete(bogus, chatReq)).rejects.toThrow(/^model call failed: /);
    await expect(streamChat(bogus, streamReq, sink)).rejects.toThrow(/^model call failed: /);
});
