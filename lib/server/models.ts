// The model-call dispatch: the only module runner.ts and saturn.ts import chat
// functions from. A `ModelCred` (from `runner.modelKey`) names the provider, the
// wire model id and the key; this routes on the provider and hands the rest
// through unchanged, so neither caller knows which provider answered.
//
// Both client modules share one set of request/result types (openrouter.ts);
// the only provider-specific thing a caller ever holds is the opaque `native`
// on an assistant turn, which it stores and hands back untouched.

import * as anthropic from "@/lib/server/anthropic";
import * as openrouter from "@/lib/server/openrouter";
import type { ChatRequest, ChatResult, Delta, StreamRequest, StreamToolCall } from "@/lib/server/openrouter";
import { ANTHROPIC, OPENROUTER, type Provider } from "@/lib/server/providers";

/** `model` is the wire id (`resolveModel` already stripped any prefix). */
export type ModelCred = { provider: Provider; model: string; key: string };

const unknownProvider = (p: Provider) => new Error(`model call failed: unknown provider "${p.id}"`);

/** One agent-node turn. `req.model` is replaced by the credential's wire id. */
export function chatComplete(cred: ModelCred, req: ChatRequest): Promise<ChatResult> {
    const r = { ...req, model: cred.model };
    if (cred.provider.id === ANTHROPIC.id) return anthropic.chatComplete(cred.key, r);
    if (cred.provider.id === OPENROUTER.id) return openrouter.chatComplete(cred.key, r);
    return Promise.reject(unknownProvider(cred.provider));
}

/** Whether the credential's model reads images: every Anthropic model does; an
 *  OpenRouter one as its catalogue row says. null = unknown (the list could not
 *  be read, or does not name the model) — the caller lets the call decide. */
export async function readsImages(cred: ModelCred): Promise<boolean | null> {
    if (cred.provider.id === ANTHROPIC.id) return true;
    const list = await openrouter.listModels().catch(() => null);
    return list?.find((m) => m.id === cred.model)?.inputImage ?? null;
}

/** One streamed Saturn Agent turn. A user abort resolves `{ toolCalls: [] }`
 *  on both providers. */
export async function streamChat(
    cred: ModelCred,
    req: StreamRequest,
    onDelta: (d: Delta) => void,
): Promise<{ toolCalls: StreamToolCall[]; native?: unknown }> {
    const r = { ...req, model: cred.model };
    if (cred.provider.id === ANTHROPIC.id) return anthropic.streamChat(cred.key, r, onDelta);
    if (cred.provider.id === OPENROUTER.id) return { toolCalls: await openrouter.streamChat(cred.key, r, onDelta) };
    throw unknownProvider(cred.provider);
}
