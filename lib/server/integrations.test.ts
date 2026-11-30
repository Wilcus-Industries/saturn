import { afterEach, describe, expect, it, vi } from "vitest";
import { execute, isTelegramToken, substituteVariables, telegramUrl } from "@/lib/server/integrations";

// The senders are pinned to discord.com / api.telegram.org and must never reach
// them, so the wire half stubs fetch and inspects what would have been sent.
// Every case below that has no stub fails validation before any fetch.
const NO_VARS = () => null;
const TOKEN = "123456:ABCDEFGHIJKLMNOPQRSTUVWXY";
const CHANNEL = "12345678901234567";
const HOOK = "https://discord.com/api/webhooks/123/abc";

function stubFetch(...responses: (Response | Error)[]) {
    let i = 0;
    return vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        const r = responses[i++];
        if (r instanceof Error) throw r;
        return r;
    });
}
const call = (spy: ReturnType<typeof stubFetch>, n = 0) => {
    const [url, init] = spy.mock.calls[n] as [URL, RequestInit];
    return { url: String(url), init, headers: init.headers as Record<string, string> };
};
const err = (p: Promise<unknown>) => p.then(() => "resolved", (e: Error) => e.message);

afterEach(() => {
    vi.restoreAllMocks();
});

describe("integrations", () => {
    /** The whole security value of the Discord webhook sender. Host EQUALITY:
     *  an `includes("discord.com")` translation passes every case in the second
     *  list, which is a real SSRF. */
    it("webhook url allowlist is exact host and path", async () => {
        const spy = stubFetch();
        for (const ok of [HOOK, "https://discordapp.com/api/webhooks/123/abc?wait=true"]) {
            expect(await err(execute("discord-webhook", { webhookUrl: ok }, "", NO_VARS)), ok).toBe(
                "message is empty",
            );
        }
        for (const bad of [
            "https://discord.com.evil.tld/api/webhooks/1/a", // substring bypass
            "https://evil.tld/discord.com/api/webhooks/1/a",
            "https://notdiscord.com/api/webhooks/1/a",
            "https://evil.tld/api/webhooks/1/a",
            "http://discord.com/api/webhooks/1/a", // http downgrade
            "https://discord.com/api/v10/channels", // wrong path
            "https://discord.com/api/webhooks", // missing trailing slash
            "https://discord.com/@api/webhooks/1",
            "https://discord.com/api/webhooks/../../x", // normalized to /x by the parser
        ]) {
            expect(await err(execute("discord-webhook", { webhookUrl: bad }, "hi", NO_VARS)), bad).toMatch(
                /^webhook url must look like/,
            );
        }
        expect(await err(execute("discord-webhook", { webhookUrl: "not a url" }, "hi", NO_VARS))).toBe(
            "invalid webhook url",
        );
        expect(spy).not.toHaveBeenCalled();
    });

    /** Both id/token checks are SSRF guards, not format validation: each value
     *  is interpolated into a URL path. */
    it("id and token shapes reject path injection", async () => {
        const spy = stubFetch();
        const discordOff = (channelId: string) =>
            err(execute("discord-typing", { botToken: "t", channelId, status: "off" }, "", NO_VARS));
        expect(await discordOff("12345678901234567")).toBe("resolved"); // 17
        expect(await discordOff("12345678901234567890")).toBe("resolved"); // 20
        for (const bad of [
            "1234567890123456", // 16
            "123456789012345678901", // 21
            "123/456/../../guilds",
            "1234567890123456789?x",
            "1234567890123456789#",
            "1234567890123456789%2f",
            "abcdefghijklmnopq",
            "1234567890123456 ",
            "",
        ]) {
            expect(await discordOff(bad), JSON.stringify(bad)).toBe("channel id must be a numeric id");
        }

        expect(isTelegramToken(TOKEN)).toBe(true); // 25 after the colon
        expect(isTelegramToken("1:aA0_-aA0_-aA0_-aA0_-aA0_-")).toBe(true); // "-" is in the class
        for (const bad of [
            "123456:short",
            "123456:ABCDEFGHIJKLMNOPQRSTUVWX", // 24
            "123456:AAAA/../bot999999:BBBBBBBBBBBBBBBBBBBBBBBBB", // path escape
            "123456:AAAAAAAAAAAAAAAAAAAAAAAA?",
            "123456:AAAAAAAAAAAAAAAAAAAAAAAA%2f",
            "123456:AAAAAAAAAAAAAAAAAAAAAAAA#",
            "123456:AAAAAAAAAAAAAAAAAAAAAAAA.",
            "123456:ABCDEFGHIJKLMNOPQRSTUVWXY\n",
            "abc:ABCDEFGHIJKLMNOPQRSTUVWXY",
            "123456789012345678901:ABCDEFGHIJKLMNOPQRSTUVWXY", // 21 digits
            "ABCDEFGHIJKLMNOPQRSTUVWXY",
            "",
        ]) {
            expect(isTelegramToken(bad), JSON.stringify(bad)).toBe(false);
        }

        const telegramOff = (chatId: string) =>
            err(execute("telegram-typing", { botToken: TOKEN, chatId, status: "off" }, "", NO_VARS));
        for (const ok of ["1", "-1001234567890", "@channelname", "@a_bcde", "99999999999999999999"]) {
            expect(await telegramOff(ok), ok).toBe("resolved");
        }
        for (const bad of ["", "-", "@abcd", "@abcdefghijklmnopqrstuvwxyz1234567", "@bad-name", "12 34", "1/2", "abc"]) {
            expect(await telegramOff(bad), bad).toBe("chat id must be a numeric id or @channelusername");
        }

        // and the guards are wired into the senders, before any fetch
        expect(await err(execute("discord-send-message", { botToken: "t", channelId: "1/2" }, "hi", NO_VARS))).toBe(
            "channel id must be a numeric id",
        );
        expect(await err(execute("discord-send-message", { channelId: CHANNEL }, "hi", NO_VARS))).toBe(
            "bot token is empty",
        );
        expect(await err(execute("telegram-send-message", { botToken: "x", chatId: "1" }, "hi", NO_VARS))).toBe(
            "bot token must look like 123456:ABC…",
        );
        expect(spy).not.toHaveBeenCalled();
    });

    /** The fixed bases stay fixed once the shape checks have passed. */
    it("urls are built on fixed bases", async () => {
        const t = telegramUrl(TOKEN, "sendMessage");
        expect(t.href).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
        expect(t.hostname).toBe("api.telegram.org");

        const spy = stubFetch(new Response(null, { status: 204 }), new Response(null, { status: 200 }));
        expect(await execute("discord-typing", { botToken: "tok", channelId: CHANNEL }, "", NO_VARS)).toBe("typing");
        expect(call(spy).url).toBe(`https://discord.com/api/v10/channels/${CHANNEL}/typing`);
        expect(call(spy).headers.authorization).toBe("Bot tok");
        expect(await execute("telegram-typing", { botToken: TOKEN, chatId: "-100" }, "", NO_VARS)).toBe("typing");
        expect(call(spy, 1).url).toBe(`https://api.telegram.org/bot${TOKEN}/sendChatAction`);
        expect(JSON.parse(call(spy, 1).init.body as string)).toEqual({ chat_id: "-100", action: "typing" });
    });

    it("typing off is a local no-op", async () => {
        const spy = stubFetch();
        expect(
            await execute("discord-typing", { botToken: "t", channelId: CHANNEL, status: " off " }, "", NO_VARS),
        ).toBe("typing off (indicator expires on its own)");
        expect(
            await execute("telegram-typing", { botToken: TOKEN, chatId: "-1001234567890", status: "off" }, "", NO_VARS),
        ).toBe("typing off (indicator expires on its own)");
        expect(spy).not.toHaveBeenCalled();
    });

    it("message caps and truncation", async () => {
        expect(await err(execute("telegram-typing", {}, "x".repeat(4097), NO_VARS))).toBe(
            "message too long (max 4096 chars)",
        );
        const img = `data:image/png;base64,${"A".repeat(4_194_304)}`;
        expect(await err(execute("discord-webhook", {}, img, NO_VARS))).toBe("image too large (max 4194304 chars)");
        expect(await err(execute("nope", {}, "hi", NO_VARS))).toBe("unknown integration");
        // a prototype key is not a sender
        expect(await err(execute("constructor", {}, "hi", NO_VARS))).toBe("unknown integration");
        expect(await err(execute("__proto__", {}, "hi", NO_VARS))).toBe("unknown integration");

        // per-platform truncation: slice(0, limit-1) + "…"
        const spy = stubFetch(...Array.from({ length: 3 }, () => new Response(null, { status: 204 })));
        const content = async (message: string, n: number) => {
            await execute("discord-webhook", { webhookUrl: HOOK }, message, NO_VARS);
            return JSON.parse(call(spy, n).init.body as string).content as string;
        };
        expect(await content("hello", 0)).toBe("hello");
        expect(await content("x".repeat(2000), 1)).toBe("x".repeat(2000));
        const over = await content("x".repeat(2001), 2);
        expect(over).toHaveLength(2000);
        expect(over.endsWith("…")).toBe(true);
    });

    it("data image parsing", async () => {
        const hook = (message: string) => execute("discord-webhook", { webhookUrl: HOOK }, message, NO_VARS);
        expect(await err(hook("data:image/png,notbase64"))).toBe("unsupported image encoding (expected base64)");
        expect(await err(hook("data:image/png;base64,"))).toBe("image data is empty");

        const spy = stubFetch(new Response(null, { status: 204 }), new Response(null, { status: 200 }));
        expect(await hook("data:image/svg+xml;base64,aGk=")).toBe("sent");
        const svg = await new Response(call(spy).init.body as FormData).text();
        expect(svg).toContain('name="files[0]"; filename="image.svg"\r\nContent-Type: image/svg+xml\r\n\r\nhi\r\n');

        // mime and filename are echoed into multipart headers — a header break
        // or a quote in either would forge a part
        const evil = "data:image/p\r\nX: y;base64,aGk=";
        expect(await execute("telegram-send-message", { botToken: TOKEN, chatId: "-100" }, evil, NO_VARS)).toBe("sent");
        expect(call(spy, 1).url).toBe(`https://api.telegram.org/bot${TOKEN}/sendPhoto`);
        const text = await new Response(call(spy, 1).init.body as FormData).text();
        expect(text).not.toContain("X: y"); // no forged header, no forged part
        expect(text).toContain('filename="image.pxy"\r\nContent-Type: application/octet-stream');
        expect(text).toContain('name="chat_id"\r\n\r\n-100\r\n');
    });

    it("discord read shaping", async () => {
        // newest-first in, chronological out, with only the fields the node needs
        const raw = [
            {
                id: "2", content: "second", timestamp: "t2",
                author: { username: "bob", bot: true },
                attachments: [{ url: "https://cdn/x.png" }, { nope: 1 }],
            },
            { id: "1", content: "first", timestamp: "t1", author: { username: "amy" } },
            null,
        ];
        const spy = stubFetch(
            Response.json(raw),
            Response.json({ message: "401: Unauthorized" }),
            new Response("nope", { status: 403 }),
        );
        const read = (count: string) =>
            execute("discord-read-messages", { botToken: "t", channelId: CHANNEL, count }, "", NO_VARS);
        const text = await read(" 5 ");
        expect(call(spy).url).toBe(`https://discord.com/api/v10/channels/${CHANNEL}/messages?limit=5`);
        // key order is part of the value the node publishes
        expect(text.startsWith('[{"id":"","author":"","bot":false,"content":"",')).toBe(true);
        const out = JSON.parse(text);
        expect(out[1]).toEqual({ id: "1", author: "amy", bot: false, content: "first", timestamp: "t1", attachments: [] });
        expect(out[2].bot).toBe(true);
        expect(out[2].attachments).toEqual(["https://cdn/x.png"]);

        expect(await err(read("x"))).toBe("discord read failed: unexpected response");
        expect(call(spy, 1).url).toMatch(/limit=20$/); // NaN falls through to the default
        expect(await err(read("500"))).toBe("discord read failed (403): nope");
        expect(call(spy, 2).url).toMatch(/limit=100$/);
    });

    it("posts a message and reports failures", async () => {
        const send = (botToken?: string) =>
            botToken === undefined
                ? execute("discord-webhook", { webhookUrl: HOOK }, "hi", NO_VARS)
                : execute("discord-send-message", { botToken, channelId: CHANNEL }, "hi", NO_VARS);
        stubFetch(
            new Response(null, { status: 204 }),
            new Response(`{"message":"${"y".repeat(300)}`, { status: 401 }),
            new Response(null, { status: 500 }),
            new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED 162.159.135.232:443") }),
            new DOMException("The operation was aborted due to timeout", "TimeoutError"),
        );
        expect(await send()).toBe("sent");
        // the error body is kept to 200 chars
        expect(await err(send("tok"))).toBe(`discord send failed (401): {"message":"${"y".repeat(188)}`);
        expect(await err(send())).toBe("discord webhook failed (500)"); // no body -> no ": " suffix
        expect(await err(send("tok"))).toBe("discord send failed: connect ECONNREFUSED 162.159.135.232:443");
        expect(await err(send())).toBe("discord webhook failed: timed out");
        // an empty message never fetches at all
        expect(await err(execute("discord-webhook", { webhookUrl: HOOK }, "  ", NO_VARS))).toBe("message is empty");
    });

    /** A bot token never reaches an error. fetch's own message for a header it
     *  refuses to build quotes the value verbatim. Real fetch: it throws while
     *  building the request, before any socket. */
    it("a token that breaks header construction is not echoed", async () => {
        const botToken = "SECRET-TOKEN\r\nX-Evil: 1";
        const msg = await err(execute("discord-send-message", { botToken, channelId: CHANNEL }, "hi", NO_VARS));
        expect(msg).toBe("discord send failed: builder error");
    });

    it("variable sentinels substitute only when resolved", async () => {
        const id = "0f2a1c3d-4e5b-6a7b-8c9d-0e1f2a3b4c5d";
        const config = {
            botToken: `{{var:${id.toUpperCase()}}}`, // case-insensitive
            chatId: "{{var:ffffffff-ffff-ffff-ffff-ffffffffffff}}", // unknown -> literal
            note: "no sentinel héré",
            broken: "{{var:not-a-uuid}} {{var:0f2a1c3d-4e5b-6a7b-8c9d-0e1f2a3b4c5}} {{VAR:" + id + "}}",
        };
        const seen: string[] = [];
        const [out, msg] = await substituteVariables(config, `say {{var:${id}}}`, async (q) => {
            seen.push(q);
            return q === id ? "SECRET" : null;
        });
        expect(out.botToken).toBe("SECRET");
        expect(msg).toBe("say SECRET");
        expect(out.chatId).toBe("{{var:ffffffff-ffff-ffff-ffff-ffffffffffff}}");
        expect(out.note).toBe("no sentinel héré");
        expect(out.broken).toBe(config.broken); // malformed stays untouched
        expect(seen.sort()).toEqual([id, "ffffffff-ffff-ffff-ffff-ffffffffffff"]); // one lookup per id

        // no sentinel anywhere -> the lookup is never called
        const [same, m] = await substituteVariables({ a: "b" }, "plain", () => {
            throw new Error("must not look anything up");
        });
        expect([same.a, m]).toEqual(["b", "plain"]);

        // substitution runs BEFORE the SSRF checks, so a variable-fed token is
        // validated as its plaintext, and an unresolved one is rejected by the
        // normal validator rather than sent literally
        const vars = { botToken: `{{var:${id}}}`, chatId: "1" };
        expect(await err(execute("telegram-typing", vars, "", () => "nope"))).toBe(
            "bot token must look like 123456:ABC…",
        );
        expect(await err(execute("telegram-typing", vars, "", NO_VARS))).toBe("bot token must look like 123456:ABC…");
        expect(await execute("telegram-typing", { ...vars, status: "off" }, "", () => TOKEN)).toBe(
            "typing off (indicator expires on its own)",
        );
    });
});
