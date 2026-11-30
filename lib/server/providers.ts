// The model providers. A provider is a const row, not a database entity: two
// rows today, each carrying only what the send path needs.
//
// Claude Code is reached through a local OpenAI-compatible server
// (schmarta/claude-code-openai-server) driving the `claude` CLI, so it needs no
// second HTTP client and no second key — `openrouter.ts` speaks the same wire
// format at a different URL. The base URL is hardcoded on loopback: the server
// refuses to start off-loopback without a key of its own, which is also why the
// bearer Saturn sends it is a dummy (`runner.modelKey`).
//
// Loopback is the HOST's loopback now, not the user's laptop, so Claude Code
// exists only when `env.selfHosted` (contract §5): on a shared server a stranger
// must not reach whatever listens on the operator's 127.0.0.1. Otherwise its
// slugs fail in `resolve` with a clear error and the probe never runs.
//
// Routing is by slug prefix — `claude-code/opus` runs on Claude Code as `opus`,
// everything else is OpenRouter unchanged. `validModelId` already permits `/`,
// so graphs, fixtures and the model picker need no new shape.

import { env } from "@/lib/server/env";
import type { Model } from "@/lib/server/openrouter";

export type Provider = {
    id: string;
    name: string;
    chatUrl: string;
    timeoutMs: number;
    /** send OpenRouter's own body keys (`reasoning`, `modalities`)? The Claude
     *  Code server's request model has no such fields. */
    extras: boolean;
};

/** A non-streaming completion that hasn't landed in 60s is hung: the run's
 *  whole step is blocked on it, so waiting longer just holds a run open. */
export const OPENROUTER: Provider = {
    id: "openrouter",
    name: "OpenRouter",
    chatUrl: "https://openrouter.ai/api/v1/chat/completions",
    timeoutMs: 60_000,
    extras: true,
};

/** 600s is the server's own `CCI_REQUEST_TIMEOUT_S`: it boots a Node subprocess
 *  and an MCP handshake per turn, so 60s would time out turns it will finish. */
export const CLAUDE_CODE: Provider = {
    id: "claude-code",
    name: "Claude Code",
    chatUrl: "http://127.0.0.1:8787/v1/chat/completions",
    timeoutMs: 600_000,
    extras: false,
};

const CLAUDE_CODE_MODELS_URL = "http://127.0.0.1:8787/v1/models";
const PREFIX = "claude-code/";

/** [provider, wire model]. The prefix is stripped exactly once, so
 *  `claude-code/a/b` goes on the wire as `a/b`; a bare slug is OpenRouter's.
 *  Throws for a Claude Code slug on a server that is not self-hosted. */
export function resolve(model: string): [Provider, string] {
    if (!model.startsWith(PREFIX)) return [OPENROUTER, model];
    if (!env.selfHosted) throw new Error(`${CLAUDE_CODE.name} models are not available on this server`);
    return [CLAUDE_CODE, model.slice(PREFIX.length)];
}

/** `MODEL_ID` (`/^[\w.:/-]{1,128}$/`). The slug is graph-authored and goes
 *  straight into the request body, so it is shape-checked before it can carry
 *  anything else. */
export const validModelId = (s: string): boolean => /^[\w.:/-]{1,128}$/.test(s);

/** A 2s budget: this runs on the Settings page load and on every model-picker
 *  fetch, and the server is either on loopback (instant) or absent (refused
 *  instantly, or dropped by a firewall — which is the case this bounds). */
const PROBE_TIMEOUT_MS = 2_000;
const PROBE_TTL_MS = 30_000;

/** Same shape as `openrouter.listModels`' cache, with one deliberate
 *  difference: the *negative* result is cached too. OpenRouter's isn't, because
 *  a failed fetch there is a blip worth retrying; here "not running" is the
 *  steady state for most installs, and re-probing per call would cost 2s on
 *  every Settings render and every model-picker open. The promise is cached, not
 *  the value, so two pages opening together share one probe. Process-wide: there
 *  is one host loopback, whoever asks. */
let probe: { at: number; models: Promise<Model[] | null> } | null = null;

/** Claude Code's catalogue, or null when the server isn't reachable — which is
 *  also how the Settings tile decides it is disconnected. Always null when not
 *  self-hosted, without probing.
 *
 *  `refresh` skips the TTL. The Settings modal's re-check button is pressed by
 *  someone who *just* started the server, so honouring a 30s negative cache
 *  there would answer "still not detected" to a question whose whole point is
 *  that the answer changed. */
export function probeClaudeCode(refresh: boolean): Promise<Model[] | null> {
    if (!env.selfHosted) return Promise.resolve(null);
    if (!refresh && probe && Date.now() - probe.at < PROBE_TTL_MS) return probe.models;
    probe = { at: Date.now(), models: fetchClaudeCodeModels() };
    return probe.models;
}

async function fetchClaudeCodeModels(): Promise<Model[] | null> {
    try {
        // a fixed loopback origin reached only under selfHosted — not a
        // user-supplied URL, so no assertPublicUrl
        const res = await fetch(CLAUDE_CODE_MODELS_URL, {
            redirect: "manual",
            signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        });
        if (!res.ok) return null;
        return parseModels(await res.json());
    } catch {
        return null;
    }
}

/** The OpenAI `/v1/models` shape — `{data:[{id}]}` — not OpenRouter's, which
 *  carries an architecture and a parameter list. Claude Code is text-only and
 *  exposes no reasoning parameter, so both flags are constants.
 *
 *  Ids are filtered through `validModelId` *after* prefixing: the prefixed slug
 *  is what a graph stores and what goes back on the wire, so a row this accepts
 *  is a row that can actually run. Exported for tests. */
export function parseModels(body: unknown): Model[] {
    const data = (body as { data?: unknown } | null)?.data;
    if (!Array.isArray(data)) return [];
    const out: Model[] = [];
    for (const m of data) {
        const raw = (m as { id?: unknown } | null)?.id;
        if (typeof raw !== "string") continue;
        const id = `${PREFIX}${raw}`;
        if (!validModelId(id)) continue;
        // the bare id as name: the picker groups by provider, so a "Claude
        // Code" prefix here would just repeat the section heading above it
        out.push({ id, name: raw, outputModalities: ["text"], supportsReasoning: false });
    }
    return out;
}
