import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { egress, parseRequestUrl } from "@/lib/server/http";
import {
    beginAuthorize,
    buildAuthorizeUrl,
    callTool,
    codeChallenge,
    deriveParams,
    discoverTools,
    exchangeCode,
    finishAuthorize,
    getAuthServerMeta,
    joinScopes,
    McpAuthRequired,
    parseRpcBody,
    pkcePair,
    refreshTokens,
} from "@/lib/server/mcp";

type Req = { method: string; path: string; headers: IncomingMessage["headers"]; body: string };
type Handler = (req: Req, res: ServerResponse) => void;

// One loopback server per test; `handler` sees every request with its body read.
const servers: Server[] = [];
async function serve(handler: Handler): Promise<{ origin: string; seen: Req[] }> {
    const seen: Req[] = [];
    const server = createServer((req, res) => {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
            const r = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, body };
            seen.push(r);
            handler(r, res);
        });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

const json = (res: ServerResponse, body: unknown, status = 200, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
};

/** A JSON-RPC MCP endpoint: `methods` answers each request method's result. */
const mcpServer = (methods: Record<string, (params: Record<string, unknown>) => unknown>) =>
    serve((req, res) => {
        const msg = JSON.parse(req.body) as { method: string; params: Record<string, unknown>; id?: number };
        if (msg.id === undefined) return void res.writeHead(202).end();
        json(res, { jsonrpc: "2.0", id: msg.id, result: methods[msg.method]?.(msg.params) ?? {} }, 200, {
            "mcp-session-id": "sess-1",
        });
    });

afterEach(() => {
    for (const s of servers.splice(0)) {
        s.closeAllConnections();
        s.close();
    }
    vi.restoreAllMocks();
});

describe("mcp (pure)", () => {
    /** The scheme check is the save-time layer: it refuses only a non-http
     *  scheme, and leaves private addresses to the egress guard at fetch time. */
    it("the scheme check refuses only non-http schemes", () => {
        for (const ok of [
            "http://127.0.0.1:8765/mcp",
            "http://localhost:8765/mcp",
            "https://[::1]/mcp",
            "http://192.168.1.50/mcp",
            "https://mcp.example.com/mcp",
        ]) {
            expect(() => parseRequestUrl(ok), ok).not.toThrow();
        }
        for (const bad of ["ws://example.com/mcp", "file:///etc/passwd", "data:text/plain,hi", "not a url"]) {
            expect(() => parseRequestUrl(bad), bad).toThrow();
        }
    });

    it("derives params from a schema", () => {
        const params = deriveParams({
            type: "object",
            properties: {
                opt: { type: "string", description: "an option" },
                n: { type: "integer" },
                req: { type: ["null", "array"] },
                any: { anyOf: [{ type: "null" }, { type: "boolean" }] },
                weird: { enum: ["a", "b"] },
                obj: { type: "object" },
            },
            required: ["req", "any", 7],
        });
        // required first, stable within each group — not alphabetical
        expect(params.map((p) => p.name)).toEqual(["req", "any", "opt", "n", "weird", "obj"]);
        expect(params[0].type).toBe("array"); // union, null skipped
        expect(params[1].type).toBe("boolean"); // anyOf variant
        expect(params[2].description).toBe("an option");
        expect(params[3].type).toBe("number"); // integer folds in
        expect(params[4].type).toBe("string"); // enum-only fallback
        expect(params[1].required && !params[2].required).toBe(true);
        expect("description" in params[3]).toBe(false); // absent, not undefined-valued
    });

    it("derive params is defensive about junk", () => {
        expect(deriveParams(null)).toEqual([]);
        expect(deriveParams([1, 2, 3])).toEqual([]);
        expect(deriveParams({ properties: 4 })).toEqual([]);
        // properties as an ARRAY still yields index-named params in JS
        const indexed = deriveParams({ properties: [{ type: "number" }] });
        expect(indexed.map((p) => [p.name, p.type])).toEqual([["0", "number"]]);
        // a non-object property schema is treated as {} → string, not skipped
        expect(deriveParams({ properties: { a: "nope" } })[0].type).toBe("string");
    });

    /** `Object.entries` puts canonical array-index keys FIRST, ascending — and
     *  past MAX_TOOL_PARAMS that decides which twelve survive. */
    it("property order follows Object.entries, not insertion", () => {
        const params = deriveParams(
            JSON.parse(`{"properties":{"b":{},"2":{},"a":{},"1":{},"01":{},"4294967295":{},"10":{}}}`),
        );
        expect(params.map((p) => p.name)).toEqual(["1", "2", "10", "b", "a", "01", "4294967295"]);
        const props = Array.from({ length: 20 }, (_, i) => `"${19 - i}":{}`).join(",");
        const capped = deriveParams(JSON.parse(`{"properties":{${props}}}`));
        expect(capped.map((p) => p.name)).toEqual(["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11"]);
    });

    it("derive params enforces the caps", () => {
        const ok = "y".repeat(60);
        const kept = deriveParams({ properties: { ["x".repeat(61)]: {}, [ok]: {} } });
        expect(kept.map((p) => p.name)).toEqual([ok]);
        expect(deriveParams({ properties: { a: { description: "d".repeat(250) } } })[0].description).toHaveLength(200);
        // 20 props, 3 required and declared LAST: the cap keeps 12 but must never
        // drop a required one, which is why the sort precedes it
        const properties = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`p${i}`, {}]));
        const capped = deriveParams({ properties, required: ["p17", "p18", "p19"] });
        expect(capped).toHaveLength(12);
        expect(capped.slice(0, 4).map((p) => p.name)).toEqual(["p17", "p18", "p19", "p0"]);
    });

    /** RFC 7636 appendix B's known-answer vector: a base64 alphabet swap or
     *  padding fails here instead of at the far end of an authorization. */
    it("pkce challenge matches the rfc vector", () => {
        expect(codeChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
        );
        const pair = pkcePair();
        expect(pair.verifier).toHaveLength(43); // 32 bytes, base64url, unpadded
        expect(pair.verifier).not.toMatch(/[=+/]/);
        expect(pair.challenge).toBe(codeChallenge(pair.verifier));
        expect(pkcePair().verifier).not.toBe(pair.verifier);
    });

    it("builds the authorize url", () => {
        expect(
            buildAuthorizeUrl({
                authUrl: "https://as.example.com/authorize",
                clientId: "abc",
                redirectUri: "https://saturn.test/cb",
                state: "st ate",
                challenge: "chal-1",
                resource: "https://mcp.example.com/mcp",
                scope: "read write",
            }),
        ).toBe(
            "https://as.example.com/authorize?response_type=code&client_id=abc" +
                "&redirect_uri=https%3A%2F%2Fsaturn.test%2Fcb&state=st+ate" +
                "&code_challenge=chal-1&code_challenge_method=S256" +
                "&resource=https%3A%2F%2Fmcp.example.com%2Fmcp&scope=read+write",
        );
        // no scope → absent, not empty; a pre-existing param survives, and one of
        // ours is replaced rather than doubled
        const url = buildAuthorizeUrl({
            authUrl: "https://as.example.com/authorize?tenant=t1&state=stale",
            clientId: "abc",
            redirectUri: "https://saturn.test/cb",
            state: "s",
            challenge: "c",
            resource: "r",
            scope: null,
        });
        expect(url).not.toContain("scope=");
        expect(url).toContain("?tenant=t1&response_type=code");
        expect(url.match(/state=/g)).toHaveLength(1);
        expect(url).toContain("state=s&");
        // the browser is sent here: anything but http(s) is refused
        for (const authUrl of ["javascript:alert(1)//", "data:text/html,x", "file:///etc/passwd"]) {
            expect(() =>
                buildAuthorizeUrl({ authUrl, clientId: "a", redirectUri: "r", state: "s", challenge: "c", resource: "r", scope: null }),
            ).toThrow("Invalid authorize URL");
        }
    });

    it("parses both streamable http body shapes", () => {
        expect(parseRpcBody("application/json", `{"id":1,"result":{"ok":true}}`, 1)).toEqual({
            id: 1,
            result: { ok: true },
        });
        // SSE: keepalives and other ids are skipped, the matching id wins
        const sse = ': keepalive\ndata: not json\ndata: {"id":9,"result":"wrong"}\ndata: {"id":2,"result":"right"}\r\n';
        expect(parseRpcBody("text/event-stream; charset=utf-8", sse, 2)).toEqual({ id: 2, result: "right" });
        expect(parseRpcBody("text/event-stream", sse, 3)).toBeNull();
        expect(parseRpcBody("application/json", "<html>", 1)).toBeNull();
        // a string id never satisfies the strict-equality match
        expect(parseRpcBody("text/event-stream", 'data: {"id":"2"}\n', 2)).toBeNull();
    });

    it("joins scopes only when every element is a string", () => {
        expect(joinScopes(["read", "write"])).toBe("read write");
        expect(joinScopes([])).toBeNull();
        expect(joinScopes(["read", 1])).toBeNull();
        expect(joinScopes(undefined)).toBeNull();
        // a stranger's server sizes this; it is parked and stored per flow
        expect(joinScopes(["s".repeat(8192)])).toBe("s".repeat(8192));
        expect(joinScopes(["s".repeat(8193)])).toBeNull();
    });
});

describe("mcp (against a loopback server, egress seam on)", () => {
    beforeEach(() => {
        egress.allowPrivateForTests = true;
        return () => {
            egress.allowPrivateForTests = false;
        };
    });

    it("discovers tools across pages on the server's session", async () => {
        const { origin, seen } = await mcpServer({
            "tools/list": (p) =>
                p.cursor === "p2"
                    ? { tools: [{ name: "b", inputSchema: { properties: { q: { type: "string" } } } }], nextCursor: "" }
                    : { tools: [{ name: "a", description: "first" }, { name: "" }, { description: "nameless" }], nextCursor: "p2" },
        });
        const tools = await discoverTools(`${origin}/mcp`, "tok");
        expect(tools).toEqual([
            { name: "a", description: "first", params: [] },
            { name: "b", description: "", params: [{ name: "q", type: "string", required: false }] },
        ]);
        // initialize, notifications/initialized, tools/list ×2
        expect(seen.map((r) => JSON.parse(r.body).method)).toEqual([
            "initialize",
            "notifications/initialized",
            "tools/list",
            "tools/list",
        ]);
        expect(seen[0].headers["mcp-session-id"]).toBeUndefined();
        for (const r of seen) expect(r.headers.authorization).toBe("Bearer tok");
        for (const r of seen.slice(1)) expect(r.headers["mcp-session-id"]).toBe("sess-1");
        expect(seen[0].headers["mcp-protocol-version"]).toBe("2025-06-18");
    });

    it("credentials in the server URL go out as Basic auth", async () => {
        const { origin, seen } = await mcpServer({ "tools/list": () => ({ tools: [{ name: "a" }] }) });
        expect(await discoverTools(origin.replace("://", "://alice:tok@"), null)).toHaveLength(1);
        for (const r of seen) expect(r.headers.authorization).toBe(`Basic ${Buffer.from("alice:tok").toString("base64")}`);
    });

    /** `while (cursor && …)`: an empty (or non-string) nextCursor ends the
     *  pagination — otherwise `{"tools":[],"nextCursor":""}` loops forever. */
    it("an empty next cursor ends the pagination", async () => {
        for (const nextCursor of [undefined, "", null, 0]) {
            let pages = 0;
            const { origin } = await mcpServer({ "tools/list": () => (pages++, { tools: [], nextCursor }) });
            expect(await discoverTools(origin, null)).toEqual([]);
            expect(pages, String(nextCursor)).toBe(1);
        }
    });

    /** `t.annotations ? t.annotations.readOnlyHint === true : undefined` — a
     *  null annotations object is UNKNOWN capability, not "write-capable". */
    it("absent annotations read as unknown, not write capable", async () => {
        const cases: [unknown, boolean | undefined][] = [
            [undefined, undefined],
            [null, undefined],
            [false, undefined],
            [{}, false],
            [{ readOnlyHint: false }, false],
            [{ readOnlyHint: true }, true],
            [{ readOnlyHint: "true" }, false], // per spec only a literal `true` counts
        ];
        const { origin } = await mcpServer({
            "tools/list": () => ({ tools: cases.map(([annotations], i) => ({ name: `t${i}`, annotations })) }),
        });
        const tools = await discoverTools(origin, null);
        expect(tools.map((t) => t.readOnly)).toEqual(cases.map(([, want]) => want));
        expect("readOnly" in tools[0]).toBe(false);
    });

    it("calls a tool and joins its text content", async () => {
        const { origin, seen } = await mcpServer({
            "tools/call": (p) =>
                p.name === "fail"
                    ? { isError: true, content: [] }
                    : { content: [{ type: "text", text: "one" }, { type: "image" }, { type: "text", text: "two" }] },
        });
        expect(await callTool(origin, "echo", { x: 1 }, null)).toBe("one\ntwo");
        expect(JSON.parse(seen[2].body)).toMatchObject({ id: 2, params: { name: "echo", arguments: { x: 1 } } });
        await expect(callTool(origin, "fail", {}, null)).rejects.toThrow("Tool call failed");
    });

    /** `if (msg.error)` is a truthiness test, not a presence test; a 401 carries
     *  its challenge so the caller can start OAuth. */
    it("rpc errors, 401s and SSE replies", async () => {
        let mode = "";
        const { origin } = await serve((req, res) => {
            const msg = JSON.parse(req.body) as { id?: number };
            if (msg.id === undefined) return void res.writeHead(202).end();
            if (mode === "401") return void res.writeHead(401, { "www-authenticate": 'Bearer realm="x"' }).end();
            if (mode === "500") return void res.writeHead(500).end();
            if (mode === "sse") {
                res.writeHead(200, { "content-type": "text/event-stream" });
                return void res.end(`: ping\ndata: ${JSON.stringify({ id: msg.id, result: { content: [{ type: "text", text: "sse" }] } })}\n\n`);
            }
            const error = mode === "error" ? { message: "boom" } : null;
            json(res, { id: msg.id, error, result: { content: [{ type: "text", text: "ok" }] } });
        });
        expect(await callTool(origin, "t", {}, null)).toBe("ok"); // "error": null is not a failure
        mode = "sse";
        expect(await callTool(origin, "t", {}, null)).toBe("sse");
        mode = "error";
        await expect(callTool(origin, "t", {}, null)).rejects.toThrow("MCP error: boom");
        mode = "500";
        await expect(callTool(origin, "t", {}, null)).rejects.toThrow("MCP server responded 500");
        mode = "401";
        const err = await discoverTools(origin, null).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(McpAuthRequired);
        expect((err as McpAuthRequired).challenge).toBe('Bearer realm="x"');
    });

    /** A server must not be able to 30x our bearer token onto another origin;
     *  a 307 keeps the method and body, a 302 drops them. */
    it("redirects are followed by hand and strip credentials cross origin", async () => {
        const target = await mcpServer({ "tools/list": () => ({ tools: [{ name: "x" }] }) });
        const hop = await serve((_req, res) => void res.writeHead(307, { location: `${target.origin}/mcp` }).end());
        expect(await discoverTools(`${hop.origin}/mcp`, "secret-token")).toHaveLength(1);
        expect(hop.seen[0].headers.authorization).toBe("Bearer secret-token");
        for (const r of target.seen) expect(r.headers.authorization).toBeUndefined();
        expect(target.seen[0].method).toBe("POST");

        const loop = await serve((req, res) => void res.writeHead(302, { location: req.path }).end());
        await expect(discoverTools(loop.origin, null)).rejects.toThrow("too many redirects");
        expect(loop.seen).toHaveLength(6);
        expect(loop.seen[1].method).toBe("GET"); // 302 downgrades

        const off = await serve((_req, res) => void res.writeHead(302, { location: "file:///etc/passwd" }).end());
        await expect(discoverTools(off.origin, null)).rejects.toThrow("Server URL must be http or https");
    });

    it("reads the www-authenticate resource_metadata param, and PRM scopes win", async () => {
        const { origin, seen } = await serve((req, res) => {
            if (req.path === "/custom-prm")
                return json(res, { authorization_servers: [`${origin}/issuer`], scopes_supported: ["prm"] });
            if (req.path === "/.well-known/oauth-authorization-server/issuer")
                return json(res, {
                    authorization_endpoint: `${origin}/authorize`,
                    token_endpoint: `${origin}/token`,
                    scopes_supported: ["as"],
                });
            json(res, {}, 404);
        });
        const meta = await getAuthServerMeta(
            `${origin}/mcp`,
            `Bearer error="unauthorized", resource_metadata="${origin}/custom-prm"`,
        );
        expect(meta).toEqual({
            authorizationEndpoint: `${origin}/authorize`,
            tokenEndpoint: `${origin}/token`,
            registrationEndpoint: null,
            scope: "prm",
        });
        expect(seen[0].path).toBe("/custom-prm");

        // an empty param is no param: the well-known PRM paths, then the origin
        // as its own authorization server
        seen.length = 0;
        await expect(getAuthServerMeta(`${origin}/mcp`, 'resource_metadata=""')).rejects.toThrow(
            "MCP server requires auth but exposes no OAuth metadata",
        );
        expect(seen.map((r) => r.path)).toEqual([
            "/.well-known/oauth-protected-resource/mcp",
            "/.well-known/oauth-protected-resource",
            "/.well-known/oauth-authorization-server",
            "/.well-known/oauth-authorization-server",
            "/.well-known/openid-configuration",
            "/.well-known/openid-configuration",
        ]);
    });

    /** `expires_in` decides whether the set is ever refreshed: truthiness gates,
     *  arithmetic coerces — "3600" is an hour, numeric 0 is "unknown". */
    it("expires_in follows javascript truthiness and coercion", async () => {
        let expiresIn: unknown;
        const { origin, seen } = await serve((_req, res) =>
            json(res, { access_token: "at", refresh_token: "rt", expires_in: expiresIn }),
        );
        const refresh = () =>
            refreshTokens({ tokenUrl: `${origin}/token`, clientId: "c", clientSecret: null, refreshToken: "r", resource: "res" });
        for (const [raw, secs] of [[3600, 3600], ["3600", 3600], ["0", 0]] as const) {
            expiresIn = raw;
            const before = Date.now();
            const set = await refresh();
            expect(set.expiresAt! - before - secs * 1000, String(raw)).toBeLessThan(1000);
            expect(set.expiresAt! - before - secs * 1000).toBeGreaterThanOrEqual(0);
        }
        for (const none of [undefined, 0, null, "", "soon", true]) {
            expiresIn = none;
            expect((await refresh()).expiresAt, String(none)).toBeNull();
        }
        expect(seen[0].headers["content-type"]).toBe("application/x-www-form-urlencoded;charset=UTF-8");
        expect(Object.fromEntries(new URLSearchParams(seen[0].body))).toEqual({
            grant_type: "refresh_token",
            refresh_token: "r",
            client_id: "c",
            resource: "res",
        });
        expect(seen[0].headers.authorization).toBeUndefined(); // public client
    });

    /** The redirect flow end to end: discovery → registration with our redirect
     *  URI → authorize URL carrying state + S256 challenge → code exchange with
     *  the verifier and client_secret_basic. */
    it("begin and finish authorize", async () => {
        const { origin, seen } = await serve((req, res) => {
            if (req.path === "/.well-known/oauth-protected-resource/mcp")
                return json(res, { authorization_servers: [origin], scopes_supported: ["read", "write"] });
            if (req.path === "/.well-known/oauth-authorization-server")
                return json(res, {
                    authorization_endpoint: `${origin}/authorize?tenant=t1`,
                    token_endpoint: `${origin}/token`,
                    registration_endpoint: `${origin}/register`,
                });
            if (req.path === "/register") return json(res, { client_id: "cid", client_secret: "csec" }, 201);
            if (req.path === "/token") return json(res, { access_token: "at", expires_in: 60 });
            json(res, {}, 404);
        });
        const serverUrl = `${origin}/mcp`;
        const redirectUri = "https://saturn.test/api/mcp/oauth/callback";
        const { authorizeUrl, pending } = await beginAuthorize(serverUrl, "", redirectUri);

        const reg = JSON.parse(seen.find((r) => r.path === "/register")!.body);
        expect(reg).toMatchObject({ client_name: "Saturn", redirect_uris: [redirectUri], scope: "read write" });
        const q = new URL(authorizeUrl).searchParams;
        expect(q.get("tenant")).toBe("t1");
        expect(q.get("client_id")).toBe("cid");
        expect(q.get("redirect_uri")).toBe(redirectUri);
        expect(q.get("resource")).toBe(serverUrl);
        expect(q.get("scope")).toBe("read write");
        expect(q.get("state")).toBe(pending.state);
        expect(q.get("code_challenge")).toBe(codeChallenge(pending.verifier));
        expect(q.get("code_challenge_method")).toBe("S256");
        expect(pending).toMatchObject({ clientId: "cid", clientSecret: "csec", redirectUri });
        expect(pending.state).not.toBe(pending.verifier);

        const done = await finishAuthorize(serverUrl, pending, "the-code");
        expect(done).toMatchObject({
            clientId: "cid",
            clientSecret: "csec",
            meta: pending.meta,
            tokens: { accessToken: "at", refreshToken: null },
        });
        const token = seen.find((r) => r.path === "/token")!;
        expect(token.headers.authorization).toBe(`Basic ${Buffer.from("cid:csec").toString("base64")}`);
        expect(Object.fromEntries(new URLSearchParams(token.body))).toEqual({
            grant_type: "authorization_code",
            code: "the-code",
            redirect_uri: redirectUri,
            client_id: "cid",
            code_verifier: pending.verifier,
            resource: serverUrl,
        });
    });

    it("a server without dynamic registration cannot be authorized", async () => {
        const { origin } = await serve((req, res) =>
            req.path === "/.well-known/oauth-authorization-server"
                ? json(res, { authorization_endpoint: `${origin}/a`, token_endpoint: `${origin}/t` })
                : json(res, {}, 404),
        );
        await expect(beginAuthorize(origin, "", "https://saturn.test/cb")).rejects.toThrow(
            "MCP server needs a pre-registered OAuth client",
        );
        await expect(
            exchangeCode({
                tokenUrl: `${origin}/t`,
                clientId: "c",
                clientSecret: null,
                code: "x",
                redirectUri: "r",
                codeVerifier: "v",
                resource: "res",
            }),
        ).rejects.toThrow("Token request failed (404)");
    });
});

describe("mcp (hosted: the egress guard)", () => {
    // A public literal IP passes the guard without DNS; fetch is stubbed so no
    // request leaves the machine. Every URL fetch was asked for is recorded.
    function stubFetch(answer: (url: string) => Response): string[] {
        const urls: string[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
            const url = String(input);
            urls.push(url);
            return answer(url);
        });
        return urls;
    }

    it("a redirect to a private address is refused before it is fetched", async () => {
        const urls = stubFetch(() => new Response(null, { status: 307, headers: { location: "http://127.0.0.1:8765/mcp" } }));
        await expect(discoverTools("https://8.8.8.8/mcp", "tok")).rejects.toThrow("URL must point to a public host");
        expect(urls).toEqual(["https://8.8.8.8/mcp"]);
        // and the start hop itself, with no stub involved at all
        await expect(callTool("http://127.0.0.1:1/mcp", "t", {}, null)).rejects.toThrow("URL must point to a public host");
        expect(urls).toHaveLength(1);
    });

    it("discovery metadata pointing OAuth endpoints at private addresses is refused", async () => {
        // the PRM names the cloud-metadata address as its authorization server:
        // every AS candidate there is refused without egress
        const urls = stubFetch((url) =>
            url.includes("oauth-protected-resource")
                ? Response.json({ authorization_servers: ["http://169.254.169.254/latest"] })
                : new Response(null, { status: 404 }),
        );
        await expect(beginAuthorize("https://8.8.8.8/mcp", "", "https://saturn.test/cb")).rejects.toThrow(
            "MCP server requires auth but exposes no OAuth metadata",
        );
        expect(urls.some((u) => u.includes("169.254"))).toBe(false);

        // AS metadata aims the registration endpoint at loopback: refused, loudly
        vi.restoreAllMocks();
        const urls2 = stubFetch((url) =>
            url === "https://8.8.8.8/.well-known/oauth-authorization-server"
                ? Response.json({
                      authorization_endpoint: "https://8.8.8.8/authorize",
                      token_endpoint: "http://10.0.0.5/token",
                      registration_endpoint: "http://127.0.0.1:9/register",
                  })
                : new Response(null, { status: 404 }),
        );
        await expect(beginAuthorize("https://8.8.8.8/mcp", "", "https://saturn.test/cb")).rejects.toThrow(
            "URL must point to a public host",
        );
        expect(urls2.some((u) => u.includes("127.0.0.1"))).toBe(false);
        // ...and so is a token endpoint on a private address
        await expect(
            refreshTokens({ tokenUrl: "http://10.0.0.5/token", clientId: "c", clientSecret: "s", refreshToken: "r", resource: "x" }),
        ).rejects.toThrow("URL must point to a public host");
        expect(urls2.some((u) => u.includes("10.0.0.5"))).toBe(false);
    });
});
