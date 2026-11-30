import { afterEach, describe, expect, it, vi } from "vitest";
import { type EventSubscription, fp, MAX_EVENT_PAYLOAD } from "@/lib/server/events";
import { isTelegramToken, telegramUrl } from "@/lib/server/integrations";
import {
    type Action,
    classify,
    eventPayload,
    type Handle,
    INITIAL_BACKOFF_MS,
    MAX_BACKOFF_MS,
    matchesChat,
    type Poll,
    Poller,
    reconcile,
    samplePayload,
    SKIP_OLDER_THAN_S,
} from "@/lib/server/telegram";

const TOKEN = "123456:ABCDEFGHIJKLMNOPQRSTUVWXY";

function sub(chatId: string, userId = "u1", botToken = TOKEN): EventSubscription {
    return {
        userId,
        workflowId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        nodeId: "n1",
        provider: "telegram",
        event: "telegram-message",
        botToken,
        config: chatId ? { chatId } : {},
    };
}

const poller = (subs: EventSubscription[]) => new Poller(TOKEN, subs);
const nowS = () => Math.floor(Date.now() / 1000);

/** Collects deliveries instead of running workflows. */
function drive(p: Poller, now: number, outcome: Poll): [Action, string[]] {
    const seen: string[] = [];
    const action = p.apply(now, outcome, (_sub, m) => seen.push(m.text ?? ""));
    return [action, seen];
}

const okBody = (updates: string) => `{"ok":true,"result":[${updates}]}`;
const message = (id: number, date: number, text: string) =>
    `{"update_id":${id},"message":{"message_id":${id},"date":${date},"chat":{"id":7,"type":"private"},"text":"${text}"}}`;

function updatesOf(p: Poll) {
    if (p.kind !== "updates") throw new Error(`expected updates, got ${p.kind}`);
    return p.updates;
}

afterEach(() => vi.restoreAllMocks());

describe("telegram", () => {
    // The getUpdates shapes this will actually be handed. Anything that is not a
    // plain text message must still parse to *something* — silently failing the
    // batch would wedge the cursor.
    it("parses real getUpdates shapes", () => {
        const body = okBody(
            [
                // a full supergroup message
                `{"update_id":10,"message":{"message_id":1,"date":1700000000,"chat":{"id":-1001234567890,"type":"supergroup","username":"saturnchat"},"from":{"id":42,"username":"ada","first_name":"Ada"},"text":"hi"}}`,
                // a photo with a caption and no `text`
                `{"update_id":11,"message":{"message_id":2,"date":1700000000,"chat":{"id":7,"type":"private"},"caption":"look"}}`,
                // a sticker: neither text nor caption, and no `from`
                `{"update_id":12,"message":{"message_id":3,"date":1700000000,"chat":{"id":7,"type":"private"},"sticker":{"file_id":"x"}}}`,
                // edited_message — no `message` key at all
                `{"update_id":13,"edited_message":{"message_id":1,"date":1700000000,"chat":{"id":7},"text":"fixed"}}`,
                // channel_post — another kind with no `message`
                `{"update_id":14,"channel_post":{"message_id":4,"date":1700000000,"chat":{"id":8,"type":"channel"},"text":"news"}}`,
                // a `message` with a mistyped field (chat.id as a string): it
                // degrades to "no message" and still acks, rather than failing
                // the batch into a redelivery loop
                `{"update_id":15,"message":{"message_id":5,"date":1700000000,"chat":{"id":"seven"},"text":"weird"}}`,
            ].join(","),
        );
        const updates = updatesOf(classify(200, body));
        expect(updates.map((u) => u.update_id), "every entry must ack").toEqual([10, 11, 12, 13, 14, 15]);
        expect(updates.filter((u) => u.message).map((u) => u.update_id)).toEqual([10, 11, 12]);

        const first = updates[0].message!;
        expect(first.chat.id).toBe(-1_001_234_567_890);
        expect(first.chat.username).toBe("saturnchat");
        expect(first.from?.first_name).toBe("Ada");
        // the payload's shape AND key order are what every graph destructures
        expect(eventPayload(first)).toBe(
            `{"text":"hi","chatId":"-1001234567890","chatType":"supergroup","userId":"42","username":"ada","firstName":"Ada","messageId":"1","date":"2023-11-14T22:13:20.000Z"}`,
        );
        // …and the designer's sample is that same builder over a canned message
        expect(samplePayload()).toBe(
            `{"text":"hey saturn, what's the weather tomorrow?","chatId":"123456789","chatType":"private","userId":"123456789","username":"ada","firstName":"Ada","messageId":"42","date":"2026-07-18T12:34:56.000Z"}`,
        );
        // caption stands in for text; a missing `from` is "" everywhere
        expect(eventPayload(updates[1].message!)).toContain(`"text":"look"`);
        const sticker = eventPayload(updates[2].message!);
        expect(sticker.startsWith(`{"text":"","chatId":"7"`)).toBe(true);
        expect(sticker).toContain(`"userId":"","username":"","firstName":""`);

        // an oversized text is clamped, so ingest's payload cap is never tripped
        const long = eventPayload({
            message_id: 1,
            date: 1_700_000_000,
            chat: { id: 7 },
            text: "x".repeat(MAX_EVENT_PAYLOAD * 2),
        });
        expect(long.length).toBeLessThanOrEqual(MAX_EVENT_PAYLOAD);
    });

    // The offset is the ack. It must move past every update in a delivered
    // batch, and must NOT move when the batch never arrived — otherwise a failed
    // poll drops messages Telegram would have redelivered.
    it("the offset cursor acks exactly what arrived", () => {
        const p = poller([sub("")]);
        expect(p.offset).toBeNull(); // the first poll asks for whatever is pending

        const now = nowS();
        const [action, seen] = drive(p, now, classify(200, okBody(`${message(10, now, "one")},${message(11, now, "two")}`)));
        expect(action).toBe("poll"); // straight back into the long poll
        expect(seen).toEqual(["one", "two"]);
        expect(p.offset).toBe(12);

        // a failed response leaves the cursor put — the batch redelivers
        for (const outcome of [
            classify(500, "gateway down"),
            classify(429, `{"ok":false,"parameters":{"retry_after":3}}`),
            classify(409, ""),
            classify(200, `{"ok":false,"description":"nope"}`),
        ]) {
            const before = p.offset;
            drive(p, now, outcome);
            expect(p.offset).toBe(before);
        }

        // an update this poller ignores still acks: a stale backlog entry and a
        // non-message update must never come back
        const body = okBody(
            [
                message(12, now - SKIP_OLDER_THAN_S - 1, "stale"),
                `{"update_id":13,"edited_message":{"message_id":1,"date":0,"chat":{"id":7}}}`,
                message(14, now, "fresh"),
            ].join(","),
        );
        const [, fresh] = drive(p, now, classify(200, body));
        expect(fresh, "the 5-minute backlog guard must drop the stale one").toEqual(["fresh"]);
        expect(p.offset).toBe(15);

        // a failing ingest cannot stall the cursor either: dispatch is
        // fire-and-forget, so the ack has already happened by the time a run
        // fails. A lost run, deliberately, over a redelivery loop.
        const p2 = poller([sub("")]);
        p2.apply(now, classify(200, okBody(message(15, now, "boom"))), () => {
            /* the ingest this stands for rejects */
        });
        expect(p2.offset).toBe(16);
    });

    // The backoff ladder and the error taxonomy, including the 409 a second
    // consumer of the same token produces.
    it("the backoff ladder and the 409", () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        const p = poller([]);
        const step = (status: number, body: string) => drive(p, 0, classify(status, body))[0];
        // 1s → 2s → 4s, doubling only on the failures that consume the ladder
        expect(step(500, "boom")).toBe(INITIAL_BACKOFF_MS);
        expect(step(500, "boom")).toBe(2_000);
        expect(step(502, "")).toBe(4_000);
        // a 429 with retry_after obeys the server and does not consume the ladder
        expect(step(429, `{"parameters":{"retry_after":3}}`)).toBe(3_000);
        expect(step(429, `{"parameters":{"retry_after":86400}}`)).toBe(MAX_BACKOFF_MS);
        // one without falls back to the ladder, which is still where it was
        expect(step(429, "{}")).toBe(8_000);
        // 409 is external and healable — slow retry, never a webhook delete
        expect(step(409, "")).toBe(MAX_BACKOFF_MS);
        // a delivered batch resets the ladder
        step(200, okBody(""));
        expect(step(500, "")).toBe(INITIAL_BACKOFF_MS);
        // and it tops out rather than growing without bound
        for (let i = 0; i < 10; i++) step(500, "");
        expect(step(500, "")).toBe(MAX_BACKOFF_MS);

        // a bad token kills this token's loop for good
        expect(step(401, "")).toBe("die");
        expect(step(404, "")).toBe("die");
    });

    // The chat filter is the only routing this transport does.
    it("the chat filter matches ids and handles", () => {
        const m = { message_id: 1, date: 0, chat: { id: -100, username: "saturnchat" }, text: "hi" };
        expect(matchesChat({}, m)).toBe(true); // no filter → every chat
        expect(matchesChat(sub("-100").config, m)).toBe(true);
        expect(matchesChat(sub("@saturnchat").config, m)).toBe(true);
        expect(matchesChat(sub("100").config, m)).toBe(false);
        expect(matchesChat(sub("@other").config, m)).toBe(false);
        // a chat with no username must not match a bare "@"
        expect(matchesChat(sub("@").config, { ...m, chat: { id: 7 } })).toBe(false);

        // one message fans out to every subscription that matches it — each as
        // its own owner, even when two users' workflows share the bot
        const now = nowS();
        const p = poller([sub(""), sub("7", "u2"), sub("@nope", "u3")]);
        const owners: string[] = [];
        p.apply(now, classify(200, okBody(message(1, now, "yo"))), (s, msg) => owners.push(`${s.userId}:${msg.text}`));
        expect(owners).toEqual(["u1:yo", "u2:yo"]);
    });

    // A bot token must never reach a log line whole. `fp` is the only rendering
    // allowed, and it has to survive the degenerate values a misconfigured
    // variable can produce.
    it("fingerprints never expose a token", () => {
        expect(fp(TOKEN)).toBe("…VWXY");
        expect(fp("abc")).toBe("…abc");
        expect(fp("")).toBe("…");
        expect(fp("héllo")).toBe("…éllo");
        // a surrogate pair is 2 UTF-16 units, so the tail is 2 emoji
        expect(fp("tok🙂🙂")).toBe("…🙂🙂");
        expect(fp(TOKEN)).not.toContain("123456");

        // the shape guard between config and the URL path — the token is
        // interpolated into it, so this is the SSRF check, not a format nicety
        expect(isTelegramToken(TOKEN)).toBe(true);
        for (const bad of ["", "nope", "123456:short", "123456:AAAAAAAAAAAAAAAAAAAAAAAAA/x"]) {
            expect(isTelegramToken(bad), `${bad} must never be polled`).toBe(false);
        }
        expect(telegramUrl(TOKEN, "getUpdates").href).toBe(
            "https://api.telegram.org/bot123456:ABCDEFGHIJKLMNOPQRSTUVWXY/getUpdates",
        );
    });

    // getUpdates is single-consumer: one loop per token VALUE, however many
    // users' subscriptions share it, swapped in place on an edit and stopped
    // when the token leaves the set.
    it("reconcile keeps one poller per token", () => {
        vi.spyOn(console, "log").mockImplementation(() => {});
        vi.spyOn(console, "error").mockImplementation(() => {});
        // a long poll that only ends when its loop is stopped
        const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(
            (_url, init) => new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("aborted")))),
        );
        const pollers = new Map<string, Handle>();

        reconcile(pollers, [sub("", "u1"), sub("", "u2")]);
        expect(pollers.size).toBe(1);
        expect(fetch).toHaveBeenCalledTimes(1);
        const handle = pollers.get(TOKEN)!;
        expect(handle.poller.subs.map((s) => s.userId)).toEqual(["u1", "u2"]);

        // an edit swaps the set without restarting the loop
        reconcile(pollers, [sub("7", "u1")]);
        expect(pollers.get(TOKEN)).toBe(handle);
        expect(handle.poller.subs).toHaveLength(1);
        expect(fetch).toHaveBeenCalledTimes(1);

        // a malformed token is never polled, and never respawned while unchanged
        reconcile(pollers, [sub("", "u1"), sub("", "u1", "bad/token")]);
        reconcile(pollers, [sub("", "u1"), sub("", "u1", "bad/token")]);
        expect(pollers.size).toBe(2);
        expect(fetch).toHaveBeenCalledTimes(1);

        // the token leaving the set stops its loop
        reconcile(pollers, []);
        expect(pollers.size).toBe(0);
        expect(handle.abort.signal.aborted).toBe(true);
    });

    // The loop itself: the next long poll carries the advanced offset.
    it("the next poll sends the acked offset", async () => {
        vi.spyOn(console, "log").mockImplementation(() => {});
        const bodies: unknown[] = [];
        const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
            bodies.push(JSON.parse(String(init!.body)));
            if (bodies.length === 1) return new Response(okBody(message(41, 0, "stale")));
            return new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
        });
        const pollers = new Map<string, Handle>();
        reconcile(pollers, [sub("")]);
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
        expect(bodies).toEqual([
            { timeout: 25, allowed_updates: ["message"] },
            { timeout: 25, allowed_updates: ["message"], offset: 42 },
        ]);
        reconcile(pollers, []);
    });
});
