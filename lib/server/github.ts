// PARTIAL: github.rs is ported in full later in this wave; keep what is here.
//
// Only the five `github-*` payload builders, the dispatch-time size guard and
// the designer samples live here so far — `events.samplePayload` dispatches to
// `samplePayload`.

import { MAX_EVENT_PAYLOAD } from "@/lib/server/events";

const MAX_BODY_CHARS = 4_000;
/** Final re-slice when the built JSON still exceeds `MAX_EVENT_PAYLOAD`. */
const GUARD_BODY_CHARS = 1_000;

/** serde's `v[key]`: a missing key, or indexing a non-object, is null. */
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

/** A number-or-string field as a string — the TypeScript's `numStr`. */
function numStr(v: unknown, key: string): string {
    const x = at(v, key);
    return typeof x === "number" ? String(x) : typeof x === "string" ? x : "";
}

function bodyText(v: unknown, key: string): string {
    return s(v, key).slice(0, MAX_BODY_CHARS);
}

/**
 * One built event: the payload a graph sees, plus the branch the push filter
 * matches on. The builders below ARE the definition of each `github-*` payload
 * shape — `samplePayload` runs them over canned API objects to seed designer
 * test runs, and every existing workflow reads the same key order, so it must
 * not drift.
 */
type Built = {
    event: string;
    branch: string;
    fields: Record<string, string | string[]>;
};

// --- payload builders -------------------------------------------------------
// Ported from lib/githubApp.server.ts:161-226 (buildIssue/buildPr/buildRelease)
// and the poller's own buildPush. Those took the webhook envelope (`p.issue`,
// `p.pull_request`, `p.release`); the REST list endpoints hand back the object
// itself, so these take that object directly. Every value is a string.

function buildPush(repo: string, branch: string, before: string, head: string): Built {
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

function buildIssue(repo: string, issue: unknown): Built {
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
function dispatchPayload(built: Built): string {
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
function sampleItem(event: string): unknown {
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
