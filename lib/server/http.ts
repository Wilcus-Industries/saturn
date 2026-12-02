// The http-request node's sender, and the URL policy it shares with the MCP
// client. Port of the desktop app's http.rs.
//
// Two layers:
//   - `parseRequestUrl` is scheme-only, sync and resolver-free, so a save-time
//     check can use it.
//   - `assertPublicUrl` is the egress guard: every URL here arrives from an
//     untrusted account, so it must not reach loopback, private, link-local,
//     CGNAT, unique-local or cloud-metadata addresses. It resolves DNS and
//     checks every address. There is no mode that turns it off.
//
// Both run on the first hop AND on every redirect hop — redirects are followed
// by hand (`redirect: "manual"`), because fetch's own follower would chase a 30x
// onto file:/data: or, here, from a public host onto 169.254.169.254.

import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { unescape } from "node:querystring";
import { errMsg } from "@/lib/server/util";

const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];
export const MAX_URL = 2048;
const MAX_HEADERS = 20;
const MAX_HEADER_VALUE = 2048;
const MAX_REQUEST_BODY = 65_536;
const MAX_REDIRECTS = 5;
const MAX_RESPONSE_BYTES = 1_048_576; // 1 MiB read cap
const MAX_RESULT_BODY = 16_384; // chars of raw body kept in the result
const TOTAL_DEADLINE_MS = 20_000;
const SEND_TIMEOUT_MS = 15_000;
// hop-by-hop / length headers the client owns — a caller must not set them
const FORBIDDEN_HEADERS = [
    "host",
    "content-length",
    "transfer-encoding",
    "connection",
    "upgrade",
    "expect",
    "accept-encoding",
];
const REDIRECT_STATUS = [301, 302, 303, 307, 308];
const HEADER_NAME = /^[a-z0-9!#$%&'*+.^_`|~-]{1,64}$/i;

/**
 * The first layer of the URL policy for the http-request node **and** the MCP
 * client: scheme only. Private addresses, plain http and localhost all pass
 * *here* — refusing them is `assertPublicUrl`'s job, at fetch time, because it
 * needs DNS.
 *
 * Called on every redirect hop: a 302 must not be able to walk the request off
 * http(s) entirely (file:, data:, ftp:). Sync and resolver-free, so a save-time
 * check (registry) can use it too.
 */
export function parseRequestUrl(raw: string): URL {
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        throw new Error("Invalid server URL");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error("Server URL must be http or https");
    }
    return url;
}

// --- the hosted egress guard -----------------------------------------------

const BLOCKED = new BlockList();
// IPv4 special-use / private ranges (RFC 5735 / 6598 / 1918)
for (const [net, prefix] of [
    ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
    ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
    ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
    ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) {
    BLOCKED.addSubnet(net, prefix, "ipv4");
}
// IPv6 special-use ranges. ::ffff:0:0/96 (IPv4-mapped) must NOT be listed:
// BlockList canonicalizes plain IPv4 as mapped-v6 internally, so that subnet
// would match every IPv4 address and block all IPv4-only hosts. Mapped
// literals are still safe — BlockList checks them against the v4 rules
// (dotted and hex forms alike), so ::ffff:127.0.0.1 stays blocked.
BLOCKED.addAddress("::", "ipv6"); // unspecified
BLOCKED.addAddress("::1", "ipv6"); // loopback
for (const [net, prefix] of [
    ["64:ff9b::", 96], // NAT64
    ["100::", 64], // discard-only
    ["fc00::", 7], // unique-local (incl. fd00:ec2::254, the AWS v6 metadata)
    ["fe80::", 10], // link-local
    ["ff00::", 8], // multicast
    ["2001:db8::", 32], // documentation
] as const) {
    BLOCKED.addSubnet(net, prefix, "ipv6");
}

function ipBlocked(ip: string): boolean {
    const fam = isIP(ip);
    if (fam === 0) return true; // unparseable → refuse
    return BLOCKED.check(ip, fam === 4 ? "ipv4" : "ipv6");
}

/**
 * A test seam and nothing else: no environment variable, setting or request
 * sets it, so in a running server it is always false. The suites that drive the
 * guarded paths against a loopback peer flip it for the length of a test.
 */
export const egress = { allowPrivateForTests: false };

/**
 * The egress guard: every address `url`'s host resolves to must be public.
 * Call it after `parseRequestUrl`, on every hop, right before the fetch.
 */
export async function assertPublicUrl(url: URL): Promise<void> {
    if (egress.allowPrivateForTests) return;
    // bracketed IPv6 hostnames arrive from URL.hostname as "[::1]"
    const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
    if (isIP(host) !== 0) {
        if (ipBlocked(host)) throw new Error("URL must point to a public host");
        return;
    }
    // ponytail: DNS rebinding is residual — fetch resolves the name again, so a
    // host that answers public here and private a moment later gets through. Pin
    // the checked address into the connection (an undici dispatcher with a
    // custom `lookup`) if hosted Saturn ever faces a targeted attacker.
    let addrs: { address: string }[];
    try {
        addrs = await lookup(host, { all: true });
    } catch {
        throw new Error("Could not resolve host");
    }
    if (addrs.length === 0 || addrs.some((a) => ipBlocked(a.address))) {
        throw new Error("Host resolves to a non-public address");
    }
}

// --- transport plumbing ----------------------------------------------------

/**
 * reqwest's `extract_authority`, which the Rust got on every hop for free:
 * credentials in the URL leave it and become this hop's `authorization: Basic`
 * (percent-decoded, leniently). fetch refuses such a URL outright. A header the
 * caller set wins; `url` itself keeps its userinfo, so a relative redirect
 * resolved against it inherits the credentials, as `Url::join` did.
 */
export function splitCredentials(url: URL, headers: Record<string, string>): [URL, Record<string, string>] {
    if (!url.username && !url.password) return [url, headers];
    const bare = new URL(url);
    bare.username = bare.password = "";
    const basic = Buffer.from(`${unescape(url.username)}:${unescape(url.password)}`).toString("base64");
    return [bare, { authorization: `Basic ${basic}`, ...headers }];
}

/**
 * A transport failure, rendered WITHOUT the request URL or a header value.
 *
 * This is a secret leak, not cosmetics: every one of these strings ends up in
 * `workflow_run.error` and the persisted `workflow_run.log`, and a request
 * routinely carries a secret — a Telegram bot token rides in the URL path,
 * `{{var:…}}` substitutes plaintext into an http node's query string, and a
 * Discord bot token sits in the authorization header. fetch rejects a network
 * failure as a bare "fetch failed" with the useful part (ECONNREFUSED, a TLS
 * error) on `cause`, which names at most a host; a request it refuses to build
 * is a cause-less TypeError that quotes the offending header value verbatim, so
 * that one is never echoed. A timeout reads "timed out" (the Rust checked
 * `is_timeout()` at every call site before reaching for this). Every fetch
 * error in lib/server goes through here.
 */
export function netError(e: unknown): string {
    const err = e as { name?: string; cause?: { name?: string } } | null;
    if (err?.name === "TimeoutError" || err?.cause?.name === "ConnectTimeoutError") return "timed out";
    if (err?.cause === undefined) return "builder error";
    // fetch's WHATWG bad-port list (6000, 5060, 10080, …), which reqwest never had
    return errMsg(err.cause) === "bad port" ? "port blocked by the server's HTTP client" : errMsg(err.cause);
}

/**
 * Reads at most `max` bytes of a response body and cancels the rest, so a huge
 * or endless body cannot exhaust memory. `truncated` says there was more.
 */
export async function readCapped(res: Response, max: number): Promise<{ bytes: Buffer; truncated: boolean }> {
    const chunks: Uint8Array[] = [];
    let n = 0;
    const reader = res.body?.getReader();
    while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        n += value.byteLength;
        if (n > max) {
            await reader.cancel().catch(() => {});
            break;
        }
    }
    const all = Buffer.concat(chunks);
    return { bytes: all.subarray(0, max), truncated: all.length > max };
}

/**
 * A GET of a URL an account chose, carrying no credential of any kind, so a
 * redirect has nothing to leak. Both URL checks run on every hop; `timeoutMs`
 * bounds every hop and the caller's body read together. Read the body through
 * `readCapped`.
 */
export async function guardedGet(startUrl: string, timeoutMs: number): Promise<Response> {
    const signal = AbortSignal.timeout(timeoutMs);
    let current = startUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const url = parseRequestUrl(current);
        await assertPublicUrl(url);
        let res: Response;
        try {
            res = await fetch(url, { headers: { accept: "*/*", "user-agent": "saturn/1.0" }, redirect: "manual", signal });
        } catch (e) {
            throw new Error(netError(e));
        }
        const location = REDIRECT_STATUS.includes(res.status) ? res.headers.get("location") : null;
        if (location === null) return res;
        await res.body?.cancel().catch(() => {});
        try {
            current = new URL(location, url).toString();
        } catch {
            throw new Error("invalid redirect location");
        }
    }
    throw new Error("too many redirects");
}

// --- headers ---------------------------------------------------------------

/**
 * Parses the headers textarea into lowercased keys. Lowercasing collapses
 * case-insensitive header names, making the forbidden-strip and the "user's
 * value wins over defaults" checks trivial.
 */
function parseHeaders(raw: string): Record<string, string> {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    let parsed: unknown;
    try {
        parsed = JSON.parse(trimmed);
    } catch {
        throw new Error("headers must be a JSON object");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("headers must be a JSON object");
    }
    const entries = Object.entries(parsed);
    if (entries.length > MAX_HEADERS) throw new Error(`too many headers (max ${MAX_HEADERS})`);
    const out: Record<string, string> = {};
    for (const [name, value] of entries) {
        if (typeof value !== "string") throw new Error(`header "${name}" must be a string`);
        if (!HEADER_NAME.test(name)) throw new Error(`invalid header name "${name}"`);
        if (value.length > MAX_HEADER_VALUE) throw new Error(`header "${name}" value is too long`);
        if (/[\r\n]/.test(value)) throw new Error(`header "${name}" value has a line break`);
        const lower = name.toLowerCase();
        if (FORBIDDEN_HEADERS.includes(lower)) continue; // the client controls these
        out[lower] = value;
    }
    return out;
}

// --- the sender ------------------------------------------------------------

/**
 * One outbound HTTP request. Non-2xx responses are data (the user branches on
 * `status` with an if node), not errors. Throws a user-facing message prefixed
 * "http request: " so the console and the run log can render it.
 */
export async function send(config: Record<string, string>, signal: AbortSignal | null = null): Promise<string> {
    try {
        return await sendInner(config, signal);
    } catch (e) {
        throw new Error(`http request: ${errMsg(e)}`);
    }
}

async function sendInner(config: Record<string, string>, signal: AbortSignal | null): Promise<string> {
    const get = (k: string) => config[k] ?? "";

    const method = get("method").trim().toUpperCase() || "GET";
    if (!HTTP_METHODS.includes(method)) throw new Error(`unsupported method "${method}"`);
    const startUrl = get("url").trim();
    if (!startUrl) throw new Error("url is empty");
    if (startUrl.length > MAX_URL) throw new Error("url is too long");
    const headers = parseHeaders(get("headers"));

    // body rides non-GET requests only; a GET body is silently dropped
    let body: string | undefined;
    if (method !== "GET") {
        const raw = get("body");
        if (raw.length > MAX_REQUEST_BODY) throw new Error("body is too large");
        if (raw) {
            headers["content-type"] ??= "application/json";
            body = raw;
        }
    }
    // defaults sit UNDER the user's headers (theirs already occupy the key)
    headers.accept ??= "*/*";
    headers["user-agent"] ??= "saturn-workflow/1.0";

    const deadline = Date.now() + TOTAL_DEADLINE_MS;
    let current = startUrl;
    let curMethod = method;
    let curBody = body;
    // every hop either assigns it or throws
    let res!: Response;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error("timed out");
        const url = parseRequestUrl(current);
        await assertPublicUrl(url);
        const [target, hopHeaders] = splitCredentials(url, headers);
        try {
            res = await fetch(target, {
                method: curMethod,
                headers: hopHeaders,
                body: curMethod === "GET" ? undefined : curBody,
                redirect: "manual",
                // bounds this hop, including the final body read below; the
                // run's stop button cuts it short too
                signal: AbortSignal.any([AbortSignal.timeout(Math.min(remaining, SEND_TIMEOUT_MS)), ...(signal ? [signal] : [])]),
            });
        } catch (e) {
            throw new Error(netError(e));
        }

        if (!REDIRECT_STATUS.includes(res.status)) break;
        const location = res.headers.get("location");
        if (location === null) break; // a 30x without Location is just the response
        await res.body?.cancel().catch(() => {});
        if (hop === MAX_REDIRECTS) throw new Error("too many redirects");
        let next: URL;
        try {
            next = new URL(location, url);
        } catch {
            throw new Error("invalid redirect location");
        }
        // credentials never follow a cross-origin redirect (mirrors the fetch
        // spec's Authorization strip — a service must not be able to 30x a
        // wired bearer token onto a foreign host)
        if (next.origin !== url.origin) {
            delete headers.authorization;
            delete headers.cookie;
        }
        current = next.toString();
        // 301/302/303 downgrade the method to GET and drop the request body
        if (res.status === 301 || res.status === 302 || res.status === 303) {
            curMethod = "GET";
            curBody = undefined;
            delete headers["content-type"];
        }
    }

    const status = res.status;
    const contentType = res.headers.get("content-type") ?? "";

    // read capped at 1 MiB so a huge body cannot exhaust memory
    let read: { bytes: Buffer; truncated: boolean };
    try {
        read = await readCapped(res, MAX_RESPONSE_BYTES);
    } catch (e) {
        throw new Error(netError(e));
    }
    let truncated = read.truncated;
    const text = read.bytes.toString("utf8");

    // embed a parsed JSON body when whole (single-extract UX), else raw text
    let outBody: unknown;
    if (contentType.toLowerCase().includes("json") && !truncated) {
        try {
            const parsed: unknown = JSON.parse(text);
            if (typeof parsed === "object" && parsed !== null) outBody = parsed;
        } catch {
            // not valid JSON — fall through to raw text
        }
    }
    if (outBody === undefined) {
        outBody = text;
        if (text.length > MAX_RESULT_BODY) {
            outBody = text.slice(0, MAX_RESULT_BODY);
            truncated = true;
        }
    }

    // key order is part of the node's `response` value output
    return JSON.stringify({
        status: String(status),
        contentType,
        body: outBody,
        ...(truncated ? { truncated: "true" } : {}),
    });
}
