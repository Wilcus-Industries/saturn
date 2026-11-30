// PARTIAL: telegram.rs is ported in full later in this wave; keep what is here.
//
// Only the `telegram-message` payload builder and its designer sample live
// here so far — `events.samplePayload` dispatches to them.

import { MAX_EVENT_PAYLOAD } from "@/lib/server/events";

/** `event.text` is re-cut to this when the assembled payload would exceed
 *  `MAX_EVENT_PAYLOAD`. Unreachable with Telegram's 4096-char message cap, but
 *  the ingest shape check must never be tripped by our own payload. */
const PAYLOAD_TEXT_CLAMP = 8_000;

// --- wire types -------------------------------------------------------------

type Chat = { id: number; type?: string | null; username?: string | null };
type User = { id: number; username?: string | null; first_name?: string | null };
type Message = {
    message_id: number;
    /** unix seconds */
    date: number;
    chat: Chat;
    from?: User | null;
    text?: string | null;
    caption?: string | null;
};

/**
 * The payload handed to `ingestEvent`. Key order is the serialization order,
 * and this function IS the definition of the `telegram-message` payload shape —
 * `samplePayload` runs it over a canned message to seed designer test runs, so
 * the sample cannot drift from what a real message delivers.
 */
function eventPayload(m: Message): string {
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
