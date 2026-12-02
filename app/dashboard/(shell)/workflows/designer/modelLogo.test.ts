import { describe, expect, it } from "vitest";
import { modelAuthorDomain, modelShortName } from "./modelLogo";

describe("model slug helpers", () => {
    it("drops the author segment or the Anthropic prefix exactly once", () => {
        expect(modelShortName("openai/gpt-4o")).toBe("gpt-4o");
        expect(modelShortName("anthropic/claude-sonnet-4.5")).toBe("claude-sonnet-4.5");
        expect(modelShortName("anthropic:claude-opus-5-5")).toBe("claude-opus-5-5");
        expect(modelShortName("anthropic:anthropic:x")).toBe("anthropic:x");
        expect(modelShortName("stub-error")).toBe("stub-error");
    });

    it("resolves both Anthropic slug shapes to the anthropic.com mark", () => {
        expect(modelAuthorDomain("anthropic:claude-opus-5-5")).toBe("anthropic.com");
        expect(modelAuthorDomain("anthropic/claude-sonnet-4.5")).toBe("anthropic.com");
        expect(modelAuthorDomain("openai/gpt-4o")).toBe("openai.com");
        expect(modelAuthorDomain("claude-opus-5-5")).toBeNull();
    });

    it("shows a custom provider's slug as its model id, whole", () => {
        const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        expect(modelShortName(`custom:${id}:llama3:8b`)).toBe("llama3:8b");
        expect(modelShortName(`custom:${id}:openai/gpt-4o`)).toBe("openai/gpt-4o");
        // the model id may still name a maker; the provider prefix never does
        expect(modelAuthorDomain(`custom:${id}:openai/gpt-4o`)).toBe("openai.com");
        expect(modelAuthorDomain(`custom:${id}:llama3:8b`)).toBeNull();
    });
});
