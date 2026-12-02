import { describe, expect, it } from "vitest";
import { effectiveModel, showFallback } from "./agentComposer";
import type { ProviderModels } from "./workflows/designer/designer";

const row = (id: string) => ({ id, name: id, outputModalities: ["text"], supportsReasoning: true });
const group = (provider: string, ids: string[]): ProviderModels => ({
    provider,
    label: provider,
    models: ids.map(row),
});

describe("effectiveModel", () => {
    it("keeps the pick while the list is loading or nothing is connected", () => {
        expect(effectiveModel([], "anthropic/claude-sonnet-4.5")).toBe("anthropic/claude-sonnet-4.5");
        expect(effectiveModel([group("openrouter", [])], "x/y")).toBe("x/y");
    });

    it("keeps a pick that a connected provider lists", () => {
        const models = [group("anthropic", ["anthropic:claude-sonnet-5", "anthropic:claude-opus-5-5"])];
        expect(effectiveModel(models, "anthropic:claude-opus-5-5")).toBe("anthropic:claude-opus-5-5");
    });

    it("falls back to the first sonnet, else the first row", () => {
        const models = [group("anthropic", ["anthropic:claude-opus-5-5", "anthropic:claude-sonnet-5"])];
        expect(effectiveModel(models, "anthropic/claude-sonnet-4.5")).toBe("anthropic:claude-sonnet-5");
        expect(effectiveModel([group("anthropic", ["anthropic:claude-opus-5-5"])], "gone")).toBe(
            "anthropic:claude-opus-5-5",
        );
    });

    it("keeps the pick when its own provider is connected but its list failed", () => {
        // an Anthropic pick never moves to OpenRouter's "anthropic/…" rows
        const anthropicFailed = [group("openrouter", ["anthropic/claude-sonnet-4.5"]), group("anthropic", [])];
        expect(effectiveModel(anthropicFailed, "anthropic:claude-opus-5-5")).toBe("anthropic:claude-opus-5-5");
        // and the mirror: an OpenRouter pick never moves to the Anthropic key
        const openrouterFailed = [group("openrouter", []), group("anthropic", ["anthropic:claude-sonnet-5"])];
        expect(effectiveModel(openrouterFailed, "x/y")).toBe("x/y");
        // a provider that is not connected at all still falls back
        expect(effectiveModel([group("anthropic", ["anthropic:claude-sonnet-5"])], "x/y")).toBe("anthropic:claude-sonnet-5");
    });

    it("keeps a typed model id on a custom provider that listed nothing", () => {
        const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        const typed = `custom:${id}:llama3:8b`;
        const models = [group("openrouter", ["anthropic/claude-sonnet-4.5"]), group(`custom:${id}`, [])];
        expect(effectiveModel(models, typed)).toBe(typed);
        // the provider was deleted since: fall back to something that can run
        expect(effectiveModel([models[0]], typed)).toBe("anthropic/claude-sonnet-4.5");
    });
});

describe("showFallback", () => {
    it("lists the OpenRouter fallback only where OpenRouter could run it", () => {
        expect(showFallback([])).toBe(true);
        expect(showFallback([group("openrouter", [])])).toBe(true);
        expect(showFallback([group("openrouter", []), group("anthropic", [])])).toBe(true);
        // Anthropic-only, list failed: no OpenRouter slugs it cannot run
        expect(showFallback([group("anthropic", [])])).toBe(false);
        expect(showFallback([group("anthropic", ["anthropic:claude-sonnet-5"])])).toBe(false);
    });
});
