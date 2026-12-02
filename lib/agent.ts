// The agent caps and grant helpers, client-safe: the designer reads them for its
// validation warnings and tool picker, and the server (lib/server/agent.ts,
// runner.ts, workflow.ts) imports the same constants to enforce them — one
// definition, never a mirrored copy.

// grants are now edges from chip nodes into the agent's tools/skills ports —
// these cap how many an agent may carry (enforced on every agent request by
// lib/server/agent.ts and runner.ts)
export const MAX_GRANTED_TOOLS = 20;
export const MAX_GRANTED_SKILLS = 10;

// what a Saturn Agent turn runs on when nothing picked a model: the chat's
// initial selection (app/dashboard/(shell)/agentComposer.tsx).
export const DEFAULT_MODEL = "anthropic/claude-sonnet-4.5";

// how a model slug names its provider. A slug that starts with this prefix is
// an Anthropic API model id (`anthropic:claude-…`): the server strips the prefix
// exactly once and sends the rest to api.anthropic.com
// (lib/server/providers.ts `resolveModel`). Every other slug is an OpenRouter
// slug and goes on the wire as stored — including OpenRouter's own
// `anthropic/…` slugs, which have a slash where this has a colon. Client-safe
// because the designer and the composer read it to pick a logo and a label.
export const ANTHROPIC_MODEL_PREFIX = "anthropic:";

// a model on a provider the user added themselves:
// `custom:<registry entry uuid>:<model id>`. The uuid names the `provider` row
// that holds the base URL and the spec; the rest goes on that provider's wire
// as typed. Parsed by `customSlug` (lib/registry.ts), never by splitting on
// colons: a model id may carry its own (`llama3:8b`).
export const CUSTOM_MODEL_PREFIX = "custom:";

// sentinel toolName of the MCP server grant chip (node type "mcp:<uuid>:*"
// — the only mcp node type the catalog emits). It resolves like any tool
// ref but expands server-side to the server's every enabled + callable tool
// minus the ref's exclude list — no real tool is ever named "*" (registry
// skips one that is), so the sentinel can't collide.
export const ALL_TOOLS = "*";

// the one tool a computer chip grants an agent (docs/computers.md). It runs a
// screenshot-and-act loop on the server against the user's paired computer.
export const USE_COMPUTER = "use_computer";

// per-node tool selection: a server node's config.exclude holds a JSON
// array (as a string — graph config values are strings) of tool names to
// withhold. Caps mirror lib/registry.ts's MAX_MCP_TOOLS / tool-name length
// (importing registry here would cycle: registry imports this module).
const MAX_EXCLUDED_TOOLS = 40;

const isToolExclusionList = (x: unknown): x is string[] =>
    Array.isArray(x) &&
    x.length <= MAX_EXCLUDED_TOOLS &&
    x.every((s) => typeof s === "string" && s.length > 0 && s.length <= 60);

// "" / absent → [] (all tools granted); null = malformed (callers warn and
// grant all, matching the runtime's fail-open expansion)
export function parseToolExclusions(raw: string | undefined): string[] | null {
    if (!raw?.trim()) return [];
    try {
        const parsed: unknown = JSON.parse(raw);
        return isToolExclusionList(parsed) ? parsed : null;
    } catch {
        return null;
    }
}
