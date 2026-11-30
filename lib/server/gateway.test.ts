import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { type EventSubscription, fp, MAX_EVENT_PAYLOAD } from "@/lib/server/events";
import {
    Conn,
    type Close,
    drive,
    eventPayload,
    FATAL_CLOSE_CODES,
    HEARTBEAT_FALLBACK_MS,
    heartbeatFrame,
    identifyFrame,
    INTENT_GUILD_MESSAGES,
    INTENT_MESSAGE_CONTENT,
    MAX_CONTENT,
    type MessageData,
    matching,
    type Packet,
    parsePacket,
    resumeFrame,
    samplePayload,
} from "@/lib/server/gateway";

// The protocol is a pure state machine and the socket layer is the only part
// that needs Discord, so the Rust drew the seam at `Act`/`Close`. The last block
// adds what the Rust left untested: `drive` against a local WebSocket peer, to
// pin the built-in client's close-code and failed-handshake behaviour.

const packet = (v: unknown): Packet => parsePacket(JSON.stringify(v))!;
const hello = (interval: number) => packet({ op: 10, d: { heartbeat_interval: interval }, s: null, t: null });
const ready = (id: string) =>
    packet({
        op: 0,
        s: 1,
        t: "READY",
        d: {
            session_id: "sess-1",
            resume_gateway_url: "wss://resume.discord.gg",
            user: { id, username: "saturn", bot: true },
        },
    });

function message(author: string, mentions: string[]): Record<string, unknown> {
    return {
        id: "444",
        content: "hey @saturn",
        channel_id: "222",
        guild_id: "333",
        timestamp: "2026-07-18T12:34:56.000Z",
        author: { id: author, username: "ada" },
        mentions: mentions.map((id) => ({ id, username: "saturn", bot: true })),
    };
}

/** The MessageData a MESSAGE_CREATE with `d` parses to. */
function msg(d: Record<string, unknown>): MessageData {
    const acts = new Conn().onPayload(packet({ op: 0, t: "MESSAGE_CREATE", d }));
    if (acts[0]?.kind !== "dispatch") throw new Error("not a message");
    return acts[0].message;
}

const sub = (config: Record<string, string>): EventSubscription => ({
    userId: "u",
    workflowId: "wf",
    nodeId: "d",
    provider: "discord",
    event: "discord-mentioned",
    botToken: "tok",
    config,
});

const delayOf = (c: Close) => {
    if (c.kind === "fatal") throw new Error(`expected a retry, got: ${c.hint}`);
    return c.delayMs / 1000;
};

describe("the protocol", () => {
    // HELLO identifies, READY records the session, and a HELLO after that
    // resumes instead of re-identifying. Getting this wrong costs a replay of
    // every missed message (or none of them).
    it("identifies, then resumes", () => {
        const conn = new Conn();
        expect(conn.onPayload(hello(41_250))).toEqual([{ kind: "beat", ms: 41_250 }, { kind: "identify" }]);
        expect(conn.seq).toBeNull();

        expect(conn.onPayload(ready("bot-1"))).toEqual([{ kind: "ready", username: "saturn" }]);
        expect(conn.seq).toBe(1);
        expect(conn.sessionId).toBe("sess-1");
        expect(conn.resumeGatewayUrl).toBe("wss://resume.discord.gg");
        expect(conn.botUserId).toBe("bot-1");

        // a reconnect: same state, so HELLO resumes
        expect(conn.onPayload(hello(41_250))).toEqual([{ kind: "beat", ms: 41_250 }, { kind: "resume" }]);
        expect(conn.onPayload(packet({ op: 0, s: 7, t: "RESUMED", d: null }))).toEqual([{ kind: "resumed" }]);
        expect(conn.seq).toBe(7);

        // a HELLO with no interval must not degenerate into a hot beat loop
        expect(conn.onPayload(packet({ op: 10, d: {} }))[0]).toEqual({ kind: "beat", ms: HEARTBEAT_FALLBACK_MS });
    });

    // a resume host that is not wss:// would carry the token in clear text
    it("never resumes onto a non-wss host", () => {
        const conn = new Conn();
        const pkt = ready("bot-1");
        (pkt.d as Record<string, unknown>).resume_gateway_url = "ws://resume.discord.gg";
        conn.onPayload(pkt);
        expect(conn.resumeGatewayUrl).toBeNull();
        expect(conn.sessionId).toBe("sess-1");
    });

    // `seq` is the resume cursor *and* Discord's de-duplication mechanism — a
    // resume replays only what came after it, which is why nothing here
    // de-duplicates messages itself.
    it("tracks the sequence and throws sessions away", () => {
        let conn = new Conn();
        conn.onPayload(packet({ op: 0, s: 4, t: "MESSAGE_CREATE", d: message("u", []) }));
        expect(conn.seq).toBe(4);
        // a null `s` leaves the cursor alone
        conn.onPayload(packet({ op: 11, s: null, d: null }));
        expect(conn.seq).toBe(4);

        conn.onPayload(ready("bot-1"));
        // INVALID_SESSION, resumable: keep the session and try again
        expect(conn.onPayload(packet({ op: 9, d: true }))).toEqual([{ kind: "terminate" }]);
        expect(conn.sessionId).toBe("sess-1");
        // INVALID_SESSION, not resumable: start over, including the resume host
        expect(conn.onPayload(packet({ op: 9, d: false }))).toEqual([{ kind: "terminate" }]);
        expect([conn.sessionId, conn.seq, conn.resumeGatewayUrl]).toEqual([null, null, null]);

        // RECONNECT terminates but keeps the session, so the redial resumes
        conn = new Conn();
        conn.onPayload(ready("bot-1"));
        expect(conn.onPayload(packet({ op: 7, d: null }))).toEqual([{ kind: "terminate" }]);
        expect(conn.sessionId).not.toBeNull();

        // an unknown opcode is ignored, not fatal
        expect(conn.onPayload(packet({ op: 42, d: null }))).toEqual([]);
        expect(conn.onPayload(packet({ op: 0, t: "TYPING_START", d: {} }))).toEqual([]);
        // and an unparseable frame never reaches the state machine
        expect(parsePacket("not json")).toBeNull();
        expect(parsePacket('{"d":1}')).toBeNull();
    });

    // A socket whose heartbeat is never ACKed is up at the TCP level and dead at
    // the application level; without this the bot goes silent with no error.
    it("terminates on an unacked heartbeat", () => {
        let conn = new Conn();
        expect(conn.beat()).toEqual({ kind: "heartbeat" });
        expect(conn.awaitingAck).toBe(true);
        expect(conn.beat(), "an unacked beat must reconnect").toEqual({ kind: "terminate" });
        expect(conn.awaitingAck, "the flag must reset or every later beat terminates").toBe(false);

        // an ACK clears it, so the next beat is a normal one
        conn.beat();
        conn.onPayload(packet({ op: 11, d: null }));
        expect(conn.beat()).toEqual({ kind: "heartbeat" });
        // op 1 is the server asking for one out of band — it does not arm the
        // zombie check (a missing ACK for it would be a false positive)
        conn = new Conn();
        expect(conn.onPayload(packet({ op: 1, d: null }))).toEqual([{ kind: "heartbeat" }]);
        expect(conn.awaitingAck).toBe(false);
    });

    // the two things that decide whether a bad token hammers Discord forever
    it("classifies close codes and climbs the backoff ladder", () => {
        const conn = new Conn();
        // 1s doubling to a 60s ceiling and staying there
        for (const expected of [1, 2, 4, 8, 16, 32, 60, 60]) expect(delayOf(conn.onClose(1006))).toBe(expected);
        // a READY resets the ladder
        conn.onPayload(ready("bot-1"));
        expect(delayOf(conn.onClose(1006))).toBe(1);
        // and so does a RESUMED
        conn.onClose(1006);
        conn.onPayload(packet({ op: 0, s: 2, t: "RESUMED", d: null }));
        expect(delayOf(conn.onClose(1006))).toBe(1);

        for (const code of FATAL_CLOSE_CODES) expect(new Conn().onClose(code).kind, `${code} must be fatal`).toBe("fatal");
        expect(new Conn().onClose(4004)).toMatchObject({ kind: "fatal", hint: expect.stringContaining("bot token") });
        // retryable: a server-side blip, a 4000 unknown error, a 4009 timeout
        for (const code of [1000, 1001, 1006, 4000, 4009]) expect(new Conn().onClose(code).kind, `${code}`).toBe("retry");
    });

    // one downgrade, then fatal — retrying with the intent still on would loop
    // forever against a bot whose owner never enabled it
    it("downgrades intents once on 4014", () => {
        const conn = new Conn();
        conn.onPayload(ready("bot-1"));
        expect(conn.intents & INTENT_MESSAGE_CONTENT).not.toBe(0);

        expect(conn.onClose(4014).kind).toBe("fallback");
        expect(conn.intents).toBe(INTENT_GUILD_MESSAGES);
        // the session is thrown away — the identify it belonged to was rejected
        expect([conn.sessionId, conn.seq, conn.resumeGatewayUrl]).toEqual([null, null, null]);
        // the retried identify carries the reduced intents
        expect(identifyFrame("t", conn.intents)).toContain('"intents":512');

        // a second 4014 is the real answer: the bot cannot read messages at all
        expect(conn.onClose(4014)).toMatchObject({ kind: "fatal", hint: expect.stringContaining("developers") });
    });

    // a malformed identify is rejected with a 4002 that this port would classify
    // as retryable and loop on
    it("encodes the three token frames exactly", () => {
        expect(identifyFrame("bot-token", INTENT_GUILD_MESSAGES | INTENT_MESSAGE_CONTENT)).toBe(
            '{"op":2,"d":{"token":"bot-token","intents":33280,"properties":{"os":"linux","browser":"saturn","device":"saturn"}}}',
        );
        expect(resumeFrame("bot-token", "sess-1", 9)).toBe('{"op":6,"d":{"token":"bot-token","session_id":"sess-1","seq":9}}');
        expect(heartbeatFrame(9)).toBe('{"op":1,"d":9}');
        expect(heartbeatFrame(null)).toBe('{"op":1,"d":null}');

        // the state machine never holds the token, so no dump of it can leak one
        const conn = new Conn();
        conn.onPayload(ready("bot-1"));
        expect(JSON.stringify(conn)).not.toContain("bot-token");
    });

    // `fp` is the only shape a token may take in output, and every log line here
    // goes through it — it must never throw, and never show more than four units
    it("fingerprints a token to its last four UTF-16 units", () => {
        expect(fp("MTIzNDU2Nzg5.GhIjKl.abcd1234")).toBe("…1234");
        expect(fp("abcd")).toBe("…abcd");
        expect(fp("ab")).toBe("…ab");
        expect(fp("")).toBe("…");
        expect(fp("tok😀")).toBe("…ok😀"); // an emoji is two units
        expect(fp("😀😀😀")).toBe("…😀😀");
        // the cut lands inside a surrogate pair: JS keeps the lone low surrogate
        // (the Rust had to substitute U+FFFD)
        expect(fp("x😀abc")).toBe("…\uDE00abc");
    });
});

describe("one delivery", () => {
    it("reaches only its matching subscriptions", () => {
        const all = [sub({}), sub({ guildId: "333" }), sub({ channelId: "222" })];

        expect(matching(all, "bot-1", msg(message("ada", ["bot-1"])))).toHaveLength(3);
        // no mention of *this* bot: someone else's ping, or a role/@everyone one
        expect(matching(all, "bot-1", msg(message("ada", ["bot-2"])))).toEqual([]);
        expect(matching(all, "bot-1", msg(message("ada", [])))).toEqual([]);
        // the loop guard: a bot author never dispatches, even mentioning us
        const fromBot = message("ada", ["bot-1"]);
        fromBot.author = { id: "ada", username: "ada", bot: true };
        expect(matching(all, "bot-1", msg(fromBot))).toEqual([]);

        // filters that do not match drop only their own subscription
        expect(matching(all, "bot-1", msg({ ...message("ada", ["bot-1"]), guild_id: "999", channel_id: "888" }))).toHaveLength(1);
        // a DM has no guild at all, so a guild filter cannot match it
        expect(matching(all, "bot-1", msg({ ...message("ada", ["bot-1"]), guild_id: null }))).toHaveLength(2);
    });

    // the payload contract every graph destructures: keys, key order, and never
    // over the spine's cap
    it("builds the payload the sample mirrors", () => {
        expect(eventPayload(msg(message("111", ["bot-1"])))).toBe(
            '{"content":"hey @saturn","authorId":"111","authorUsername":"ada","channelId":"222","guildId":"333","messageId":"444","timestamp":"2026-07-18T12:34:56.000Z"}',
        );
        expect(samplePayload()).toBe(
            `{"content":"hey @saturn, summarize today's thread","authorId":"111111111111111111","authorUsername":"ada","channelId":"222222222222222222","guildId":"333333333333333333","messageId":"444444444444444444","timestamp":"2026-07-18T12:34:56.000Z"}`,
        );

        // a DM's absent guild is "", not null — the sample has no null in it
        expect(eventPayload(msg({ ...message("111", ["bot-1"]), guild_id: null }))).toContain('"guildId":""');

        // an impossible-but-guarded oversized message is cut to MAX_CONTENT
        // rather than rejected by the spine's shape check
        const payload = eventPayload(msg({ ...message("111", ["bot-1"]), content: "x".repeat(MAX_EVENT_PAYLOAD + 1) }));
        expect(payload.length).toBeLessThanOrEqual(MAX_EVENT_PAYLOAD);
        expect(payload).toContain("x".repeat(MAX_CONTENT));
    });
});

// --- the socket layer, against a local peer ---------------------------------

type Peer = { url: string; frames: { opcode: number; payload: Buffer }[]; socket: Promise<Socket>; server: Server };
const servers: Server[] = [];
afterEach(() => {
    for (const s of servers.splice(0)) s.close();
});

/** Server-to-client frames are unmasked; every frame here is short. */
const frame = (opcode: number, payload: Buffer) => Buffer.concat([Buffer.from([0x80 | opcode, payload.length]), payload]);

/** A bare RFC 6455 peer: completes the handshake, sends `hello` as a text frame, and
 *  records every (masked) client frame. */
async function peer(hello: object): Promise<Peer> {
    const frames: Peer["frames"] = [];
    let gotSocket!: (s: Socket) => void;
    const socket = new Promise<Socket>((r) => (gotSocket = r));
    const server = createServer();
    servers.push(server);
    server.on("upgrade", (req, sock: Socket) => {
        const accept = createHash("sha1")
            .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
            .digest("base64");
        sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        sock.write(frame(1, Buffer.from(JSON.stringify(hello))));
        let buf = Buffer.alloc(0);
        sock.on("data", (chunk) => {
            buf = Buffer.concat([buf, chunk]);
            for (;;) {
                if (buf.length < 2) return;
                let len = buf[1] & 0x7f;
                let at = 2;
                if (len === 126) {
                    if (buf.length < 4) return;
                    len = buf.readUInt16BE(2);
                    at = 4;
                }
                if (buf.length < at + 4 + len) return;
                const mask = buf.subarray(at, at + 4);
                const payload = Buffer.from(buf.subarray(at + 4, at + 4 + len).map((b, i) => b ^ mask[i % 4]));
                frames.push({ opcode: buf[0] & 0x0f, payload });
                buf = buf.subarray(at + 4 + len);
            }
        });
        gotSocket(sock);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`, frames, socket, server };
}

const until = async (cond: () => boolean) => {
    for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(cond()).toBe(true);
};
const identified = (p: Peer) => () => p.frames.some((f) => f.opcode === 1 && JSON.parse(f.payload.toString()).op === 2);

describe("drive", () => {
    it("identifies on HELLO and reports the peer's close code", async () => {
        const p = await peer({ op: 10, d: { heartbeat_interval: 60_000 } });
        const conn = new Conn();
        conn.resumeGatewayUrl = p.url; // the test's dial target; production only ever sets wss://
        const live = { subs: [], stop: new AbortController() };
        const done = drive("bot-token", "…oken", conn, live);

        await until(identified(p));
        const identify = p.frames.find((f) => JSON.parse(f.payload.toString()).op === 2)!;
        expect(identify.payload.toString()).toBe(identifyFrame("bot-token", conn.intents));

        const sock = await p.socket;
        const code = Buffer.alloc(2);
        code.writeUInt16BE(4004);
        sock.end(frame(8, code));
        expect(await done).toBe(4004);
        expect(conn.onClose(4004).kind).toBe("fatal");
    });

    it("closes with 1000 when the token leaves the subscriptions", async () => {
        const p = await peer({ op: 10, d: { heartbeat_interval: 60_000 } });
        const conn = new Conn();
        conn.resumeGatewayUrl = p.url;
        const live = { subs: [], stop: new AbortController() };
        const done = drive("bot-token", "…oken", conn, live);

        await until(identified(p));
        live.stop.abort();
        expect(await done).toBeNull();
        await until(() => p.frames.some((f) => f.opcode === 8));
        expect(p.frames.find((f) => f.opcode === 8)!.payload.readUInt16BE(0)).toBe(1000);
    });

    // the built-in client fires `error` and never `close` on a failed handshake
    // — without treating the error as terminal this would hang forever
    it("treats a failed handshake as a 1006", async () => {
        const conn = new Conn();
        conn.resumeGatewayUrl = "ws://127.0.0.1:1";
        expect(await drive("bot-token", "…oken", conn, { subs: [], stop: new AbortController() })).toBe(1006);
    });
});
