// PARTIAL: gateway.rs is ported in full later in this wave; keep what is here.
//
// Only the `discord-mentioned` payload builder and its designer sample live
// here so far — `events.samplePayload` dispatches to them.

import { MAX_EVENT_PAYLOAD } from "@/lib/server/events";

/** What an oversized message's `content` is cut to before re-encoding. Cannot
 *  trigger at Discord's own message caps — it exists so a payload can never fail
 *  the spine's shape check. */
const MAX_CONTENT = 8_000;

// --- wire types -------------------------------------------------------------

type DiscordUser = { id: string; username: string; bot: boolean };

type MessageData = {
    id: string;
    content: string;
    channel_id: string;
    guild_id: string | null;
    timestamp: string;
    author: DiscordUser;
    mentions: DiscordUser[];
};

/**
 * The payload the event node's `payload` port receives. This function IS the
 * definition of the `discord-mentioned` payload shape — `samplePayload` runs it
 * over a canned mention to seed designer test runs, so a key renamed here moves
 * the sample with it and no graph can be built against a stale shape.
 */
function eventPayload(d: MessageData): string {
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
