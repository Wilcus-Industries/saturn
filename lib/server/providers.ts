// The model providers. Not database entities: const rows carrying what the send
// path needs. Which provider a model slug belongs to is read off the slug
// itself (`resolveModel`), so no provider id is stored anywhere — graphs,
// fixtures and chat sessions keep holding one plain slug.
//
// - OpenRouter: every slug without the Anthropic prefix, sent on the wire
//   exactly as the graph stored it (including OpenRouter's own `anthropic/…`).
// - Anthropic: `anthropic:<model id>`, sent to api.anthropic.com with the
//   prefix stripped exactly once (`anthropic.ts`).
//
// A third kind is not a const row: a provider the user added in settings
// (registry kind `provider`, docs/open-decisions.md §4.17). Its slug is
// `custom:<entry uuid>:<model id>`, and `runner.modelKey` builds its `Provider`
// from the user's own row with `customProvider`. Its base URL is account input,
// so every request to it passes `guardBase` first and follows no redirect.
// `resolveModel` never sees one: `modelKey` refuses a `custom:` slug it cannot
// resolve instead of letting it fall through to OpenRouter on another key.

import { ANTHROPIC_MODEL_PREFIX } from "@/lib/agent";
import type { ProviderSpec } from "@/lib/registry";
import { assertPublicUrl, parseRequestUrl } from "@/lib/server/http";
import { errMsg } from "@/lib/server/util";

export type Provider = {
    id: string;
    name: string;
    timeoutMs: number;
    /** custom providers only: the user's base URL, no trailing slash */
    baseUrl?: string;
    /** custom providers only */
    spec?: ProviderSpec;
};

export const CUSTOM_ID = "custom";

/** A provider row the user added. The timeout is Anthropic's: nothing says
 *  whether the model behind it thinks before it answers. */
export const customProvider = (name: string, baseUrl: string, spec: ProviderSpec): Provider => ({
    id: CUSTOM_ID,
    name,
    timeoutMs: 180_000,
    baseUrl,
    spec,
});

/** The Anthropic SDK appends `/v1/messages` itself, so a base URL typed with
 *  the `/v1` an OpenAI-style one carries loses it here. */
export const anthropicBase = (baseUrl: string): string => baseUrl.replace(/\/v1$/, "");

/**
 * The egress guard for one request to a custom provider: scheme, then every
 * resolved address public. Call it right before each fetch, OUTSIDE the
 * fetch's own try block: a refusal is a plain Error with no `cause`, which
 * `http.netError` would render as "builder error".
 */
export async function guardBase(url: string): Promise<void> {
    try {
        await assertPublicUrl(parseRequestUrl(url));
    } catch (e) {
        throw new Error(`model call failed: ${errMsg(e)}`);
    }
}

/** A non-streaming completion that hasn't landed in 60s is hung: the run's
 *  whole step is blocked on it, so waiting longer just holds a run open. */
export const OPENROUTER: Provider & { chatUrl: string } = {
    id: "openrouter",
    name: "OpenRouter",
    chatUrl: "https://openrouter.ai/api/v1/chat/completions",
    timeoutMs: 60_000,
};

/** An agent-node turn on a thinking model reasons before it answers, so the
 *  60s OpenRouter bound would cut ordinary replies off. The URL is not here:
 *  the SDK client in `anthropic.ts` pins its own const base URL. */
export const ANTHROPIC: Provider = {
    id: "anthropic",
    name: "Anthropic",
    timeoutMs: 180_000,
};

/** Every provider, in the fixed order Settings and the model pickers show them. */
export const PROVIDERS: readonly Provider[] = [OPENROUTER, ANTHROPIC];

/** Which provider serves a stored slug, and the model id that goes on its wire.
 *  Pure. The prefix is stripped exactly once: `anthropic:anthropic:x` is the
 *  Anthropic model `anthropic:x`, not `x`. */
export function resolveModel(slug: string): { provider: Provider; model: string } {
    if (slug.startsWith(ANTHROPIC_MODEL_PREFIX)) {
        return { provider: ANTHROPIC, model: slug.slice(ANTHROPIC_MODEL_PREFIX.length) };
    }
    return { provider: OPENROUTER, model: slug };
}

/** `MODEL_ID` (`/^[\w.:/-]{1,128}$/`). The slug is graph-authored and goes
 *  straight into the request body, so it is shape-checked — on the full stored
 *  slug, prefix included — before it can carry anything else. */
export const validModelId = (s: string): boolean => /^[\w.:/-]{1,128}$/.test(s);
