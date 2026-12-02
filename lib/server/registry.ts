// Port of the desktop app's registry.rs: the user's own node types — MCP servers,
// skills, memory stores, variables, paired computers (`saveComputer`,
// `computerRow`; the daemon side is computer.ts), and Saturn's builtin-tools row — and the
// CRUD the settings/designer forms drive. The client-safe half (types, caps,
// the uuid check, `canCallTool`, `buildUserCatalog`) is `lib/registry.ts`, and
// this file imports it rather than restating it.
//
// Shape carried over from the desktop schema:
//
// * Kind-specific fields live in one `config` jsonb blob, so a new registry kind
//   needs no schema change.
// * Secrets are not in the row. `auth_token`, the `oauth` set and a *secret*
//   variable's value are `secret` table items (`secrets.ts`, sealed per user);
//   the row keeps only what the UI is allowed to see.
//
// **The read path never returns a secret.** `getUserRegistry` projects
// `has_token` / `connected`, computed from `secrets.ts` but never carrying
// anything out of it. The one deliberate exception: a *non-secret* variable's
// value is viewable by the user's own choice, so it lives in `config` and is
// returned as `value`.
//
// Tenancy: `registry_entry`'s key is `(user_id, id)` and every statement here
// filters `user_id`. The two seeded rows (`saturn.MEMORY_ID`, `saturn.TOOLS_ID`)
// have the same ids for every user, so an id alone identifies nothing.
//
// Ids are lowercased at the boundary: Postgres' uuid type matches an uppercase
// id against the lowercase row, but the secret accounts (`mcp-token:<id>` …)
// are plain text — an uppercase id would write a secret no read or delete ever
// finds again.

import path from "node:path";
import { db } from "@/lib/server/db";
import { subscriptionsChanged } from "@/lib/server/events";
import { guardedGet, MAX_URL, parseRequestUrl, readCapped } from "@/lib/server/http";
import { type Authorized, type DiscoveredTool, refreshTokens, type TokenSet } from "@/lib/server/mcp";
import { MEMORY_ID, TOOLS_ID, mergeTools as mergeSaturnTools } from "@/lib/server/saturn";
import { deleteEntrySecrets, get, has, Secret, set } from "@/lib/server/secrets";
import {
    buildUserCatalog as buildCatalogRows,
    COMPUTER_SESSION_RE,
    type ComputerConfig,
    type ComputerLimits,
    DEFAULT_COMPUTER_LIMITS,
    DEFAULT_COMPUTER_SESSION,
    faviconDomain,
    MAX_COMPUTER_LIMITS,
    MAX_COMPUTER_SESSIONS,
    MAX_CUSTOM_PROVIDERS,
    MAX_MCP_TOOLS,
    type McpTool,
    type ProviderSpec,
    type RegistryEntryRow,
    UUID_RE,
} from "@/lib/registry";
import type { CatalogEntry } from "@/lib/workflow";

// --- caps ---------------------------------------------------------------------

/** Per-kind, per-user backstop — keeps a runaway MCP client from filling the
 *  registry with junk entries. */
export const MAX_ENTRIES_PER_KIND = 50;
/** Names are rendered on a node box — 60 chars is what the designer lays out. */
export const MAX_NAME = 60;
/** A memory store's note. Skills are deliberately uncapped: the instructions
 *  *are* the skill, and a prompt budget is the user's call, not this file's. */
export const MAX_DESCRIPTION = 2000;
/** Bearer tokens and variable values. Long enough for a JWT, short enough that a
 *  paste accident is not stored. */
export const MAX_TOKEN = 4096;
/** 1 MiB of instructions is already far past any prompt budget. */
const MAX_SKILL_FILE = 1 << 20;

// --- types --------------------------------------------------------------------

/** `saturn` is Saturn Agent's own builtin tools: exactly one row per user, seeded
 *  by `store.seedUser` — a kind rather than a special case, because that is what
 *  makes the stored `tools` allowlist, `parseTools`, `canCallTool` and the
 *  settings tri-state apply to them unchanged. */
type Kind = RegistryEntryRow["kind"];

/** One registry row as the client is allowed to see it. */
export type Entry = RegistryEntryRow;

/** The OAuth set for one MCP entry — one secret item, as JSON. Every field is
 *  optional (absent, never null — the stored shape): `{}` until the flow starts. */
export type McpOauth = {
    clientId?: string;
    clientSecret?: string;
    authUrl?: string;
    tokenUrl?: string;
    scope?: string;
    accessToken?: string;
    refreshToken?: string;
    /** epoch ms */
    expiresAt?: number;
    state?: string;
    codeVerifier?: string;
};

/** The `config` blob. One shape for every kind — which fields are meaningful is
 *  decided by `kind`. Defaults are left out on write (`configJson`), so a skill's
 *  config stays `{}`. */
type Config = {
    /** mcp — the server URL; provider — the base URL */
    serverUrl: string;
    /** provider — the wire format, fixed at creation. "" on every other kind. */
    spec: ProviderSpec | "";
    /** provider — the site's favicon as a `data:` URL, "" for none */
    icon: string;
    /** mcp, saturn — the stored tool allowlist */
    tools: McpTool[];
    /** variable — write-only mode. Fixed at creation. */
    secret: boolean;
    /** variable — the plaintext of a NON-secret variable only */
    value: string;
} & ComputerConfig; // computer — `host` is set on computer rows only

const EMPTY: Config = {
    serverUrl: "",
    spec: "",
    icon: "",
    tools: [],
    secret: false,
    value: "",
    host: "",
    port: 0,
    sessions: [DEFAULT_COMPUTER_SESSION],
    screen: true,
    shell: true,
    sshUser: "",
    limits: DEFAULT_COMPUTER_LIMITS,
};

const COMPUTER_EMOJI = "\u{1F5A5}️";

/** One MCP entry WITH its credentials. Server-side only: nothing on this may be
 *  returned to the client. */
export type McpSecrets = {
    id: string;
    serverUrl: string;
    authToken: string | null;
    tools: McpTool[];
    oauth: McpOauth;
};

/** The token refresh. Which stored field feeds which request parameter is
 *  registry knowledge, so the adapter lives here; `freshMcpToken` takes it as a
 *  defaulted parameter so the merge-and-persist logic can be tested offline. */
const refreshViaMcp = (oauth: McpOauth, resource: string): Promise<TokenSet> =>
    refreshTokens({
        tokenUrl: oauth.tokenUrl ?? "",
        clientId: oauth.clientId ?? "",
        clientSecret: oauth.clientSecret ?? null,
        refreshToken: oauth.refreshToken ?? "",
        resource,
    });

// --- helpers ------------------------------------------------------------------

/** A valid uuid, lowercased (see the header), or null. */
const canonId = (id: string): string | null => (UUID_RE.test(id) ? id.toLowerCase() : null);

function requiredName(name: string): string {
    name = name.trim();
    if (!name || name.length > MAX_NAME) throw new Error("Name is required (max 60 chars)");
    return name;
}

/** `optionalId`: present + valid uuid → update, absent → insert. */
function optionalId(id: string | null | undefined): string | null {
    const trimmed = id?.trim();
    if (!trimmed) return null;
    const canon = canonId(trimmed);
    if (!canon) throw new Error("Invalid id");
    return canon;
}

/** Each limit an integer in [1, MAX_COMPUTER_LIMITS]; a missing or non-numeric
 *  one takes its default. Applied on read too, so the ceilings hold however the
 *  row was written. */
export function clampLimits(raw: unknown): ComputerLimits {
    const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const out = { ...DEFAULT_COMPUTER_LIMITS };
    for (const k of Object.keys(out) as (keyof ComputerLimits)[]) {
        const n = o[k];
        if (typeof n === "number" && Number.isFinite(n)) {
            out[k] = Math.min(Math.max(Math.round(n), 1), MAX_COMPUTER_LIMITS[k]);
        }
    }
    return out;
}

/** The session list a save may store: 1..MAX_COMPUTER_SESSIONS valid names,
 *  deduped. A trust boundary — every name reaches the daemon. */
export function parseSessions(raw: unknown): string[] {
    const bad = new Error(`Sessions: 1-${MAX_COMPUTER_SESSIONS} names of lowercase letters, digits and dashes`);
    if (!Array.isArray(raw)) throw bad;
    const names = [...new Set(raw)];
    if (!names.length || names.length > MAX_COMPUTER_SESSIONS) throw bad;
    if (!names.every((n) => typeof n === "string" && COMPUTER_SESSION_RE.test(n))) throw bad;
    return names as string[];
}

// a config that will not parse is treated as empty rather than fatal — the row
// still renders, exactly as a null jsonb column did
function parseConfig(raw: unknown): Config {
    const c = { ...EMPTY, ...(raw && typeof raw === "object" ? raw : {}) } as Config;
    const ok =
        typeof c.serverUrl === "string" &&
        (c.spec === "" || c.spec === "openai" || c.spec === "anthropic") &&
        typeof c.icon === "string" &&
        Array.isArray(c.tools) &&
        typeof c.secret === "boolean" &&
        typeof c.value === "string" &&
        typeof c.host === "string" &&
        Number.isInteger(c.port) &&
        typeof c.screen === "boolean" &&
        typeof c.shell === "boolean" &&
        typeof c.sshUser === "string";
    if (!ok) return { ...EMPTY };
    let sessions = EMPTY.sessions;
    try {
        sessions = parseSessions(c.sessions);
    } catch {}
    return { ...c, sessions, limits: clampLimits(c.limits) };
}

const computerOf = (c: Config): ComputerConfig => ({
    host: c.host,
    port: c.port,
    sessions: c.sessions,
    screen: c.screen,
    shell: c.shell,
    sshUser: c.sshUser,
    limits: c.limits,
});

/** Defaults left out, as serde's `skip_serializing_if` did. The computer
 *  fields ride together, on rows with a host only. */
const configJson = (c: Config): string =>
    JSON.stringify({
        ...(c.serverUrl ? { serverUrl: c.serverUrl } : {}),
        ...(c.spec ? { spec: c.spec } : {}),
        ...(c.icon ? { icon: c.icon } : {}),
        ...(c.tools.length ? { tools: c.tools } : {}),
        ...(c.secret ? { secret: true } : {}),
        ...(c.value ? { value: c.value } : {}),
        ...(c.host ? computerOf(c) : {}),
    });

const parseOauth = (raw: string | null): McpOauth => {
    try {
        const o = raw ? JSON.parse(raw) : null;
        return o && typeof o === "object" && !Array.isArray(o) ? o : {};
    } catch {
        return {};
    }
};

async function readConfig(userId: string, id: string, kind: Kind): Promise<Config | null> {
    const canon = canonId(id);
    if (!canon) return null;
    const { rows } = await db.query(`select config from registry_entry where user_id = $1 and id = $2 and kind = $3`, [
        userId,
        canon,
        kind,
    ]);
    return rows[0] ? parseConfig(rows[0].config) : null;
}

async function countKind(userId: string, kind: Kind): Promise<number> {
    const { rows } = await db.query(`select count(*) from registry_entry where user_id = $1 and kind = $2`, [
        userId,
        kind,
    ]);
    return rows[0].count;
}

async function assertUnderCap(userId: string, kind: Kind): Promise<void> {
    if ((await countKind(userId, kind)) >= MAX_ENTRIES_PER_KIND) {
        throw new Error(`Limit of ${MAX_ENTRIES_PER_KIND} ${kind} entries reached`);
    }
}

async function insertEntry(
    userId: string,
    kind: Kind,
    name: string,
    emoji: string,
    description: string,
    config: Config,
): Promise<string> {
    const id = crypto.randomUUID();
    const at = Date.now();
    await db.query(
        `insert into registry_entry (user_id, id, kind, name, emoji, description, config, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $8)`,
        [userId, id, kind, name, emoji, description, configJson(config), at],
    );
    return id;
}

/**
 * Every update goes through here so `updated_at` can never be forgotten, and so
 * the kind guard (a variable id must not be updatable through the skill form) is
 * applied in one place. "Not found" mirrors the `if (!rowCount)` check every save
 * action had. A null field keeps the stored one (`name` too, which is how the
 * tool-list writers keep it without reading it first).
 */
async function updateEntry(
    userId: string,
    id: string,
    kind: Kind,
    name: string | null,
    emoji: string | null,
    description: string | null,
    config: Config | null,
): Promise<void> {
    const { rowCount } = await db.query(
        `update registry_entry
            set name = coalesce($4, name),
                emoji = coalesce($5, emoji),
                description = coalesce($6, description),
                config = coalesce($7::jsonb, config),
                updated_at = $8
          where user_id = $1 and id = $2 and kind = $3`,
        [userId, id, kind, name, emoji, description, config && configJson(config), Date.now()],
    );
    if (!rowCount) throw new Error("Not found");
}

// --- read paths ---------------------------------------------------------------

/**
 * Port of `getUserRegistry`. `secrets.ts` is consulted only to derive two
 * booleans; nothing it returns leaves this function.
 */
export async function getUserRegistry(userId: string): Promise<Entry[]> {
    // `, id`: created_at is epoch millis, so same-millisecond ties are reachable
    // and would otherwise order arbitrarily
    const { rows } = await db.query(
        `select id, kind, name, emoji, description, config
           from registry_entry where user_id = $1 order by created_at, id`,
        [userId],
    );
    return Promise.all(
        rows.map(async (row): Promise<Entry> => {
            const config = parseConfig(row.config);
            const isVariable = row.kind === "variable";
            const isComputer = row.kind === "computer";
            const isProvider = row.kind === "provider";
            // the bearer a row of this kind keeps: each kind has its own account
            const token = isComputer
                ? Secret.ComputerToken(row.id)
                : isProvider
                  ? Secret.ProviderKey(row.id)
                  : Secret.McpToken(row.id);
            return {
                id: row.id,
                kind: row.kind,
                name: row.name,
                emoji: row.emoji,
                description: row.description,
                server_url: config.serverUrl,
                // Saturn's builtins carry no discovered metadata to store, so the
                // row holds only the user's overrides and the merge happens on
                // the way out — the settings page renders the full tri-state
                // list off the `list_registry` call it already makes.
                tools: row.id === TOOLS_ID ? mergeSaturnTools(config.tools) : config.tools,
                // `(auth_token <> '')`, following the kind: a secret variable's
                // value, a regular one's plaintext, else the manual MCP token.
                // Not cosmetic: `has_token` is the ONLY signal the variable modal
                // has that a secret value is stored, and it gates the "clear
                // stored value" checkbox.
                has_token: isVariable
                    ? config.secret
                        ? await has(userId, Secret.Variable(row.id))
                        : config.value !== ""
                    : await has(userId, token),
                // `(oauth->>'accessToken' <> '')`: presence of the OAuth item is
                // NOT enough — the pending set written before the redirect has no
                // access token yet and must not read as connected.
                connected: !!parseOauth(await get(userId, Secret.McpOauth(row.id))).accessToken,
                secret: isVariable && config.secret,
                // a secret variable's value is never projected here
                value: isVariable && !config.secret ? config.value : "",
                ...(isComputer ? { computer: computerOf(config) } : {}),
                ...(isProvider && config.spec ? { provider: { spec: config.spec, icon: config.icon } } : {}),
            };
        }),
    );
}

/** Port of `getMcpSecrets`. Server-side MCP calls only — nothing on the returned
 *  object may be handed to the client. */
export async function mcpSecrets(userId: string, id: string): Promise<McpSecrets | null> {
    const canon = canonId(id);
    if (!canon) return null;
    const config = await readConfig(userId, canon, "mcp");
    if (!config) return null;
    return {
        id: canon,
        serverUrl: config.serverUrl,
        authToken: await get(userId, Secret.McpToken(canon)),
        tools: config.tools,
        oauth: parseOauth(await get(userId, Secret.McpOauth(canon))),
    };
}

// Single-flight per (user, entry): two runs refreshing the same set at once would
// spend the same refresh token twice, and on a rotating server the loser's
// invalid_grant clears the set the winner just stored (the desktop had this race
// too). ponytail: a caller whose `entry` snapshot predates a refresh that has
// already finished still refreshes with the rotated-away token; re-read the set
// inside the flight if that shows up.
// On globalThis, as bus.ts is: scheduled runs live in instrumentation.ts's
// bundle and test runs in the route handlers', and both must share one flight.
const gr = globalThis as typeof globalThis & { __saturnMcpRefreshing?: Map<string, Promise<McpOauth>> };
const refreshing = (gr.__saturnMcpRefreshing ??= new Map<string, Promise<McpOauth>>());

/**
 * Bearer token for a server-side MCP call: a manual token wins, otherwise the
 * stored OAuth access token, refreshed and persisted when expired. Returns the
 * OAuth set as stored *after* any refresh so a caller never holds a rotated-away
 * refresh token. `refresh` is replaced only by tests.
 */
export async function freshMcpToken(
    userId: string,
    entry: McpSecrets,
    refresh = refreshViaMcp,
): Promise<[string | null, McpOauth]> {
    let oauth = { ...entry.oauth };
    if (entry.authToken !== null) return [entry.authToken, oauth];

    const refreshable =
        oauth.accessToken != null &&
        oauth.tokenUrl != null &&
        oauth.clientId != null &&
        oauth.refreshToken != null &&
        oauth.expiresAt != null &&
        oauth.expiresAt < Date.now();
    if (refreshable) {
        const key = `${userId}:${entry.id}`;
        let flight = refreshing.get(key);
        if (!flight) {
            flight = (async () => {
                let next: McpOauth;
                try {
                    const fresh = await refresh(oauth, entry.serverUrl);
                    next = {
                        ...oauth,
                        accessToken: fresh.accessToken,
                        // a token endpoint that omits refresh_token leaves the old
                        // one in force; one that rotates it must not leave the old
                        // one behind
                        refreshToken: fresh.refreshToken ?? oauth.refreshToken,
                        // NOT `?? oauth.expiresAt`: no expires_in clears the
                        // expiry, which stops the next call from refreshing at all
                        // (the token is then used until it 401s). Keeping a stale
                        // expiry would refresh on every single call instead.
                        expiresAt: fresh.expiresAt ?? undefined,
                    };
                    if (next.expiresAt === undefined) delete next.expiresAt;
                } catch {
                    // A refresh token the server no longer honours is a dead end,
                    // not a failure to report: throwing would stop the caller ever
                    // reaching the 401 that re-starts authorization. Dropping the
                    // whole set makes the next call a 401 with no credential,
                    // which *is* the way back. The client id goes with it —
                    // authorization re-registers unconditionally.
                    next = {};
                }
                await writeMcpOauth(userId, entry.id, next);
                return next;
            })().finally(() => refreshing.delete(key));
            refreshing.set(key, flight);
        }
        oauth = { ...(await flight) };
    }
    return [oauth.accessToken || null, oauth];
}

/** One computer's row, for the daemon client (computer.ts). Never the token.
 *  An unknown, malformed or foreign id is "Not found". */
export async function computerRow(userId: string, id: string): Promise<{ name: string; config: ComputerConfig }> {
    const canon = canonId(id);
    const { rows } = canon
        ? await db.query(`select name, config from registry_entry where user_id = $1 and id = $2 and kind = 'computer'`, [
              userId,
              canon,
          ])
        : { rows: [] };
    if (!rows[0]) throw new Error("Not found");
    return { name: rows[0].name, config: computerOf(parseConfig(rows[0].config)) };
}

/** One variable's plaintext. Secret variables come from `secrets.ts`, regular
 *  ones from the row — the same split `getUserRegistry` reads. */
export async function variableValue(userId: string, id: string): Promise<string | null> {
    const canon = canonId(id);
    if (!canon) return null;
    const config = await readConfig(userId, canon, "variable");
    if (!config) return null;
    return config.secret ? get(userId, Secret.Variable(canon)) : config.value;
}

/** The lookup `integrations.substituteVariables` takes. Plaintext resolution
 *  happens ONLY at the point of consumption — this closure is the whole of the
 *  substitution surface, built per call site and bound to one user, so nothing
 *  can substitute a sentinel by accident or across tenants. */
export function variableLookup(userId: string): (id: string) => Promise<string | null> {
    return (id) => variableValue(userId, id);
}

// --- catalog ------------------------------------------------------------------

/** `lib/registry.ts`'s `buildUserCatalog` — the one implementation, shared with
 *  the designer — keyed by node type, which is what every server consumer (the
 *  interpreter's registry overlay, `validateGraphStrict`) wants. */
export function buildUserCatalog(rows: Entry[]): Map<string, CatalogEntry> {
    return new Map(buildCatalogRows(rows).map((e) => [e.key, e]));
}

// --- tool list ----------------------------------------------------------------

/** Port of `parseTools` (the settings action) — a trust boundary: the list
 *  arrives as a JSON string from the client, which only ever submits
 *  `{name, access, enabled}`; discovered metadata is re-attached from storage by
 *  `saveMcpServer`. */
export function parseTools(raw: string): McpTool[] {
    let items: unknown;
    try {
        items = JSON.parse(raw);
    } catch {
        throw new Error("Invalid tools");
    }
    if (!Array.isArray(items) || items.length > MAX_MCP_TOOLS) throw new Error("Invalid tools");
    const seen = new Set<string>();
    return items.map((item): McpTool => {
        if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Invalid tools");
        // a missing or non-string name is the *name* error, not "Invalid tools"
        const name = typeof item.name === "string" ? item.name.trim() : "";
        if (!name || name.length > MAX_NAME) throw new Error("Tool names must be 1-60 chars");
        if (item.access !== "read" && item.access !== "write") throw new Error("Invalid tool access");
        if (typeof item.enabled !== "boolean") throw new Error("Invalid tools");
        if (seen.has(name)) throw new Error(`Duplicate tool name: ${name}`);
        seen.add(name);
        return { name, access: item.access, enabled: item.enabled };
    });
}

/**
 * Port of `mergeTools`. Discovered tools REPLACE the stored allowlist; `access`
 * is the user's grant and survives, except that a read-only tool is capped at
 * "read" (a write grant there is meaningless). Newly seen read-only tools start
 * on, write-capable ones start off, unknown ones start off at read — least
 * privilege in every direction.
 */
export function mergeTools(existing: McpTool[], discovered: DiscoveredTool[]): McpTool[] {
    return discovered.slice(0, MAX_MCP_TOOLS).map((d) => {
        // freshly discovered metadata always overwrites what is stored —
        // including with undefined, which drops a stale annotation. An empty
        // description is skipped, so a stored one survives; an empty params
        // array does overwrite.
        const freshMeta = (t: McpTool): McpTool => {
            const out: McpTool = {
                ...t,
                ...(d.description ? { description: d.description } : {}),
                params: d.params,
            };
            if (d.readOnly === undefined) delete out.readOnly;
            else out.readOnly = d.readOnly;
            return out;
        };
        const kept = existing.find((t) => t.name === d.name);
        if (kept) {
            const t = freshMeta(kept);
            if (d.readOnly === true) t.access = "read";
            return t;
        }
        return freshMeta({
            name: d.name,
            access: d.readOnly === false ? "write" : "read",
            enabled: d.readOnly === true,
        });
    });
}

// --- writes -------------------------------------------------------------------

/** Port of `saveMcpServer`. Returns the entry id. */
export async function saveMcpServer(
    userId: string,
    id: string | null,
    name: string,
    serverUrl: string,
    authToken: string,
    clearToken: boolean,
    toolsJson: string,
): Promise<string> {
    const existingId = optionalId(id);
    name = requiredName(name);
    serverUrl = serverUrl.trim();
    // The scheme-only policy the MCP client applies at fetch time. Sync and
    // resolver-free — a save must not block on DNS. The egress guard
    // (`assertPublicUrl`) runs at every fetch in
    // `mcp.ts`, because a name that was public at save time can point elsewhere
    // by the time it is called.
    parseRequestUrl(serverUrl);
    authToken = authToken.trim();
    if (authToken.length > MAX_TOKEN) throw new Error("Token too long");
    const tools = parseTools(toolsJson);

    let entryId: string;
    if (existingId) {
        // parseTools strips everything but {name, access, enabled}; re-attach
        // the stored discovered metadata by tool name so a settings save does
        // not wipe it
        const stored = (await readConfig(userId, existingId, "mcp"))?.tools;
        if (!stored) throw new Error("Not found");
        for (const tool of tools) {
            const prev = stored.find((p) => p.name === tool.name);
            if (prev?.readOnly !== undefined) tool.readOnly = prev.readOnly;
            if (prev?.description !== undefined) tool.description = prev.description;
            if (prev?.params !== undefined) tool.params = prev.params;
        }
        await updateEntry(userId, existingId, "mcp", name, null, null, { ...EMPTY, serverUrl, tools });
        entryId = existingId;
    } else {
        await assertUnderCap(userId, "mcp");
        entryId = await insertEntry(userId, "mcp", name, "", "", { ...EMPTY, serverUrl, tools });
    }
    // the secret is written only after the row exists / was found, so a rejected
    // save never leaves a secret with nothing pointing at it
    await set(userId, Secret.McpToken(entryId), authToken, clearToken);
    return entryId;
}

// --- custom model providers ---------------------------------------------------

/** A multi-size .ico is commonly 15 KiB (api.openai.com's is). It rides every
 *  `getUserRegistry` read, so the cap is tight; a larger one is dropped and the
 *  tile shows the wrench. */
const MAX_ICON_BYTES = 32_768;
const ICON_TIMEOUT_MS = 4_000;
/** Raster types only, matched exactly and written back as these literals, so
 *  no header text reaches the stored `data:` URL. No SVG. */
const ICON_MIMES = ["image/x-icon", "image/vnd.microsoft.icon", "image/png", "image/jpeg", "image/gif", "image/webp"];

/**
 * The base URL a provider row may store: http(s), no credentials, no query, no
 * fragment, no trailing slash. Scheme-only, like `saveMcpServer`: the egress
 * guard runs at every request (`providers.guardBase`), because a name that was
 * public at save time can point elsewhere by the time it is called.
 */
function parseBaseUrl(raw: string): URL {
    raw = raw.trim();
    if (raw.length > MAX_URL) throw new Error("Base URL is too long");
    let url: URL;
    try {
        url = parseRequestUrl(raw);
    } catch {
        throw new Error("Base URL must be an http or https URL");
    }
    if (url.username || url.password) throw new Error("Base URL must not carry credentials — the key goes in its own field");
    if (url.search || url.hash) throw new Error("Base URL must not have a query or a fragment");
    return url;
}

/**
 * The site's favicon as a `data:` URL, or "" — never a failure: the tile falls
 * back to the wrench. Tries the API host, then the brand's apex domain
 * (api.example.com rarely serves one, example.com does).
 */
// ponytail: /favicon.ico only; parse the home page's <link rel="icon"> if real
// providers turn out not to serve one there
async function fetchIcon(base: URL): Promise<string> {
    const apex = faviconDomain(base.href);
    const origins = new Set([base.origin, ...(apex ? [`https://${apex}`] : [])]);
    for (const origin of origins) {
        try {
            const res = await guardedGet(`${origin}/favicon.ico`, ICON_TIMEOUT_MS);
            const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
            const mime = ICON_MIMES.find((m) => m === type);
            if (!res.ok || !mime) {
                await res.body?.cancel().catch(() => {});
                continue;
            }
            const { bytes, truncated } = await readCapped(res, MAX_ICON_BYTES);
            if (truncated || bytes.length === 0) continue;
            return `data:${mime};base64,${bytes.toString("base64")}`;
        } catch {
            // unreachable, refused by the guard, timed out: try the next origin
        }
    }
    return "";
}

/**
 * Adds or edits a model provider the user defined. Returns the entry id.
 *
 * The key is sent only to the host it was entered for: moving the base URL to
 * another origin without typing the key again is refused, or an edit could
 * point a stored key at a host of someone's choosing. The spec is fixed at
 * creation, since saved model slugs are only meaningful on the wire they were
 * listed for.
 */
export async function saveProvider(
    userId: string,
    id: string | null,
    name: string,
    baseUrl: string,
    spec: string,
    apiKey: string,
    clearKey: boolean,
): Promise<string> {
    const existingId = optionalId(id);
    name = requiredName(name);
    const url = parseBaseUrl(baseUrl);
    const serverUrl = url.origin + url.pathname.replace(/\/+$/, "");
    if (spec !== "openai" && spec !== "anthropic") throw new Error("Pick the API the provider speaks");
    apiKey = apiKey.trim();
    if (apiKey.length > MAX_TOKEN) throw new Error("Key too long");

    let entryId: string;
    if (existingId) {
        const stored = await readConfig(userId, existingId, "provider");
        if (!stored) throw new Error("Not found");
        if (stored.spec !== spec) throw new Error("A provider's API cannot change — add a new provider instead");
        const moved = new URL(stored.serverUrl).origin !== url.origin;
        if (moved && (!apiKey || clearKey)) {
            throw new Error("The base URL points at another host — enter the API key again");
        }
        const icon = moved ? await fetchIcon(url) : stored.icon;
        await updateEntry(userId, existingId, "provider", name, null, null, { ...EMPTY, serverUrl, spec, icon });
        entryId = existingId;
    } else {
        if ((await countKind(userId, "provider")) >= MAX_CUSTOM_PROVIDERS) {
            throw new Error(`Limit of ${MAX_CUSTOM_PROVIDERS} custom providers reached`);
        }
        const icon = await fetchIcon(url);
        entryId = await insertEntry(userId, "provider", name, "", "", { ...EMPTY, serverUrl, spec, icon });
    }
    // after the row, as in `saveMcpServer`: a rejected save leaves no orphan
    await set(userId, Secret.ProviderKey(entryId), apiKey, clearKey);
    return entryId;
}

/** One provider row as the model-call path needs it, or null: unknown id,
 *  another user's id and a row of another kind all read the same. The key is
 *  not here; `runner.modelKey` reads it. */
export async function getProvider(
    userId: string,
    id: string,
): Promise<{ name: string; baseUrl: string; spec: ProviderSpec } | null> {
    const canon = canonId(id);
    if (!canon) return null;
    const { rows } = await db.query(
        `select name, config from registry_entry where user_id = $1 and id = $2 and kind = 'provider'`,
        [userId, canon],
    );
    if (!rows[0]) return null;
    const c = parseConfig(rows[0].config);
    return c.spec && c.serverUrl ? { name: rows[0].name, baseUrl: c.serverUrl, spec: c.spec } : null;
}

/**
 * Port of `saveSkill` and `saveMemoryStore` — the two kinds that are nothing but
 * name + emoji + description, with no secret to place. A skill's `description`
 * is its instructions: injected verbatim into the agent's system prompt by id,
 * never by caller-supplied text.
 *
 * The default emoji and the over-length message are properties of the kind, so
 * they are derived here rather than passed by every caller.
 */
export async function saveEntry(
    userId: string,
    kind: Kind,
    id: string | null,
    name: string,
    emoji: string,
    description: string,
): Promise<string> {
    // mcp and variable carry config and a secret, and the saturn row is seeded
    // rather than created — they have their own savers and must never take this
    // path.
    if (kind !== "skill" && kind !== "memory") throw new Error("Unsupported kind");
    const existingId = optionalId(id);
    name = requiredName(name);
    emoji = emoji.trim() || (kind === "skill" ? "⚙️" : "🧠");
    description = description.trim();
    if (kind === "memory" && description.length > MAX_DESCRIPTION) throw new Error("Note too long");
    if (existingId) {
        await updateEntry(userId, existingId, kind, name, emoji, description, null);
        return existingId;
    }
    await assertUnderCap(userId, kind);
    return insertEntry(userId, kind, name, emoji, description, EMPTY);
}

/**
 * Import a skill from a file the user picked — a `SKILL.md` and friends:
 * optional YAML front matter for the name, the body as the instructions. The
 * browser reads the file and sends its name and text (contract §5: the server
 * never reads a path the user names). `filename` may carry the picked folder
 * (`ponytail/SKILL.md`), which is how a `SKILL.md` gets its directory's name.
 */
export async function importSkill(userId: string, filename: string, text: string): Promise<string> {
    // a skill is prose; anything this size is a mispick, and it would land in
    // the database and in every prompt that grants it
    if (Buffer.byteLength(text) > MAX_SKILL_FILE) throw new Error("File too large");
    const [name, body] = skillFromText(text, filename);
    return saveEntry(userId, "skill", null, name, "", body);
}

/** Name from front matter, else the file name — with `SKILL.md` taking the
 *  directory's name, which is how the convention spells it. */
export function skillFromText(text: string, filename: string): [string, string] {
    const [front, body] = splitFrontMatter(text);
    const line = front
        ?.split("\n")
        .map((l) => l.trim())
        .find((l) => l.startsWith("name:"));
    const name = line?.slice("name:".length).trim().replace(/^["']+|["']+$/g, "");
    return [name || fileName(filename), body.trim()];
}

function splitFrontMatter(text: string): [string | null, string] {
    const rest = text.startsWith("---\n") ? text.slice(4) : text.startsWith("---\r\n") ? text.slice(5) : null;
    if (rest === null) return [null, text];
    const i = rest.indexOf("\n---");
    if (i < 0) return [null, text];
    // past the closing fence's own line, so the body never starts with `---`
    const after = rest.slice(i + 1);
    const nl = after.indexOf("\n");
    return [rest.slice(0, i), nl < 0 ? "" : after.slice(nl + 1)];
}

function fileName(filename: string): string {
    const { name: stem, dir } = path.posix.parse(filename);
    if (stem.toLowerCase() === "skill" && path.posix.basename(dir)) return path.posix.basename(dir);
    return stem || "skill";
}

/** Port of `saveVariable`. Mode (`secret`) is fixed at creation: the edit
 *  checkbox is disabled client-side, so the stored mode is read back here and the
 *  submitted one is never trusted. */
export async function saveVariable(
    userId: string,
    id: string | null,
    name: string,
    value: string,
    clearValue: boolean,
    secret: boolean,
): Promise<string> {
    const existingId = optionalId(id);
    name = requiredName(name);
    value = value.trim();
    if (value.length > MAX_TOKEN) throw new Error("Value too long");

    if (existingId) {
        const stored = await readConfig(userId, existingId, "variable");
        if (!stored) throw new Error("Not found");
        // regular variables: the submitted plaintext is authoritative, blank
        // included. Secret ones keep nothing in the row — their value is a
        // secret item.
        await updateEntry(userId, existingId, "variable", name, null, null, {
            ...stored,
            value: stored.secret ? "" : value,
        });
        if (stored.secret) {
            // write-only: blank keeps, clear erases, filled overwrites
            await set(userId, Secret.Variable(existingId), value, clearValue);
        }
        // AFTER the secret write, not before: a variable can be an event node's
        // bot token, and waking the transports while the old value is still
        // stored would just re-cache the old token for another minute.
        subscriptionsChanged();
        return existingId;
    }
    if (!value) throw new Error("Value is required");
    if ((await countKind(userId, "variable")) >= MAX_ENTRIES_PER_KIND) {
        throw new Error(`Limit of ${MAX_ENTRIES_PER_KIND} variables reached`);
    }
    const newId = await insertEntry(userId, "variable", name, "", "", { ...EMPTY, secret, value: secret ? "" : value });
    if (secret) await set(userId, Secret.Variable(newId), value, false);
    subscriptionsChanged();
    return newId;
}

/** What a computer save may change. Setup writes the address half, settings
 *  the rest; a field left out keeps the stored value. */
export type ComputerFields = {
    name?: string;
    emoji?: string;
    description?: string;
    host?: string;
    port?: number;
    sshUser?: string;
    sessions?: unknown;
    screen?: boolean;
    shell?: boolean;
    limits?: unknown;
};

/**
 * Creates (setup — it always has a host) or updates (settings, a re-run setup)
 * one computer, and returns its id. No `id` with a host already paired updates
 * that row, so setting the same machine up twice makes one computer. The
 * daemon token is not written here: the setup job stores it once this returns,
 * so a refused save never leaves a token with no row.
 */
export async function saveComputer(userId: string, id: string | null, f: ComputerFields): Promise<string> {
    let existingId = optionalId(id);
    if (!existingId && f.host) {
        const { rows } = await db.query(
            `select id from registry_entry where user_id = $1 and kind = 'computer' and config->>'host' = $2 limit 1`,
            [userId, f.host],
        );
        existingId = rows[0]?.id ?? null;
    }
    if (f.limits !== undefined && (!f.limits || typeof f.limits !== "object" || Array.isArray(f.limits))) {
        throw new Error("Invalid limits");
    }
    if (f.port !== undefined && !(Number.isInteger(f.port) && f.port > 0 && f.port < 65536)) {
        throw new Error("Invalid port");
    }
    const stored = existingId ? await readConfig(userId, existingId, "computer") : { ...EMPTY };
    if (!stored) throw new Error("Not found");
    const config: Config = {
        ...stored,
        ...(f.host !== undefined ? { host: f.host } : {}),
        ...(f.port !== undefined ? { port: f.port } : {}),
        ...(f.sshUser !== undefined ? { sshUser: f.sshUser } : {}),
        ...(f.sessions !== undefined ? { sessions: parseSessions(f.sessions) } : {}),
        ...(f.screen !== undefined ? { screen: f.screen } : {}),
        ...(f.shell !== undefined ? { shell: f.shell } : {}),
        ...(f.limits !== undefined ? { limits: clampLimits({ ...stored.limits, ...f.limits }) } : {}),
    };
    if (!config.host) throw new Error("This computer has no address: run setup");
    const name = f.name === undefined ? null : requiredName(f.name);
    const description = f.description === undefined ? null : f.description.trim();
    if (description !== null && description.length > MAX_DESCRIPTION) throw new Error("Description too long");
    const emoji = f.emoji === undefined ? null : f.emoji.trim() || COMPUTER_EMOJI;
    if (existingId) {
        await updateEntry(userId, existingId, "computer", name, emoji, description, config);
        return existingId;
    }
    await assertUnderCap(userId, "computer");
    const fallback = config.host.split(".")[0].slice(0, MAX_NAME);
    return insertEntry(userId, "computer", name ?? fallback, emoji ?? COMPUTER_EMOJI, description ?? "", config);
}

/** Replaces an MCP entry's stored tool allowlist — the discovery path's write. */
export async function setMcpTools(userId: string, id: string, tools: McpTool[]): Promise<void> {
    const config = await readConfig(userId, id, "mcp");
    if (!config) throw new Error("Not found");
    await updateEntry(userId, id.toLowerCase(), "mcp", null, null, null, { ...config, tools });
}

/**
 * Saturn Agent's own builtin grants — the same stored allowlist an MCP entry
 * carries, on the seeded `saturn` row. Still through `updateEntry` so the kind
 * guard and `updated_at` cannot be skipped; the row is read first so nothing
 * else in the blob is dropped on the way through.
 */
export async function setSaturnTools(userId: string, tools: McpTool[]): Promise<void> {
    const config = await readConfig(userId, TOOLS_ID, "saturn");
    if (!config) throw new Error("Not found");
    // Stored through the same merge every read takes: a name that is no builtin
    // is dropped, so a save cannot park a grant for a tool that does not exist.
    await updateEntry(userId, TOOLS_ID, "saturn", null, null, null, { ...config, tools: mergeSaturnTools(tools) });
}

/**
 * Persists the result of one interactive authorization and hands back the access
 * token it just stored. Which field of the flow's result feeds which stored field
 * is registry knowledge, so the mapping lives here beside `refreshViaMcp`.
 * `state` and `codeVerifier` stay unset: the pending half is parked server-side
 * by the OAuth callback, never in this set.
 */
export async function storeMcpOauth(userId: string, id: string, auth: Authorized): Promise<string> {
    const oauth: McpOauth = {
        clientId: auth.clientId,
        authUrl: auth.meta.authorizationEndpoint,
        tokenUrl: auth.meta.tokenEndpoint,
        accessToken: auth.tokens.accessToken,
    };
    if (auth.clientSecret !== null) oauth.clientSecret = auth.clientSecret;
    if (auth.meta.scope !== null) oauth.scope = auth.meta.scope;
    if (auth.tokens.refreshToken !== null) oauth.refreshToken = auth.tokens.refreshToken;
    if (auth.tokens.expiresAt !== null) oauth.expiresAt = auth.tokens.expiresAt;
    await writeMcpOauth(userId, id, oauth);
    return auth.tokens.accessToken;
}

/**
 * Persists an MCP entry's OAuth set (the exchanged set in the callback, the
 * rotated set after a refresh). The whole blob is one secret item: it carries
 * the client secret, the access token and the refresh token, none of which may
 * sit in the row.
 */
export async function writeMcpOauth(userId: string, id: string, oauth: McpOauth): Promise<void> {
    // The row goes FIRST, and no row means no write: a secret written for a row
    // that is already gone is an orphan holding an access token, a refresh token
    // and the client secret, with nothing left to ever sweep it (`deleteEntry`
    // sweeps by id). `updated_at` is also the settings list's sort key.
    const canon = canonId(id);
    const { rowCount } = canon
        ? await db.query(
              `update registry_entry set updated_at = $3 where user_id = $1 and id = $2 and kind = 'mcp'`,
              [userId, canon, Date.now()],
          )
        : { rowCount: 0 };
    if (!canon || !rowCount) throw new Error("Not found");
    await set(userId, Secret.McpOauth(canon), JSON.stringify(oauth), false);
}

/**
 * Deletes one entry and everything that belongs to it. Returns whether a row was
 * actually removed (the caller picks whether zero is an error).
 *
 * The secret sweep happens here, not at call sites: an orphaned token is a leak.
 * A memory store's items go with the row through the `memory_item` foreign key.
 */
export async function deleteEntry(userId: string, id: string): Promise<boolean> {
    // Before the shape check, and here rather than on the command: no future RPC
    // command or Saturn tool can route around a guard that lives here.
    // Case-folded, because Postgres would match an uppercase spelling of the id.
    const lower = id.toLowerCase();
    if (lower === MEMORY_ID) throw new Error("Saturn's memory store cannot be deleted");
    // the row IS Saturn's tool surface; deleting it would silently reset every
    // grant the user made to the policy defaults
    if (lower === TOOLS_ID) throw new Error("Saturn's own tools cannot be deleted");
    const canon = canonId(id);
    if (!canon) throw new Error("Invalid id");
    // A computer is told to wipe its sessions and switch itself off first, while
    // its row and token still exist to reach it. Best effort and short: an
    // offline machine must not make its entry undeletable (docs/computers.md has
    // the manual uninstall). Any other kind reads "Not found" there, swallowed.
    // Dynamic, because computer.ts imports this module. The race bounds a cold
    // tailnet start too, which the call's own timeout does not cover.
    const { daemonJson } = await import("@/lib/server/computer");
    const disable = daemonJson(userId, canon, "POST", "/disable", {}, 5_000).catch(() => {});
    await Promise.race([disable, new Promise((r) => setTimeout(r, 5_000).unref())]);
    const { rowCount } = await db.query(`delete from registry_entry where user_id = $1 and id = $2`, [userId, canon]);
    await deleteEntrySecrets(userId, canon);
    // unconditional rather than kind-checked: a deleted *variable* unsubscribes
    // every event node that used it as a bot token, and the kind is gone with
    // the row. A spurious wake after another kind's delete costs one feed scan.
    if (rowCount) subscriptionsChanged();
    return !!rowCount;
}
