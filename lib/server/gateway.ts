// The Discord Gateway listener. Port of the desktop app's gateway.rs (itself a port
// of the pre-pivot lib/gateway.server.ts).
//
// One WebSocket per distinct bot token across ALL users (several workflows — of
// one user or of several — can share a bot; connections are keyed by the token
// *value*, so a rotated token arrives as a new key and gets a fresh socket). On
// MESSAGE_CREATE it skips bot authors (loop guard), matches plain @-mentions of
// the connected bot, applies each subscription's optional guild/channel filters,
// and hands one `ingestEvent` per match to the spine, run as that
// subscription's owner. Every mention runs — no cooldown, so there is no
// queueing here.
//
// This is the only place in the app that holds a socket open; everything else
// polls. The shape mirrors `runner.startScheduler`: one self-driving loop,
// started once per process by `start()`, and the whole run (`ingestEvent`)
// dispatched without being awaited so it never sits on the socket path.
//
// The socket is Node's built-in `WebSocket` (undici). Two of its behaviours the
// socket layer below is written around: a failed handshake fires `error` and
// then never `close`, so an error is terminal on its own; and `close()` waits
// for the peer's close frame, so a terminate does not wait for the `close` event
// — the Rust dropped the stream, this detaches from it.
//
// # Two things that must survive any edit
//
// - **A bot token may only ever appear as `events.fp(token)`.** The protocol
//   state machine (`Conn`) therefore holds no token at all: the three frames
//   that carry one are built by free functions taking it as an argument, so a
//   `console.log` of the connection state cannot leak it.
// - **Fatal closes must stay fatal.** 4004/4010/4011/4012/4013 mean
//   reconnecting can never help; retrying them forever is a hammering loop
//   against Discord with a credential it has already rejected. 4014 is the one
//   exception, and only once — see the `fallback` close.

import { setTimeout as sleep } from "node:timers/promises";
import {
    type EventSubscription,
    fp,
    getEventSubscriptions,
    ingestEvent,
    MAX_EVENT_PAYLOAD,
    onSubscriptionsChanged,
} from "@/lib/server/events";
import { errMsg } from "@/lib/server/util";

const POLL_INTERVAL_MS = 60_000;
const REFRESH_DEBOUNCE_MS = 2_000;
// A fixed provider host, so no assertPublicUrl: nothing user-supplied picks the
// dial target (the one response-supplied part, the resume host, is checked in
// `onDispatch`).
const GATEWAY_URL = "wss://gateway.discord.gg";
const GATEWAY_QUERY = "/?v=10&encoding=json";
export const INTENT_GUILD_MESSAGES = 1 << 9;
export const INTENT_MESSAGE_CONTENT = 1 << 15; // privileged — see the 4014 fallback
const MAX_RECONNECT_DELAY_MS = 60_000;
/** Close codes where reconnecting can never help (bad token, sharding required,
 *  invalid version/intents) — give up on the token until its value changes. */
export const FATAL_CLOSE_CODES = [4004, 4010, 4011, 4012, 4013];
/** Discord's own heartbeat interval, used only when a HELLO somehow arrives
 *  without one. The TypeScript multiplied `undefined` here and degenerated into
 *  a ~1 ms heartbeat loop; that is a self-DoS, not a behaviour worth porting. */
export const HEARTBEAT_FALLBACK_MS = 41_250;
/** What an oversized message's `content` is cut to before re-encoding. Cannot
 *  trigger at Discord's own message caps — it exists so a payload can never fail
 *  the spine's shape check. */
export const MAX_CONTENT = 8_000;

// --- wire types -------------------------------------------------------------

export type Packet = { op: number; d: unknown; s: number | null; t: string | null };

type DiscordUser = { id: string; username: string; bot: boolean };

export type MessageData = {
    id: string;
    content: string;
    channel_id: string;
    guild_id: string | null;
    timestamp: string;
    author: DiscordUser;
    mentions: DiscordUser[];
};

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (typeof v === "object" && v !== null ? (v as Obj) : null);
const str = (v: unknown, dflt: string): string => (typeof v === "string" ? v : dflt);

/** The serde parse of one frame: an integer `op` is required, everything else
 *  defaults. null for an unparseable frame, which is ignored. */
export function parsePacket(text: string): Packet | null {
    let raw: Obj | null;
    try {
        raw = obj(JSON.parse(text));
    } catch {
        return null;
    }
    if (!raw || !Number.isSafeInteger(raw.op)) return null;
    return {
        op: raw.op as number,
        d: raw.d ?? null,
        s: Number.isSafeInteger(raw.s) ? (raw.s as number) : null,
        t: typeof raw.t === "string" ? raw.t : null,
    };
}

function parseUser(v: unknown): DiscordUser | null {
    const u = obj(v);
    if (typeof u?.id !== "string") return null;
    return { id: u.id, username: str(u.username, ""), bot: u.bot === true };
}

function parseMessage(v: unknown): MessageData | null {
    const d = obj(v);
    const author = parseUser(d?.author);
    if (!d || !author || typeof d.id !== "string" || typeof d.channel_id !== "string") return null;
    const mentions = Array.isArray(d.mentions) ? d.mentions.map(parseUser) : [];
    if (mentions.includes(null)) return null;
    return {
        id: d.id,
        content: str(d.content, ""),
        channel_id: d.channel_id,
        guild_id: typeof d.guild_id === "string" ? d.guild_id : null,
        timestamp: str(d.timestamp, ""),
        author,
        mentions: mentions as DiscordUser[],
    };
}

// --- frames -----------------------------------------------------------------
//
// The only three payloads carrying the bot token. Free functions, not `Conn`
// methods, so the state machine never has to hold one.

export function identifyFrame(token: string, intents: number): string {
    return JSON.stringify({
        op: 2,
        d: { token, intents, properties: { os: "linux", browser: "saturn", device: "saturn" } },
    });
}

export function resumeFrame(token: string, sessionId: string, seq: number): string {
    return JSON.stringify({ op: 6, d: { token, session_id: sessionId, seq } });
}

export function heartbeatFrame(seq: number | null): string {
    return JSON.stringify({ op: 1, d: seq });
}

// --- the protocol state machine ---------------------------------------------

/** What the socket layer should do with one packet. Deliberately data, not
 *  calls: everything below this line is pure and testable without a socket. */
export type Act =
    /** HELLO: (re)start heartbeating every n ms, first beat jittered per docs. */
    | { kind: "beat"; ms: number }
    | { kind: "identify" }
    | { kind: "resume" }
    | { kind: "heartbeat" }
    /** Kill the socket. The close path drives the reconnect, exactly as
     *  `ws.terminate()` did — there is no second reconnect trigger. */
    | { kind: "terminate" }
    | { kind: "dispatch"; message: MessageData }
    /** READY, carrying the bot's username for the log line. */
    | { kind: "ready"; username: string }
    | { kind: "resumed" };

/** The outcome of a close, and the whole reconnect policy. */
export type Close =
    | { kind: "retry"; delayMs: number }
    /** 4014 with the privileged intent still on: retry once *without*
     *  MESSAGE_CONTENT. Discord delivers full content on messages that mention
     *  the bot regardless of the intent, so mention workflows keep working for
     *  bots whose owner never enabled it in the developer portal. */
    | { kind: "fallback"; delayMs: number }
    /** Never reconnect this token value again. */
    | { kind: "fatal"; hint: string };

/** Connection state. Holds no secret — see the module header. */
export class Conn {
    seq: number | null = null;
    sessionId: string | null = null;
    resumeGatewayUrl: string | null = null;
    botUserId: string | null = null;
    awaitingAck = false;
    reconnectDelayMs = 1_000;
    intents = INTENT_GUILD_MESSAGES | INTENT_MESSAGE_CONTENT;

    onPayload(pkt: Packet): Act[] {
        if (pkt.s !== null) this.seq = pkt.s;
        switch (pkt.op) {
            // HELLO — heartbeat, then resume if we have session state, else identify
            case 10: {
                const interval = obj(pkt.d)?.heartbeat_interval;
                const resuming = this.sessionId !== null && this.seq !== null;
                return [
                    {
                        kind: "beat",
                        ms: Number.isSafeInteger(interval) && (interval as number) >= 0 ? (interval as number) : HEARTBEAT_FALLBACK_MS,
                    },
                    { kind: resuming ? "resume" : "identify" },
                ];
            }
            case 11:
                this.awaitingAck = false; // HEARTBEAT ACK
                return [];
            case 1:
                return [{ kind: "heartbeat" }]; // server requests an immediate heartbeat
            case 7:
                return [{ kind: "terminate" }]; // RECONNECT — close and resume
            // INVALID_SESSION — d=true means resumable; else start over
            case 9:
                if (pkt.d !== true) {
                    this.sessionId = null;
                    this.seq = null;
                    this.resumeGatewayUrl = null;
                }
                return [{ kind: "terminate" }];
            case 0:
                return this.onDispatch(pkt.t, pkt.d);
            default:
                return [];
        }
    }

    onDispatch(t: string | null, d: unknown): Act[] {
        if (t === "READY") {
            const ready = obj(d);
            const user = parseUser(ready?.user);
            if (!ready || typeof ready.session_id !== "string" || !user) return [];
            this.sessionId = ready.session_id;
            // The resume host is the one part of the dial target that comes out
            // of a *response*, and the very next thing sent to it is the
            // IDENTIFY/RESUME frame carrying the bot token. A `ws://` value would
            // put that token on the wire in clear text, so anything that is not
            // `wss://` falls back to the constant.
            const resume = ready.resume_gateway_url;
            this.resumeGatewayUrl = typeof resume === "string" && resume.startsWith("wss://") ? resume : null;
            this.botUserId = user.id;
            this.reconnectDelayMs = 1_000;
            return [{ kind: "ready", username: user.username }];
        }
        if (t === "RESUMED") {
            this.reconnectDelayMs = 1_000;
            return [{ kind: "resumed" }];
        }
        if (t === "MESSAGE_CREATE") {
            const message = parseMessage(d);
            return message ? [{ kind: "dispatch", message }] : [];
        }
        return [];
    }

    /** One scheduled beat. A beat while the previous one is still unACKed means
     *  a zombie socket — the TCP connection is up but Discord is gone, and only
     *  the missing ACK reveals it. Terminating forces a reconnect-and-resume,
     *  which is the whole reason the ACK is tracked. */
    beat(): Act {
        if (this.awaitingAck) {
            this.awaitingAck = false;
            return { kind: "terminate" };
        }
        this.awaitingAck = true;
        return { kind: "heartbeat" };
    }

    onClose(code: number): Close {
        this.awaitingAck = false;
        if (code === 4014 && this.intents & INTENT_MESSAGE_CONTENT) {
            this.intents = INTENT_GUILD_MESSAGES;
            // a fresh session: the old one was never established
            this.sessionId = null;
            this.seq = null;
            this.resumeGatewayUrl = null;
            return { kind: "fallback", delayMs: this.nextDelay() };
        }
        if (FATAL_CLOSE_CODES.includes(code) || code === 4014) {
            const hint =
                code === 4004
                    ? "authentication failed — check the bot token"
                    : code === 4014
                      ? "disallowed intents — enable it for this bot at discord.com/developers"
                      : `fatal close code ${code}`;
            return { kind: "fatal", hint };
        }
        return { kind: "retry", delayMs: this.nextDelay() };
    }

    /** The backoff ladder: 1s doubling to a 60s ceiling, reset to 1s by a READY
     *  or a RESUMED. Without the ceiling a long Discord outage walks the delay
     *  into hours and the bot never comes back on its own. */
    nextDelay(): number {
        const delay = this.reconnectDelayMs;
        this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, MAX_RECONNECT_DELAY_MS);
        return delay;
    }
}

// --- one delivery -----------------------------------------------------------

/** The subscriptions one message goes to. `author.bot` is the loop guard: a bot
 *  must never react to a bot, itself included, or two Saturn workflows can ping
 *  each other forever. Only a plain user @-mention counts (a reply with the ping
 *  toggle on also lands in `mentions`; role and @everyone mentions deliberately
 *  do not). */
export function matching(
    subs: readonly EventSubscription[],
    botUserId: string,
    d: MessageData,
): EventSubscription[] {
    if (d.author.bot || !d.mentions.some((u) => u.id === botUserId)) return [];
    return subs.filter((sub) => {
        // blank filters are dropped by the feed, so a present key is a real filter
        const matches = (field: string, actual: string | null) =>
            !Object.hasOwn(sub.config, field) || actual === sub.config[field];
        return matches("guildId", d.guild_id) && matches("channelId", d.channel_id);
    });
}

/**
 * The payload the event node's `payload` port receives. This function IS the
 * definition of the `discord-mentioned` payload shape — `samplePayload` runs it
 * over a canned mention to seed designer test runs, so a key renamed here moves
 * the sample with it and no graph can be built against a stale shape.
 */
export function eventPayload(d: MessageData): string {
    const encode = (content: string) =>
        JSON.stringify({
            content,
            authorId: d.author.id,
            authorUsername: d.author.username,
            channelId: d.channel_id,
            guildId: d.guild_id ?? "",
            messageId: d.id,
            timestamp: d.timestamp,
        });
    const payload = encode(d.content);
    // can't happen with Discord's message caps, but never trip the ingest shape
    // check — a rejected payload is a silently dropped mention
    if (payload.length > MAX_EVENT_PAYLOAD) return encode(d.content.slice(0, MAX_CONTENT));
    return payload;
}

/** The canned mention a designer test run seeds an `event:discord-mentioned`
 *  node with (`events.samplePayload`). Deliberately built by the real
 *  `eventPayload`, never written out as a second literal. */
export function samplePayload(): string {
    return eventPayload({
        id: "444444444444444444",
        content: "hey @saturn, summarize today's thread",
        channel_id: "222222222222222222",
        guild_id: "333333333333333333",
        timestamp: "2026-07-18T12:34:56.000Z",
        author: { id: "111111111111111111", username: "ada", bot: false },
        mentions: [],
    });
}

/** Hands every matching subscription to the spine, each as its own owner.
 *  Fire-and-forget on purpose: `ingestEvent` runs the whole workflow, and
 *  awaiting it on the socket path would stall every other message this bot
 *  receives — including the heartbeat, which would then look like a zombie and
 *  reconnect mid-run. */
function deliver(tag: string, subs: readonly EventSubscription[], botUserId: string | null, d: MessageData): void {
    if (botUserId === null) return; // no READY yet — we do not know who we are
    for (const sub of matching(subs, botUserId, d)) {
        void ingestEvent(sub.userId, sub.workflowId, sub.nodeId, eventPayload(d)).then(
            (result) =>
                console.log(
                    `[gateway ${tag}] delivered to workflow ${sub.workflowId}: ${JSON.stringify(result).slice(0, 200)}`,
                ),
            (e) => console.error(`[gateway ${tag}] event dispatch failed for workflow ${sub.workflowId}: ${errMsg(e)}`),
        );
    }
}

// --- the socket -------------------------------------------------------------

/** One bot token's live state as the reconcile loop sees it: the current
 *  subscription list (swapped in place on every sweep — the session survives a
 *  filter or workflow edit) and the shutdown signal. */
type Live = { subs: readonly EventSubscription[]; stop: AbortController };

const plural = (n: number) => (n === 1 ? "" : "s");

/**
 * One socket, from handshake to close. Resolves with the close code (1006 for
 * anything that died without one), fed to `Conn.onClose`, or null when `live`
 * was stopped — the token left the subscriptions, stop for good.
 */
export function drive(token: string, tag: string, conn: Conn, live: Live): Promise<number | null> {
    return new Promise((resolve) => {
        if (live.stop.signal.aborted) return resolve(null);
        let ws: WebSocket;
        try {
            ws = new WebSocket((conn.resumeGatewayUrl ?? GATEWAY_URL) + GATEWAY_QUERY);
        } catch (e) {
            console.error(`[gateway ${tag}] websocket error: ${errMsg(e)}`);
            return resolve(1006);
        }
        let beatEveryMs = HEARTBEAT_FALLBACK_MS;
        // No HELLO yet. Discord sends one immediately on connect and closes
        // sockets that never heartbeat, so nothing is armed until it arrives.
        let beatTimer: NodeJS.Timeout | undefined;

        const finish = (outcome: number | null, closeCode?: number) => {
            clearTimeout(beatTimer);
            live.stop.signal.removeEventListener("abort", onStop);
            ws.onmessage = ws.onclose = ws.onerror = null;
            // cannot throw: the code is 1000 or absent, and closing a CONNECTING
            // or already-closed socket is not an error
            ws.close(closeCode);
            resolve(outcome);
        };
        // 1000 tells Discord to invalidate the session cleanly, so a deleted
        // workflow's bot stops receiving immediately rather than at the server's
        // own timeout
        const onStop = () => finish(null, 1000);
        live.stop.signal.addEventListener("abort", onStop);

        const run = (acts: Act[]) => {
            for (const act of acts) {
                let frame: string;
                switch (act.kind) {
                    case "beat":
                        beatEveryMs = act.ms;
                        clearTimeout(beatTimer);
                        // first beat jittered so several bots do not beat in lockstep
                        beatTimer = setTimeout(onBeat, act.ms * Math.random()).unref();
                        continue;
                    case "identify":
                        frame = identifyFrame(token, conn.intents);
                        break;
                    case "resume":
                        frame =
                            conn.sessionId !== null && conn.seq !== null
                                ? resumeFrame(token, conn.sessionId, conn.seq)
                                : identifyFrame(token, conn.intents);
                        break;
                    case "heartbeat":
                        frame = heartbeatFrame(conn.seq);
                        break;
                    case "terminate":
                        return finish(1006);
                    case "ready": {
                        const n = live.subs.length;
                        const mode = conn.intents & INTENT_MESSAGE_CONTENT ? "" : " (no message-content intent)";
                        console.log(`[gateway ${tag}] connected as ${act.username} (${n} subscription${plural(n)})${mode}`);
                        continue;
                    }
                    case "resumed":
                        console.log(`[gateway ${tag}] session resumed`);
                        continue;
                    case "dispatch":
                        deliver(tag, live.subs, conn.botUserId, act.message);
                        continue;
                }
                try {
                    ws.send(frame);
                } catch {
                    return finish(1006);
                }
            }
        };
        const onBeat = () => {
            beatTimer = setTimeout(onBeat, beatEveryMs).unref();
            const act = conn.beat();
            if (act.kind === "terminate") console.error(`[gateway ${tag}] heartbeat not acked, reconnecting`);
            run([act]);
        };

        ws.onmessage = (ev) => {
            // binary frames are ignored; pings are answered by the runtime itself
            if (typeof ev.data !== "string") return;
            const pkt = parsePacket(ev.data);
            if (pkt) run(conn.onPayload(pkt)); // unparseable frame — ignored, as in the TypeScript
        };
        ws.onclose = (ev) => finish(ev.code || 1006);
        // A failed handshake fires `error` and never `close`, so an error ends
        // the socket by itself. The event names no URL or token; its message is
        // a fixed string.
        ws.onerror = (ev) => {
            console.error(`[gateway ${tag}] websocket error: ${(ev as { message?: string }).message ?? "unknown"}`);
            finish(1006);
        };
    });
}

/** One bot token's connection for as long as it has subscriptions: connect,
 *  drive, back off, reconnect. Returns only on a fatal close or a shutdown; the
 *  reconcile loop keeps the map entry either way, so a token that died fatally
 *  is never redialed until its *value* changes. */
async function connection(token: string, live: Live): Promise<void> {
    const tag = fp(token);
    const conn = new Conn();
    for (;;) {
        const code = await drive(token, tag, conn, live);
        if (code === null) return;
        const close = conn.onClose(code);
        if (close.kind === "fatal") {
            console.error(`[gateway ${tag}] giving up: ${close.hint}`);
            return;
        }
        if (close.kind === "fallback") {
            console.error(`[gateway ${tag}] disallowed intents (4014) — retrying without message-content intent`);
        }
        // The backoff must stay interruptible for a DELETE — a token dropped
        // during a 60s wait has to stop dialing immediately — but not for an
        // update. `reconcile` swaps every live token's list on every 60s sweep
        // and within 2s of any workflow/variable mutation, so waking on those
        // would collapse the whole ladder: a redial per sweep during a Discord
        // outage, and one per 2s debounce while the user is saving. Discord
        // rate-limits IDENTIFYs (1000/day) and bans past that.
        await sleep(close.delayMs, undefined, { signal: live.stop.signal, ref: false }).catch(() => {});
        if (live.stop.signal.aborted) return;
    }
}

// --- the reconcile loop -----------------------------------------------------

/** Diffs the wanted subscription set against the live connections. Updating an
 *  existing connection's subscriptions leaves its session alone, so editing a
 *  filter or renaming a workflow does not drop the socket. */
function reconcile(connections: Map<string, Live>, subs: readonly EventSubscription[]): void {
    const byToken = new Map<string, EventSubscription[]>();
    for (const sub of subs) {
        if (sub.provider !== "discord") continue;
        const list = byToken.get(sub.botToken);
        if (list) list.push(sub);
        else byToken.set(sub.botToken, [sub]);
    }

    for (const [token, live] of connections) {
        const wanted = byToken.get(token);
        if (wanted) {
            live.subs = wanted;
        } else {
            // aborting is the shutdown signal; the socket closes with 1000 and the
            // connection exits. A leaked socket here is a bot still answering for
            // a workflow the user deleted.
            console.log(`[gateway ${fp(token)}] no subscriptions left, disconnecting`);
            live.stop.abort();
            connections.delete(token);
        }
    }

    for (const [token, list] of byToken) {
        if (connections.has(token)) continue;
        console.log(`[gateway ${fp(token)}] opening gateway connection (${list.length} subscription${plural(list.length)})`);
        const live: Live = { subs: list, stop: new AbortController() };
        connections.set(token, live);
        void connection(token, live).catch((e) => console.error(`[gateway ${fp(token)}] connection failed: ${errMsg(e)}`));
    }
}

const g = globalThis as typeof globalThis & { __saturnGateway?: boolean };

/**
 * Starts the listener: a 60s reconciliation poll, woken early (2s debounce) by
 * any workflow or variable mutation. Idempotent per process (a globalThis flag,
 * so dev HMR re-evaluating this module does not open a second socket per bot),
 * and every timer is unref'd.
 */
export function start(): void {
    if (g.__saturnGateway) return;
    g.__saturnGateway = true;

    const connections = new Map<string, Live>();
    // Refreshes run one after another (the same shape as telegram.ts): a read
    // that started before a mutation can never reconcile after the read that
    // started behind it.
    let chain = Promise.resolve();
    const refresh = () => {
        chain = chain.then(async () => {
            try {
                reconcile(connections, await getEventSubscriptions());
            } catch (e) {
                // transient DB unavailability must not tear down live Gateway
                // sessions — keep the current connection set. Only a read that
                // no longer lists a token may disconnect it.
                console.error(`[gateway] subscription query failed: ${errMsg(e)}`);
            }
        });
    };
    // Registered BEFORE the first read, so a change published while that read is
    // in flight still queues a refresh behind it. A designer autosave burst
    // collapses into one re-poll.
    let debounce: NodeJS.Timeout | null = null;
    onSubscriptionsChanged(() => {
        if (debounce) return;
        debounce = setTimeout(() => {
            debounce = null;
            refresh();
        }, REFRESH_DEBOUNCE_MS).unref();
    });
    console.log(`[gateway] started (poll every ${POLL_INTERVAL_MS / 1000}s)`);
    refresh();
    setInterval(refresh, POLL_INTERVAL_MS).unref();
}
