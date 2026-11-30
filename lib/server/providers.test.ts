import { createServer, type RequestListener, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { env } from "@/lib/server/env";
import { parseModels, probeClaudeCode, resolve, validModelId } from "@/lib/server/providers";

/** Claude Code's address is a fixed loopback port, so a test peer must take
 *  that port; openrouter.test.ts does too, possibly in parallel — wait for it. */
async function listen8787(handler: RequestListener): Promise<Server> {
    for (;;) {
        const server = createServer(handler);
        try {
            await new Promise<void>((ok, fail) => {
                server.once("error", fail);
                server.listen(8787, "127.0.0.1", ok);
            });
            return server;
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "EADDRINUSE") throw e;
            await new Promise((r) => setTimeout(r, 50));
        }
    }
}

const selfHosted = env.selfHosted;
afterEach(() => {
    env.selfHosted = selfHosted;
});

describe("resolve", () => {
    beforeEach(() => {
        env.selfHosted = true;
    });

    it("routes by prefix, stripping it exactly once", () => {
        expect(resolve("claude-code/opus")[0].id).toBe("claude-code");
        expect(resolve("claude-code/opus")[1]).toBe("opus");
        // stripped once, not greedily
        expect(resolve("claude-code/a/b")[1]).toBe("a/b");
        expect(resolve("anthropic/claude-sonnet-4.5")[0].id).toBe("openrouter");
        expect(resolve("anthropic/claude-sonnet-4.5")[1]).toBe("anthropic/claude-sonnet-4.5");
        // a bare slug is OpenRouter's, not Claude Code's
        expect(resolve("opus")[0].id).toBe("openrouter");
    });

    it("refuses a local provider on a server that is not self-hosted", async () => {
        env.selfHosted = false;
        expect(() => resolve("claude-code/opus")).toThrow("not available on this server");
        expect(resolve("anthropic/claude-sonnet-4.5")[0].id).toBe("openrouter");
        // and never probes it
        expect(await probeClaudeCode(true)).toBeNull();
    });
});

describe("Claude Code models", () => {
    it("parse to runnable ids only", () => {
        const models = parseModels({
            data: [
                { id: "opus" },
                { id: 7 }, // not a string
                { id: 'sonnet" }' }, // junk an id may never carry
                { id: "x".repeat(200) }, // past MODEL_ID's length cap
                null,
            ],
        });
        expect(models).toEqual([
            { id: "claude-code/opus", name: "opus", outputModalities: ["text"], supportsReasoning: false },
        ]);
        expect(parseModels({})).toEqual([]);
        expect(parseModels(null)).toEqual([]);
    });

    it("valid model ids", () => {
        expect(validModelId("anthropic/claude-sonnet-4.5")).toBe(true);
        expect(validModelId("claude-code/opus:free")).toBe(true);
        expect(validModelId("")).toBe(false);
        expect(validModelId("x".repeat(129))).toBe(false);
        expect(validModelId("a b")).toBe(false);
        expect(validModelId("é")).toBe(false);
    });

    it("are probed once per TTL, the negative answer included, and refresh skips it", { timeout: 30_000 }, async () => {
        env.selfHosted = true;
        let hits = 0;
        let up = true;
        const server = await listen8787((req, res) => {
            hits++;
            if (req.url !== "/v1/models" || !up) {
                res.writeHead(503).end();
                return;
            }
            res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "opus" }] }));
        });
        try {
            expect((await probeClaudeCode(true))?.map((m) => m.id)).toEqual(["claude-code/opus"]);
            expect((await probeClaudeCode(false))?.map((m) => m.id)).toEqual(["claude-code/opus"]);
            expect(hits).toBe(1);

            up = false;
            expect(await probeClaudeCode(true)).toBeNull();
            expect(await probeClaudeCode(false)).toBeNull(); // cached "not running"
            expect(hits).toBe(2);
            // two callers at once share one probe
            await Promise.all([probeClaudeCode(true), probeClaudeCode(false)]);
            expect(hits).toBe(3);
        } finally {
            // drop kept-alive sockets too, or the next peer's fetch reuses one
            server.close();
            server.closeAllConnections();
        }
    });
});
