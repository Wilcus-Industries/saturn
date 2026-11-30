// The Telegram Bot API long-poller. Port of the desktop app's telegram.rs (itself a
// port of the hosted app's lib/telegram.server.ts).
//
// One `getUpdates` loop per distinct bot token — across ALL users — holding the
// request open for `LONG_POLL_S` server-side, handing every delivered message to
// `events.ingestEvent` as the owner of each matching subscription. The
// subscription set is re-read from the feed every `POLL_INTERVAL_MS` and
// immediately (debounced) on `events.subscriptionsChanged()`.
//
// Three things here are load-bearing:
//
// - **`getUpdates` is single-consumer.** Telegram answers a second concurrent
//   consumer of the same token with 409, and the two then steal each other's
//   updates. The poller map is keyed by token VALUE — so two users whose
//   workflows share a bot share one loop, and each update fans out to every
//   matching subscription, each run as its own subscription's user — and it is
//   touched only by `reconcile`, which is synchronous and serialized, so a token
//   can never have two loops. A 409 is therefore *external* (a webhook is set,
//   or another Saturn instance is running) and is retried slowly rather than
//   healed by deleting the webhook.
// - **The token rides in the URL path** (`api.telegram.org/bot<token>/…`), so a
//   fetch error's cause can print it straight into a log line. Nothing in this
//   module ever formats a fetch error or the URL; the token appears only as
//   `events.fp(token)`.
// - **The offset is the ack.** It advances past every update in a batch —
//   including ones this poller skips or filters — and stays put on any failed
//   response, which is what makes a dropped batch redeliver instead of vanish.
//
// `ingestEvent` runs the whole workflow and resolves only when it is done, so a
// delivery is always fire-and-forget, never awaited on the poll path.

import { setTimeout as sleep } from "node:timers/promises";
import {
    type EventSubscription,
    fp,
    getEventSubscriptions,
    ingestEvent,
    MAX_EVENT_PAYLOAD,
    onSubscriptionsChanged,
} from "@/lib/server/events";
import { isTelegramToken, telegramUrl } from "@/lib/server/integrations";
import { errMsg } from "@/lib/server/util";

/** Reconciliation backstop. Mutations wake the loop immediately via
 *  `subscriptionsChanged()`; this only bounds how stale the set can get if a
 *  notification is ever missed. */
const POLL_INTERVAL_MS = 60_000;
/** Designer autosave fires a mutation per edit; without the debounce a burst
 *  would re-read the feed once per save. */
const REFRESH_DEBOUNCE_MS = 2_000;
/** Server-side hold. Telegram returns as soon as an update exists, so this costs
 *  no latency and amounts to one request per 25 s of silence. */
const LONG_POLL_S = 25;
/** Client-side safety net at `LONG_POLL_S + 10s`: it must never fire before the
 *  server's own hold expires, or every quiet poll would look like a timeout and
 *  drive the backoff ladder. The 10 s of slack covers request latency. */
const FETCH_TIMEOUT_MS = (LONG_POLL_S + 10) * 1000;
export const INITIAL_BACKOFF_MS = 1_000;
export const MAX_BACKOFF_MS = 60_000;
/** Ignore backlog older than 5 minutes. Telegram holds undelivered updates for
 *  24 h, so without this a first-ever start — or a server back from downtime —
 *  replays an hour of chatter as live messages, running the workflow once per
 *  message. Losing the backlog of a restart is the cheaper failure. */
export const SKIP_OLDER_THAN_S = 300;
/** `event.text` is re-cut to this when the assembled payload would exceed
 *  `MAX_EVENT_PAYLOAD`. Unreachable with Telegram's 4096-char message cap, but
 *  the ingest shape check must never be tripped by our own payload. */
const PAYLOAD_TEXT_CLAMP = 8_000;

const nowS = () => Math.floor(Date.now() / 1000);

// --- the update shapes ------------------------------------------------------

type Chat = { id: number; type?: string | null; username?: string | null };
type User = { id: number; username?: string | null; first_name?: string | null };
export type Message = {
    message_id: number;
    /** unix seconds */
    date: number;
    chat: Chat;
    from?: User | null;
    text?: string | null;
    caption?: string | null;
};
type Update = {
    update_id: number;
    /** null for every update kind that is not a plain message —
     *  `edited_message`, `channel_post`, … — and also for a `message` whose
     *  fields do not have the expected types. */
    message: Message | null;
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const optStr = (v: unknown) => v === undefined || v === null || typeof v === "string";

/** The Rust's typed `Message` deserialize: every field the payload reads must
 *  have its type, or the whole message is unusable. */
function isMessage(m: unknown): m is Message {
    if (!isObj(m) || !Number.isSafeInteger(m.message_id) || !Number.isSafeInteger(m.date)) return false;
    if (!optStr(m.text) || !optStr(m.caption)) return false;
    const { chat, from } = m;
    if (!isObj(chat) || !Number.isSafeInteger(chat.id) || !optStr(chat.type) || !optStr(chat.username)) return false;
    return (
        from === undefined ||
        from === null ||
        (isObj(from) && Number.isSafeInteger(from.id) && optStr(from.username) && optStr(from.first_name))
    );
}

/**
 * Deliberately lenient per update, because the original JS was lenient by
 * accident: a strict parse of the whole `result` would fail the batch on one
 * unexpected message and — since the cursor only advances on a delivered batch
 * — that batch would redeliver forever, wedging the poller. An unparseable
 * message is dropped; its update_id still acks.
 */
function parseUpdate(v: unknown): Update | null {
    if (!isObj(v) || !Number.isSafeInteger(v.update_id)) return null;
    return { update_id: v.update_id as number, message: isMessage(v.message) ? v.message : null };
}

/**
 * The payload handed to `ingestEvent`. Key order is the serialization order,
 * and this function IS the definition of the `telegram-message` payload shape —
 * `samplePayload` runs it over a canned message to seed designer test runs, so
 * the sample cannot drift from what a real message delivers. Exported for tests.
 */
export function eventPayload(m: Message): string {
    const event = {
        text: m.text ?? m.caption ?? "",
        chatId: String(m.chat.id),
        chatType: m.chat.type ?? "",
        userId: m.from ? String(m.from.id) : "",
        username: m.from?.username ?? "",
        firstName: m.from?.first_name ?? "",
        messageId: String(m.message_id),
        // seconds only, so the fractional part is always `.000`
        date: new Date(m.date * 1000).toISOString(),
    };
    const payload = JSON.stringify(event);
    if (payload.length <= MAX_EVENT_PAYLOAD) return payload;
    return JSON.stringify({ ...event, text: event.text.slice(0, PAYLOAD_TEXT_CLAMP) });
}

/** The canned message a designer test run seeds an `event:telegram-message`
 *  node with (`events.samplePayload`). Built by the real `eventPayload`, never
 *  written out as a second literal. */
export function samplePayload(): string {
    return eventPayload({
        message_id: 42,
        date: 1_784_378_096, // 2026-07-18T12:34:56Z
        chat: { id: 123_456_789, type: "private", username: null },
        from: { id: 123_456_789, username: "ada", first_name: "Ada" },
        text: "hey saturn, what's the weather tomorrow?",
        caption: null,
    });
}

/** The node's optional `chatId` filter: a numeric id or an `@channelusername`.
 *  Exported for tests. */
export function matchesChat(config: Record<string, string>, m: Message): boolean {
    const want = config.chatId;
    if (!want) return true;
    const handle = m.chat.username ? `@${m.chat.username}` : "";
    return want === String(m.chat.id) || want === handle;
}

// --- the response ladder ----------------------------------------------------

/** One classified `getUpdates` response. Splitting this out keeps the whole
 *  error taxonomy testable without a socket. */
export type Poll =
    /** 401/404 — a bad token. Permanent for this token *value*. */
    | { kind: "dead" }
    /** 409 — a webhook is set, or another getUpdates consumer holds this token. */
    | { kind: "conflict" }
    /** 429. `retryMs` is the server's `retry_after`, capped; null falls back to
     *  the ladder. */
    | { kind: "rateLimited"; retryMs: number | null }
    | { kind: "failed"; status: number; body: string }
    | { kind: "updates"; updates: Update[] };

/** Exported for tests. */
export function classify(status: number, body: string): Poll {
    if (status === 401 || status === 404) return { kind: "dead" };
    if (status === 409) return { kind: "conflict" };
    // a non-JSON body is not an error by itself — the checks below decide
    let parsed: { ok?: unknown; result?: unknown; parameters?: { retry_after?: unknown } | null } | null;
    try {
        parsed = JSON.parse(body);
    } catch {
        parsed = null;
    }
    if (status === 429) {
        const s = parsed?.parameters?.retry_after;
        // capped, so a hostile or fat-fingered retry_after cannot park a poller
        // for a day
        const retryMs = typeof s === "number" && s > 0 ? Math.min(Math.floor(s * 1000), MAX_BACKOFF_MS) : null;
        return { kind: "rateLimited", retryMs };
    }
    if (status >= 200 && status < 300 && parsed?.ok === true && Array.isArray(parsed.result)) {
        return { kind: "updates", updates: parsed.result.map(parseUpdate).filter((u) => u !== null) };
    }
    return { kind: "failed", status, body: body.slice(0, 200) };
}

/** What the loop does after one response: stop this token's loop for good,
 *  go straight back into the long poll (the 25 s hold is the pacing), or sleep
 *  this many ms. */
export type Action = "die" | "poll" | number;

/**
 * One token's live poll state. `subs` is reassigned by `reconcile` in place, so
 * a workflow or filter edit does not restart the loop (and therefore does not
 * lose the offset or re-hold the connection). Exported for tests.
 */
export class Poller {
    offset: number | null = null;
    backoffMs = INITIAL_BACKOFF_MS;

    constructor(
        readonly token: string,
        public subs: EventSubscription[],
    ) {}

    backoff(): number {
        const wait = this.backoffMs;
        this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
        return wait;
    }

    /**
     * Applies one classified response: advances the cursor, moves the backoff
     * ladder, and calls `dispatch` once per (message × matching subscription).
     *
     * `dispatch` is a parameter so the tests can drive the whole ladder — the
     * cursor, the backlog guard, the chat filter — with no database and no
     * socket. In production it fire-and-forgets an `ingestEvent`.
     */
    apply(now: number, outcome: Poll, dispatch: (sub: EventSubscription, m: Message) => void): Action {
        switch (outcome.kind) {
            case "dead":
                console.error(
                    `[telegram ${fp(this.token)}] giving up: authentication failed — check the bot token (from @BotFather)`,
                );
                return "die";
            case "conflict":
                console.error(
                    `[telegram ${fp(this.token)}] conflict (409): another getUpdates consumer or a webhook is active for this bot — delete the webhook or stop the other poller`,
                );
                return MAX_BACKOFF_MS;
            case "rateLimited":
                // an explicit retry_after does not consume the ladder, so obeying
                // Telegram's own pacing cannot compound into a minute of silence
                return outcome.retryMs ?? this.backoff();
            case "failed":
                console.error(`[telegram ${fp(this.token)}] getUpdates failed (${outcome.status}): ${outcome.body}`);
                return this.backoff();
            case "updates":
                this.backoffMs = INITIAL_BACKOFF_MS;
                for (const update of outcome.updates) {
                    // the ack: unconditional, and before any filtering. An update
                    // this poller ignores must never come back.
                    this.offset = update.update_id + 1;
                    this.handle(now, update, dispatch);
                }
                return "poll";
        }
    }

    private handle(now: number, update: Update, dispatch: (sub: EventSubscription, m: Message) => void): void {
        const m = update.message;
        if (!m || now - m.date > SKIP_OLDER_THAN_S) return;
        for (const sub of this.subs) {
            if (matchesChat(sub.config, m)) dispatch(sub, m);
        }
    }
}

// --- the loops --------------------------------------------------------------

/** Fire-and-forget: every message runs, with no cooldown, so the poll loop must
 *  never wait on a run that can take minutes. The payload is built inside the
 *  promise so even a throw there is logged, never thrown into the poll loop. */
function deliver(token: string, sub: EventSubscription, m: Message): void {
    void (async () => {
        const result = await ingestEvent(sub.userId, sub.workflowId, sub.nodeId, eventPayload(m));
        console.log(
            `[telegram ${fp(token)}] delivered to workflow ${sub.workflowId}: ${JSON.stringify(result).slice(0, 200)}`,
        );
    })().catch((e) =>
        console.error(`[telegram ${fp(token)}] event dispatch failed for workflow ${sub.workflowId}: ${errMsg(e)}`),
    );
}

/** Sleeps `ms`, or until `signal` aborts. Unref'd: a parked poller never holds
 *  the process open. */
const pause = (ms: number, signal: AbortSignal) => sleep(ms, undefined, { signal, ref: false }).catch(() => {});

async function runPoller(p: Poller, signal: AbortSignal): Promise<void> {
    // The token is interpolated into the URL *path*, so its charset is an SSRF
    // guard, not a nicety: a "/", "?" or "#" in it re-aims the request at
    // another endpoint of api.telegram.org. Same check the sender makes before
    // it builds the same URL. Logged once — the loop ends, and because its entry
    // stays in the poller map this token value is never respawned.
    if (!isTelegramToken(p.token)) {
        console.error(`[telegram ${fp(p.token)}] bot token must look like 123456:ABC… — not polling`);
        return;
    }
    // A fixed provider host (literal base, shape-checked token), so no
    // assertPublicUrl: there is no user-chosen destination to guard.
    const url = telegramUrl(p.token, "getUpdates");

    while (!signal.aborted) {
        let outcome: Poll;
        try {
            const res = await fetch(url, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    timeout: LONG_POLL_S,
                    allowed_updates: ["message"],
                    ...(p.offset !== null ? { offset: p.offset } : {}),
                }),
                redirect: "manual",
                signal: AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
            });
            outcome = classify(res.status, await res.text());
        } catch {
            // Network failure, a truncated body, the safety net firing, or the
            // loop being stopped. Silent, as the TypeScript was — and the error
            // is never formatted: its cause can carry the URL, and the token is
            // in that URL's path. The unchanged offset redelivers the batch.
            await pause(p.backoff(), signal);
            continue;
        }
        const action = p.apply(nowS(), outcome, (sub, m) => deliver(p.token, sub, m));
        if (action === "die") return;
        if (action !== "poll") await pause(action, signal);
    }
}

export type Handle = { poller: Poller; abort: AbortController };

/**
 * Diffs the wanted subscription set against the live pollers. Synchronous, and
 * only ever called from the serialized refresh chain in `start`, which is what
 * guarantees one loop per token — two would 409 against each other and steal
 * each other's updates. Exported for tests.
 */
export function reconcile(pollers: Map<string, Handle>, subs: readonly EventSubscription[]): void {
    const byToken = Map.groupBy(subs, (s) => s.botToken);

    for (const [token, handle] of pollers) {
        const wanted = byToken.get(token);
        // swapped in place, so an edit to a filter or a workflow does not
        // restart the loop and lose its offset
        if (wanted) handle.poller.subs = wanted;
        else {
            console.log(`[telegram ${fp(token)}] no subscriptions left, stopping poller`);
            // cancels the in-flight long poll and any backoff sleep
            handle.abort.abort();
            pollers.delete(token);
        }
    }

    for (const [token, list] of byToken) {
        // A dead poller (401/404, or a malformed token) leaves its entry here
        // with a finished loop: never retried until the token *value* changes,
        // at which point it arrives as a new map key and gets a fresh poller.
        if (pollers.has(token)) continue;
        console.log(
            `[telegram ${fp(token)}] starting poller (${list.length} subscription${list.length === 1 ? "" : "s"})`,
        );
        const handle = { poller: new Poller(token, list), abort: new AbortController() };
        pollers.set(token, handle);
        void runPoller(handle.poller, handle.abort.signal).catch((e) =>
            console.error(`[telegram ${fp(token)}] poller stopped: ${errMsg(e)}`),
        );
    }
}

const g = globalThis as typeof globalThis & { __saturnTelegram?: boolean };

/**
 * Starts the poller for every user. Idempotent per process (a globalThis flag,
 * so dev HMR re-evaluating this module does not start a second set of loops —
 * which would also break the one-loop-per-token rule), and its timers are
 * unref'd.
 */
export function start(): void {
    if (g.__saturnTelegram) return;
    g.__saturnTelegram = true;
    const pollers = new Map<string, Handle>();

    // Refreshes run one after another: a read that started before a mutation can
    // never reconcile after the read that started behind it.
    let chain = Promise.resolve();
    const refresh = () => {
        chain = chain
            .then(async () => {
                let subs: EventSubscription[];
                try {
                    subs = (await getEventSubscriptions()).filter((s) => s.provider === "telegram");
                } catch (e) {
                    // transient DB unavailability must not tear down live
                    // pollers: an empty result means "disconnect everything", a
                    // throw means "nothing changed, as far as we know"
                    console.error(`[telegram] subscription query failed: ${errMsg(e)}`);
                    return;
                }
                reconcile(pollers, subs);
            })
            .catch((e) => console.error(`[telegram] reconcile failed: ${errMsg(e)}`));
    };

    // registered before the first read: a change published while that read is
    // in flight still queues a refresh behind it
    let debounce: NodeJS.Timeout | null = null;
    onSubscriptionsChanged(() => {
        if (debounce) return;
        debounce = setTimeout(() => {
            debounce = null;
            refresh();
        }, REFRESH_DEBOUNCE_MS).unref();
    });
    console.log(`[telegram] started (poll every ${POLL_INTERVAL_MS / 1000}s)`);
    refresh();
    setInterval(refresh, POLL_INTERVAL_MS).unref();
}
