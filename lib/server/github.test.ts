import { afterEach, describe, expect, it, vi } from "vitest";
import { type EventSubscription, MAX_EVENT_PAYLOAD } from "@/lib/server/events";
import {
    apply,
    buildIssue,
    buildPush,
    classify,
    dispatchPayload,
    FIRST_BACKOFF_MS,
    fresh,
    freshBuilt,
    GUARD_BODY_CHARS,
    linkLastPage,
    loadCursor,
    MAX_BACKOFF_MS,
    MAX_POLL_S,
    NOT_FOUND_RETRY_MS,
    parseUtcMs,
    pollable,
    pollInterval,
    Poller,
    POLL_S,
    RATE_LIMIT_MAX_SLEEP_MS,
    RATE_LIMIT_MIN_SLEEP_MS,
    request,
    type Res,
    type Resource,
    sampleItem,
    samplePayload,
    saveCursor,
    subWantsEvent,
    text,
    validBranch,
    validRepo,
    validSha,
    validToken,
} from "@/lib/server/github";
import { testUser } from "@/lib/server/testing";

/** The fixture clock: one minute after the `2026-07-18T12:34:56Z` the payload
 *  fixtures carry, so the age guard passes everywhere and those assertions stay
 *  about payload shape. Real time would make them expire. */
const now = () => parseUtcMs("2026-07-18T12:35:56Z")!;

function res(status: number, headers: Record<string, string>, body: string): Res {
    return { status, headers: new Headers(headers), body };
}

afterEach(() => vi.restoreAllMocks());

describe("github poller", () => {
    /** A 401 with no PAT set must not retire the empty token: `pollUser` skips a
     *  user when `deadToken.get(userId) === token`, so tombstoning `""` would stop
     *  every GitHub watch of that user while the settings UI still reported no
     *  PAT configured — nothing would look wrong and nothing would ever fire. */
    it("an unauthenticated 401 does not tombstone every watch", () => {
        const p = new Poller();
        p.tombstone("u1", "");
        expect(p.deadToken.has("u1")).toBe(false);
        p.tombstone("u1", "ghp_realtoken");
        expect(p.deadToken.get("u1")).toBe("ghp_realtoken");
        expect(p.deadToken.has("u2"), "one user's dead PAT is not another's").toBe(false);
    });

    it("star watches are not polled without a token", () => {
        expect(pollable("github-star", ""), "would burn the whole anonymous budget").toBe(false);
        expect(pollable("github-star", "ghp_0123456789abcdefghij")).toBe(true);
        for (const r of ["github-push", "github-issue", "github-pr", "github-release"] as Resource[]) {
            expect(pollable(r, ""), `${r} polls fine unauthenticated`).toBe(true);
        }
    });

    /** `repo` and `branch` are spliced into a URL path, so this is the SSRF
     *  guard. Every rejection below is a request that would otherwise have gone
     *  somewhere other than the repo the user named. */
    it("the path validators reject hostile input", () => {
        expect(validRepo("octocat/hello-world")).toBe(true);
        expect(validRepo("a/b")).toBe(true);
        expect(validRepo("o.rg/re.po-1_2")).toBe(true);
        for (const bad of [
            "../../etc/passwd",
            "octocat/../../secrets",
            "octocat/..",
            "../hello",
            "./hello",
            "octocat/hello/world",
            "octocat%2f..%2fadmin",
            "octocat/hello?x=1",
            "octocat/hello#frag",
            "octocat/hello world",
            "octocat/hello\r\nx: y",
            "octocat",
            "/hello",
            "octocat/",
            "",
            `${"o".repeat(61)}/repo`,
            `owner/${"r".repeat(121)}`,
        ]) {
            expect(validRepo(bad), bad).toBe(false);
        }

        // branches legitimately contain "/", so the guard runs per segment
        expect(validBranch("main")).toBe(true);
        expect(validBranch("feature/retries")).toBe(true);
        expect(validBranch("release-1.2.x")).toBe(true);
        for (const bad of [
            "../main",
            "feature/../../main",
            "feature/..",
            "/main",
            "main/",
            "a//b",
            "main?x=1",
            "main#f",
            "main%2f..",
            "main branch",
            "",
            "b".repeat(256),
        ]) {
            expect(validBranch(bad), bad).toBe(false);
        }

        // the token only ever rides in a header, but a sentinel left literal in
        // the field must never travel as one
        expect(validToken(`github_pat_${"A1b2".repeat(20)}`)).toBe(true);
        expect(validToken("ghp_0123456789abcdefghij")).toBe(true);
        expect(validToken("{{var:3f1a2b4c-0000-4000-8000-000000000001}}")).toBe(false);
        expect(validToken("short")).toBe(false);
        expect(validToken("has spaces in it here")).toBe(false);
        expect(validToken("has\r\nCRLF\r\ninjection!!")).toBe(false);
        expect(validToken("")).toBe(false);

        expect(validSha("0f7a2c9e5c8d4b1a9e3f6d2c8b7a5e4d3c2b1a09")).toBe(true);
        expect(validSha("0f7a2c9")).toBe(true);
        expect(validSha("0F7A2C9"), "uppercase would still be a different path").toBe(false);
        expect(validSha("0f7a2c")).toBe(false);
        expect(validSha("0f7a2c9...master")).toBe(false);
    });

    /** The payload shape every existing workflow destructures. Key order is
     *  observable — the `payload` port hands the graph this exact string — so
     *  these are compared whole, not field by field. */
    it("the five parsers produce the documented payload", () => {
        // --- push: /git/refs/heads/main, the single-object form ---------------
        const refs = {
            ref: "refs/heads/main",
            object: { sha: "0f7a2c9e5c8d4b1a9e3f6d2c8b7a5e4d3c2b1a09", type: "commit" },
        };
        const prev = "9b1d3f7e6a5c4d3b2a1f0e9d8c7b6a5f4e3d2c1b";
        let [cursor, built] = apply("github-push", "octocat/hello-world", "main", refs, prev, now());
        expect(cursor).toBe("0f7a2c9e5c8d4b1a9e3f6d2c8b7a5e4d3c2b1a09");
        expect(dispatchPayload(built[0])).toBe(
            `{"repo":"octocat/hello-world","ref":"refs/heads/main","branch":"main","pusher":"","commitCount":"0","headSha":"0f7a2c9e5c8d4b1a9e3f6d2c8b7a5e4d3c2b1a09","beforeSha":"9b1d3f7e6a5c4d3b2a1f0e9d8c7b6a5f4e3d2c1b","messages":[],"compareUrl":"https://github.com/octocat/hello-world/compare/9b1d3f7e6a5c4d3b2a1f0e9d8c7b6a5f4e3d2c1b...0f7a2c9e5c8d4b1a9e3f6d2c8b7a5e4d3c2b1a09","timestamp":""}`,
        );
        // the designer's sample is this same builder over the same input
        expect(samplePayload("github-push")).toBe(dispatchPayload(built[0]));
        // the legacy refs endpoint prefix-matches: "main" also returns "main-2",
        // and taking the first element would track the wrong branch forever
        const prefixMatch = [
            { ref: "refs/heads/main-2", object: { sha: "1111111111111111111111111111111111111111" } },
            { ref: "refs/heads/main", object: { sha: "2222222222222222222222222222222222222222" } },
        ];
        [cursor] = apply("github-push", "o/r", "main", prefixMatch, prev, now());
        expect(cursor).toBe("2222222222222222222222222222222222222222");
        // a branch that is not in the response at all is a shape error, not a
        // silent no-op that would strand the cursor
        expect(() => apply("github-push", "o/r", "nope", prefixMatch, prev, now())).toThrow("no refs/heads/nope");

        // --- issue ------------------------------------------------------------
        [cursor, built] = apply("github-issue", "octocat/hello-world", "", [sampleItem("github-issue")], "16", now());
        expect(cursor).toBe("17");
        expect(dispatchPayload(built[0])).toBe(
            `{"repo":"octocat/hello-world","number":"17","title":"Crash when input is empty","body":"Steps to reproduce: run with no arguments…","author":"ada","labels":["bug"],"url":"https://github.com/octocat/hello-world/issues/17","timestamp":"2026-07-18T12:34:56Z"}`,
        );
        expect(samplePayload("github-issue")).toBe(dispatchPayload(built[0]));
        // the issues endpoint lists pull requests too — a github-issue node must
        // not fire for one, but the cursor still has to advance past it
        const withPr = [
            { number: 18, title: "a PR", pull_request: { url: "…" }, user: {} },
            { number: 17, title: "an issue", user: { login: "ada" } },
        ];
        [cursor, built] = apply("github-issue", "o/r", "", withPr, "16", now());
        expect(cursor, "the cursor must ack the PR it filtered out").toBe("18");
        expect(built.length).toBe(1);
        expect(text(built[0].fields, "title")).toBe("an issue");

        // --- pr ---------------------------------------------------------------
        [, built] = apply("github-pr", "octocat/hello-world", "", [sampleItem("github-pr")], "41", now());
        expect(dispatchPayload(built[0])).toBe(
            `{"repo":"octocat/hello-world","number":"42","title":"Add retry logic to the fetcher","body":"Retries transient failures up to 3 times.","author":"ada","sourceBranch":"feature/retries","targetBranch":"main","draft":"false","url":"https://github.com/octocat/hello-world/pull/42","timestamp":"2026-07-18T12:34:56Z"}`,
        );
        expect(samplePayload("github-pr")).toBe(dispatchPayload(built[0]));

        // --- release ----------------------------------------------------------
        [cursor, built] = apply(
            "github-release",
            "octocat/hello-world",
            "",
            [sampleItem("github-release")],
            "148038731",
            now(),
        );
        expect(cursor).toBe("148038732");
        expect(dispatchPayload(built[0])).toBe(
            `{"repo":"octocat/hello-world","tag":"v1.2.0","name":"1.2.0","body":"Highlights: retry logic, faster startup.","author":"ada","prerelease":"false","url":"https://github.com/octocat/hello-world/releases/tag/v1.2.0","timestamp":"2026-07-18T12:34:56Z"}`,
        );
        expect(samplePayload("github-release")).toBe(dispatchPayload(built[0]));
        // A draft dispatches nothing AND must not be acked: acking it would put
        // its id under the cursor and the publish could never be `id > cursor`.
        const drafts = [{ id: 148_038_733, tag_name: "v1.3.0", draft: true }];
        [cursor, built] = apply("github-release", "o/r", "", drafts, "148038732", now());
        expect([cursor, built.length], "a draft must not be acked").toEqual(["148038732", 0]);
        // …and publishing that same draft, id unchanged, now fires
        const published = [{ id: 148_038_733, tag_name: "v1.3.0", draft: false, published_at: "2026-07-19T09:00:00Z" }];
        [cursor, built] = apply("github-release", "o/r", "", published, cursor, now());
        expect(cursor).toBe("148038733");
        expect(built.length, "publishing a draft must fire github-release").toBe(1);
        expect(text(built[0].fields, "tag")).toBe("v1.3.0");

        // --- star -------------------------------------------------------------
        const stars = [
            { starred_at: "2026-07-18T12:00:00Z", user: { login: "grace" } },
            sampleItem("github-star"),
        ];
        [cursor, built] = apply("github-star", "octocat/hello-world", "", stars, "2026-07-18T12:00:00Z", now());
        expect(cursor).toBe("2026-07-18T12:34:56Z");
        expect(built.length, "the star at the cursor must not re-deliver").toBe(1);
        expect(dispatchPayload(built[0])).toBe(`{"repo":"octocat/hello-world","user":"ada","timestamp":"2026-07-18T12:34:56Z"}`);
        expect(samplePayload("github-star")).toBe(dispatchPayload(built[0]));

        // an oversized body is re-sliced, never dropped: the delivery has to
        // survive ingestEvent's MAX_EVENT_PAYLOAD check
        const huge = [{ number: 1, body: "x".repeat(MAX_EVENT_PAYLOAD * 2) }];
        [, built] = apply("github-issue", "o/r", "", huge, "0", now());
        const out = dispatchPayload(built[0]);
        expect(out.length).toBeLessThanOrEqual(MAX_EVENT_PAYLOAD);
        expect(out).toContain("x".repeat(GUARD_BODY_CHARS));
    });

    /** Saving a workflow must not replay the repo's history, and the poll after
     *  that must deliver every new item exactly once, oldest-first. */
    it("the first poll baselines and the second only dispatches what is new", () => {
        const feed = (numbers: number[]) => numbers.map((n) => ({ number: n, title: `issue ${n}`, user: {} }));

        let [cursor, built] = apply("github-issue", "o/r", "", feed([17, 16, 15]), null, now());
        expect(cursor).toBe("17");
        expect(built, "the baseline poll replayed history").toEqual([]);

        [cursor, built] = apply("github-issue", "o/r", "", feed([17, 16, 15]), cursor, now());
        expect([cursor, built.length]).toEqual(["17", 0]);

        [cursor, built] = apply("github-issue", "o/r", "", feed([19, 18, 17, 16]), cursor, now());
        expect(cursor).toBe("19");
        expect(
            built.map((b) => text(b.fields, "title")),
            "GitHub lists newest-first, we deliver oldest-first",
        ).toEqual(["issue 18", "issue 19"]);

        [, built] = apply("github-issue", "o/r", "", feed([19, 18]), cursor, now());
        expect(built).toEqual([]);

        // an empty first page baselines at 0 rather than replaying later
        [cursor, built] = apply("github-pr", "o/r", "", [], null, now());
        expect([cursor, built.length]).toEqual(["0", 0]);

        // push and star baseline the same way
        const refs = { ref: "refs/heads/main", object: { sha: "aaaaaaa" } };
        [cursor, built] = apply("github-push", "o/r", "main", refs, null, now());
        expect([cursor, built.length]).toEqual(["aaaaaaa", 0]);
        [, built] = apply("github-push", "o/r", "main", refs, cursor, now());
        expect(built, "an unchanged head must not re-deliver").toEqual([]);
        const stars = [{ starred_at: "2026-01-01T00:00:00Z", user: { login: "ada" } }];
        [cursor, built] = apply("github-star", "o/r", "", stars, null, now());
        expect([cursor, built.length]).toEqual(["2026-01-01T00:00:00Z", 0]);
    });

    /** The age guard: skipping has to mean "acked, not delivered", because
     *  leaving the backlog unacked would re-evaluate the same page forever. */
    it("stale events are acked but never dispatched", () => {
        expect(parseUtcMs("2026-07-18T12:34:56Z")).toBe(1_784_378_096_000);
        expect(parseUtcMs("2026-07-18T12:34:56.789Z")).toBe(1_784_378_096_000);
        expect(parseUtcMs("2026-07-18T12:34:56+02:00"), "not UTC").toBeNull();
        expect(parseUtcMs("2026-07-18 12:34:56Z")).toBeNull();
        expect(parseUtcMs("2026-13-18T12:34:56Z")).toBeNull();
        expect(parseUtcMs("")).toBeNull();
        // fails open: an unreadable timestamp is never a reason to drop an event
        expect(fresh("", now())).toBe(true);
        expect(fresh("2026-07-18T12:20:57Z", now()), "one second inside the window").toBe(true);
        expect(fresh("2026-07-18T12:20:55Z", now()), "one second outside it").toBe(false);

        const issue = (ts: string) => [{ number: 20, user: {}, created_at: ts }];
        let [cursor, built] = apply("github-issue", "o/r", "", issue("2026-07-18T12:30:00Z"), "19", now());
        expect([cursor, built.length], "a live issue must fire").toEqual(["20", 1]);
        [cursor, built] = apply("github-issue", "o/r", "", issue("2026-07-17T09:00:00Z"), "19", now());
        expect([cursor, built.length], "a stale issue must still be acked").toEqual(["20", 0]);

        // stars take the other path in `apply` — the cursor IS the timestamp
        const star = [{ starred_at: "2026-07-17T09:00:00Z", user: { login: "grace" } }];
        [cursor, built] = apply("github-star", "o/r", "", star, "2026-07-16T00:00:00Z", now());
        expect([cursor, built.length]).toEqual(["2026-07-17T09:00:00Z", 0]);

        // push has no timestamp until enrichPush supplies one, so its half of
        // the guard runs in pollWatch, on the Built
        const push = buildPush("o/r", "main", "aaaaaaa", "bbbbbbb");
        expect(freshBuilt(push, now()), "an unenrichable push must not be dropped").toBe(true);
        push.fields.timestamp = "2026-07-17T09:00:00Z";
        expect(freshBuilt(push, now())).toBe(false);
    });

    /** A cursor held only in memory re-baselines on every restart. And the
     *  cursor is per user: two users watching one repo never share it. */
    it("cursors persist, per user", async () => {
        const [a, b] = [await testUser(), await testUser()];
        const key = "octocat/hello-world\ngithub-issue\n";
        expect(await loadCursor(a, key), "an unknown watch must baseline").toEqual({ cursor: null, etag: null });
        await saveCursor(a, key, "17", 'W/"abc"');
        await saveCursor(a, key, "19", 'W/"def"');
        const { cursor, etag } = await loadCursor(a, key);
        expect(cursor).toBe("19");
        expect(etag, "the ETag is what makes 304s free").toBe('W/"def"');
        expect(await loadCursor(b, key), "another user's cursor is not mine").toEqual({ cursor: null, etag: null });
        // and a restart does not replay
        const [, built] = apply("github-issue", "o/r", "", [{ number: 19, user: {} }], cursor, now());
        expect(built).toEqual([]);
        // a blank ETag reads as absent, never as an `if-none-match: ""`
        await saveCursor(a, key, "19", "");
        expect((await loadCursor(a, key)).etag).toBeNull();
    });

    /** Each of these is a different recovery, and collapsing any two either
     *  hammers GitHub or gives up on something that would have fixed itself. */
    it("the error taxonomy", () => {
        const t = 1_700_000_000_000;
        expect(classify(res(200, {}, "[]"), t)).toBe("ok");
        expect(classify(res(304, {}, ""), t)).toBe("notModified");
        expect(classify(res(401, {}, ""), t)).toBe("dead");
        expect(classify(res(404, {}, ""), t)).toBe("notFound");
        expect(classify(res(451, {}, ""), t)).toBe("notFound");
        expect(classify(res(500, {}, "boom"), t)).toBe("backoff");
        expect(classify(res(418, {}, ""), t)).toBe("backoff");

        // primary rate limit: sleep to the reset (+2s), clamped into [60s, 1h]
        const reset = t / 1000 + 300;
        const limited = res(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) }, "");
        expect(classify(limited, t)).toEqual({ rateLimited: 302_000 });
        const past = res(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(t / 1000 - 60) }, "");
        expect(classify(past, t)).toEqual({ rateLimited: RATE_LIMIT_MIN_SLEEP_MS });
        const far = res(429, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(t / 1000 + 86_400) }, "");
        expect(classify(far, t)).toEqual({ rateLimited: RATE_LIMIT_MAX_SLEEP_MS });
        // Retry-After (secondary limit) wins over the reset headers
        const secondary = res(
            429,
            { "retry-after": "120", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) },
            "",
        );
        expect(classify(secondary, t)).toEqual({ rateLimited: 120_000 });
        // a 403 with neither (permissions, or a headerless secondary limit)
        expect(classify(res(403, {}, "forbidden"), t)).toBe("backoff");
        expect(classify(res(403, { "x-ratelimit-remaining": "4999" }, ""), t)).toBe("backoff");
        // garbage headers must fall through, not become a sleep
        expect(classify(res(403, { "retry-after": "soon" }, ""), t)).toBe("backoff");

        // X-Poll-Interval is clamped both ways, and absence keeps the cadence
        const current = POLL_S * 1000;
        expect(pollInterval(res(200, {}, ""), current)).toBe(current);
        expect(pollInterval(res(200, { "x-poll-interval": "1" }, ""), current)).toBe(POLL_S * 1000);
        expect(pollInterval(res(200, { "x-poll-interval": "120" }, ""), current)).toBe(120_000);
        expect(pollInterval(res(200, { "x-poll-interval": "99999" }, ""), current)).toBe(MAX_POLL_S * 1000);
        expect(pollInterval(res(200, { "x-poll-interval": "soon" }, ""), current)).toBe(current);

        // the last page of stargazers is the only place new stars appear
        const link = res(
            200,
            {
                link: '<https://api.github.com/repositories/1/stargazers?per_page=100&page=2>; rel="next", <https://api.github.com/repositories/1/stargazers?per_page=100&page=7>; rel="last"',
            },
            "[]",
        );
        expect(linkLastPage(link)).toBe(7);
        expect(linkLastPage(res(200, {}, "[]")), "one page is its own last page").toBeNull();
        // query-param order is GitHub's choice: a suffix search would read
        // `per_page=100` as the page number here
        const reordered = res(
            200,
            { link: '<https://api.github.com/repositories/1/stargazers?page=7&per_page=100>; rel="last"' },
            "[]",
        );
        expect(linkLastPage(reordered)).toBe(7);
    });

    it("backoff doubles to a ceiling and success resets it", () => {
        const poller = new Poller();
        const id = "u1\no/r\ngithub-issue\n";
        poller.backoff(id);
        expect(poller.state.get(id)!.backoff).toBe(FIRST_BACKOFF_MS * 2);
        poller.backoff(id);
        expect(poller.state.get(id)!.backoff).toBe(FIRST_BACKOFF_MS * 4);
        for (let i = 0; i < 10; i++) poller.backoff(id);
        expect(poller.state.get(id)!.backoff, "the ladder must have a ceiling").toBe(MAX_BACKOFF_MS);
        expect(poller.state.get(id)!.retryAt).not.toBeNull();

        poller.clearBackoff(id);
        expect(poller.state.get(id), "one success must reset the ladder").toEqual({ retryAt: null, backoff: null });

        // a 404 parks the watch for 15 minutes without touching the ladder
        poller.retryIn(id, NOT_FOUND_RETRY_MS);
        expect(poller.state.get(id)!.retryAt!).toBeGreaterThan(Date.now() + 890_000);
        expect(poller.state.get(id)!.backoff).toBeNull();
    });

    /** Fan-out: one fetch, N subscriptions, and the push branch filter — which
     *  may only ever narrow delivery. */
    it("the branch filter never broadens delivery", () => {
        const sub = (event: string, branch?: string): EventSubscription => ({
            userId: "u1",
            workflowId: "w",
            nodeId: "n",
            provider: "github",
            event,
            botToken: "",
            config: branch ? { branch } : {},
        });
        const push = buildPush("o/r", "main", "aaaaaaa", "bbbbbbb");
        expect(subWantsEvent(sub("github-push"), push), "no filter takes every branch").toBe(true);
        expect(subWantsEvent(sub("github-push", "main"), push)).toBe(true);
        expect(subWantsEvent(sub("github-push", "dev"), push)).toBe(false);
        expect(subWantsEvent(sub("github-issue"), push), "wrong event").toBe(false);
        // a filter on a non-push event is not a filter
        const issue = buildIssue("o/r", { number: 1, user: {} });
        expect(subWantsEvent(sub("github-issue", "main"), issue)).toBe(true);
    });

    /** Two users watching one repo are two watches; a user's subs never fan out
     *  under another's watch (and so never run on another's PAT or cursor). */
    it("reconcile keys watches by owner", () => {
        const sub = (userId: string, repo: string): EventSubscription => ({
            userId,
            workflowId: "w",
            nodeId: "n",
            provider: "github",
            event: "github-issue",
            botToken: "",
            config: { repo },
        });
        const p = new Poller();
        p.reconcile([sub("u1", "Octo/Repo"), sub("u1", "octo/repo"), sub("u2", "octo/repo"), sub("u2", "../x")]);
        expect(p.watches.map((w) => [w.userId, w.key, w.subs.length])).toEqual([
            ["u1", "octo/repo\ngithub-issue\n", 2],
            ["u2", "octo/repo\ngithub-issue\n", 1],
        ]);
        // a vanished watch takes its timers with it
        p.backoff(p.watches[1].id);
        p.reconcile([sub("u1", "octo/repo")]);
        expect([...p.state.keys()]).toEqual([]);
    });

    /** GitHub 301s a renamed repo; the PAT may follow that only to
     *  https://api.github.com. Anything else comes back as the 3xx itself. */
    it("redirects carry the token only to api.github.com", async () => {
        const seen: string[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
            const url = String(input);
            seen.push(url);
            if (url.endsWith("/repos/old/name")) {
                return new Response(null, { status: 301, headers: { location: "/repos/new/name" } });
            }
            if (url.endsWith("/repos/new/name")) {
                return new Response(null, { status: 301, headers: { location: "https://evil.example/steal" } });
            }
            return new Response("{}", { status: 200 });
        });
        const r = await request("https://api.github.com/repos/old/name", "ghp_0123456789abcdefghij", "a", null, 1000);
        expect(r.status).toBe(301);
        expect(seen).toEqual(["https://api.github.com/repos/old/name", "https://api.github.com/repos/new/name"]);
    });

    /** One watch end to end against a stubbed GitHub: the baseline dispatches
     *  nothing, the ETag rides the next request, a 304 changes nothing, and a new
     *  issue is delivered once. (The delivery is real: `ingestEvent` answers "not
     *  found" for a workflow that does not exist, and the log line says it ran.) */
    it("a watch baselines, sends its ETag, and delivers only what is new", async () => {
        const userId = await testUser();
        const created = new Date(Date.now() - 60_000).toISOString().replace(/\.\d+Z$/, "Z");
        const pages = [
            new Response(JSON.stringify([{ number: 5, user: {}, created_at: created }]), { headers: { etag: 'W/"1"' } }),
            new Response(null, { status: 304 }),
            new Response(JSON.stringify([{ number: 6, title: "new", user: {}, created_at: created }])),
        ];
        const sent: (string | null)[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
            sent.push(new Headers(init?.headers).get("if-none-match"));
            return pages.shift()!;
        });
        const wf = crypto.randomUUID();
        const p = new Poller();
        p.reconcile([
            { userId, workflowId: wf, nodeId: "n", provider: "github", event: "github-issue", botToken: "", config: { repo: "o/r" } },
        ]);
        const poll = async () => {
            p.state.clear(); // due now, whatever the cadence armed
            // pollUser, not cycle: cycle re-reads the real feed, which holds no
            // workflow for this user
            await p.pollUser(userId, p.watches);
        };
        const log = vi.spyOn(console, "log").mockImplementation(() => {});
        await poll();
        expect(await loadCursor(userId, "o/r\ngithub-issue\n")).toEqual({ cursor: "5", etag: 'W/"1"' });
        await poll();
        await poll();
        expect(sent).toEqual([null, 'W/"1"', 'W/"1"']);
        expect((await loadCursor(userId, "o/r\ngithub-issue\n")).etag, "a response without an ETag keeps the stored one").toBe('W/"1"');
        const delivered = () => log.mock.calls.filter(([line]) => String(line).includes(`delivered to workflow ${wf}`));
        await vi.waitFor(() => expect(delivered().length).toBe(1));
    });
});
