// Inbound-event dispatch: the subscription feed every real-time transport
// reads, and the validate → claim → execute funnel every delivery goes through.
// Port of the desktop app's events.rs.
//
// # The interface, for the transports
//
// ```ts
// // -- reconcile loop -------------------------------------------------------
// // register the listener ONCE, before the first read: a listener only sees
// // changes published after it was added, so registering inside the loop drops
// // every mutation that lands while a poll is in flight.
// const off = onSubscriptionsChanged(() => wake(DEBOUNCE)); // ~2s
// for (;;) {
//     try {
//         reconcile((await getEventSubscriptions()).filter((s) => s.provider === "telegram"));
//     } catch (e) {
//         // KEEP the current connection set on a read failure. `[]` means
//         // "disconnect everything"; a transient DB error must not.
//         console.error(`[telegram] subscription read failed: ${errMsg(e)}`);
//     }
//     await sleepOrWake(POLL_INTERVAL); // 60s backstop
// }
//
// // -- one delivery ---------------------------------------------------------
// // ingestEvent runs the workflow INLINE and resolves only when the run is
// // done, so never await it on the socket path — fire and forget.
// void ingestEvent(sub.userId, sub.workflowId, sub.nodeId, payload).catch(...);
// ```
//
// # Rules that are load-bearing here
//
// - **The feed is cross-user.** One transport serves every user, so
//   `getEventSubscriptions` is the one legitimate read of every user's
//   workflows (contract §4). Each subscription carries its owner's `userId`;
//   variable sentinels resolve against THAT owner's variables only, and a
//   delivery runs as that owner. Resolving one user's `{{var:<uuid>}}` against
//   another user's variables would hand out their secret.
// - **`EventSubscription.botToken` is plaintext.** This module is one of only
//   two places a `{{var:<uuid>}}` sentinel becomes a real secret (the other is
//   `integrations.execute`), because this is where the token is consumed: a
//   transport cannot dial with a sentinel. That plaintext must never reach a log
//   line, an error string or the database — print `fp(token)` instead. Every
//   subscription the feed hands out fingerprints its token under
//   `JSON.stringify` and `console.log` (the Rust's hand-written `Debug` and
//   withheld `Serialize`); `sub.botToken` itself still reads the plaintext.
// - **Every workflow and variable mutation must call `subscriptionsChanged()`**
//   — it drops the cached feed and wakes every transport. Without it a saved bot
//   token is invisible for up to 60s and a deleted event node keeps delivering.
//   The calls live on the store/registry functions, not on the commands, so no
//   future RPC command or agent tool can forget it.
// - `provider` is the routing key (`"discord" | "telegram" | "github"`);
//   `botToken` is the connection-grouping key. Webhook events have no transport
//   — they arrive over HTTP (app/api/hooks), which calls `ingestEvent` directly
//   — and never appear in the feed.

import { inspect } from "node:util";
import { EXTENSION_EVENTS_BY_KEY } from "@/lib/integrations";
import { UUID_RE, variableIdFromNodeType, variableSentinel } from "@/lib/registry";
import type { WorkflowGraph, WorkflowNode } from "@/lib/workflow";
import { db } from "@/lib/server/db";
import { samplePayload as discordSample } from "@/lib/server/gateway";
import { samplePayload as githubSample } from "@/lib/server/github";
import { samplePayload as webhookSample } from "@/lib/server/inbound";
import { substituteVariables } from "@/lib/server/integrations";
import { variableLookup } from "@/lib/server/registry";
import { executeRun } from "@/lib/server/runner";
import { claimWorkflow, workflow } from "@/lib/server/store";
import { samplePayload as telegramSample } from "@/lib/server/telegram";
import { isWorkflowGraph } from "@/lib/server/workflow";

/** Cap on the *workflows* the feed scans per user (the TypeScript's `limit 500`
 *  sat on the workflow query, not on the subscription count — a workflow with
 *  three event nodes still counted once). Per install in the Rust, so per user
 *  here: a shared budget let one account evict everyone else's triggers. */
const MAX_SUBSCRIPTIONS = 500;
const MAX_NODE_ID = 128;
/** Cap on the payload JSON string a transport hands to `ingestEvent`, in
 *  `.length` units — every transport should truncate to this before
 *  dispatching. */
export const MAX_EVENT_PAYLOAD = 16_384;
/** TTL of the memoized feed. Matches the transports' reconcile interval, so the
 *  second and third caller in a window reuse the first's scan. */
const CACHE_TTL_MS = 60_000;

/**
 * **Zero on purpose.** `store.claimWorkflow`'s guard window is what makes a
 * duplicate cron tick a no-op; the event path wants only the other half of that
 * claim — the atomic re-check of `active` plus the `last_run_at` stamp. Every
 * delivered message runs, with no cooldown (lib/events.server.ts:217 has no
 * time predicate at all), because two Discord mentions a second apart are two
 * separate things a user is waiting on. Giving this the cron path's 50s would
 * silently swallow the second one and look exactly like ordinary guard
 * suppression. The stamp still lands, so an event and a cron tick on the same
 * workflow cannot both fire — they share one ledger column.
 */
const EVENT_CLAIM_GUARD_S = 0;

/** Value-node types whose `config.value` a subscription can resolve without
 *  running the graph. `workflow.validateGraphStrict` warns on any other source
 *  wired into an event config port. */
export const STATIC_VALUE_TYPES: readonly string[] = ["string", "number", "literal"];

type EventDescriptor = (typeof EXTENSION_EVENTS_BY_KEY)[string];

/** The event descriptor for a node type. `hasOwn`, not a bare index: node types
 *  come from user graphs, and `"constructor"` would otherwise resolve to
 *  Object's prototype and throw inside the cross-user scan. */
function descriptor(nodeType: string): EventDescriptor | null {
    return Object.hasOwn(EXTENSION_EVENTS_BY_KEY, nodeType) ? EXTENSION_EVENTS_BY_KEY[nodeType] : null;
}

/** An event node a transport can actually subscribe to. Webhook events are
 *  excluded here so their workflows stay off the MAX_SUBSCRIPTIONS budget and
 *  out of every poller. */
function transportEvent(nodeType: string): EventDescriptor | null {
    const d = descriptor(nodeType);
    return d && d.platform !== "webhook" ? d : null;
}

/**
 * The canned payload a designer test run seeds an event node with, so a
 * payload → extract chain walks realistic data. Every one is produced by the
 * *production* builder its transport dispatches through — there is no second
 * definition of a payload shape anywhere.
 *
 * null for a node type nothing builds: the non-event nodes callers pass in
 * blind.
 */
export function samplePayload(nodeType: string): string | null {
    switch (nodeType) {
        case "event:discord-mentioned":
            return discordSample();
        case "event:telegram-message":
            return telegramSample();
        case "event:webhook":
            return webhookSample();
        default:
            return nodeType.startsWith("event:") ? githubSample(nodeType.slice("event:".length)) : null;
    }
}

/** Last 4 units of a bot token — the only form of it allowed in a log line. One
 *  copy here so the transports cannot diverge. */
export function fp(token: string): string {
    return `…${token.slice(-4)}`;
}

/**
 * One normalized inbound-event subscription: everything a transport needs to
 * hold a connection and route a delivery. Transports filter on `provider` and
 * group connections by `botToken`; the remaining per-event config (optional
 * filters like `guildId`/`chatId`, and GitHub's `repo`/`branch`) rides in
 * `config`, already trimmed and with blanks dropped.
 */
export type EventSubscription = {
    /** the workflow's owner — a delivery runs as this user */
    userId: string;
    workflowId: string;
    nodeId: string;
    /** owning platform id: "discord" | "telegram" | "github" */
    provider: string;
    /** ExtensionEvent id without the `event:` prefix, e.g. "discord-mentioned" */
    event: string;
    /** PLAINTEXT, resolved from a `{{var:}}` sentinel when the node was wired to
     *  a variable. Connection-grouping key. Never log it — see `fp`. */
    botToken: string;
    /** non-blank trimmed config minus `botToken` */
    config: Record<string, string>;
};

/** The prototype of every subscription the feed hands out: `JSON.stringify` and
 *  `console.log`/`util.inspect` both see `fp(botToken)`, never the token. */
const FINGERPRINTED = {
    toJSON(this: EventSubscription) {
        return { ...this, botToken: fp(this.botToken) };
    },
    [inspect.custom](this: EventSubscription) {
        return { ...this, botToken: fp(this.botToken) };
    },
};

/** What one delivery did. Safe to log whole — it carries no secret. Absent keys
 *  are absent, not null (`skip_serializing_if`). */
export type IngestResult = { ran: boolean; reason?: string; runId?: string };

const skipped = (reason: string): IngestResult => ({ ran: false, reason });

// --- the subscription feed --------------------------------------------------

/** `hasUnresolvedVariable`: does a well-formed `{{var:<uuid>}}` survive in
 *  `text`? Asked of `substituteVariables` — the one sentinel scanner — rather
 *  than re-implementing the match, because a second copy of a security-relevant
 *  pattern is a second copy to keep correct. */
async function hasUnresolvedVariable(text: string): Promise<boolean> {
    const [, blanked] = await substituteVariables({}, text, () => "");
    return blanked !== text;
}

/**
 * An event node's effective config: the stored literal per descriptor field,
 * replaced by a statically-resolved value edge into the field's same-id port
 * (variable node → its `{{var:<uuid>}}` sentinel, string/number/literal node →
 * its `config.value`; any other source is dynamic and resolves to "" — event
 * config is read before any run). A connected edge always wins over the
 * literal, even blank — same precedence as the interpreter's integration merge
 * and the designer's dimmed-field UX.
 */
function effectiveEventConfig(graph: WorkflowGraph, node: WorkflowNode, fieldIds: string[]): Record<string, string> {
    const config: Record<string, string> = {};
    for (const fieldId of fieldIds) {
        let value = (node.config[fieldId] ?? "").trim();
        const edge = graph.edges.find((e) => e.kind === "value" && e.to.nodeId === node.id && e.to.portId === fieldId);
        if (edge) {
            const src = graph.nodes.find((n) => n.id === edge.from.nodeId);
            const varId = src ? variableIdFromNodeType(src.type) : null;
            if (varId !== null) value = variableSentinel(varId);
            else if (src && STATIC_VALUE_TYPES.includes(src.type)) value = (src.config.value ?? "").trim();
            // dynamic upstream (or a dangling edge) — unresolvable pre-run
            else value = "";
        }
        config[fieldId] = value;
    }
    return config;
}

/**
 * Every active workflow's transport-backed event nodes, across ALL users,
 * normalized. `active` is the only gate. Variable sentinels resolve HERE, at the
 * point of consumption and as the workflow's owner, so transports only ever see
 * plaintext tokens and the graph only ever holds sentinels.
 */
async function loadEventSubscriptions(): Promise<EventSubscription[]> {
    const types = Object.keys(EXTENSION_EVENTS_BY_KEY).filter((t) => transportEvent(t));
    // The one legitimate cross-user scan (contract §4): no `user_id` filter,
    // because one transport serves every user. Each row's `user_id` is carried
    // into its subscriptions and is the only identity anything below resolves
    // as. The containment prefilter keeps the MAX_SUBSCRIPTIONS budget on
    // workflows that have a transport event node, as the Rust's loop did, and
    // `@>` on a non-array `nodes` is false rather than an error, so one corrupt
    // graph cannot fail the query. `updated_at desc` is `list_workflows`' order.
    // The budget is per owner (the window function), so no account's workflows
    // can push another account's out of the feed.
    // ponytail: no ceiling across users — the scan and the transports' load grow
    // with the number of accounts. Add a global cap that queues fairly (not
    // newest-first, which is what made crowding an attack) if that bites.
    const { rows } = await db.query<{ id: string; user_id: string; graph: unknown }>(
        `select id, user_id, graph from (
             select id, user_id, graph, updated_at,
                    row_number() over (partition by user_id order by updated_at desc) as rank
               from workflow
              where active and graph->'nodes' @> any($1::jsonb[])
         ) w
          where rank <= ${MAX_SUBSCRIPTIONS}
          order by updated_at desc`,
        [types.map((t) => JSON.stringify([{ type: t }]))],
    );

    const subscriptions: EventSubscription[] = [];
    for (const wf of rows) {
        // One corrupt graph must not blind every transport. The TypeScript
        // iterated `wf.graph.nodes` unguarded, so a malformed jsonb threw and
        // took the whole feed — and therefore every live connection — with it.
        if (!isWorkflowGraph(wf.graph)) continue;
        const graph = wf.graph as WorkflowGraph;
        // bound to the owner: nothing in this workflow can resolve a sentinel
        // against any other user's variables
        const lookup = variableLookup(wf.user_id);

        for (const node of graph.nodes) {
            const desc = transportEvent(node.type);
            if (!desc) continue;
            const fieldIds = desc.config.map((f) => f.id);
            const config = effectiveEventConfig(graph, node, fieldIds);
            const [resolved] = await substituteVariables(config, "", lookup);
            const field = (id: string) => (resolved[id] ?? "").trim();

            // skip nodes whose required config is blank or still a sentinel (a
            // deleted variable, or another user's) — no transport can connect
            // without a token
            let unusable = false;
            for (const f of desc.requiredConfig) {
                if (!field(f) || (await hasUnresolvedVariable(field(f)))) unusable = true;
            }
            if (unusable) continue;
            // descriptor-driven: botToken is the grouping key, every other
            // non-blank config field is a transport-interpreted filter. An
            // unresolved sentinel in an optional filter stays literal — it
            // matches nothing (restrictive), never broadens delivery.
            const filters: Record<string, string> = {};
            for (const id of fieldIds) {
                if (field(id) && id !== "botToken") filters[id] = field(id);
            }
            subscriptions.push(
                Object.assign(Object.create(FINGERPRINTED) as EventSubscription, {
                    userId: wf.user_id,
                    workflowId: wf.id,
                    nodeId: node.id,
                    provider: desc.platform,
                    event: desc.id,
                    botToken: field("botToken"),
                    config: filters,
                }),
            );
        }
    }
    return subscriptions;
}

// On globalThis, as bus.ts is: Next bundles instrumentation.ts (where the
// transports listen) apart from the route handlers (where every mutation calls
// `subscriptionsChanged()`), so a module-level cache and listener set would be
// two of each, and a save would neither drop the transports' feed nor wake them.
type Feed = { at: number; subs: Promise<readonly EventSubscription[]> };
const g = globalThis as typeof globalThis & {
    __saturnEvents?: { cache: Feed | null; listeners: Set<() => void> };
};
const shared = (g.__saturnEvents ??= { cache: null, listeners: new Set() });

/**
 * The whole feed, memoized for `CACHE_TTL_MS`. The transports each ask for
 * everything and filter by `provider`, so without this the same full scan ran
 * once per transport. The *promise* is memoized, so transports waking together
 * share one in-flight scan (single-flight, as the Rust's held lock was).
 *
 * A rejection means the read failed, NOT that there is nothing to subscribe to
 * — a caller must keep its current connections on a throw and only tear one
 * down on a result that no longer lists it. A failed read is never cached.
 */
export function getEventSubscriptions(): Promise<readonly EventSubscription[]> {
    const cache = shared.cache;
    if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.subs;
    const entry = { at: Date.now(), subs: loadEventSubscriptions() as Promise<readonly EventSubscription[]> };
    shared.cache = entry;
    entry.subs.catch(() => {
        if (shared.cache === entry) shared.cache = null;
    });
    return entry.subs;
}

/**
 * Wakes on every `subscriptionsChanged()`. Register it **before** the first
 * subscription read and keep it for the life of the transport — a listener
 * added after a mutation has already published will not see it. Returns the
 * unsubscribe.
 *
 * The Rust used a tokio `watch` so a burst of designer autosaves collapsed into
 * one wake-up; here every call invokes every listener, so a transport debounces
 * (~2s) on its side, which it already did.
 */
export function onSubscriptionsChanged(fn: () => void): () => void {
    shared.listeners.add(fn);
    return () => shared.listeners.delete(fn);
}

/**
 * Drops the cached feed, then wakes every transport. Fire-and-forget, and a
 * no-op when nothing is listening. **Every workflow and variable mutation must
 * call this** — the cached feed and the live connections are both stale until
 * it does.
 */
export function subscriptionsChanged(): void {
    shared.cache = null;
    for (const fn of shared.listeners) {
        // a listener that throws must not turn the caller's committed write into
        // an error — the Rust `send_modify` could not fail either
        try {
            fn();
        } catch (e) {
            console.error("[events] subscriptions-changed listener:", e);
        }
    }
}

// --- one delivery -----------------------------------------------------------

/**
 * Runs one delivered event as `userId`: validate shape (a transport builds
 * payloads too — defense in depth), load the workflow — which must be
 * `userId`'s, or it is "not found" — require a known event node, stamp
 * `last_run_at` while atomically re-checking `active`, then execute.
 *
 * Resolves when the whole run is done. A throw is a rejected input or a failed
 * run *setup*; a run that starts and then fails is `{ ran: true }` with the
 * failure on the `workflow_run` row, exactly as a cron run is.
 */
export async function ingestEvent(
    userId: string,
    workflowId: string,
    nodeId: string,
    payload: string,
): Promise<IngestResult> {
    if (!UUID_RE.test(workflowId)) throw new Error("invalid workflowId");
    if (!nodeId || nodeId.length > MAX_NODE_ID) throw new Error("invalid nodeId");
    if (payload.length > MAX_EVENT_PAYLOAD) throw new Error("invalid payload");

    const wf = await workflow(userId, workflowId);
    if (!wf) return skipped("not found");
    if (!wf.active) return skipped("inactive");

    if (!isWorkflowGraph(wf.graph)) throw new Error("workflow graph is malformed");
    const isEventNode = (wf.graph as WorkflowGraph).nodes.some((n) => n.id === nodeId && descriptor(n.type));
    if (!isEventNode) return skipped("no such event node");

    // stamp last_run_at and atomically re-check active. No row ⇒ the workflow was
    // deactivated between the read above and now — drop the event.
    if (!(await claimWorkflow(userId, workflowId, EVENT_CLAIM_GUARD_S))) return skipped("inactive");

    // the delivered JSON reaches the graph on the event node's `payload` port —
    // seeded by node id, so a workflow with two event nodes cannot cross-feed
    const runId = await executeRun(userId, wf, "event", [nodeId], new Map([[nodeId, payload]]), null);
    return { ran: true, runId };
}
