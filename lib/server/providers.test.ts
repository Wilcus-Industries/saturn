import { expect, it } from "vitest";
import { ANTHROPIC, OPENROUTER, PROVIDERS, resolveModel, validModelId } from "@/lib/server/providers";

/** The slug is graph-authored and goes straight into the request body. */
it("valid model ids", () => {
    expect(validModelId("anthropic/claude-sonnet-4.5")).toBe(true);
    expect(validModelId("meta-llama/llama-3.3-70b-instruct:free")).toBe(true);
    expect(validModelId("anthropic:claude-opus-5-5")).toBe(true);
    expect(validModelId("")).toBe(false);
    expect(validModelId("x".repeat(129))).toBe(false);
    expect(validModelId("a b")).toBe(false);
    expect(validModelId("é")).toBe(false);
});

/** The slug alone names the provider; the prefix comes off exactly once. */
it("resolves a slug to its provider", () => {
    expect(resolveModel("anthropic:claude-opus-5-5")).toEqual({ provider: ANTHROPIC, model: "claude-opus-5-5" });
    expect(resolveModel("anthropic:anthropic:x")).toEqual({ provider: ANTHROPIC, model: "anthropic:x" });
    // OpenRouter's own Anthropic slugs have a slash and stay untouched
    expect(resolveModel("anthropic/claude-x")).toEqual({ provider: OPENROUTER, model: "anthropic/claude-x" });
    expect(resolveModel("openai/gpt-5:free")).toEqual({ provider: OPENROUTER, model: "openai/gpt-5:free" });
    expect(resolveModel("Anthropic:x").provider).toBe(OPENROUTER); // case-sensitive
    expect(PROVIDERS.map((p) => p.id)).toEqual(["openrouter", "anthropic"]);
});
