// A model provider the user added (registry kind `provider`), end to end: the
// row and its write-only key, the `custom:` slug, both wire formats against a
// loopback peer, and the properties that make an account-chosen base URL safe —
// the key goes to that URL only, the egress guard refuses a private one, and a
// redirect is a failed call rather than a second request.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildUserCatalog, customSlug, customSlugOf } from "@/lib/registry";
import { commands } from "@/lib/server/commands";
import { db } from "@/lib/server/db";
import { egress } from "@/lib/server/http";
import { chatComplete, streamChat } from "@/lib/server/models";
import type { ChatRequest, Delta, Model } from "@/lib/server/openrouter";
import { deleteEntry, getProvider, getUserRegistry, saveProvider } from "@/lib/server/registry";
import { modelKey } from "@/lib/server/runner";
import { has, Secret } from "@/lib/server/secrets";
import { testUser } from "@/lib/server/testing";

type Seen = { url: string; headers: IncomingMessage["headers"]; body: Record<string, unknown> | null };
type Handler = (req: IncomingMessage, res: ServerResponse, seen: Seen) => void;

const realFetch = globalThis.fetch;
// a 1x1 PNG: what the peer serves as its favicon
const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    "base64",
);
const MISSING = "no connected provider for this model: connect one in settings";

let server: Server | null = null;
/** every origin a test's fetches went to */
let origins: string[] = [];

/** A loopback provider. Serves a favicon unless `icon` is false; everything
 *  else goes to `handler`. Returns its base origin. */
async function peer(handler: Handler, icon = true): Promise<string> {
    server = createServer(async (req, res) => {
        if (req.url === "/favicon.ico") {
            if (!icon) return void res.writeHead(404).end();
            return void res.writeHead(200, { "content-type": "image/png" }).end(PNG);
        }
        let s = "";
        for await (const c of req) s += c;
        handler(req, res, { url: req.url ?? "", headers: req.headers, body: s ? JSON.parse(s) : null });
    });
    await new Promise<void>((ok) => server!.listen(0, "127.0.0.1", ok));
    egress.allowPrivateForTests = true;
    origins = [];
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
        origins.push(new URL(input instanceof Request ? input.url : input).origin);
        expect(init?.redirect).toBe("manual");
        return realFetch(input, init);
    });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(() => {
    egress.allowPrivateForTests = false;
    vi.unstubAllGlobals();
    server?.close();
    server?.closeAllConnections();
    server = null;
});

const json = (res: ServerResponse, status: number, body: unknown) =>
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

const req = (over: Partial<ChatRequest> = {}): ChatRequest => ({
    model: "ignored",
    system: "sys",
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    outputImage: true,
    reasoning: "high",
    ...over,
});

/** An Anthropic-format streamed reply holding one text block. */
function anthropicSse(text: string): string {
    const ev = (e: { type: string }) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;
    const message = {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "m",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
    };
    return [
        { type: "message_start", message },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
        { type: "message_stop" },
    ]
        .map(ev)
        .join("");
}

describe("the custom: slug", () => {
    const ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

    it("parses by position, so a model id keeps its own colons and slashes", () => {
        expect(customSlug(`custom:${ID}:llama3:8b`)).toEqual({ id: ID, model: "llama3:8b" });
        expect(customSlug(`custom:${ID.toUpperCase()}:openai/gpt-4o`)).toEqual({ id: ID, model: "openai/gpt-4o" });
        expect(customSlugOf(ID, "m")).toBe(`custom:${ID}:m`);
    });

    it("is null for anything malformed", () => {
        for (const bad of ["openai/gpt-4o", "custom:", `custom:${ID}`, `custom:${ID}:`, "custom:not-a-uuid:m", `custom:${ID}/m`]) {
            expect(customSlug(bad), bad).toBeNull();
        }
    });
});

describe("saveProvider", () => {
    it("stores the row, the favicon and a write-only key", async () => {
        const base = await peer(() => {});
        const u = await testUser();
        const id = await saveProvider(u, null, " Local ", `${base}/v1/`, "openai", " sk-custom ", false);

        const [row] = (await getUserRegistry(u)).filter((e) => e.kind === "provider");
        expect(row).toMatchObject({ id, name: "Local", server_url: `${base}/v1`, has_token: true });
        expect(row.provider).toEqual({ spec: "openai", icon: `data:image/png;base64,${PNG.toString("base64")}` });
        // the key is nowhere on what the client receives
        expect(JSON.stringify(row)).not.toContain("sk-custom");
        // settings-only: never a designer chip
        expect(buildUserCatalog([row])).toEqual([]);

        // blank keeps the key; the name changes
        await saveProvider(u, id, "Renamed", `${base}/v1`, "openai", "", false);
        expect(await modelKey(u, customSlugOf(id, "m"))).toMatchObject({ model: "m", key: "sk-custom" });
        expect((await getProvider(u, id))?.name).toBe("Renamed");
    });

    it("has no icon when the site serves none", async () => {
        const base = await peer(() => {}, false);
        const u = await testUser();
        await saveProvider(u, null, "Bare", base, "anthropic", "k", false);
        expect((await getUserRegistry(u)).find((e) => e.kind === "provider")?.provider).toEqual({ spec: "anthropic", icon: "" });
    });

    it("refuses a malformed provider before anything is stored", async () => {
        const u = await testUser();
        const save = (url: string, spec = "openai") => saveProvider(u, null, "P", url, spec, "k", false);
        await expect(save("ftp://example.com")).rejects.toThrow("Base URL must be an http or https URL");
        await expect(save("https://user:pw@example.com/v1")).rejects.toThrow("must not carry credentials");
        await expect(save("https://example.com/v1?x=1")).rejects.toThrow("query or a fragment");
        await expect(save("https://example.com/v1", "grpc")).rejects.toThrow("Pick the API");
        expect((await getUserRegistry(u)).some((e) => e.kind === "provider")).toBe(false);
    });

    it("keeps the spec fixed and never points a stored key at another host", async () => {
        const base = await peer(() => {});
        const u = await testUser();
        const id = await saveProvider(u, null, "P", `${base}/v1`, "openai", "sk-custom", false);
        await expect(saveProvider(u, id, "P", `${base}/v1`, "anthropic", "", false)).rejects.toThrow("cannot change");
        // another origin with the key field left blank
        await expect(saveProvider(u, id, "P", "http://127.0.0.1:9/v1", "openai", "", false)).rejects.toThrow(
            "enter the API key again",
        );
        expect((await getProvider(u, id))?.baseUrl).toBe(`${base}/v1`);
        // a new path on the same origin is the same host
        await saveProvider(u, id, "P", `${base}/v2`, "openai", "", false);
        expect((await getProvider(u, id))?.baseUrl).toBe(`${base}/v2`);
    });

    it("is per user, and its key goes with the row", async () => {
        const base = await peer(() => {});
        const u = await testUser();
        const other = await testUser();
        const id = await saveProvider(u, null, "P", base, "openai", "sk-custom", false);

        expect(await getProvider(other, id)).toBeNull();
        await expect(modelKey(other, customSlugOf(id, "m"))).rejects.toThrow(MISSING);
        await expect(saveProvider(other, id, "P", base, "openai", "k2", false)).rejects.toThrow("Not found");
        expect(await has(other, Secret.ProviderKey(id))).toBe(false);

        expect(await deleteEntry(u, id)).toBe(true);
        expect(await has(u, Secret.ProviderKey(id))).toBe(false);
        const { rows } = await db.query(`select 1 from secret where user_id = $1 and account like 'provider-key:%'`, [u]);
        expect(rows).toEqual([]);
        await expect(modelKey(u, customSlugOf(id, "m"))).rejects.toThrow(MISSING);
    });
});

describe("modelKey", () => {
    it("never lets a custom: slug fall through to a built-in provider's key", async () => {
        const u = await testUser();
        await commands.set_openrouter_key(u, { value: "sk-or-x", clear: false });
        for (const slug of ["custom:", "custom:nope:m", "custom:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:m"]) {
            await expect(modelKey(u, slug), slug).rejects.toThrow(MISSING);
        }
    });
});

describe("an OpenAI-compatible provider", { timeout: 30_000 }, () => {
    it("is called at its own base URL, on its own key, without OpenRouter's body keys", async () => {
        const seen: Seen[] = [];
        const base = await peer((_req, res, s) => {
            seen.push(s);
            json(res, 200, { choices: [{ message: { content: "pong" } }] });
        });
        const u = await testUser();
        const id = await saveProvider(u, null, "P", `${base}/v1`, "openai", "sk-custom", false);
        origins = [];

        const out = await chatComplete(await modelKey(u, customSlugOf(id, "llama3:8b")), req());
        expect(out.content).toBe("pong");
        expect(seen).toHaveLength(1);
        expect(seen[0].url).toBe("/v1/chat/completions");
        expect(seen[0].headers.authorization).toBe("Bearer sk-custom");
        expect(seen[0].body).toMatchObject({ model: "llama3:8b" });
        expect(seen[0].body).not.toHaveProperty("reasoning");
        expect(seen[0].body).not.toHaveProperty("modalities");
        // one request, to the provider and nowhere else
        expect(origins).toEqual([base]);
    });

    it("streams, and reads reasoning under either name", async () => {
        const frame = (delta: object) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
        const base = await peer((_req, res) => {
            res.writeHead(200, { "content-type": "text/event-stream" }).end(
                frame({ reasoning_content: "hm" }) + frame({ content: "po" }) + frame({ content: "ng" }) + "data: [DONE]\n\n",
            );
        });
        const u = await testUser();
        const id = await saveProvider(u, null, "P", base, "openai", "sk-custom", false);
        const deltas: Delta[] = [];
        const out = await streamChat(
            await modelKey(u, customSlugOf(id, "m")),
            { model: "x", system: "", messages: [{ role: "user", content: "hi" }], tools: [], reasoning: null, signal: null },
            (d) => deltas.push(d),
        );
        expect(out.toolCalls).toEqual([]);
        expect(deltas).toEqual([
            { kind: "reasoning", text: "hm" },
            { kind: "content", text: "po" },
            { kind: "content", text: "ng" },
        ]);
    });

    it("fails on a redirect instead of following it with the key", async () => {
        const seen: Seen[] = [];
        const base = await peer((_req, res, s) => {
            seen.push(s);
            res.writeHead(307, { location: "https://elsewhere.invalid/v1/chat/completions" }).end();
        });
        const u = await testUser();
        const id = await saveProvider(u, null, "P", base, "openai", "sk-custom", false);
        origins = [];
        await expect(chatComplete(await modelKey(u, customSlugOf(id, "m")), req())).rejects.toThrow("model call failed: HTTP 307");
        expect(seen).toHaveLength(1);
        expect(origins).toEqual([base]);
    });

    it("names the provider when it rejects the key", async () => {
        const base = await peer((_req, res) => json(res, 401, { error: { message: "bad key" } }));
        const u = await testUser();
        const id = await saveProvider(u, null, "My Box", base, "openai", "sk-custom", false);
        await expect(chatComplete(await modelKey(u, customSlugOf(id, "m")), req())).rejects.toThrow(
            "model call failed: My Box rejected your API key (401) — bad key",
        );
    });
});

describe("an Anthropic-compatible provider", { timeout: 30_000 }, () => {
    it("is called at its own base URL with the key in both headers and nothing extra", async () => {
        const seen: Seen[] = [];
        const base = await peer((_req, res, s) => {
            seen.push(s);
            res.writeHead(200, { "content-type": "text/event-stream" }).end(anthropicSse("pong"));
        });
        const u = await testUser();
        // typed the OpenAI way, with /v1: the SDK adds its own
        const id = await saveProvider(u, null, "P", `${base}/v1`, "anthropic", "sk-custom", false);
        origins = [];
        vi.stubEnv("ANTHROPIC_CUSTOM_HEADERS", "x-operator: leaked");

        const out = await chatComplete(await modelKey(u, customSlugOf(id, "claude-ish")), req());
        vi.unstubAllEnvs();
        expect(out.content).toBe("pong");
        // no capability lookup: the only request is the message itself, and it
        // never went to api.anthropic.com
        expect(seen.map((s) => s.url)).toEqual(["/v1/messages"]);
        expect(origins).toEqual([base]);
        expect(seen[0].headers["x-api-key"]).toBe("sk-custom");
        expect(seen[0].headers.authorization).toBe("Bearer sk-custom");
        expect(seen[0].headers["x-operator"]).toBeUndefined();
        expect(Object.keys(seen[0].headers).filter((h) => h.startsWith("x-stainless"))).toEqual([]);
        expect(seen[0].body).toMatchObject({ model: "claude-ish" });
        expect(seen[0].body).not.toHaveProperty("thinking");
    });

    it("streams text deltas", async () => {
        const base = await peer((_req, res) => {
            res.writeHead(200, { "content-type": "text/event-stream" }).end(anthropicSse("pong"));
        });
        const u = await testUser();
        const id = await saveProvider(u, null, "P", base, "anthropic", "sk-custom", false);
        const deltas: Delta[] = [];
        await streamChat(
            await modelKey(u, customSlugOf(id, "m")),
            { model: "x", system: "", messages: [{ role: "user", content: "hi" }], tools: [], reasoning: null, signal: null },
            (d) => deltas.push(d),
        );
        expect(deltas).toEqual([{ kind: "content", text: "pong" }]);
    });
});

describe("the egress guard", () => {
    it("refuses a private base URL for both specs, with its own message and no request", async () => {
        const base = await peer(() => {
            throw new Error("the peer must not be reached");
        });
        const u = await testUser();
        const openai = await saveProvider(u, null, "A", base, "openai", "k", false);
        const anthropic = await saveProvider(u, null, "B", base, "anthropic", "k", false);
        // what a running server always has
        egress.allowPrivateForTests = false;
        origins = [];

        const refused = "model call failed: URL must point to a public host";
        await expect(chatComplete(await modelKey(u, customSlugOf(openai, "m")), req())).rejects.toThrow(refused);
        await expect(chatComplete(await modelKey(u, customSlugOf(anthropic, "m")), req())).rejects.toThrow(refused);
        const stream = { model: "x", system: "", messages: [], tools: [], reasoning: null, signal: null };
        await expect(streamChat(await modelKey(u, customSlugOf(openai, "m")), stream, () => {})).rejects.toThrow(refused);
        expect(origins).toEqual([]);

        // and the model list is simply empty
        const groups = (await commands.list_models(u, {})) as { provider: string; models: Model[] }[];
        expect(groups.map((g) => g.models)).toEqual([[], []]);
        expect(origins).toEqual([]);
    });
});

describe("list_models", () => {
    it("adds one section per custom provider that has a key, ids as stored slugs", async () => {
        const seen: Seen[] = [];
        const base = await peer((_req, res, s) => {
            seen.push(s);
            json(res, 200, { data: [{ id: "llama3:8b" }, { id: "bad id with spaces" }, { nope: 1 }, { id: "openai/gpt-4o" }] });
        });
        const u = await testUser();
        const a = await saveProvider(u, null, "Open", `${base}/v1`, "openai", "sk-a", false);
        const b = await saveProvider(u, null, "Anth", `${base}/v1`, "anthropic", "sk-b", false);
        // no key: no section, as with a built-in provider
        const c = await saveProvider(u, null, "Keyless", base, "openai", "sk-c", false);
        await saveProvider(u, c, "Keyless", base, "openai", "", true);
        seen.length = 0;

        const groups = (await commands.list_models(u, {})) as { provider: string; label: string; models: Model[] }[];
        expect(groups.map((g) => [g.provider, g.label])).toEqual([
            [`custom:${a}`, "Open"],
            [`custom:${b}`, "Anth"],
        ]);
        expect(groups[0].models.map((m) => m.id)).toEqual([`custom:${a}:llama3:8b`, `custom:${a}:openai/gpt-4o`]);
        expect(groups[0].models[0].name).toBe("llama3:8b");
        expect(seen.map((s) => s.url).sort()).toEqual(["/v1/models", "/v1/models?limit=1000"]);
        expect(seen.find((s) => s.url === "/v1/models?limit=1000")?.headers["x-api-key"]).toBe("sk-b");
    });
});
