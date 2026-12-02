// The model providers. Not database entities: const rows carrying what the send
// path needs. Which provider a model slug belongs to is read off the slug
// itself (`resolveModel`), so no provider id is stored anywhere — graphs,
// fixtures and chat sessions keep holding one plain slug.
//
// - OpenRouter: every slug without the Anthropic prefix, sent on the wire
//   exactly as the graph stored it (including OpenRouter's own `anthropic/…`).
// - Anthropic: `anthropic:<model id>`, sent to api.anthropic.com with the
//   prefix stripped exactly once (`anthropic.ts`).

import { ANTHROPIC_MODEL_PREFIX } from "@/lib/agent";

export type Provider = {
    id: string;
    name: string;
    timeoutMs: number;
};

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
