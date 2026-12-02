// The model-call dispatch: the only module runner.ts and saturn.ts import chat
// functions from. A `ModelCred` (from `runner.modelKey`) names the provider, the
// wire model id and the key; this routes on the provider and hands the rest
// through unchanged, so neither caller knows which provider answered.
//
// Both client modules share one set of request/result types (openrouter.ts);
// the only provider-specific thing a caller ever holds is the opaque `native`
// on an assistant turn, which it stores and hands back untouched.
//
// A custom provider (the user's own row, `providers.customProvider`) rides the
// same two clients, picked by its spec and pointed at its base URL. The custom
// branch comes first in every function here and always passes a target: a
// custom key must never reach a built-in origin through a default.

import { customSlugOf } from "@/lib/registry";
import * as anthropic from "@/lib/server/anthropic";
import { netError, readCapped } from "@/lib/server/http";
import * as openrouter from "@/lib/server/openrouter";
import type { ChatRequest, ChatResult, Delta, Model, StreamRequest, StreamToolCall } from "@/lib/server/openrouter";
import {
    ANTHROPIC,
    anthropicBase,
    CUSTOM_ID,
    guardBase,
    OPENROUTER,
    type Provider,
    validModelId,
} from "@/lib/server/providers";

/** `model` is the wire id (`resolveModel` already stripped any prefix). */
export type ModelCred = { provider: Provider; model: string; key: string };

const unknownProvider = (p: Provider) => new Error(`model call failed: unknown provider "${p.id}"`);

/** A custom provider's base URL, or null for a built-in one. */
const customBase = (p: Provider): string | null => (p.id === CUSTOM_ID && p.baseUrl ? p.baseUrl : null);

const openaiTarget = (p: Provider, base: string): openrouter.Target => ({
    chatUrl: `${base}/chat/completions`,
    name: p.name,
    timeoutMs: p.timeoutMs,
    custom: true,
});

const anthropicTarget = (p: Provider, base: string): anthropic.Target => ({
    baseURL: anthropicBase(base),
    name: p.name,
    timeoutMs: p.timeoutMs,
    custom: true,
});

/** One agent-node turn. `req.model` is replaced by the credential's wire id. */
export function chatComplete(cred: ModelCred, req: ChatRequest): Promise<ChatResult> {
    const r = { ...req, model: cred.model };
    const p = cred.provider;
    const base = customBase(p);
    if (base !== null) {
        return p.spec === "anthropic"
            ? anthropic.chatComplete(cred.key, r, anthropicTarget(p, base))
            : openrouter.chatComplete(cred.key, r, openaiTarget(p, base));
    }
    if (p.id === ANTHROPIC.id) return anthropic.chatComplete(cred.key, r);
    if (p.id === OPENROUTER.id) return openrouter.chatComplete(cred.key, r);
    return Promise.reject(unknownProvider(p));
}

/** Whether the credential's model reads images: every Anthropic model does; an
 *  OpenRouter one as its catalogue row says. null = unknown (the list could not
 *  be read, or does not name the model, or the provider is a custom one that
 *  reports no such thing) — the caller lets the call decide. */
export async function readsImages(cred: ModelCred): Promise<boolean | null> {
    if (cred.provider.id === CUSTOM_ID) return null;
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
    const p = cred.provider;
    const base = customBase(p);
    if (base !== null) {
        return p.spec === "anthropic"
            ? anthropic.streamChat(cred.key, r, onDelta, anthropicTarget(p, base))
            : { toolCalls: await openrouter.streamChat(cred.key, r, onDelta, openaiTarget(p, base)) };
    }
    if (p.id === ANTHROPIC.id) return anthropic.streamChat(cred.key, r, onDelta);
    if (p.id === OPENROUTER.id) return { toolCalls: await openrouter.streamChat(cred.key, r, onDelta) };
    throw unknownProvider(p);
}

// --- a custom provider's model list ----------------------------------------

/** The picker is waiting on this, next to every other provider's list. */
const CUSTOM_MODELS_TIMEOUT_MS = 5_000;
const CUSTOM_MODELS_MAX_BYTES = 1_048_576;
const CUSTOM_MODELS_MAX = 500;

/**
 * The picker rows of one custom provider, each id the full stored slug
 * (`custom:<entryId>:<model>`). Both specs answer `GET …/models` with
 * `{ data: [{ id }] }`, so one reader serves both. Throws on any failure; the
 * caller turns that into an empty section, where the user types the id.
 *
 * One hop: guarded, no redirect followed, so the key cannot be walked to
 * another host. The body is read capped, since the host is account-chosen.
 */
// ponytail: fetched on every list_models, no cache; add a per-(user, entry) TTL
// cache if a slow provider makes the pickers drag
export async function listCustomModels(entryId: string, p: Provider, key: string): Promise<Model[]> {
    const base = customBase(p);
    if (base === null) throw unknownProvider(p);
    const anthropicSpec = p.spec === "anthropic";
    const url = anthropicSpec ? `${anthropicBase(base)}/v1/models?limit=1000` : `${base}/models`;
    await guardBase(url);
    let body: unknown;
    try {
        const res = await fetch(url, {
            headers: {
                authorization: `Bearer ${key}`,
                ...(anthropicSpec ? { "x-api-key": key, "anthropic-version": "2023-06-01" } : {}),
            },
            redirect: "manual",
            signal: AbortSignal.timeout(CUSTOM_MODELS_TIMEOUT_MS),
        });
        const { bytes, truncated } = await readCapped(res, CUSTOM_MODELS_MAX_BYTES);
        if (!res.ok || truncated) throw new Error("no model list", { cause: new Error(`HTTP ${res.status}`) });
        body = JSON.parse(bytes.toString("utf8"));
    } catch (e) {
        throw new Error(`model list failed: ${netError(e)}`);
    }
    const data = (body as { data?: unknown } | null)?.data;
    if (!Array.isArray(data)) return [];
    const out: Model[] = [];
    for (const raw of data) {
        const id = (raw as { id?: unknown } | null)?.id;
        // the stored slug must pass the run path's shape check, or the row
        // could be picked but never run
        if (typeof id !== "string" || !validModelId(customSlugOf(entryId, id))) continue;
        // capabilities are unknown here: text out, no reasoning control
        out.push({ id: customSlugOf(entryId, id), name: id, outputModalities: ["text"], supportsReasoning: false, inputImage: false });
        if (out.length >= CUSTOM_MODELS_MAX) break;
    }
    return out;
}
