// The MCP Streamable-HTTP client (tool discovery, tool calls) plus the OAuth 2.1
// flow MCP servers use: protected-resource metadata → authorization-server
// metadata → dynamic client registration → PKCE authorization code. Port of
// src-tauri/src/mcp.rs.
//
// The egress guard is BACK on a hosted server (contract §5). The URL policy is
// http.ts's: `parseRequestUrl` (scheme-only) plus `assertPublicUrl`, which is a
// no-op when the operator set SATURN_SELF_HOSTED=1 — there a locally-run MCP
// server (`hound --http` serves `http://127.0.0.1:8765/mcp`) is the normal case,
// exactly as on the desktop. Otherwise the server URL comes from an untrusted
// account, and so does everything a server hands back — authorization_servers,
// the authorization/token/registration endpoints, the PRM resource URL — so
// every one of those hops must resolve to a public address.
//
// Still exactly ONE fetch site, `sendGuarded`, which runs both checks on the
// start hop and on every redirect. Adding a second fetch site is how the guard
// gets skipped; don't. Redirects are followed manually (fetch's own follower
// would chase a 30x onto file:/data: or onto 169.254.169.254).
//
// Nothing here logs. An access token, a refresh token, an authorization code
// and a PKCE verifier all pass through this module; nothing formats a
// `TokenSet` into a string or an Error message.

import { createHash, randomBytes } from "node:crypto";
import { assertPublicUrl, netError, parseRequestUrl, readCapped } from "@/lib/server/http";
import type { McpToolParam } from "@/lib/workflow";

/** MCP revision this client speaks; sent as `mcp-protocol-version` and in the
 *  initialize params. Servers negotiate down, so a fixed value is fine. */
export const PROTOCOL_VERSION = "2025-06-18";
/** A *total* deadline per logical request, so an MCP server that streams
 *  forever cannot hang a run. It covers every redirect hop of one request. */
const TIMEOUT_MS = 15_000;
/** Mirrors http.ts: each hop is a fresh SSRF decision and five is already more
 *  than any real server needs. */
const MAX_REDIRECTS = 5;
/** Read cap so an endless response body cannot exhaust memory. Larger than
 *  http.ts's 1 MiB because a legitimate `tools/list` page carrying 100+ JSON
 *  Schemas is genuinely big — the cap only has to stop an infinite stream. */
const MAX_RESPONSE_BYTES = 4_194_304;

/** Bound on the params a tool node exposes. Tool schemas are arbitrary JSON
 *  from a third-party server, so an unbounded property list would become an
 *  unbounded node config. */
const MAX_TOOL_PARAMS = 12;
const MAX_PARAM_NAME = 60;
const MAX_PARAM_DESCRIPTION = 200;
/** Stops a server paginating `tools/list` forever. Checked between pages, so a
 *  single oversized page can overshoot — ported as-is. */
const MAX_TOOLS = 500;
const PARAM_TYPES = ["string", "number", "boolean", "array", "object"];

/** How long a started authorization stays redeemable: long enough to log in
 *  and pass 2FA at the far end. The pending-state store expires on it. */
export const PENDING_TTL_MS = 300_000;

// --- errors ----------------------------------------------------------------

/** The one failure the caller must tell apart: a 401 means "start the OAuth
 *  flow", every other (plain Error) failure is terminal for this call.
 *  `challenge` is the raw `WWW-Authenticate` header (possibly empty) —
 *  `beginAuthorize` hands it to the PRM lookup, which reads
 *  `resource_metadata="…"` out of it. */
export class McpAuthRequired extends Error {
    constructor(readonly challenge: string) {
        super("MCP server requires authorization");
    }
}

// --- the single guarded fetch site -----------------------------------------

const REDIRECT_STATUS = [301, 302, 303, 307, 308];

/** The only place this module touches the network. Runs the URL policy on the
 *  start hop and on every redirect, and holds one wall-clock deadline across
 *  all hops (the signal also bounds the caller's body read). */
async function sendGuarded(
    method: "GET" | "POST",
    startUrl: string,
    headers: Record<string, string>,
    body?: string | URLSearchParams,
): Promise<Response> {
    const deadline = Date.now() + TIMEOUT_MS;
    let current = startUrl;
    let curMethod = method;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error("timed out");
        const url = parseRequestUrl(current); // scheme check — every hop
        await assertPublicUrl(url); // hosted egress guard — every hop
        let res: Response;
        try {
            res = await fetch(url, {
                method: curMethod,
                headers,
                body,
                redirect: "manual",
                signal: AbortSignal.timeout(remaining),
            });
        } catch (e) {
            throw new Error(netError(e));
        }

        if (!REDIRECT_STATUS.includes(res.status)) return res;
        const location = res.headers.get("location");
        if (location === null) return res; // a 30x without Location is just the response
        await res.body?.cancel().catch(() => {});
        if (hop === MAX_REDIRECTS) throw new Error("too many redirects");
        let next: URL;
        try {
            next = new URL(location, url);
        } catch {
            throw new Error("invalid redirect location");
        }
        // credentials never follow a cross-origin redirect (the fetch spec's
        // Authorization strip — a server must not be able to 30x our bearer
        // token, or an OAuth client secret, onto a host of its choosing)
        if (next.origin !== url.origin) {
            delete headers.authorization;
            delete headers.cookie;
        }
        current = next.toString();
        // 301/302/303 downgrade the method to GET and drop the request body
        if (res.status === 301 || res.status === 302 || res.status === 303) {
            curMethod = "GET";
            body = undefined;
            delete headers["content-type"];
        }
    }
    throw new Error("too many redirects"); // unreachable — the loop returns first
}

async function readBody(res: Response): Promise<string> {
    try {
        return (await readCapped(res, MAX_RESPONSE_BYTES)).bytes.toString("utf8");
    } catch (e) {
        throw new Error(netError(e));
    }
}

/** `j?.[key]` on parsed JSON — undefined for a missing key or a non-object. */
const field = (j: unknown, key: string): unknown =>
    typeof j === "object" && j !== null ? (j as Record<string, unknown>)[key] : undefined;

const str = (j: unknown): string | null => (typeof j === "string" ? j : null);

const arr = (j: unknown): unknown[] => (Array.isArray(j) ? j : []);

function parseJson(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

// --- tool schemas ----------------------------------------------------------

export type DiscoveredTool = {
    name: string;
    description: string;
    /** tri-state: present when the server annotates the tool, absent when it
     *  sends no annotations at all (capability unknown — most servers) */
    readOnly?: boolean;
    params: McpToolParam[];
};

/** property schema → param type. Handles the union spellings real servers use —
 *  `type: ["null","array"]`, anyOf/oneOf variants — by taking the first
 *  recognized non-null type; integer folds into number; anything else
 *  (enum-only, $ref, missing) falls back to string. */
function paramType(p: unknown): McpToolParam["type"] {
    const t = field(p, "type");
    const candidates: unknown[] = Array.isArray(t) ? [...t] : [t];
    for (const alt of [field(p, "anyOf"), field(p, "oneOf")]) {
        for (const variant of arr(alt)) candidates.push(field(variant, "type"));
    }
    for (const c of candidates) {
        if (c === "integer") return "number";
        if (typeof c === "string" && c !== "null" && PARAM_TYPES.includes(c)) return c as McpToolParam["type"];
    }
    return "string";
}

/** Bounded param list from a tool's inputSchema — top-level properties +
 *  required only; schemas are arbitrary third-party JSON, so stay defensive.
 *  `Object.entries` order is load-bearing: canonical array-index keys come
 *  first, ascending, then string keys in insertion order — and past
 *  MAX_TOOL_PARAMS that decides which twelve survive. An array `properties`
 *  yields index-named params, as it always did in JS. */
export function deriveParams(schema: unknown): McpToolParam[] {
    const props = field(schema, "properties");
    if (typeof props !== "object" || props === null) return [];
    const required = new Set(arr(field(schema, "required")).filter((r) => typeof r === "string"));
    const params: McpToolParam[] = [];
    for (const [name, raw] of Object.entries(props)) {
        if (!name || name.length > MAX_PARAM_NAME) continue;
        const description = str(field(raw, "description"));
        params.push({
            name,
            type: paramType(raw),
            required: required.has(name),
            ...(description ? { description: description.slice(0, MAX_PARAM_DESCRIPTION) } : {}),
        });
    }
    // required first (stable within each group), THEN cap — the cap must never
    // drop a required param or the node could not be run at all
    params.sort((a, b) => Number(b.required) - Number(a.required));
    return params.slice(0, MAX_TOOL_PARAMS);
}

// --- JSON-RPC ---------------------------------------------------------------

/** Streamable HTTP responses are either plain JSON or an SSE stream whose data
 *  events carry JSON-RPC messages — accept both, return the message with the
 *  matching id. Split from the response so it stays unit-testable offline. */
export function parseRpcBody(contentType: string, text: string, id: number): unknown {
    if (contentType.includes("text/event-stream")) {
        for (const line of text.split("\n")) {
            if (!line.startsWith("data:")) continue;
            // a non-JSON keepalive event just doesn't parse — skip it
            const msg = parseJson(line.slice(5).trim());
            // strict equality against a number: a string id never matches
            if (field(msg, "id") === id) return msg;
        }
        return null;
    }
    return parseJson(text);
}

type RpcOpts = { token?: string | null; sessionId?: string | null; id?: number };

async function rpc(
    serverUrl: string,
    method: string,
    params: unknown,
    opts: RpcOpts,
): Promise<{ result: unknown; sessionId: string | null }> {
    const id = opts.id ?? 1;
    const isNotification = method.startsWith("notifications/");
    const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL_VERSION,
    };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    if (opts.sessionId) headers["mcp-session-id"] = opts.sessionId;
    const res = await sendGuarded(
        "POST",
        serverUrl,
        headers,
        JSON.stringify({ jsonrpc: "2.0", method, params, ...(isNotification ? {} : { id }) }),
    );

    if (res.status === 401 || isNotification || !res.ok) {
        // nothing below reads this body; free the connection
        await res.body?.cancel().catch(() => {});
        if (res.status === 401) throw new McpAuthRequired(res.headers.get("www-authenticate") ?? "");
    }
    const sessionId = res.headers.get("mcp-session-id") ?? opts.sessionId ?? null;
    if (isNotification) return { result: null, sessionId };
    if (!res.ok) throw new Error(`MCP server responded ${res.status}`);
    const contentType = res.headers.get("content-type") ?? "";
    const msg = parseRpcBody(contentType, await readBody(res), id);
    if (msg === null) throw new Error("MCP server sent an unreadable response");
    // `if (msg.error)` — truthiness: `"error": null` beside a result is not a failure
    const err = field(msg, "error");
    if (err) throw new Error(`MCP error: ${str(field(err, "message")) ?? "unknown"}`);
    return { result: field(msg, "result") ?? null, sessionId };
}

/** initialize → notifications/initialized; returns the server's session id (if
 *  it issues one). Both rpc calls still run the egress guard. */
async function handshake(serverUrl: string, token: string | null): Promise<string | null> {
    const init = await rpc(
        serverUrl,
        "initialize",
        {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "saturn", version: "0.1.0" },
        },
        { token, id: 1 },
    );
    try {
        await rpc(serverUrl, "notifications/initialized", {}, { token, sessionId: init.sessionId });
    } catch {
        // some servers reject the notification — the next call may still work
    }
    return init.sessionId;
}

/** handshake → tools/list (paginated) */
export async function discoverTools(serverUrl: string, token: string | null): Promise<DiscoveredTool[]> {
    const sessionId = await handshake(serverUrl, token);
    const tools: DiscoveredTool[] = [];
    let cursor: string | null = null;
    for (let id = 2; ; id++) {
        const { result } = await rpc(serverUrl, "tools/list", cursor ? { cursor } : {}, { token, sessionId, id });
        for (const t of arr(field(result, "tools"))) {
            const name = str(field(t, "name"));
            if (!name) continue;
            const annotations = field(t, "annotations");
            tools.push({
                name,
                description: str(field(t, "description")) ?? "",
                // no annotations object → unknown, NOT write-capable; with
                // annotations present, readOnlyHint defaults to false per spec.
                // A TRUTHINESS test: a server that serializes the absent field
                // as `"annotations": null` (a Go/Python encoder default) must
                // read as unknown, not as "declared write-capable" — which would
                // start the tool at a write grant and then block a read grant.
                ...(annotations ? { readOnly: field(annotations, "readOnlyHint") === true } : {}),
                params: deriveParams(field(t, "inputSchema")),
            });
        }
        // an EMPTY nextCursor ends the pagination too: treating "" as a cursor
        // re-requests the same page forever, and a page with no tools never
        // grows `tools` toward MAX_TOOLS
        cursor = str(field(result, "nextCursor")) || null;
        if (cursor === null || tools.length >= MAX_TOOLS) return tools;
    }
}

/** tools/call; returns the joined text content. */
export async function callTool(
    serverUrl: string,
    toolName: string,
    args: Record<string, unknown>,
    token: string | null,
): Promise<string> {
    const sessionId = await handshake(serverUrl, token);
    const { result } = await rpc(
        serverUrl,
        "tools/call",
        { name: toolName, arguments: args },
        { token, sessionId, id: 2 },
    );
    const text = arr(field(result, "content"))
        .filter((c) => field(c, "type") === "text")
        .map((c) => str(field(c, "text")))
        .filter((t) => t !== null)
        .join("\n");
    if (field(result, "isError")) throw new Error(text || "Tool call failed");
    return text;
}

// --- OAuth ------------------------------------------------------------------
//
// Everything from here down is the authorization code + PKCE flow, split in the
// two halves a web redirect needs: `beginAuthorize` (reached from
// discover_mcp_tools when the server answers 401) returns the URL to send the
// browser to plus the state to park; `finishAuthorize` (reached from the OAuth
// callback route) exchanges the code.
//
// A server with no `registration_endpoint` still cannot be connected this way —
// there is no client id to use and a manual bearer token remains the way
// through. `refreshTokens` is reached separately from registry's
// `freshMcpToken`, which every MCP tool call goes through.

/** Metadata fetch. A refused URL yields null with no egress — same as the
 *  original TypeScript's catch-all, which swallowed the guard's throw. */
async function fetchJson(url: string): Promise<unknown> {
    try {
        const res = await sendGuarded("GET", url, { accept: "application/json" });
        if (!res.ok) {
            await res.body?.cancel().catch(() => {});
            return null;
        }
        return parseJson(await readBody(res));
    } catch {
        return null;
    }
}

export type AuthServerMeta = {
    authorizationEndpoint: string;
    tokenEndpoint: string;
    registrationEndpoint: string | null;
    /** space-joined scopes_supported (PRM wins over AS metadata) */
    scope: string | null;
};

/** Space-joined, only when non-empty and every element is a string. */
export function joinScopes(value: unknown): string | null {
    return Array.isArray(value) && value.length && value.every((s) => typeof s === "string")
        ? value.join(" ")
        : null;
}

/** RFC 9728 protected-resource metadata lookup. The 401's WWW-Authenticate may
 *  name the metadata URL directly; otherwise fall back to the well-known paths. */
async function resolveViaPrm(
    url: URL,
    wwwAuthenticate: string,
): Promise<{ authServer: string; prmScope: string | null } | null> {
    const path = url.pathname === "/" ? "" : url.pathname;
    const prmUrls: string[] = [];
    // deliberately unanchored: the header is a challenge list and the parameter
    // can sit anywhere in it
    const fromHeader = /resource_metadata="([^"]+)"/.exec(wwwAuthenticate)?.[1];
    if (fromHeader) prmUrls.push(fromHeader);
    prmUrls.push(
        `${url.origin}/.well-known/oauth-protected-resource${path}`,
        `${url.origin}/.well-known/oauth-protected-resource`,
    );
    for (const prmUrl of prmUrls) {
        const prm = await fetchJson(prmUrl);
        const server = arr(field(prm, "authorization_servers"))[0];
        if (typeof server === "string") {
            return { authServer: server, prmScope: joinScopes(field(prm, "scopes_supported")) };
        }
    }
    return null;
}

/** RFC 8414 / OIDC discovery against one authorization-server issuer. */
async function fetchAsMeta(authServer: string, prmScope: string | null): Promise<AuthServerMeta | null> {
    let as: URL;
    try {
        as = new URL(authServer);
    } catch {
        return null;
    }
    const asPath = as.pathname === "/" ? "" : as.pathname;
    for (const candidate of [
        `${as.origin}/.well-known/oauth-authorization-server${asPath}`,
        `${as.origin}/.well-known/oauth-authorization-server`,
        `${as.origin}/.well-known/openid-configuration${asPath}`,
        `${as.origin}${asPath}/.well-known/openid-configuration`,
    ]) {
        const meta = await fetchJson(candidate);
        const authorize = str(field(meta, "authorization_endpoint"));
        const token = str(field(meta, "token_endpoint"));
        if (authorize === null || token === null) continue;
        return {
            authorizationEndpoint: authorize,
            tokenEndpoint: token,
            registrationEndpoint: str(field(meta, "registration_endpoint")),
            scope: prmScope ?? joinScopes(field(meta, "scopes_supported")),
        };
    }
    return null;
}

function parseServerUrl(serverUrl: string): URL {
    try {
        return new URL(serverUrl);
    } catch {
        throw new Error("Invalid server URL");
    }
}

/** RFC 9728 protected-resource metadata → RFC 8414 authorization-server
 *  metadata, for servers that answered 401. */
export async function getAuthServerMeta(serverUrl: string, wwwAuthenticate: string): Promise<AuthServerMeta> {
    const url = parseServerUrl(serverUrl);
    const prm = await resolveViaPrm(url, wwwAuthenticate);
    // no PRM → assume the MCP origin is its own authorization server
    const meta = await fetchAsMeta(prm?.authServer ?? url.origin, prm?.prmScope ?? null);
    if (!meta) throw new Error("MCP server requires auth but exposes no OAuth metadata");
    return meta;
}

/** PRM-only probe for servers that answer discovery anonymously but 401 at
 *  tools/call (e.g. Google's Gmail MCP). No PRM → null (genuinely public
 *  server); deliberately no origin-as-AS fallback so public servers that merely
 *  expose OIDC metadata don't false-positive. */
export async function probeAuthServerMeta(serverUrl: string): Promise<AuthServerMeta | null> {
    const prm = await resolveViaPrm(parseServerUrl(serverUrl), "");
    if (!prm) return null;
    const meta = await fetchAsMeta(prm.authServer, prm.prmScope);
    // the server declared itself protected — saving tools that can never be
    // called would look like a successful connect
    if (!meta) throw new Error("MCP server advertises OAuth but its authorization server exposes no metadata");
    return meta;
}

export type RegisteredClient = { clientId: string; clientSecret: string | null };

/** RFC 7591 dynamic client registration (public client, PKCE only). */
export async function registerClient(
    registrationEndpoint: string,
    redirectUri: string,
    scope: string | null,
): Promise<RegisteredClient> {
    const res = await sendGuarded(
        "POST",
        registrationEndpoint,
        { "content-type": "application/json", accept: "application/json" },
        JSON.stringify({
            client_name: "Saturn",
            redirect_uris: [redirectUri],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
            ...(scope ? { scope } : {}),
        }),
    );
    if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error("MCP authorization server refused client registration");
    }
    const parsed = parseJson(await readBody(res));
    const clientId = str(field(parsed, "client_id"));
    if (!clientId) throw new Error("Client registration returned no client_id");
    return { clientId, clientSecret: str(field(parsed, "client_secret")) };
}

/** base64url of SHA-256(verifier) — **unpadded**, which is what RFC 7636
 *  requires. A padded or standard-alphabet variant is accepted by nothing and
 *  fails at the far end. */
export function codeChallenge(verifier: string): string {
    return createHash("sha256").update(verifier).digest("base64url");
}

/** 32 random bytes, base64url. The PKCE verifier and the `state` nonce are the
 *  same shape and the same requirement. */
const randomToken = () => randomBytes(32).toString("base64url");

/** A PKCE verifier and its S256 challenge. The verifier is a secret for the
 *  length of one authorization. */
export function pkcePair(): { verifier: string; challenge: string } {
    const verifier = randomToken();
    return { verifier, challenge: codeChallenge(verifier) };
}

export function buildAuthorizeUrl(args: {
    authUrl: string;
    clientId: string;
    redirectUri: string;
    state: string;
    challenge: string;
    resource: string;
    scope: string | null;
}): string {
    let url: URL;
    try {
        url = new URL(args.authUrl);
    } catch {
        throw new Error("Invalid authorize URL");
    }
    const pairs: [string, string][] = [
        ["response_type", "code"],
        ["client_id", args.clientId],
        ["redirect_uri", args.redirectUri],
        ["state", args.state],
        ["code_challenge", args.challenge],
        ["code_challenge_method", "S256"],
        ["resource", args.resource],
    ];
    if (args.scope) pairs.push(["scope", args.scope]);
    // REPLACE, never double: an authorization_endpoint that already carries one
    // of these keys keeps its other params first, then ours in order
    for (const [k] of pairs) url.searchParams.delete(k);
    for (const [k, v] of pairs) url.searchParams.append(k, v);
    return url.toString();
}

/** The OAuth token set. Returned to the caller (which encrypts it into the
 *  secret table); nothing in this module persists, logs or stringifies it. */
export type TokenSet = {
    accessToken: string;
    refreshToken: string | null;
    /** epoch millis */
    expiresAt: number | null;
};

async function tokenRequest(
    tokenUrl: string,
    params: Record<string, string>,
    clientSecret: string | null,
): Promise<TokenSet> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (clientSecret) {
        // standard alphabet WITH padding, which is what RFC 6749
        // client_secret_basic expects
        const credential = Buffer.from(`${params.client_id ?? ""}:${clientSecret}`).toString("base64");
        headers.authorization = `Basic ${credential}`;
    }
    // URLSearchParams sets the x-www-form-urlencoded content-type itself
    const res = await sendGuarded("POST", tokenUrl, headers, new URLSearchParams(params));
    if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`Token request failed (${res.status})`);
    }
    const body = parseJson(await readBody(res));
    const accessToken = str(field(body, "access_token"));
    if (!accessToken) throw new Error("Token response had no access_token");
    // `expires_in ? Date.now() + expires_in * 1000 : undefined`. Two JS
    // semantics, both load-bearing: the gate is TRUTHINESS (numeric 0 means "no
    // expiry known"), and the multiplication COERCES — real token endpoints
    // return `"expires_in": "3600"` as a string, and dropping it would leave the
    // set with no expiry at all, i.e. never refreshed until it starts 401ing.
    // Only a number or a string counts; NaN is never a valid expiry.
    const raw = field(body, "expires_in");
    const secs = raw && (typeof raw === "number" || typeof raw === "string") ? Number(raw) : NaN;
    return {
        accessToken,
        refreshToken: str(field(body, "refresh_token")),
        expiresAt: Number.isFinite(secs) ? Date.now() + Math.trunc(secs * 1000) : null,
    };
}

export function exchangeCode(args: {
    tokenUrl: string;
    clientId: string;
    clientSecret: string | null;
    code: string;
    redirectUri: string;
    codeVerifier: string;
    resource: string;
}): Promise<TokenSet> {
    return tokenRequest(
        args.tokenUrl,
        {
            grant_type: "authorization_code",
            code: args.code,
            redirect_uri: args.redirectUri,
            client_id: args.clientId,
            code_verifier: args.codeVerifier,
            resource: args.resource,
        },
        args.clientSecret,
    );
}

export function refreshTokens(args: {
    tokenUrl: string;
    clientId: string;
    clientSecret: string | null;
    refreshToken: string;
    resource: string;
}): Promise<TokenSet> {
    return tokenRequest(
        args.tokenUrl,
        {
            grant_type: "refresh_token",
            refresh_token: args.refreshToken,
            client_id: args.clientId,
            resource: args.resource,
        },
        args.clientSecret,
    );
}

/** Everything the caller must persist after one successful authorization. The
 *  mapping onto the stored `McpOauth` set is registry knowledge, not this
 *  module's — see registry's `storeMcpOauth`. */
export type Authorized = {
    meta: AuthServerMeta;
    clientId: string;
    clientSecret: string | null;
    tokens: TokenSet;
};

/** What `finishAuthorize` needs, parked server-side between the two halves.
 *  `verifier` and `clientSecret` are secrets: never send this to the browser. */
export type PendingAuthorization = {
    meta: AuthServerMeta;
    clientId: string;
    clientSecret: string | null;
    verifier: string;
    state: string;
    redirectUri: string;
};

/** First half of the flow: metadata discovery → dynamic client registration
 *  (with `redirectUri`, the app's callback route) → PKCE pair + random state →
 *  the authorize URL to send the browser to. `wwwAuthenticate` is the header
 *  from the 401 that sent us here; empty is fine, the PRM well-known paths are
 *  tried regardless. */
export async function beginAuthorize(
    serverUrl: string,
    wwwAuthenticate: string,
    redirectUri: string,
): Promise<{ authorizeUrl: string; pending: PendingAuthorization }> {
    const meta = await getAuthServerMeta(serverUrl, wwwAuthenticate);
    if (meta.registrationEndpoint === null) {
        throw new Error("MCP server needs a pre-registered OAuth client — edit the server and set an auth token");
    }
    const client = await registerClient(meta.registrationEndpoint, redirectUri, meta.scope);
    const pkce = pkcePair();
    const state = randomToken();
    const authorizeUrl = buildAuthorizeUrl({
        authUrl: meta.authorizationEndpoint,
        clientId: client.clientId,
        redirectUri,
        state,
        challenge: pkce.challenge,
        resource: serverUrl,
        scope: meta.scope,
    });
    return {
        authorizeUrl,
        pending: { meta, ...client, verifier: pkce.verifier, state, redirectUri },
    };
}

/** Second half: the code exchange. The caller has already matched the
 *  callback's `state` to `pending.state` — a code arriving under someone else's
 *  state is the CSRF that parameter exists for, and must not reach here. */
export async function finishAuthorize(
    serverUrl: string,
    pending: PendingAuthorization,
    code: string,
): Promise<Authorized> {
    const tokens = await exchangeCode({
        tokenUrl: pending.meta.tokenEndpoint,
        clientId: pending.clientId,
        clientSecret: pending.clientSecret,
        code,
        redirectUri: pending.redirectUri,
        codeVerifier: pending.verifier,
        resource: serverUrl,
    });
    return { meta: pending.meta, clientId: pending.clientId, clientSecret: pending.clientSecret, tokens };
}
