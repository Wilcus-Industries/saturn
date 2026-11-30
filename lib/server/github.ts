// GitHub events, by polling one endpoint per watched resource. Port of
// the desktop app's github.rs.
//
// The deleted `lib/github.server.ts` polled `/repos/{o}/{r}/events` and was
// blamed for lag; its own header comment names the real cause — that endpoint
// is documented as *not* real-time (30s–6h, 60s cache). The five endpoints
// below read primary data and carry no such caveat, so latency becomes the poll
// interval. Everything else in that file is ported branch for branch.
//
// | node             | endpoint                                                     | cursor       |
// |------------------|--------------------------------------------------------------|--------------|
// | `github-push`    | `/repos/{o}/{r}/git/refs/heads/{branch}` + compare API        | head SHA     |
// | `github-issue`   | `/repos/{o}/{r}/issues?sort=created&direction=desc&state=all` | issue number |
// | `github-pr`      | `/repos/{o}/{r}/pulls?sort=created&direction=desc&state=all`  | PR number    |
// | `github-release` | `/repos/{o}/{r}/releases`                                     | release id   |
// | `github-star`    | `/repos/{o}/{r}/stargazers` (star+json, last page)            | `starred_at` |
//
// Three things here are load-bearing and must survive any later edit:
//
// 1. **The baseline cursor.** The first poll of a resource records the current
//    max and dispatches NOTHING. Without it, saving a workflow replays the
//    repo's entire history as events the first time it polls.
// 2. **The error taxonomy.** 401 kills the poller until the PAT changes (a bad
//    token never fixes itself); 404/451 retry at 15 min (a renamed repo, or a
//    token without access, is fixable outside Saturn); 403/429 sleep to the
//    rate-limit reset; everything else backs off exponentially.
// 3. **Conditional requests.** A 304 costs no rate-limit quota, which is the
//    only reason a 30s interval is free. The ETag is stored per resource next
//    to its cursor.
//
// Cursors live in their own `github_cursor` table rather than in memory: a
// memory-only cursor re-baselines on every restart, which is the history-replay
// bug with extra steps. What a persisted cursor does NOT buy is catch-up: a
// poll that wakes to a weekend of backlog advances past all of it and
// dispatches only what is younger than `SKIP_OLDER_THAN_S`.
//
// One loop serves every user. Auth is one fine-grained read-only PAT per USER
// (the `github-pat` secret), and each watch polls with its owner's. It is
// optional for four of the five resources (public repos poll unauthenticated at
// 60 req/hr, and 304s are free either way); a malformed one is treated exactly
// like a 401. `github-star` is the exception — it cannot be polled without a
// PAT and is skipped, see `pollable`. Watches are per user: two users watching
// the same repo are two fetches with two cursors (`github_cursor` is keyed
// `(user_id, id)`), because a cursor advanced by one user's poll must never
// swallow the other's events, and one user's PAT must never read for another.
//
// "The PAT changed" is not signalled: each pass re-reads every watching user's
// PAT, and a 401 tombstone holds only while the stored value is the one that
// failed — exactly the Rust's mechanism, per user.

import { setTimeout as sleep } from "node:timers/promises";
import {
    type EventSubscription,
    fp,
    getEventSubscriptions,
    ingestEvent,
    MAX_EVENT_PAYLOAD,
    onSubscriptionsChanged,
} from "@/lib/server/events";
import { db } from "@/lib/server/db";
import { netError } from "@/lib/server/http";
import { get as getSecret, Secret } from "@/lib/server/secrets";
import { errMsg } from "@/lib/server/util";

const API_BASE = "https://api.github.com";
/** Per-resource cadence, and the floor of the `X-Poll-Interval` clamp so a bad
 *  header can neither stall the loop nor make it hammer. */
export const POLL_S = 30;
export const MAX_POLL_S = 300;
/** Matches the TypeScript's `REFRESH_DEBOUNCE_MS`: a designer autosave burst
 *  pokes `subscriptionsChanged()` repeatedly and must collapse to one re-poll. */
const REFRESH_DEBOUNCE_MS = 2_000;
/** Constant on purpose — changing `per_page` invalidates every stored ETag. */
const PER_PAGE = 50;
const STAR_PER_PAGE = 100;
const FETCH_TIMEOUT_MS = 30_000;
const ENRICH_TIMEOUT_MS = 10_000;
export const FIRST_BACKOFF_MS = 1_000;
export const MAX_BACKOFF_MS = 60_000;
export const RATE_LIMIT_MIN_SLEEP_MS = 60_000;
export const RATE_LIMIT_MAX_SLEEP_MS = 3_600_000;
/** 404/451 retry cadence — the repo is fixable outside Saturn, so this is slow
 *  but never permanent. */
export const NOT_FOUND_RETRY_MS = 900_000;
/**
 * Ignore anything older than 15 minutes. The cursor persists, so a server that
 * was down over the weekend wakes with a whole page of issues, PRs and stars
 * above it, and dispatching those replays week-old work into Discord as if it
 * had just happened. Losing the backlog of an outage is the cheaper failure —
 * the deleted `lib/github.server.ts` carried the same 900s and called it "the
 * secondary guard against replay".
 *
 * Wider than Telegram's 300s (`telegram.ts`) because this poll can legitimately
 * be minutes behind: `X-Poll-Interval` may stretch the cadence to `MAX_POLL_S`,
 * and a backoff or a 404 park stretches one watch further still. A tighter
 * window would drop events that really were live.
 *
 * The rate-limit interaction is deliberate, not an oversight: a park covers
 * every watch on one budget and `RATE_LIMIT_MAX_SLEEP_MS` is an hour, so the
 * pass after a long park skips events that were live when the park began. That
 * is the decision — nothing replays — and the cursor advances over them
 * regardless, so they are skipped once rather than re-examined on every poll
 * forever.
 */
export const SKIP_OLDER_THAN_S = 900;
const MAX_BODY_CHARS = 4_000;
/** Final re-slice when the built JSON still exceeds `MAX_EVENT_PAYLOAD`. */
export const GUARD_BODY_CHARS = 1_000;
const MAX_COMMIT_MESSAGES = 5;
const MAX_COMMIT_MESSAGE_CHARS = 200;
/** reqwest's custom policy stopped at `previous().len() >= 3`, i.e. after two
 *  followed hops. */
const MAX_REDIRECTS = 2;

// GitHub rejects requests without a User-Agent; the api-version + accept headers
// pin the response shape.
const USER_AGENT = "Saturn-Workflows (https://saturn.wilcus.com)";
const GITHUB_ACCEPT = "application/vnd.github+json";
/** Stargazers only carry `starred_at` under this media type. */
const STAR_ACCEPT = "application/vnd.github.star+json";
const GITHUB_API_VERSION = "2022-11-28";

/**
 * The rate-limit budget every PAT-less user draws on. GitHub counts anonymous
 * requests per source IP, and on a server every user shares one IP, so a 403
 * for one tokenless user parks every tokenless user — and nobody with a PAT.
 */
// ponytail: every PAT-less user on this server shares one 60 req/hr anonymous
// budget, so enough tokenless watches starve each other into rate-limit parks;
// require a PAT for GitHub watches in hosted mode (env.selfHosted false) once
// that happens.
const ANON_BUDGET = "";

// --- validators -------------------------------------------------------------
//
// Config never shapes the fetch target. `repo` and `branch` are interpolated
// into a URL *path*, so these are SSRF guards, not formatting niceties: the
// charsets exclude "/" beyond the single owner/repo separator, "..", "%", "?"
// and "#", which is what stops a traversal or a query-string injection from
// pointing the request somewhere other than the repo the user named. The token
// rides the Authorization header only, and is charset-checked so a
// deleted-variable sentinel left literal in a field cannot travel as one.

const SEGMENT = /^[A-Za-z0-9_.-]+$/;
const seg = (s: string, max: number) => s.length >= 1 && s.length <= max && SEGMENT.test(s) && s !== "." && s !== "..";

/** `/^[A-Za-z0-9_.-]{1,60}\/[A-Za-z0-9_.-]{1,120}$/`, plus: no whole segment may
 *  be "." or "..". */
export function validRepo(repo: string): boolean {
    const i = repo.indexOf("/");
    return i >= 0 && seg(repo.slice(0, i), 60) && seg(repo.slice(i + 1), 120);
}

/** Branch names legitimately contain "/" (`feature/retries`), so the guard runs
 *  per segment: no empty segment (which would collapse `//` or a leading slash
 *  into a different path), no "." or ".." segment, and a charset with no "%",
 *  "?", "#", ":" or control bytes — so there is no percent-decoding surprise and
 *  nothing to escape when it is spliced into the path. */
export function validBranch(branch: string): boolean {
    return branch.length >= 1 && branch.length <= 255 && branch.split("/").every((s) => seg(s, 255));
}

/** `/^[A-Za-z0-9_]{20,255}$/` — covers `ghp_…` and the `github_pat_…`
 *  fine-grained tokens this app asks for. */
export function validToken(token: string): boolean {
    return /^[A-Za-z0-9_]{20,255}$/.test(token);
}

/** `/^[0-9a-f]{7,40}$/` — the compare call's endpoints come out of an API
 *  payload, but keep the URL-shaping discipline anyway. */
export function validSha(sha: string): boolean {
    return /^[0-9a-f]{7,40}$/.test(sha);
}

// --- untrusted-payload accessors --------------------------------------------
// The API response is never assumed well-shaped, so these are total.

/** serde's `v[key]`: a missing key, or indexing a non-object, is undefined. */
function at(v: unknown, key: string): unknown {
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>)[key] : undefined;
}

function s(v: unknown, key: string): string {
    const x = at(v, key);
    return typeof x === "string" ? x : "";
}

function arr(v: unknown): unknown[] {
    return Array.isArray(v) ? v : [];
}

/** serde's `as_i64`: an integral JSON number, or nothing. */
function int(v: unknown): number | null {
    return typeof v === "number" && Number.isInteger(v) ? v : null;
}

/** A number-or-string field as a string — the TypeScript's `numStr`. */
function numStr(v: unknown, key: string): string {
    const x = at(v, key);
    return typeof x === "number" ? String(x) : typeof x === "string" ? x : "";
}

function bodyText(v: unknown, key: string): string {
    return s(v, key).slice(0, MAX_BODY_CHARS);
}

// --- the age guard ----------------------------------------------------------

/** `2026-07-18T12:34:56Z` → epoch ms, the one shape every GitHub timestamp
 *  arrives in (fractional seconds tolerated, and dropped). UTC only: an offset,
 *  a missing Z or a garbage field returns null, which `fresh` reads as "not
 *  stale". */
export function parseUtcMs(ts: string): number | null {
    const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d+)?Z$/.exec(ts);
    if (!m) return null;
    const [y, mo, d, h, mi, sec] = m.slice(1).map(Number);
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || sec > 60) return null;
    // Date.UTC rolls a day-31-in-February over exactly as days_from_civil did
    return Date.UTC(y, mo - 1, d, h, mi, sec);
}

/** Whether an event is young enough to dispatch. Fails OPEN on an unreadable
 *  timestamp — the TypeScript's `Number.isFinite(created)` did the same, and a
 *  push whose compare call failed carries no timestamp at all yet must still be
 *  delivered. A clock skewed into the future is also fresh. */
export function fresh(ts: string, now: number): boolean {
    const ms = parseUtcMs(ts);
    return ms === null || now - ms <= SKIP_OLDER_THAN_S * 1_000;
}

/** Every `Built` carries the resource's own timestamp in its `timestamp` field —
 *  `created_at` for issue/pr, `published_at` for release, `starred_at` for star,
 *  the head commit's date for push. */
export function freshBuilt(built: Built, now: number): boolean {
    return fresh(text(built.fields, "timestamp"), now);
}

// --- resources --------------------------------------------------------------

/** The `EventSubscription.event` id (no `event:` prefix) a resource feeds. Also
 *  the cursor-key component, so each string is half of a persisted primary key:
 *  renaming one re-baselines every watch of that kind. */
export type Resource = "github-push" | "github-issue" | "github-pr" | "github-release" | "github-star";
const RESOURCES: readonly string[] = ["github-push", "github-issue", "github-pr", "github-release", "github-star"];

/**
 * `github-star` is the one resource that cannot run unauthenticated. Page 1 of
 * `/stargazers` is fetched without an ETag by design (see `pollWatch`), so every
 * poll costs rate-limit quota where the other four spend 304s that cost none —
 * ~120 counted requests/hour for one watch against a 60/hour anonymous budget.
 * The 403 that follows parks *every* watch on that budget, and anything landing
 * during a park longer than `SKIP_OLDER_THAN_S` is dropped rather than delayed.
 * One unauthenticated star watch therefore makes every other tokenless watch on
 * the server lossy. The toolbox greys the chip out; this is the guard for
 * graphs that already hold one.
 */
export function pollable(resource: Resource, token: string): boolean {
    return resource !== "github-star" || token !== "";
}

function resourcePath(resource: Resource, repo: string, branch: string): string {
    switch (resource) {
        case "github-push":
            return `/repos/${repo}/git/refs/heads/${branch}`;
        case "github-issue":
            // state=all, as the pulls endpoint already does: the default is
            // `open`, so an issue opened and closed inside one poll interval
            // would never appear and never fire.
            return `/repos/${repo}/issues?sort=created&direction=desc&state=all&per_page=${PER_PAGE}`;
        case "github-pr":
            return `/repos/${repo}/pulls?sort=created&direction=desc&state=all&per_page=${PER_PAGE}`;
        case "github-release":
            return `/repos/${repo}/releases?per_page=${PER_PAGE}`;
        case "github-star":
            return `/repos/${repo}/stargazers?per_page=${STAR_PER_PAGE}`;
    }
}

/**
 * One built event: the payload a graph sees, plus the branch the push filter
 * matches on. The builders below ARE the definition of each `github-*` payload
 * shape — `samplePayload` runs them over canned API objects to seed designer
 * test runs, and every existing workflow reads the same key order, so it must
 * not drift.
 */
export type Built = {
    event: string;
    branch: string;
    fields: Record<string, string | string[]>;
};

export function text(fields: Built["fields"], key: string): string {
    const v = fields[key];
    return typeof v === "string" ? v : "";
}

// --- payload builders -------------------------------------------------------
// Ported from lib/githubApp.server.ts:161-226 (buildIssue/buildPr/buildRelease)
// and the poller's own buildPush. Those took the webhook envelope (`p.issue`,
// `p.pull_request`, `p.release`); the REST list endpoints hand back the object
// itself, so these take that object directly. Every value is a string.

export function buildPush(repo: string, branch: string, before: string, head: string): Built {
    return {
        event: "github-push",
        branch,
        fields: {
            repo,
            ref: `refs/heads/${branch}`,
            branch,
            // pusher/commitCount/messages/timestamp are what the compare call
            // fills in; an unenrichable push reports "0" and [] rather than
            // being dropped.
            pusher: "",
            commitCount: "0",
            headSha: head,
            beforeSha: before,
            messages: [],
            compareUrl: before && head ? `https://github.com/${repo}/compare/${before}...${head}` : "",
            timestamp: "",
        },
    };
}

export function buildIssue(repo: string, issue: unknown): Built {
    return {
        event: "github-issue",
        branch: "",
        fields: {
            repo,
            number: numStr(issue, "number"),
            title: s(issue, "title"),
            body: bodyText(issue, "body"),
            author: s(at(issue, "user"), "login"),
            labels: arr(at(issue, "labels"))
                .map((l) => s(l, "name"))
                .filter((n) => n !== ""),
            url: s(issue, "html_url"),
            timestamp: s(issue, "created_at"),
        },
    };
}

function buildPr(repo: string, pr: unknown): Built {
    return {
        event: "github-pr",
        branch: "",
        fields: {
            repo,
            number: numStr(pr, "number"),
            title: s(pr, "title"),
            body: bodyText(pr, "body"),
            author: s(at(pr, "user"), "login"),
            sourceBranch: s(at(pr, "head"), "ref"),
            targetBranch: s(at(pr, "base"), "ref"),
            draft: at(pr, "draft") === true ? "true" : "false",
            url: s(pr, "html_url"),
            timestamp: s(pr, "created_at"),
        },
    };
}

function buildRelease(repo: string, rel: unknown): Built {
    const published = s(rel, "published_at");
    return {
        event: "github-release",
        branch: "",
        fields: {
            repo,
            tag: s(rel, "tag_name"),
            name: s(rel, "name"),
            body: bodyText(rel, "body"),
            author: s(at(rel, "author"), "login"),
            prerelease: at(rel, "prerelease") === true ? "true" : "false",
            url: s(rel, "html_url"),
            timestamp: published || s(rel, "created_at"),
        },
    };
}

function buildStar(repo: string, star: unknown): Built {
    return {
        event: "github-star",
        branch: "",
        fields: {
            repo,
            user: s(at(star, "user"), "login"),
            timestamp: s(star, "starred_at"),
        },
    };
}

/** Stringify, and never trip `ingestEvent`'s shape cap: the only unbounded
 *  field is the issue/pr/release body, so re-slice that one rather than lose the
 *  delivery. */
export function dispatchPayload(built: Built): string {
    const payload = JSON.stringify(built.fields);
    if (payload.length <= MAX_EVENT_PAYLOAD) return payload;
    const { body } = built.fields;
    // spread keeps the key order; only a string body is re-cut
    return JSON.stringify(
        typeof body === "string" ? { ...built.fields, body: body.slice(0, GUARD_BODY_CHARS) } : built.fields,
    );
}

/**
 * One canned API object per event, in the shape the REST endpoints hand back.
 * Production code, not test-only, because the designer sample is built from it
 * — and the payload-spec test parses the same objects, so the sample and the
 * key-order spec are one input.
 */
export function sampleItem(event: string): unknown {
    switch (event) {
        case "github-issue":
            return {
                number: 17,
                title: "Crash when input is empty",
                body: "Steps to reproduce: run with no arguments…",
                user: { login: "ada" },
                // the second label has no name: a malformed one is dropped, not ""
                labels: [{ name: "bug" }, { id: 9 }],
                html_url: "https://github.com/octocat/hello-world/issues/17",
                created_at: "2026-07-18T12:34:56Z",
                state: "open",
            };
        case "github-pr":
            return {
                number: 42,
                title: "Add retry logic to the fetcher",
                body: "Retries transient failures up to 3 times.",
                user: { login: "ada" },
                head: { ref: "feature/retries" },
                base: { ref: "main" },
                draft: false,
                html_url: "https://github.com/octocat/hello-world/pull/42",
                created_at: "2026-07-18T12:34:56Z",
            };
        case "github-release":
            return {
                id: 148_038_732,
                tag_name: "v1.2.0",
                name: "1.2.0",
                body: "Highlights: retry logic, faster startup.",
                author: { login: "ada" },
                prerelease: false,
                draft: false,
                html_url: "https://github.com/octocat/hello-world/releases/tag/v1.2.0",
                created_at: "2026-07-17T09:00:00Z",
                published_at: "2026-07-18T12:34:56Z",
            };
        case "github-star":
            return { starred_at: "2026-07-18T12:34:56Z", user: { login: "ada" } };
        default:
            return null;
    }
}

/**
 * The canned payload a designer test run seeds a `github-*` event node with
 * (`events.samplePayload`). null for anything this module does not build.
 *
 * A push carries the unenriched shape: `pusher`/`commitCount`/`messages`/
 * `timestamp` are filled by `enrichPush`'s compare call, which a sample has no
 * network for — every key is still there, exactly as an unenrichable push
 * delivers them.
 */
export function samplePayload(event: string): string | null {
    const repo = "octocat/hello-world";
    let built: Built;
    switch (event) {
        case "github-push":
            built = buildPush(
                repo,
                "main",
                "9b1d3f7e6a5c4d3b2a1f0e9d8c7b6a5f4e3d2c1b",
                "0f7a2c9e5c8d4b1a9e3f6d2c8b7a5e4d3c2b1a09",
            );
            break;
        case "github-issue":
            built = buildIssue(repo, sampleItem(event));
            break;
        case "github-pr":
            built = buildPr(repo, sampleItem(event));
            break;
        case "github-release":
            built = buildRelease(repo, sampleItem(event));
            break;
        case "github-star":
            built = buildStar(repo, sampleItem(event));
            break;
        default:
            return null;
    }
    return dispatchPayload(built);
}

/** Which subs want a built event: event equality plus the optional push branch
 *  filter. Ported from `subWantsEvent`. The watch key already encodes the
 *  branch, so this is defense in depth — and it is what keeps a filter from ever
 *  broadening delivery. */
export function subWantsEvent(sub: EventSubscription, built: Built): boolean {
    if (sub.event !== built.event) return false;
    // the branch filter is a push-only config field; on any other event a stray
    // `branch` in the config must not filter anything out
    if (built.event !== "github-push") return true;
    const branch = sub.config.branch;
    return branch ? branch === built.branch : true;
}

// --- cursors ----------------------------------------------------------------
// Their own table, not the `registry_entry` config blob and not the workflow
// graph: a cursor is keyed by (repo, resource, branch), which no registry entry
// exists for, and writing one into the graph would rewrite the user's document
// ~120 times an hour and race the designer's autosave.

/** A missing row is the baseline case — a null cursor means "record the max and
 *  dispatch nothing", which is not the same as `""`. A blank ETag reads as
 *  absent. A failed read throws (the caller backs the watch off) rather than
 *  reading as a baseline: on Postgres a transient error is real, and a false
 *  baseline drops every event since the stored cursor. */
export async function loadCursor(
    userId: string,
    key: string,
): Promise<{ cursor: string | null; etag: string | null }> {
    const { rows } = await db.query<{ cursor: string; etag: string }>(
        `select cursor, etag from github_cursor where user_id = $1 and id = $2`,
        [userId, key],
    );
    return { cursor: rows[0]?.cursor ?? null, etag: rows[0]?.etag || null };
}

export async function saveCursor(userId: string, key: string, cursor: string, etag: string): Promise<void> {
    await db.query(
        `insert into github_cursor (user_id, id, cursor, etag, updated_at) values ($1, $2, $3, $4, $5)
         on conflict (user_id, id) do update set cursor = $3, etag = $4, updated_at = $5`,
        [userId, key, cursor, etag, Date.now()],
    );
}

// --- the response taxonomy --------------------------------------------------

export type Res = { status: number; headers: Headers; body: string };

const header = (res: Res, name: string) => res.headers.get(name) ?? "";

export type Outcome =
    | "ok"
    | "notModified"
    /** 401 — the PAT is bad or expired. Permanent until its value changes. */
    | "dead"
    /** 404/451 — repo missing, renamed away, blocked, or invisible to this
     *  token. NOT permanent: fixable outside Saturn. */
    | "notFound"
    /** 5xx, an unexpected status, a network failure, or an unparseable body. */
    | "backoff"
    /** 403/429 — sleeps every watch on that budget, because they share one
     *  PAT's (or one IP's) quota. Milliseconds. */
    | { rateLimited: number };

const clampRateSleep = (ms: number) =>
    Math.trunc(Math.min(Math.max(ms, RATE_LIMIT_MIN_SLEEP_MS), RATE_LIMIT_MAX_SLEEP_MS));

export function classify(res: Res, now: number): Outcome {
    if (res.status === 304) return "notModified";
    if (res.status === 401) return "dead";
    if (res.status === 403 || res.status === 429) return rateLimited(res, now);
    if (res.status === 404 || res.status === 451) return "notFound";
    if (res.status >= 200 && res.status <= 299) return "ok";
    return "backoff";
}

function rateLimited(res: Res, now: number): Outcome {
    // Retry-After (seconds) wins when present — that is what a secondary limit
    // sends. `Number`, not parseInt: `Number("")` is 0 and `Number("x")` is NaN,
    // and both must fall through rather than become a sleep.
    const retryAfter = Number(header(res, "retry-after"));
    if (Number.isFinite(retryAfter) && retryAfter > 0) return { rateLimited: clampRateSleep(retryAfter * 1_000) };
    // primary limit: remaining 0 → sleep until the reset, +2s of slack
    const reset = Number(header(res, "x-ratelimit-reset"));
    if (header(res, "x-ratelimit-remaining") === "0" && Number.isFinite(reset)) {
        return { rateLimited: clampRateSleep(reset * 1_000 - now + 2_000) };
    }
    // other 403: permissions, or a secondary limit with no headers at all
    return "backoff";
}

/** `X-Poll-Interval`, clamped into [POLL_S, MAX_POLL_S] so a bad header can
 *  neither stall the loop nor make it hammer. Absent → keep the current
 *  cadence. Milliseconds in and out. */
export function pollInterval(res: Res, currentMs: number): number {
    const raw = header(res, "x-poll-interval");
    if (raw === "") return currentMs;
    const n = Number(raw);
    if (!Number.isFinite(n)) return currentMs;
    return Math.trunc(Math.min(Math.max(n, POLL_S), MAX_POLL_S)) * 1_000;
}

/** `Link: <…?page=7>; rel="last"` → 7. Stargazers list oldest-first, so the
 *  newest are on the last page and there is no way to ask for them directly. */
export function linkLastPage(res: Res): number | null {
    const last = header(res, "link")
        .split(",")
        .find((part) => part.includes('rel="last"'));
    const url = last?.split("<")[1]?.split(">")[0];
    // split on the query separators and take the whole `page` param: a suffix
    // search would read `per_page=100` as the page number whenever GitHub
    // happens to order the query string the other way round.
    const page = url
        ?.split(/[?&]/)
        .find((kv) => kv.startsWith("page="))
        ?.slice("page=".length);
    return page !== undefined && /^\d+$/.test(page) ? Number(page) : null;
}

// --- cursor application -----------------------------------------------------

/**
 * Apply one fetched body to a cursor. Pure — the whole baseline/replay
 * discipline lives here, which is why it is testable without a socket. `now` is
 * a parameter for the same reason: `SKIP_OLDER_THAN_S` is part of that
 * discipline.
 *
 * `cursor === null` is the FIRST poll of this resource: record the current max
 * and dispatch nothing. Anything else replays the repo's history the first time
 * a workflow polls.
 *
 * Four of the five resources are age-guarded here. Push is not: the refs
 * endpoint carries only a SHA, so its timestamp does not exist until
 * `enrichPush` runs — `pollWatch` applies `freshBuilt` after that.
 *
 * Throws on a push response that does not carry the branch (a shape error, not
 * a silent no-op that would strand the cursor).
 */
export function apply(
    resource: Resource,
    repo: string,
    branch: string,
    body: unknown,
    cursor: string | null,
    now: number,
): [string, Built[]] {
    switch (resource) {
        case "github-push": {
            const want = `refs/heads/${branch}`;
            // The legacy refs endpoint prefix-matches, so it answers with an
            // array when several branches share the prefix ("main" also matches
            // "main-2"). Take the exact ref, never the first element.
            const ref = Array.isArray(body) ? body.find((r) => s(r, "ref") === want) : s(body, "ref") === want ? body : null;
            const sha = ref ? s(at(ref, "object"), "sha") : "";
            if (!sha) throw new Error(`no ${want}`);
            if (cursor === null) return [sha, []]; // baseline
            if (cursor === sha) return [sha, []];
            return [sha, [buildPush(repo, branch, cursor, sha)]];
        }
        // Every `build` below returns null for a stale item, which is the same
        // door the PR-in-the-issues-feed filter uses: nothing is dispatched and
        // the cursor still advances past it.
        case "github-issue":
            return newestFirst(
                arr(body),
                (item) => int(at(item, "number")),
                // the issues endpoint lists pull requests too (they share one
                // number sequence) — a github-issue node must not fire for a PR,
                // but the cursor still advances past it
                (item) => {
                    if (at(item, "pull_request") !== undefined) return null;
                    const b = buildIssue(repo, item);
                    return freshBuilt(b, now) ? b : null;
                },
                cursor,
            );
        case "github-pr":
            return newestFirst(
                arr(body),
                (item) => int(at(item, "number")),
                (item) => {
                    const b = buildPr(repo, item);
                    return freshBuilt(b, now) ? b : null;
                },
                cursor,
            );
        case "github-release":
            return newestFirst(
                arr(body),
                // A PAT with push access sees drafts in this list, and the
                // webhook fired on `published` — which for the normal "Draft a
                // new release" flow happens LONG after the id was minted. So a
                // draft must not be acked: acking it puts its id under the
                // cursor and the publish that follows can then never be
                // `id > cursor`, i.e. never fires at all.
                (item) => (at(item, "draft") !== true ? int(at(item, "id")) : null),
                (item) => {
                    const b = buildRelease(repo, item);
                    return freshBuilt(b, now) ? b : null;
                },
                cursor,
            );
        // stargazers come back oldest-first and the cursor is an RFC3339 UTC
        // timestamp, which orders lexicographically
        case "github-star": {
            let max = cursor ?? "";
            const dispatch: Built[] = [];
            for (const item of arr(body)) {
                const starredAt = s(item, "starred_at");
                if (!starredAt) continue;
                // `max` is updated below whatever this decides, so a star
                // skipped for age is acked rather than re-seen every poll
                if (cursor !== null && starredAt > cursor && fresh(starredAt, now)) dispatch.push(buildStar(repo, item));
                if (starredAt > max) max = starredAt;
            }
            return [max, cursor === null ? [] : dispatch];
        }
    }
}

/**
 * A newest-first list keyed by a monotonically increasing integer. The first
 * poll records the max and dispatches NOTHING; later polls dispatch everything
 * above the cursor, oldest-first.
 *
 * The cursor advances over every item SEEN, even ones nothing is built for (a
 * PR in the issues feed, a draft release) — acking them is what stops a
 * permanently-filtered item from being re-examined on every poll forever.
 */
function newestFirst(
    items: unknown[],
    key: (item: unknown) => number | null,
    build: (item: unknown) => Built | null,
    cursor: string | null,
): [string, Built[]] {
    const base = cursor !== null && /^[+-]?\d+$/.test(cursor) ? Number(cursor) : null;
    let max = base ?? 0;
    const dispatch: Built[] = [];
    for (const item of items) {
        const k = key(item);
        if (k === null) continue; // malformed id — skipped, and never acked
        if (base !== null && k > base) {
            const built = build(item);
            if (built) dispatch.push(built);
        }
        if (k > max) max = k;
    }
    dispatch.reverse(); // newest-first → oldest-first
    return [String(max), base === null ? [] : dispatch];
}

// --- the poller -------------------------------------------------------------

/** One watched (user, repo, resource, branch). Many of that user's workflows and
 *  event nodes can watch the same one — they share a fetch, an ETag and a
 *  cursor, and every built event fans out over the subs that want it. */
type Watch = {
    /** `userId\nkey` — the in-memory state key */
    id: string;
    userId: string;
    /** `repo-lowercased\nresource\nbranch` — the cursor row's id */
    key: string;
    repo: string; // original casing, for the URL; the key lower-cases it
    resource: Resource;
    branch: string; // push only; "" = the repo's default branch
    subs: EventSubscription[];
};

type WatchState = { retryAt: number | null; backoff: number | null };

function tag(watch: Watch): string {
    return watch.branch
        ? `${watch.repo} ${watch.resource} ${watch.branch}`
        : `${watch.repo} ${watch.resource}`;
}

/** One GET, with GitHub's headers and the owner's PAT. Throws an Error whose
 *  message is `http.netError`'s — never the fetch error itself, whose cause can
 *  echo the request. */
export async function request(
    url: string,
    token: string,
    accept: string,
    etag: string | null,
    timeoutMs: number,
): Promise<Res> {
    const headers: Record<string, string> = {
        "user-agent": USER_AGENT,
        accept,
        "x-github-api-version": GITHUB_API_VERSION,
    };
    if (token) headers.authorization = `Bearer ${token}`;
    if (etag) headers["if-none-match"] = etag;
    // one deadline for the whole redirect chain, as reqwest's timeout was
    const signal = AbortSignal.timeout(timeoutMs);
    try {
        let target = new URL(url);
        for (let hop = 0; ; hop++) {
            // A fixed provider host (literal API_BASE, charset-checked path
            // parts, redirects pinned to the same origin below), so no
            // assertPublicUrl: there is no user-chosen destination to guard.
            const res = await fetch(target, { headers, redirect: "manual", signal });
            const location = res.headers.get("location");
            if (res.status >= 300 && res.status < 400 && location && hop < MAX_REDIRECTS) {
                // GitHub 301s a renamed repo, and the Authorization header must
                // not follow that anywhere but api.github.com over https. A
                // redirect elsewhere is returned as-is and backs the watch off.
                const next = new URL(location, target);
                if (next.origin === API_BASE) {
                    await res.body?.cancel();
                    target = next;
                    continue;
                }
            }
            return { status: res.status, headers: res.headers, body: await res.text() };
        }
    } catch (e) {
        throw new Error(netError(e));
    }
}

/** Hands one built event to the dispatch spine, as the subscription's owner.
 *  Fire-and-forget: `ingestEvent` executes the whole workflow, and the poll pass
 *  must never block on a run. */
function deliver(sub: EventSubscription, payload: string, watchTag: string): void {
    void ingestEvent(sub.userId, sub.workflowId, sub.nodeId, payload).then(
        (result) => console.log(`[github ${watchTag}] delivered to workflow ${sub.workflowId}: ${JSON.stringify(result)}`),
        (e) => console.error(`[github ${watchTag}] delivery failed for workflow ${sub.workflowId}: ${errMsg(e)}`),
    );
}

/** The refs endpoint carries only the head SHA, so commitCount / messages /
 *  pusher / timestamp come from one compare call per push. Best effort by
 *  design: a 404 after a force push, a timeout, or a parse failure leaves the
 *  defaults in place — a delivery must never be dropped because the enrichment
 *  failed. */
async function enrichPush(token: string, repo: string, built: Built): Promise<void> {
    const before = text(built.fields, "beforeSha");
    const head = text(built.fields, "headSha");
    if (!validSha(before) || !validSha(head)) return;
    let cmp: unknown;
    try {
        const res = await request(
            `${API_BASE}/repos/${repo}/compare/${before}...${head}`,
            token,
            GITHUB_ACCEPT,
            null,
            ENRICH_TIMEOUT_MS,
        );
        if (res.status !== 200) return;
        cmp = JSON.parse(res.body);
    } catch {
        return;
    }
    const commits = arr(at(cmp, "commits"));
    const total = int(at(cmp, "total_commits"));
    if (total !== null) built.fields.commitCount = String(total);
    built.fields.messages = commits
        .slice(0, MAX_COMMIT_MESSAGES)
        .map((c) => s(at(c, "commit"), "message").slice(0, MAX_COMMIT_MESSAGE_CHARS));
    // the head commit stands in for the webhook's actor and created_at, which
    // the refs endpoint has no equivalent of
    const last = commits.at(-1);
    if (last !== undefined) {
        built.fields.pusher = s(at(last, "author"), "login");
        const commit = at(last, "commit");
        built.fields.timestamp = s(at(commit, "committer"), "date") || s(at(commit, "author"), "date");
    }
}

export class Poller {
    watches: Watch[] = [];
    state = new Map<string, WatchState>();
    /** keyed `userId\nrepo-lowercased`: resolved with that user's PAT */
    defaultBranch = new Map<string, string>();
    /** ms; global, as the Rust's — `X-Poll-Interval` is GitHub-wide advice */
    interval = POLL_S * 1_000;
    /** Rate limits are per budget (one PAT's, or the server IP's anonymous
     *  one — `ANON_BUDGET`), so one 403 pauses every watch on it: sleeping only
     *  the one that hit it would spend the remaining budget on the others and
     *  keep the limit pinned. Epoch ms. */
    resumeAt = new Map<string, number>();
    /** Per user: the token value a 401 (or a charset rejection) killed. Cleared
     *  when that user's stored PAT changes, which is the only thing that can fix
     *  it. */
    deadToken = new Map<string, string>();
    /** Users for whom the "star needs a PAT" line has been printed in the
     *  current no-token state. The pass runs every 30s and would otherwise log
     *  it forever; re-armed the moment a PAT appears, so removing one warns
     *  again. */
    starWarned = new Set<string>();

    retryIn(id: string, delayMs: number): void {
        const st = this.state.get(id) ?? { retryAt: null, backoff: null };
        st.retryAt = Date.now() + delayMs;
        this.state.set(id, st);
    }

    /** Exponential backoff, doubling to a one-minute ceiling. */
    backoff(id: string): void {
        const st = this.state.get(id) ?? { retryAt: null, backoff: null };
        const delay = st.backoff ?? FIRST_BACKOFF_MS;
        st.backoff = Math.min(delay * 2, MAX_BACKOFF_MS);
        st.retryAt = Date.now() + delay;
        this.state.set(id, st);
    }

    clearBackoff(id: string): void {
        const st = this.state.get(id);
        if (st) {
            st.backoff = null;
            st.retryAt = null;
        }
    }

    /** Retires a user's token permanently — a 401 will not fix itself, so
     *  retrying only spends the budget. The empty-token guard matters: `cycle`
     *  compares `deadToken.get(userId) === token`, and tombstoning `""` would
     *  stop every watch of a user who has no PAT while `has_github_pat` still
     *  reported false, so the UI would show nothing wrong. Unauthenticated 401s
     *  are also the case where the fix is "set a PAT", not "stop polling". */
    tombstone(userId: string, token: string): void {
        if (token) this.deadToken.set(userId, token);
    }

    /** Rebuild the work list from the cross-user feed. */
    reconcile(subs: readonly EventSubscription[]): void {
        const byId = new Map<string, Watch>();
        for (const sub of subs) {
            if (sub.provider !== "github") continue;
            const repo = (sub.config.repo ?? "").trim();
            if (!validRepo(repo)) {
                console.error(
                    // fingerprinted, not echoed: `effectiveEventConfig` resolves a
                    // value edge into ANY config field, so a secret variable wired
                    // to `repo` arrives here as plaintext — and it will never be
                    // valid, so the invalid branch is exactly where it would print
                    // in full.
                    `[github] skipping subscription for workflow ${sub.workflowId}: invalid repository (${fp(repo)})`,
                );
                continue;
            }
            if (!RESOURCES.includes(sub.event)) continue;
            const resource = sub.event as Resource;
            let branch = (sub.config.branch ?? "").trim();
            if (resource === "github-push" && branch && !validBranch(branch)) {
                console.error(
                    `[github ${fp(repo)}] skipping subscription for workflow ${sub.workflowId}: invalid branch (${fp(branch)})`,
                );
                continue;
            }
            if (resource !== "github-push") branch = "";
            const key = `${repo.toLowerCase()}\n${resource}\n${branch}`;
            const id = `${sub.userId}\n${key}`;
            let watch = byId.get(id);
            if (!watch) {
                watch = { id, userId: sub.userId, key, repo, resource, branch, subs: [] };
                byId.set(id, watch);
            }
            watch.subs.push(sub);
        }
        // a watch that is gone takes its 404 timer and backoff ladder with it;
        // its cursor row stays, so re-adding the workflow does not re-baseline
        for (const id of this.state.keys()) if (!byId.has(id)) this.state.delete(id);
        this.watches = [...byId.values()];
    }

    /**
     * The repo's default branch, for a push node with no branch filter. Cached
     * for the life of the process; re-resolving after a restart costs one
     * request, and the cursor is keyed by the empty filter, so a default-branch
     * rename does not re-baseline.
     * A failure carries the same taxonomy the watch fetch uses, so a lookup that
     * 404s parks the watch for 15 min like any other inaccessible repo. Feeding
     * it into the exponential ladder instead re-asked ~60×/hr, and this call is
     * unconditional (no ETag), so it burned the whole 60 req/hr unauthenticated
     * budget and dragged every other watch into the shared rate-limit pause.
     */
    async resolveDefaultBranch(
        userId: string,
        token: string,
        repo: string,
    ): Promise<{ branch: string } | { fail: Outcome }> {
        const cacheKey = `${userId}\n${repo.toLowerCase()}`;
        const cached = this.defaultBranch.get(cacheKey);
        if (cached !== undefined) return { branch: cached };
        let res: Res;
        try {
            res = await request(`${API_BASE}/repos/${repo}`, token, GITHUB_ACCEPT, null, FETCH_TIMEOUT_MS);
        } catch (e) {
            console.error(`[github ${repo}] default branch lookup failed: ${errMsg(e)}`);
            return { fail: "backoff" };
        }
        if (res.status !== 200) {
            console.error(`[github ${repo}] default branch lookup failed (${res.status})`);
            return { fail: classify(res, Date.now()) };
        }
        let branch = "";
        try {
            branch = s(JSON.parse(res.body), "default_branch");
        } catch {
            // unparseable — falls through to the backoff below
        }
        if (!validBranch(branch)) return { fail: "backoff" };
        this.defaultBranch.set(cacheKey, branch);
        return { branch };
    }

    async pollWatch(watch: Watch, token: string, budget: string): Promise<void> {
        const { id, userId, key, repo, resource } = watch;
        const watchTag = tag(watch);
        let branch = watch.branch;
        if (resource === "github-push" && !branch) {
            const resolved = await this.resolveDefaultBranch(userId, token, repo);
            if ("fail" in resolved) {
                const fail = resolved.fail;
                if (fail === "notFound") return this.retryIn(id, NOT_FOUND_RETRY_MS);
                if (typeof fail === "object") {
                    this.resumeAt.set(budget, Date.now() + fail.rateLimited);
                    return;
                }
                if (fail === "dead") return this.tombstone(userId, token);
                return this.backoff(id);
            }
            branch = resolved.branch;
        }

        const { cursor, etag } = await loadCursor(userId, key);
        const url = `${API_BASE}${resourcePath(resource, repo, branch)}`;
        // Stargazers: page 1 holds the OLDEST stars and never changes, so a
        // conditional GET there would 304 forever while new stars land on the
        // last page. Page 1 is unconditional; only the last-page fetch carries
        // the ETag, which is why a star watch costs one request per poll.
        const star = resource === "github-star";
        let res: Res;
        try {
            res = await request(url, token, star ? STAR_ACCEPT : GITHUB_ACCEPT, star ? null : etag, FETCH_TIMEOUT_MS);
            if (star && res.status === 200) {
                const page = linkLastPage(res);
                if (page !== null && page > 1) {
                    res = await request(`${url}&page=${page}`, token, STAR_ACCEPT, etag, FETCH_TIMEOUT_MS);
                }
            }
        } catch (e) {
            console.error(`[github ${watchTag}] fetch failed: ${errMsg(e)}`);
            return this.backoff(id);
        }

        this.interval = pollInterval(res, this.interval);
        // A completed poll is not due again until the cadence elapses (the
        // failure arms below set their own, longer, retry). Without it every
        // `subscriptionsChanged()` wake (2s debounce) ran a full pass over every
        // watch, ignoring `interval` entirely — free for the conditional GETs,
        // but a star watch's page-1 fetch is unconditional by design and would
        // eat the 60 req/hr unauthenticated budget in a minute.
        const due = this.interval;
        const now = Date.now();
        const outcome = classify(res, now);
        if (typeof outcome === "object") {
            console.error(
                `[github ${watchTag}] rate limited — waiting ${Math.trunc(outcome.rateLimited / 1000)}s for reset; a fine-grained PAT raises the limit to 5000/hr`,
            );
            this.resumeAt.set(budget, now + outcome.rateLimited);
            return;
        }
        switch (outcome) {
            // no new data, no quota spent
            case "notModified":
                this.clearBackoff(id);
                this.retryIn(id, due);
                return;
            case "dead":
                console.error(
                    `[github ${watchTag}] giving up: authentication failed${token ? ` for ${fp(token)}` : ""} — check the access token (a fine-grained PAT with read access)`,
                );
                this.tombstone(userId, token);
                return;
            case "notFound":
                console.error(
                    `[github ${watchTag}] repo not accessible (${res.status}) — check that ${repo} exists and the token (if any) can read it; retrying in 15 min`,
                );
                this.retryIn(id, NOT_FOUND_RETRY_MS);
                return;
            case "backoff":
                console.error(`[github ${watchTag}] fetch failed (${res.status}): ${res.body.slice(0, 200)}`);
                this.backoff(id);
                return;
        }

        let next: string;
        let built: Built[];
        try {
            [next, built] = apply(resource, repo, branch, JSON.parse(res.body), cursor, now);
        } catch (e) {
            console.error(`[github ${watchTag}] could not parse the response: ${errMsg(e)}`);
            return this.backoff(id);
        }
        this.clearBackoff(id);
        this.retryIn(id, due);
        // The cursor is written BEFORE dispatch, so a crash mid-run cannot
        // re-deliver on the next start. A run that dies takes its event with it;
        // the alternative replays it every start.
        // `this.etag = res.headers.get("etag") ?? this.etag` — a response without
        // the header KEEPS the stored one. Writing "" through would drop the
        // conditional request and start spending quota.
        try {
            await saveCursor(userId, key, next, header(res, "etag") || (etag ?? ""));
        } catch (e) {
            console.error(`[github ${watchTag}] could not persist the cursor: ${errMsg(e)}`);
        }
        for (const item of built) if (item.event === "github-push") await enrichPush(token, repo, item);
        // The other four were age-guarded inside `apply`; a push has no
        // timestamp until the compare call above supplies one, so its half of
        // the guard runs here. The cursor was written before either — a skipped
        // event is acked, never re-examined.
        for (const item of built.filter((b) => freshBuilt(b, now))) {
            const payload = dispatchPayload(item);
            for (const sub of watch.subs) if (subWantsEvent(sub, item)) deliver(sub, payload, watchTag);
        }
    }

    /** One user's share of a pass: their PAT, their tombstone, their budget. */
    async pollUser(userId: string, watches: Watch[]): Promise<void> {
        const token = ((await getSecret(userId, Secret.GithubPat)) ?? "").trim();
        // re-arm the once-per-state-change star warning as soon as a PAT exists
        if (token) this.starWarned.delete(userId);
        const budget = token ? userId : ANON_BUDGET;
        if ((this.resumeAt.get(budget) ?? 0) > Date.now()) return;
        this.resumeAt.delete(budget);
        if (this.deadToken.get(userId) === token) return; // 401 tombstone — only a different token value revives it
        this.deadToken.delete(userId);
        // A malformed token is a 401 that has not happened yet: polling with
        // garbage spends the unauthenticated budget and fails every private
        // repo, so treat it as one — dead until the value changes.
        if (token && !validToken(token)) {
            console.error(`[github] access token is malformed (${fp(token)}) — not polling`);
            this.deadToken.set(userId, token);
            return;
        }

        for (const watch of watches) {
            const retryAt = this.state.get(watch.id)?.retryAt ?? null;
            if (retryAt !== null && Date.now() < retryAt) continue;
            // a star watch with no PAT would burn the anonymous budget and park
            // every other tokenless watch — logged once, not once per 30s pass
            if (!pollable(watch.resource, token)) {
                if (!this.starWarned.has(userId)) {
                    this.starWarned.add(userId);
                    console.error(
                        "[github] github-star needs an access token — not polling it (unauthenticated it would spend the whole 60/hr budget and stall every other watch); add one in settings",
                    );
                }
                continue;
            }
            try {
                await this.pollWatch(watch, token, budget);
            } catch (e) {
                // a failed cursor read (Postgres): back off, never re-baseline
                console.error(`[github ${tag(watch)}] poll failed: ${errMsg(e)}`);
                this.backoff(watch.id);
            }
            // a rate limit and a dead token both cover every watch on that
            // budget: stop rather than collect the same failure five times
            if (this.resumeAt.has(budget) || this.deadToken.has(userId)) return;
        }
    }

    /** One reconcile plus one pass over every due watch, user by user. */
    async cycle(): Promise<void> {
        try {
            this.reconcile(await getEventSubscriptions());
        } catch (e) {
            // A read failure KEEPS the current watches — an empty feed means
            // "stop watching everything", and a transient DB error must not be
            // read as one.
            console.error(`[github] subscription query failed: ${errMsg(e)}`);
        }
        // nothing watches GitHub → no secret is read at all
        for (const [userId, watches] of Map.groupBy(this.watches, (w) => w.userId)) {
            try {
                await this.pollUser(userId, watches);
            } catch (e) {
                // one user's unreadable PAT must not stall everyone after them
                console.error(`[github] poll pass failed for user ${userId}: ${errMsg(e)}`);
            }
        }
    }
}

const g = globalThis as typeof globalThis & { __saturnGithub?: boolean };

/**
 * Starts the poller for every user: one loop, polling every watch in sequence —
 * which keeps one PAT's (or the anonymous) budget from being spent in parallel.
 * Idempotent per process (a globalThis flag, so dev HMR re-evaluating this
 * module does not start a second loop), and its timers are unref'd.
 */
export function start(): void {
    if (g.__saturnGithub) return;
    g.__saturnGithub = true;
    // registered ONCE, before the first read: a change published while a pass
    // is in flight sets `changed`, and the sleep after that pass returns at once
    let changed = false;
    let wake: (() => void) | null = null;
    onSubscriptionsChanged(() => {
        changed = true;
        wake?.();
    });
    console.log(`[github] started (polling every ${POLL_S}s)`);
    void (async () => {
        const poller = new Poller();
        for (;;) {
            // never throws: `cycle` catches the feed read and every user's pass
            await poller.cycle();
            const woken = await new Promise<boolean>((resolve) => {
                if (changed) return resolve(true);
                const timer = setTimeout(() => resolve(false), poller.interval).unref();
                wake = () => {
                    clearTimeout(timer);
                    resolve(true);
                };
            });
            wake = null;
            if (woken) {
                changed = false;
                await sleep(REFRESH_DEBOUNCE_MS, undefined, { ref: false });
            }
        }
    })().catch((e) => console.error(`[github] poller stopped: ${errMsg(e)}`));
}
