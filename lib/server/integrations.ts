// The per-provider integration senders. Port of the desktop app's integrations.rs.
// SECURITY-CRITICAL and translated as-is, not improved: config arrives from the
// graph and is untrusted, so every value that reaches a URL *path* is
// shape-checked first.
//
// Two SSRF guards carry the weight and must survive any edit:
//   - exact-host allowlists (`===`, never `includes`) for the Discord webhook
//     URL, the only sender whose URL is user-supplied;
//   - the id/token charset checks, because a Discord channel id and a Telegram
//     bot token are interpolated straight into the request path. Anything
//     admitting "/", "?", "#" or "%" would let config re-aim the request at
//     another endpoint of the same host.
//
// Every other host here is a fixed literal (discord.com, api.telegram.org), so
// the hosted egress guard (`http.assertPublicUrl`) has nothing to add; the
// http-request node, whose URL is the user's, goes through `http.send`.
//
// A bot token must never appear in an error: the Telegram one rides in the URL
// path and the Discord one in a header, so every fetch failure is rendered
// through `http.netError`, which echoes neither.

import { netError, readCapped, send as sendHttp } from "@/lib/server/http";

const MAX_INTEGRATION_MESSAGE = 4096; // text cap (matches Telegram's message limit)
const MAX_INTEGRATION_IMAGE = 4_194_304; // image data-URL cap (mirrors the runner)
const DISCORD_CONTENT_LIMIT = 2000; // Discord's hard cap on `content`
const DISCORD_UPLOAD_LIMIT = 8_388_608; // 8 MiB — Discord free webhook attachment cap
const TELEGRAM_TEXT_LIMIT = 4096; // Telegram's sendMessage cap
const TELEGRAM_UPLOAD_LIMIT = 10_485_760; // 10 MiB — Telegram photo upload cap
const SEND_TIMEOUT_MS = 15_000;
// The TypeScript read error bodies unbounded and then kept 200 chars; the read
// is capped because nothing downstream can use more than the 200.
const ERROR_BODY_READ = 4096;
const ERROR_BODY_CHARS = 200;
// Discord caps a message at 4000 chars and we ask for at most 100 of them.
const READ_RESPONSE_MAX = 4_194_304;

// --- shape checks (the SSRF guards) ----------------------------------------

// A Discord snowflake. Doubles as the SSRF guard: bot-API URLs are a fixed base
// plus this digits-only id.
const SNOWFLAKE = /^\d{17,20}$/;
// The Telegram bot token rides in the URL *path* (api.telegram.org/bot<token>/
// <method>), so the charset (no "/", "?", "#", "%") is what keeps untrusted
// config from shaping the target.
const TELEGRAM_TOKEN = /^\d{1,20}:[A-Za-z0-9_-]{25,64}$/;
// A numeric id (negative for groups, -100… for supergroups/channels) or a public
// @channelusername. chat_id only ever travels in the JSON body / form field, but
// gets the same strictness.
const TELEGRAM_CHAT_ID = /^(-?\d{1,20}|@[A-Za-z0-9_]{5,32})$/;

export const isTelegramToken = (s: string): boolean => TELEGRAM_TOKEN.test(s);

// --- shared request plumbing -----------------------------------------------

/**
 * Maps a finished response onto the sender's value shape: `ok` on 2xx,
 * otherwise throws `<label> failed (<status>)[: <first 200 chars of body>]`.
 */
async function finish(res: Response, label: string, ok: string): Promise<string> {
    if (res.ok) {
        await res.body?.cancel().catch(() => {});
        return ok;
    }
    const { bytes } = await readCapped(res, ERROR_BODY_READ).catch(() => ({ bytes: Buffer.alloc(0) }));
    const body = bytes.toString("utf8").slice(0, ERROR_BODY_CHARS);
    throw new Error(body ? `${label} failed (${res.status}): ${body}` : `${label} failed (${res.status})`);
}

/**
 * fetch, with every transport failure rendered through `netError` — NOT the
 * raw error: an untrusted Discord bot token with a CRLF in it fails header
 * construction, and fetch's own message quotes the header value. Redirects
 * follow fetch's default, as reqwest's did: every target is a fixed host.
 */
async function request(url: URL, init: RequestInit, label: string): Promise<Response> {
    try {
        return await fetch(url, { ...init, signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
    } catch (e) {
        throw new Error(`${label} failed: ${netError(e)}`);
    }
}

const send = async (url: URL, init: RequestInit, label: string, ok: string): Promise<string> =>
    finish(await request(url, init, label), label, ok);

const json = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
});

// --- data:image payloads ---------------------------------------------------

/**
 * Splits `data:image/png;base64,…` into upload parts. Throws the sender's
 * error verbatim on the paths it rejects.
 */
function parseDataImage(message: string, limit: number): { bytes: Buffer; mime: string; ext: string } {
    const MARKER = ";base64,";
    const idx = message.indexOf(MARKER);
    if (idx === -1) throw new Error("unsupported image encoding (expected base64)");
    const mime = message.slice(5, idx); // past "data:", up to the marker
    const bytes = Buffer.from(message.slice(idx + MARKER.length), "base64"); // never throws
    if (bytes.length === 0) throw new Error("image data is empty");
    if (bytes.length > limit) throw new Error(`image too large (max ${limit} bytes)`);
    // "image/svg+xml" -> "svg". Both fields reach multipart headers, so both are
    // constrained to a charset that cannot break out of them.
    const subtype = mime.split("/")[1] ?? "png";
    const ext = subtype.split("+")[0].replace(/[^A-Za-z0-9]/g, "").slice(0, 8).toLowerCase();
    return { bytes, mime: safeMime(mime), ext: ext || "png" };
}

/**
 * A `type/subtype` of HTTP token chars, or the octet-stream fallback a Blob
 * with an unparseable type would have produced.
 */
function safeMime(mime: string): string {
    const token = /^[A-Za-z0-9!#$&^_.+-]{1,64}$/;
    const i = mime.indexOf("/");
    return i !== -1 && token.test(mime.slice(0, i)) && token.test(mime.slice(i + 1))
        ? mime.toLowerCase()
        : "application/octet-stream";
}

/** One multipart/form-data body: plain text fields then a single file part. */
function multipart(fields: [string, string][], fileField: string, img: ReturnType<typeof parseDataImage>): FormData {
    const form = new FormData();
    for (const [name, value] of fields) form.append(name, value);
    form.append(fileField, new Blob([new Uint8Array(img.bytes)], { type: img.mime }), `image.${img.ext}`);
    return form; // no content-type header — fetch writes the boundary
}

/** `text.slice(0, limit - 1) + "…"` past `limit` chars. */
const clamp = (text: string, limit: number): string =>
    text.length > limit ? `${text.slice(0, limit - 1)}…` : text;

// --- discord ---------------------------------------------------------------

/**
 * Shared Discord message POST — webhook execute URLs and the bot
 * channel-messages API accept the identical content / files[0] shape.
 */
async function postDiscordMessage(url: URL, auth: string | null, message: string, label: string): Promise<string> {
    if (!message.trim()) throw new Error("message is empty");
    const headers: Record<string, string> = auth !== null ? { authorization: `Bot ${auth}` } : {};
    // an image data URL uploads as a file attachment (multipart), not as text
    if (message.startsWith("data:image/")) {
        const img = parseDataImage(message, DISCORD_UPLOAD_LIMIT);
        return send(url, { method: "POST", headers, body: multipart([], "files[0]", img) }, label, "sent");
    }
    return send(url, json({ content: clamp(message, DISCORD_CONTENT_LIMIT) }, headers), label, "sent");
}

function sendDiscordWebhook(config: Record<string, string>, message: string): Promise<string> {
    // SSRF guard: the URL is untrusted, so only exact Discord webhook hosts and
    // the fixed webhook path may be fetched — host EQUALITY, never a substring
    // test, which "discord.com.evil.tld" would pass.
    let url: URL;
    try {
        url = new URL(cfg(config, "webhookUrl"));
    } catch {
        throw new Error("invalid webhook url");
    }
    const host = url.hostname;
    if (
        url.protocol !== "https:" ||
        !(host === "discord.com" || host === "discordapp.com") ||
        !url.pathname.startsWith("/api/webhooks/")
    ) {
        throw new Error("webhook url must look like https://discord.com/api/webhooks/…");
    }
    return postDiscordMessage(url, null, message, "discord webhook");
}

/** Shared bot-API config parse. The snowflake check doubles as the SSRF guard. */
function botChannel(config: Record<string, string>): [token: string, channel: string] {
    const token = cfg(config, "botToken");
    const channel = cfg(config, "channelId");
    if (!token) throw new Error("bot token is empty");
    if (!SNOWFLAKE.test(channel)) throw new Error("channel id must be a numeric id");
    return [token, channel];
}

async function sendDiscordMessage(config: Record<string, string>, message: string): Promise<string> {
    const [token, channel] = botChannel(config);
    return postDiscordMessage(discordChannelUrl(channel, "messages"), token, message, "discord send");
}

// safe: the base is a literal and `channel` passed the snowflake check
const discordChannelUrl = (channel: string, path: string): URL =>
    new URL(`https://discord.com/api/v10/channels/${channel}/${path}`);

/**
 * GET the channel's recent history. Returns a compact chronological JSON array
 * for the node's "messages" value output — Discord's raw newest-first objects
 * are huge and extract/agent-hostile.
 */
async function readDiscordMessages(config: Record<string, string>): Promise<string> {
    const [token, channel] = botChannel(config);
    // Number(" ") is 0 and Number("x") is NaN — both fall through to the default
    const n = Math.trunc(Number(cfg(config, "count")));
    const count = Number.isFinite(n) && n > 0 ? Math.min(n, 100) : 20;
    const url = discordChannelUrl(channel, "messages");
    url.searchParams.set("limit", String(count));

    const res = await request(url, { headers: { authorization: `Bot ${token}` } }, "discord read");
    if (!res.ok) return finish(res, "discord read", ""); // always throws here
    const raw = await readCapped(res, READ_RESPONSE_MAX)
        .then(({ bytes }) => JSON.parse(bytes.toString("utf8")) as unknown)
        .catch(() => null);
    return shapeDiscordMessages(raw);
}

function shapeDiscordMessages(raw: unknown): string {
    if (!Array.isArray(raw)) throw new Error("discord read failed: unexpected response");
    // a null/garbage entry defaults through every field, as `(m ?? {})` did
    const at = (v: unknown, k: string): unknown =>
        typeof v === "object" && v !== null ? (v as Record<string, unknown>)[k] : undefined;
    const str = (v: unknown, k: string): string => {
        const s = at(v, k);
        return typeof s === "string" ? s : "";
    };
    // Discord returns newest-first; the node wants chronological. Key order is
    // part of the value the node publishes.
    const out = [...raw].reverse().map((m) => {
        const attachments = at(m, "attachments");
        return {
            id: str(m, "id"),
            author: str(at(m, "author"), "username"),
            bot: at(at(m, "author"), "bot") === true,
            content: str(m, "content"),
            timestamp: str(m, "timestamp"),
            attachments: Array.isArray(attachments) ? attachments.map((a) => str(a, "url")).filter(Boolean) : [],
        };
    });
    return JSON.stringify(out);
}

async function sendDiscordTyping(config: Record<string, string>): Promise<string> {
    const [token, channel] = botChannel(config);
    // Discord has no cancel-typing call — the indicator expires ~10s after the
    // last trigger (or when the bot sends a message), so "off" is a no-op
    if ((config.status ?? "on").trim() === "off") return "typing off (indicator expires on its own)";
    const init = { method: "POST", headers: { authorization: `Bot ${token}` } };
    return send(discordChannelUrl(channel, "typing"), init, "discord typing", "typing");
}

// --- telegram --------------------------------------------------------------

function telegramConfig(config: Record<string, string>): [token: string, chat: string] {
    const token = cfg(config, "botToken");
    const chat = cfg(config, "chatId");
    if (!isTelegramToken(token)) throw new Error("bot token must look like 123456:ABC…");
    if (!TELEGRAM_CHAT_ID.test(chat)) throw new Error("chat id must be a numeric id or @channelusername");
    return [token, chat];
}

// safe: the base is a literal, `token` passed isTelegramToken (no "/", "?", "#"
// or "%") and `method` is a caller literal
export const telegramUrl = (token: string, method: string): URL =>
    new URL(`https://api.telegram.org/bot${token}/${method}`);

async function sendTelegramMessage(config: Record<string, string>, message: string): Promise<string> {
    const [token, chat] = telegramConfig(config);
    if (!message.trim()) throw new Error("message is empty");
    if (message.startsWith("data:image/")) {
        const img = parseDataImage(message, TELEGRAM_UPLOAD_LIMIT);
        const init = { method: "POST", body: multipart([["chat_id", chat]], "photo", img) };
        return send(telegramUrl(token, "sendPhoto"), init, "telegram send", "sent");
    }
    const text = clamp(message, TELEGRAM_TEXT_LIMIT);
    return send(telegramUrl(token, "sendMessage"), json({ chat_id: chat, text }), "telegram send", "sent");
}

async function sendTelegramTyping(config: Record<string, string>): Promise<string> {
    const [token, chat] = telegramConfig(config);
    // Telegram has no cancel call — the indicator expires ~5s after
    // sendChatAction (or when the bot sends a message), so "off" is a no-op
    if ((config.status ?? "on").trim() === "off") return "typing off (indicator expires on its own)";
    const init = json({ chat_id: chat, action: "typing" });
    return send(telegramUrl(token, "sendChatAction"), init, "telegram typing", "typing");
}

// --- secret-variable sentinels ---------------------------------------------

// "{{var:" + a 36-char uuid (either hex case) + "}}". Shared and global:
// matchAll and replace both ignore its lastIndex — never .test/.exec it.
const SENTINEL = /\{\{var:([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\}\}/g;

/** Resolves a lowercased variable uuid to its plaintext; null leaves it literal. */
export type VariableLookup = (id: string) => Promise<string | null> | string | null;

/**
 * Secret-variable sentinel substitution: variable nodes evaluate to
 * `{{var:<uuid>}}` in the graph, and the plaintext exists only past this point.
 * Unresolved sentinels (deleted variable, unknown uuid) stay literal — the
 * per-provider validators then reject them with their normal error, no oracle.
 * Runs before the senders so their SSRF checks see the substituted value.
 */
export async function substituteVariables(
    config: Record<string, string>,
    message: string,
    lookup: VariableLookup,
): Promise<[config: Record<string, string>, message: string]> {
    const ids = new Set<string>();
    for (const text of [...Object.values(config), message]) {
        for (const m of text.matchAll(SENTINEL)) ids.add(m[1].toLowerCase());
    }
    if (ids.size === 0) return [{ ...config }, message];
    // one lookup per distinct id, not per occurrence
    const values = new Map<string, string>();
    for (const id of ids) {
        const v = await lookup(id);
        if (v !== null) values.set(id, v);
    }
    const sub = (text: string) => text.replace(SENTINEL, (whole, id: string) => values.get(id.toLowerCase()) ?? whole);
    return [Object.fromEntries(Object.entries(config).map(([k, v]) => [k, sub(v)])), sub(message)];
}

// --- entry point -----------------------------------------------------------

const cfg = (config: Record<string, string>, key: string): string => (config[key] ?? "").trim();

type Sender = (config: Record<string, string>, message: string, signal: AbortSignal | null) => Promise<string>;
const SENDERS: Record<string, Sender> = {
    "discord-webhook": sendDiscordWebhook,
    "discord-send-message": sendDiscordMessage,
    "discord-read-messages": readDiscordMessages,
    "discord-typing": sendDiscordTyping,
    "telegram-send-message": sendTelegramMessage,
    "telegram-typing": sendTelegramTyping,
    // the one sender aimed at an arbitrary, possibly slow URL — the run's stop
    // button reaches its fetch; the platform senders stay on their 15s timeout
    "http-request": (config, _message, signal) => sendHttp(config, signal),
};

/**
 * Executes one integration send. Returns the sender's text result (the value a
 * read-style node publishes on its output port); throws a user-facing message.
 * `config` values must all be strings.
 */
export async function execute(
    providerId: string,
    config: Record<string, string>,
    message: string,
    lookup: VariableLookup,
    signal: AbortSignal | null = null,
): Promise<string> {
    // own-property only: "constructor" or "__proto__" must not resolve to a sender
    if (!Object.hasOwn(SENDERS, providerId)) throw new Error("unknown integration");
    // caps run pre-substitution (a sentinel is ~44 chars); a substituted secret
    // can grow the message past the cap, but every sender truncates at its own
    // platform limit anyway
    const isImage = message.startsWith("data:image/");
    if (message.length > (isImage ? MAX_INTEGRATION_IMAGE : MAX_INTEGRATION_MESSAGE)) {
        throw new Error(
            isImage
                ? `image too large (max ${MAX_INTEGRATION_IMAGE} chars)`
                : `message too long (max ${MAX_INTEGRATION_MESSAGE} chars)`,
        );
    }
    const [resolved, msg] = await substituteVariables(config, message, lookup);
    return SENDERS[providerId](resolved, msg, signal);
}
