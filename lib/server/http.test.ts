import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "@/lib/server/env";
import { assertPublicUrl, parseRequestUrl, send } from "@/lib/server/http";

// Serves one handler per successive request on loopback. Tests only — the
// sender must never touch the real network.
const servers: Server[] = [];
async function serve(...handlers: RequestListener[]): Promise<string> {
    let i = 0;
    const server = createServer((req, res) => handlers[i++](req, res));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(() => {
    for (const s of servers.splice(0)) s.close();
    vi.restoreAllMocks();
});

describe("http (self-hosted: the desktop's scheme-only policy)", () => {
    beforeEach(() => {
        env.selfHosted = true;
        return () => {
            env.selfHosted = false;
        };
    });

    /** The only thing the self-hosted policy refuses is a non-http scheme —
     *  including on a redirect hop, which is the case that matters. */
    it("request urls are scheme checked and otherwise local friendly", async () => {
        for (const ok of [
            "http://localhost:11434/api/generate", // ollama
            "http://192.168.1.50/", // NAS
            "https://homeassistant.local:8123/",
            "http://127.0.0.1:3000/x",
            "https://example.com/x",
        ]) {
            expect(() => parseRequestUrl(ok), ok).not.toThrow();
        }
        for (const bad of ["file:///etc/passwd", "ftp://example.com/x", "data:text/plain,hi", "not a url"]) {
            expect(() => parseRequestUrl(bad), bad).toThrow();
        }
        await expect(assertPublicUrl(new URL("http://127.0.0.1/"))).resolves.toBeUndefined();
        await expect(assertPublicUrl(new URL("http://localhost/"))).resolves.toBeUndefined();
    });

    it("rejects bad config before any socket", async () => {
        await expect(send({ url: "https://example.com", method: "TRACE" })).rejects.toThrow(
            'unsupported method "TRACE"',
        );
        await expect(send({ url: "" })).rejects.toThrow("url is empty");
        await expect(send({ url: "https://x.test", headers: "[]" })).rejects.toThrow(
            "headers must be a JSON object",
        );
        await expect(send({ url: "https://x.test", headers: '{"x-a":"a\\r\\nb"}' })).rejects.toThrow("line break");
        await expect(send({ url: "https://x.test", headers: '{"bad name":"v"}' })).rejects.toThrow(
            "invalid header name",
        );
    });

    it("drops client-owned headers and sends the user's over the defaults", async () => {
        const url = await serve((req, res) => res.end(JSON.stringify(req.headers)));
        const out = JSON.parse(
            await send({ url, headers: '{"Host":"evil","X-Ok":"1","User-Agent":"mine"}' }),
        );
        const seen = JSON.parse(out.body);
        expect(seen.host).toBe(new URL(url).host); // not "evil"
        expect(seen["x-ok"]).toBe("1");
        expect(seen["user-agent"]).toBe("mine");
        expect(seen.accept).toBe("*/*");
    });

    it("the run's stop cuts a hanging request short", async () => {
        const url = await serve(() => {}); // never answers
        const stop = new AbortController();
        setTimeout(() => stop.abort(), 50);
        const t = Date.now();
        await expect(send({ url }, stop.signal)).rejects.toThrow("http request:");
        expect(Date.now() - t).toBeLessThan(5_000); // not the 15s hop timeout
    });

    it("reads a json response", async () => {
        const url = await serve((_req, res) => {
            res.writeHead(201, { "content-type": "application/json" });
            res.end('{"z":1e3,"a":"hi"}');
        });
        // the whole string is the node's `response` value output: key order and
        // number rendering are observable
        expect(await send({ url: `${url}/` })).toBe(
            '{"status":"201","contentType":"application/json","body":{"z":1000,"a":"hi"}}',
        );
    });

    it("caps the body and marks it truncated", async () => {
        const url = await serve((_req, res) => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end("x".repeat(1_048_576 + 10));
        });
        const out = JSON.parse(await send({ url }));
        expect(out.body).toHaveLength(16_384);
        expect(out.truncated).toBe("true");
    });

    /** The reason the redirect loop is hand-driven: hop 2 must be re-validated. */
    it("redirect hops are revalidated", async () => {
        const url = await serve((_req, res) => {
            res.writeHead(302, { location: "file:///etc/passwd" });
            res.end();
        });
        await expect(send({ url: `${url}/` })).rejects.toThrow(
            /^http request: Server URL must be http or https$/,
        );
    });

    /** A transport failure must not echo the request URL back into the run
     *  log: `{{var:…}}` substitutes plaintext into the url before the request
     *  is built. */
    it("a failed request never echoes the url", async () => {
        // bind then close -> a port with nothing listening (connection refused)
        const dead = await serve();
        servers.pop()!.close();
        const url = `${dead}/v1?api_key=sk-SUPER-SECRET`;
        const err = await send({ url }).catch((e: Error) => e.message);
        expect(err).toMatch(/^http request: /);
        expect(err).not.toContain("sk-SUPER-SECRET");
        expect(err).not.toContain(url);
    });

    /** A relative Location resolves against the current hop, and the second
     *  hop is a normal request. */
    it("follows a same-origin redirect", async () => {
        const url = await serve(
            (_req, res) => {
                res.writeHead(301, { location: "/next" });
                res.end();
            },
            (req, res) => {
                res.writeHead(200, { "content-type": "text/plain" });
                res.end(req.url === "/next" ? "final" : "wrong path");
            },
        );
        const out = JSON.parse(await send({ url: `${url}/start` }));
        expect(out.status).toBe("200");
        expect(out.body).toBe("final");
    });

    /** reqwest turned URL credentials into Basic auth on every hop; fetch
     *  refuses the URL. A relative redirect keeps them, as `Url::join` did. */
    it("sends credentials in the URL as Basic auth", async () => {
        const auth = (req: { headers: { authorization?: string } }) => req.headers.authorization ?? "none";
        const url = await serve(
            (req, res) => {
                res.writeHead(302, { location: `/next?first=${encodeURIComponent(auth(req))}` });
                res.end();
            },
            (req, res) => res.end(`${req.url} ${auth(req)}`),
        );
        const out = JSON.parse(await send({ url: url.replace("://", "://alice:s%40cret@") }));
        const basic = `Basic ${Buffer.from("alice:s@cret").toString("base64")}`;
        expect(out.body).toBe(`/next?first=${encodeURIComponent(basic)} ${basic}`);
    });

    it("names fetch's bad-port refusal", async () => {
        expect(await send({ url: "http://127.0.0.1:6000/" }).catch((e: Error) => e.message)).toBe(
            "http request: port blocked by the server's HTTP client",
        );
    });

    it("strips credentials on a cross-origin redirect", async () => {
        const other = await serve((req, res) => res.end(String(req.headers.authorization ?? "none")));
        const url = await serve(
            (req, res) => {
                res.writeHead(307, { location: `${other}/${req.headers.authorization ? "had" : "no"}` });
                res.end();
            },
        );
        const out = JSON.parse(await send({ url, headers: '{"Authorization":"Bearer sk-x"}' }));
        expect(out.body).toBe("none");
    });
});

describe("assertPublicUrl (hosted: SATURN_SELF_HOSTED unset)", () => {
    beforeEach(() => {
        env.selfHosted = false;
    });

    it("refuses literal non-public addresses, v4, v6 and v4-mapped v6", async () => {
        for (const bad of [
            "http://127.0.0.1/",
            "http://10.1.2.3/",
            "http://172.16.0.1/",
            "http://192.168.1.50/",
            "http://169.254.169.254/latest/meta-data/", // cloud metadata
            "http://100.100.100.200/", // CGNAT (Alibaba metadata)
            "http://0.0.0.0/",
            "http://2130706433/", // 127.0.0.1 as one integer — URL normalizes it
            "http://[::1]/",
            "http://[::]/",
            "http://[fe80::1]/",
            "http://[fd00:ec2::254]/", // unique-local (AWS v6 metadata)
            "http://[::ffff:127.0.0.1]/", // IPv4-mapped, dotted
            "http://[::ffff:a9fe:a9fe]/", // IPv4-mapped 169.254.169.254, hex
            "http://[64:ff9b::7f00:1]/", // NAT64 of 127.0.0.1
        ]) {
            await expect(assertPublicUrl(new URL(bad)), bad).rejects.toThrow("URL must point to a public host");
        }
        for (const ok of ["http://93.184.216.34/", "https://[2606:4700:4700::1111]/"]) {
            await expect(assertPublicUrl(new URL(ok)), ok).resolves.toBeUndefined();
        }
    });

    it("resolves names: localhost is loopback", async () => {
        await expect(assertPublicUrl(new URL("http://localhost:3000/"))).rejects.toThrow(
            "Host resolves to a non-public address",
        );
    });

    it("guards the first hop before any socket opens", async () => {
        let hits = 0;
        const url = await serve((_req, res) => {
            hits++;
            res.end("reached");
        });
        await expect(send({ url })).rejects.toThrow(/^http request: URL must point to a public host$/);
        expect(hits).toBe(0);
    });

    /** A public host 30x-ing onto the metadata endpoint is the hole the manual
     *  redirect loop exists to close. */
    it("guards every redirect hop", async () => {
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValue(
                new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } }),
            );
        await expect(send({ url: "http://93.184.216.34/" })).rejects.toThrow(
            /^http request: URL must point to a public host$/,
        );
        expect(fetchSpy).toHaveBeenCalledTimes(1); // the second hop never left
    });
});
