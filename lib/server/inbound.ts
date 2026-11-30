// The two inbound HTTP doors a web server has and the desktop app did not: a
// workflow's webhook URL (the `event:webhook` node) and the MCP OAuth redirect.
// No Rust original — the desktop had no ingress at all, and finished OAuth on a
// loopback listener it held open for the whole flow (mcp.rs `authorize`). The
// shapes come from the pre-pivot hosted app (44d7bb7: app/api/hooks/…,
// app/dashboard/workflows/[id]/actions.ts, app/api/mcp/oauth/callback).
//
// # The webhook
//
// `/api/hooks/<workflowId>/<secret>`. The secret lives in
// `workflow.webhook_secret` (null until the designer first asks for the URL)
// and never hits an index: the row is fetched by primary key and the secret
// compared in-process in constant time. Every verification failure — unknown
// workflow, unprovisioned or wrong secret, inactive workflow, no webhook node —
// is the same 404, so the endpoint is no oracle; the workflow id alone is not a
// capability. A verified delivery answers 202 at once and runs fire-and-forget
// through `events.ingestEvent` as the workflow's OWNER: a webhook caller must
// not hold a request open for a whole agent run. Nothing here logs the secret,
// the URL or the payload.
//
// # MCP OAuth
//
// `beginMcpConnect` runs the first half of the flow (metadata, client
// registration, PKCE) and parks it here under its `state`; the browser goes to
// the authorization server and comes back to the callback route, which calls
// `finishMcpConnect` as the signed-in user. The pending half holds the PKCE
// verifier and the client secret, so it never leaves this process, and a state
// is redeemable once, by the user who started it, within PENDING_TTL_MS.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { UUID_RE } from "@/lib/registry";
import type { WorkflowGraph } from "@/lib/workflow";
import { db } from "@/lib/server/db";
import { env } from "@/lib/server/env";
import { ingestEvent, MAX_EVENT_PAYLOAD } from "@/lib/server/events";
import { readCapped } from "@/lib/server/http";
import {
    beginAuthorize,
    discoverTools,
    finishAuthorize,
    PENDING_TTL_MS,
    type PendingAuthorization,
} from "@/lib/server/mcp";
import { mcpSecrets, mergeTools, setMcpTools, storeMcpOauth } from "@/lib/server/registry";
import { errMsg } from "@/lib/server/util";
import { isWorkflowGraph } from "@/lib/server/workflow";

// NOTE: events.ts imports this module (samplePayload), so nothing at the top
// level here may read an events.ts binding — it may not be initialized yet.

// --- the webhook URL ---------------------------------------------------------

/** What a provisioned secret looks like: 24 random bytes as base64url is 32
 *  chars; the range is the old product's, so its URLs keep matching. */
const SECRET_RE = /^[A-Za-z0-9_-]{20,64}$/;
const newSecret = () => randomBytes(24).toString("base64url");

const hookUrl = (workflowId: string, secret: string) => `${env.baseUrl}/api/hooks/${workflowId}/${secret}`;

/**
 * The workflow's webhook URL, minting the secret on first call. `coalesce`
 * keeps an existing secret, so repeated opens show the same URL; ownership is
 * the `user_id` in the WHERE clause.
 */
export async function webhookUrl(userId: string, workflowId: string): Promise<string> {
    if (!UUID_RE.test(workflowId)) throw new Error("Not found");
    const { rows } = await db.query<{ webhook_secret: string }>(
        `update workflow set webhook_secret = coalesce(webhook_secret, $1)
          where id = $2 and user_id = $3 returning webhook_secret`,
        [newSecret(), workflowId, userId],
    );
    if (!rows[0]) throw new Error("Not found");
    return hookUrl(workflowId, rows[0].webhook_secret);
}

/** Replaces the secret unconditionally — the old URL stops working at once. */
export async function rotateWebhookSecret(userId: string, workflowId: string): Promise<string> {
    if (!UUID_RE.test(workflowId)) throw new Error("Not found");
    const { rows } = await db.query<{ webhook_secret: string }>(
        `update workflow set webhook_secret = $1 where id = $2 and user_id = $3 returning webhook_secret`,
        [newSecret(), workflowId, userId],
    );
    if (!rows[0]) throw new Error("Not found");
    return hookUrl(workflowId, rows[0].webhook_secret);
}

// --- the webhook payload -----------------------------------------------------

const MAX_QUERY_KEYS = 50;
const MAX_QUERY_KEY = 256;
const MAX_QUERY_VALUE = 2048;

/**
 * The production builder: the `{ method, contentType, query, body, receivedAt }`
 * envelope the Saturn Agent prompt documents. `body` is the parsed value when
 * the raw body is a JSON object/array (so one extract path walks into it), else
 * the raw string. An envelope over MAX_EVENT_PAYLOAD is rebuilt with the
 * longest raw-string prefix that fits plus `truncated: "true"` — a payload
 * `ingestEvent` would reject is a silently dropped delivery.
 */
export function webhookPayload(
    contentType: string,
    query: URLSearchParams,
    rawBody: string,
    receivedAt: string,
): string {
    const q: Record<string, string> = {};
    let keys = 0;
    for (const [k, v] of query) {
        if (k.length > MAX_QUERY_KEY) continue;
        // last-wins: overwriting a key never grows the distinct-key count
        if (!Object.hasOwn(q, k)) {
            if (keys >= MAX_QUERY_KEYS) continue;
            keys++;
        }
        q[k] = v.slice(0, MAX_QUERY_VALUE);
    }
    const base = { method: "POST", contentType: contentType.split(";")[0].trim().toLowerCase(), query: q, receivedAt };

    const full = JSON.stringify({ ...base, body: parseBody(rawBody) });
    if (full.length <= MAX_EVENT_PAYLOAD) return full;

    // JSON escaping makes the overhead non-uniform, so binary-search the longest
    // prefix whose envelope fits rather than guess
    const withBody = (b: typeof base, s: string) => JSON.stringify({ ...b, body: s, truncated: "true" });
    let best = withBody(base, "");
    // the query caps alone allow ~115k chars; if even an empty body does not
    // fit, the query goes too
    if (best.length > MAX_EVENT_PAYLOAD) return withBody({ ...base, query: {} }, "");
    let lo = 0;
    let hi = rawBody.length;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const candidate = withBody(base, rawBody.slice(0, mid));
        if (candidate.length <= MAX_EVENT_PAYLOAD) {
            best = candidate;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return best;
}

/** JSON object/array → the parsed value; anything else → the raw string. */
function parseBody(rawBody: string): unknown {
    const trimmed = rawBody.trim();
    if (!trimmed) return rawBody;
    try {
        const value: unknown = JSON.parse(trimmed);
        if (value !== null && typeof value === "object") return value;
    } catch {
        // not JSON — the raw string
    }
    return rawBody;
}

/** The canned delivery a designer test run seeds an `event:webhook` node with
 *  (`events.samplePayload`) — built by the real builder, never a second literal. */
export function samplePayload(): string {
    return webhookPayload(
        "application/json",
        new URLSearchParams("source=test"),
        `{"event":"order.created","order":{"id":"1042","total":"19.99"},"user":{"id":"ada"}}`,
        "2026-07-18T12:34:56.000Z",
    );
}

// --- one delivery ------------------------------------------------------------

/** Rate limit per workflow, counted only AFTER the secret verified — a stranger
 *  flooding wrong secrets must not be able to lock the real caller out (the old
 *  route counted before auth). */
const RATE_LIMIT = 60;
const RATE_WINDOW_MS = 60_000;
// ponytail: in-process fixed windows, one entry per workflow that ever received
// a verified delivery and never evicted — fine for one process; move to the
// database (or sweep) if the app ever runs two or holds very many workflows.
const hits = new Map<string, { start: number; count: number }>();

// A missing row or an unprovisioned secret still does one constant-time compare
// of the same work, so timing does not say whether the secret was even set.
const DUMMY = Buffer.alloc(32);

function sameSecret(provided: string, expected: string): boolean {
    const a = Buffer.from(provided, "utf8");
    const b = Buffer.from(expected, "utf8");
    // timingSafeEqual throws on unequal lengths; length leaks over the wire
    // anyway, the bytes do not
    return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The UNAUTHENTICATED entry point behind POST /api/hooks/<workflowId>/<secret>.
 * Returns the HTTP status: 202 (accepted, the run starts after the response),
 * 404 (every verification failure, identically), 429 (over the rate limit).
 */
export async function deliverWebhook(workflowId: string, secret: string, req: Request): Promise<number> {
    // shape gates — junk never reaches the database
    if (!UUID_RE.test(workflowId) || !SECRET_RE.test(secret)) return 404;

    // No user_id filter, deliberately: the caller is not signed in, and the
    // secret in the URL is the credential. The row's own user_id is who the run
    // executes as.
    const { rows } = await db.query<{
        user_id: string;
        active: boolean;
        graph: unknown;
        webhook_secret: string | null;
    }>("select user_id, active, graph, webhook_secret from workflow where id = $1", [workflowId]);
    const wf = rows[0];
    if (!wf || wf.webhook_secret === null) {
        timingSafeEqual(DUMMY, DUMMY);
        return 404;
    }
    if (!sameSecret(secret, wf.webhook_secret) || !wf.active) return 404;
    // the graph is untrusted jsonb
    const node = isWorkflowGraph(wf.graph)
        ? (wf.graph as WorkflowGraph).nodes.find((n) => n?.type === "event:webhook")
        : undefined;
    if (typeof node?.id !== "string" || !node.id) return 404;

    const now = Date.now();
    let window = hits.get(workflowId);
    if (!window || now - window.start >= RATE_WINDOW_MS) hits.set(workflowId, (window = { start: now, count: 0 }));
    if (++window.count > RATE_LIMIT) return 429;

    // Read only what can matter: a UTF-16 unit is at most 3 UTF-8 bytes, so a
    // body over 3 × the cap could never fit the envelope whole and would be cut
    // by the builder anyway. Reading stops there instead of buffering it all.
    const { bytes } = await readCapped(new Response(req.body), 3 * MAX_EVENT_PAYLOAD);
    const payload = webhookPayload(
        req.headers.get("content-type") ?? "",
        new URL(req.url).searchParams,
        bytes.toString("utf8"),
        new Date(now).toISOString(),
    );

    // ingestEvent re-checks active atomically, stamps last_run_at and runs the
    // whole workflow — never on the request path
    void ingestEvent(wf.user_id, workflowId, node.id, payload).catch((e) =>
        console.error(`[webhook] ${workflowId}: ${errMsg(e)}`),
    );
    return 202;
}

// --- MCP OAuth ---------------------------------------------------------------

const MAX_PENDING_PER_USER = 10;

type Pending = { userId: string; entryId: string; serverUrl: string; pending: PendingAuthorization; expires: number };

// ponytail: in-process pending map — one process only; a table if the app ever
// runs two. On globalThis, as bus.ts is: the RPC route that begins a flow and
// the callback route that finishes it may be bundled apart, and dev HMR
// re-evaluating this module must not forget a flow mid-redirect.
const gi = globalThis as typeof globalThis & { __saturnMcpPending?: Map<string, Pending> };
const pendingByState = (gi.__saturnMcpPending ??= new Map<string, Pending>());

/**
 * Starts an interactive authorization for one of the user's MCP entries (the
 * 401 `challenge` is the `WWW-Authenticate` header `McpAuthRequired` carried)
 * and returns the URL to send the browser to.
 */
export async function beginMcpConnect(userId: string, entryId: string, challenge: string): Promise<string> {
    const entry = await mcpSecrets(userId, entryId);
    if (!entry) throw new Error("Not found");
    const { authorizeUrl, pending } = await beginAuthorize(
        entry.serverUrl,
        challenge,
        `${env.baseUrl}/api/mcp/oauth/callback`,
    );
    const now = Date.now();
    // Expired flows go, and so does an earlier flow for this same entry: only
    // the newest attempt can finish. The per-user cap covers entries deleted
    // and recreated to park more — this map is the whole server's memory.
    let mine = 0;
    for (const [state, p] of pendingByState) {
        if (p.expires <= now || (p.userId === userId && p.entryId === entry.id)) pendingByState.delete(state);
        else if (p.userId === userId) mine++;
    }
    if (mine >= MAX_PENDING_PER_USER) throw new Error("Too many authorizations in progress — try again in a few minutes");
    pendingByState.set(pending.state, {
        userId,
        entryId: entry.id,
        serverUrl: entry.serverUrl,
        pending,
        expires: now + PENDING_TTL_MS,
    });
    return authorizeUrl;
}

/**
 * The callback's half: redeems `state` (once, and only for the user who
 * started it), exchanges `code`, stores the token set, then discovers and
 * merges the tool list exactly as `discover_mcp_tools` did after authorizing.
 * Returns the entry id.
 */
export async function finishMcpConnect(userId: string, state: string, code: string): Promise<string> {
    const p = pendingByState.get(state);
    pendingByState.delete(state); // single use, whoever presents it
    // a code arriving under someone else's state is the CSRF `state` exists for
    if (!p || p.userId !== userId || p.expires <= Date.now()) throw new Error("Authorization state did not match");

    const entry = await mcpSecrets(userId, p.entryId);
    if (!entry) throw new Error("Not found");
    // a token minted for one server must never be stored against another
    if (entry.serverUrl !== p.serverUrl) throw new Error("The MCP server changed during authorization — try again");

    const authorized = await finishAuthorize(p.serverUrl, p.pending, code);
    const fresh = await storeMcpOauth(userId, entry.id, authorized);
    const discovered = await discoverTools(entry.serverUrl, fresh);
    await setMcpTools(userId, entry.id, mergeTools(entry.tools, discovered));
    return entry.id;
}
