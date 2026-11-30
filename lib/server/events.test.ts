// Port of the tests in the desktop app's events.rs, plus tenancy: a subscription
// never resolves another user's variable, and ingestEvent refuses a workflow
// that is not the caller's. The feed is cross-user and other test files write
// workflows into the same database, so every feed assertion looks only at this
// test's own user's subscriptions.
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { CATALOG } from "@/lib/workflow";
import { db } from "@/lib/server/db";
import {
    type EventSubscription,
    fp,
    getEventSubscriptions,
    ingestEvent,
    MAX_EVENT_PAYLOAD,
    onSubscriptionsChanged,
    samplePayload,
    subscriptionsChanged,
} from "@/lib/server/events";
import { EXTENSION_EVENTS_BY_KEY } from "@/lib/integrations";
import { saveVariable } from "@/lib/server/registry";
import { has, Secret } from "@/lib/server/secrets";
import { claimWorkflow, createWorkflow, latestRun } from "@/lib/server/store";
import { testUser } from "@/lib/server/testing";

const node = (id: string, type: string, config: Record<string, string>) => ({ id, type, x: 0, y: 0, config });
const valueEdge = (from: string, fromPort: string, to: string, toPort: string) => ({
    id: `${from}-${to}-${toPort}`,
    from: { nodeId: from, portId: fromPort },
    to: { nodeId: to, portId: toPort },
    kind: "value",
});
const flowEdge = (from: string, to: string) => ({
    id: `${from}-${to}-flow`,
    from: { nodeId: from, portId: "out" },
    to: { nodeId: to, portId: "in" },
    kind: "flow",
});
const deactivate = (userId: string, id: string) =>
    db.query("update workflow set active = false where id = $1 and user_id = $2", [id, userId]);
const runs = async (userId: string) =>
    (await db.query<{ n: number }>("select count(*)::int as n from workflow_run where user_id = $1", [userId])).rows[0].n;

/** A fresh read of the whole feed, narrowed to one user. */
async function feed(userId: string): Promise<EventSubscription[]> {
    subscriptionsChanged();
    return (await getEventSubscriptions()).filter((s) => s.userId === userId);
}

describe("descriptors and samples", () => {
    // catalog.json is generated from the same descriptors, so this pins the join:
    // an event that reaches the catalog without its platform/requiredConfig shows
    // up here instead of as a node no transport ever subscribes to
    it("events match the catalog", () => {
        const catalogEvents = CATALOG.filter((e) => e.key.startsWith("event:"));
        for (const entry of catalogEvents) {
            const desc = EXTENSION_EVENTS_BY_KEY[entry.key];
            expect(desc, entry.key).toBeDefined();
            expect(entry.category).toBe("events");
            for (const req of desc.requiredConfig) expect((entry.config ?? []).some((f) => f.id === req), req).toBe(true);
        }
        expect(Object.keys(EXTENSION_EVENTS_BY_KEY).sort()).toEqual(catalogEvents.map((e) => e.key).sort());
    });

    // Every event node a user can drop on the canvas can seed a test run, and
    // what it seeds is real builder output: a JSON object in the builder's key
    // order (re-stringifying moves nothing) and inside the ingest cap.
    it("every catalog event has a builder-made sample", () => {
        for (const { key } of CATALOG.filter((e) => e.key.startsWith("event:"))) {
            const sample = samplePayload(key);
            if (sample === null) {
                // the one exception: its payload is whatever the caller POSTs
                expect(key).toBe("event:webhook");
                continue;
            }
            const parsed = JSON.parse(sample);
            expect(typeof parsed === "object" && parsed !== null && !Array.isArray(parsed), key).toBe(true);
            expect(Object.keys(parsed).length, key).toBeGreaterThan(0);
            expect(JSON.stringify(parsed), key).toBe(sample);
            expect(sample.length, key).toBeLessThanOrEqual(MAX_EVENT_PAYLOAD);
        }
        // a non-event node id must not throw — executeRun asks blind
        expect(samplePayload("print")).toBeNull();
        expect(samplePayload("event:nope")).toBeNull();
        expect(samplePayload("constructor")).toBeNull();
    });

    // the byte-exact samples gateway.rs / telegram.rs pinned
    it("the samples are the transports' exact shapes", () => {
        expect(samplePayload("event:discord-mentioned")).toBe(
            `{"content":"hey @saturn, summarize today's thread","authorId":"111111111111111111","authorUsername":"ada","channelId":"222222222222222222","guildId":"333333333333333333","messageId":"444444444444444444","timestamp":"2026-07-18T12:34:56.000Z"}`,
        );
        expect(samplePayload("event:telegram-message")).toBe(
            `{"text":"hey saturn, what's the weather tomorrow?","chatId":"123456789","chatType":"private","userId":"123456789","username":"ada","firstName":"Ada","messageId":"42","date":"2026-07-18T12:34:56.000Z"}`,
        );
        // …and the ones github.rs pinned (its push is the unenriched shape)
        expect(samplePayload("event:github-push")).toBe(
            `{"repo":"octocat/hello-world","ref":"refs/heads/main","branch":"main","pusher":"","commitCount":"0","headSha":"0f7a2c9e5c8d4b1a9e3f6d2c8b7a5e4d3c2b1a09","beforeSha":"9b1d3f7e6a5c4d3b2a1f0e9d8c7b6a5f4e3d2c1b","messages":[],"compareUrl":"https://github.com/octocat/hello-world/compare/9b1d3f7e6a5c4d3b2a1f0e9d8c7b6a5f4e3d2c1b...0f7a2c9e5c8d4b1a9e3f6d2c8b7a5e4d3c2b1a09","timestamp":""}`,
        );
        expect(samplePayload("event:github-issue")).toBe(
            `{"repo":"octocat/hello-world","number":"17","title":"Crash when input is empty","body":"Steps to reproduce: run with no arguments…","author":"ada","labels":["bug"],"url":"https://github.com/octocat/hello-world/issues/17","timestamp":"2026-07-18T12:34:56Z"}`,
        );
        expect(samplePayload("event:github-pr")).toBe(
            `{"repo":"octocat/hello-world","number":"42","title":"Add retry logic to the fetcher","body":"Retries transient failures up to 3 times.","author":"ada","sourceBranch":"feature/retries","targetBranch":"main","draft":"false","url":"https://github.com/octocat/hello-world/pull/42","timestamp":"2026-07-18T12:34:56Z"}`,
        );
        expect(samplePayload("event:github-release")).toBe(
            `{"repo":"octocat/hello-world","tag":"v1.2.0","name":"1.2.0","body":"Highlights: retry logic, faster startup.","author":"ada","prerelease":"false","url":"https://github.com/octocat/hello-world/releases/tag/v1.2.0","timestamp":"2026-07-18T12:34:56Z"}`,
        );
        expect(samplePayload("event:github-star")).toBe(
            `{"repo":"octocat/hello-world","user":"ada","timestamp":"2026-07-18T12:34:56Z"}`,
        );
    });
});

describe("the subscription feed", () => {
    // what each transport gets, and everything deliberately withheld from it
    it("normalizes every event node", async () => {
        const u = await testUser();

        // a literal bot token, one blank optional filter and one set one
        const discord = await createWorkflow(u, "discord", {
            nodes: [node("d", "event:discord-mentioned", { botToken: " literal-token ", guildId: "", channelId: "222" })],
            edges: [],
        });

        // the point of the whole module: the graph holds a sentinel, the secret
        // table holds the plaintext, and only the subscription carries the token
        const variableId = await saveVariable(u, null, "tg token", "1:secret-token", false, true);
        expect(await has(u, Secret.Variable(variableId))).toBe(true);
        const telegram = await createWorkflow(u, "telegram", {
            nodes: [
                node("v", `variable:${variableId}`, {}),
                // the literal loses to the edge, even though it is set
                node("t", "event:telegram-message", { botToken: "stale" }),
            ],
            edges: [valueEdge("v", "value", "t", "botToken")],
        });

        // github: no bot token at all, and `repo` rides in config for the poller
        const github = await createWorkflow(u, "github", {
            nodes: [node("g", "event:github-push", { repo: "octocat/hello-world", branch: "main" })],
            edges: [],
        });

        // a string node feeding the token resolves statically
        await createWorkflow(u, "static", {
            nodes: [node("s", "string", { value: " from-a-string-node " }), node("d2", "event:discord-mentioned", {})],
            edges: [valueEdge("s", "value", "d2", "botToken")],
        });

        // every one of these must produce NOTHING
        await createWorkflow(u, "webhook has no transport", { nodes: [node("w", "event:webhook", {})], edges: [] });
        await createWorkflow(u, "blank required config", {
            nodes: [node("b", "event:discord-mentioned", { botToken: "  " })],
            edges: [],
        });
        await createWorkflow(u, "deleted variable", {
            nodes: [
                node("v", "variable:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", {}),
                node("d", "event:discord-mentioned", {}),
            ],
            edges: [valueEdge("v", "value", "d", "botToken")],
        });
        await createWorkflow(u, "dynamic upstream", {
            nodes: [node("c", "concat", {}), node("d", "event:discord-mentioned", { botToken: "literal" })],
            edges: [valueEdge("c", "out", "d", "botToken")],
        });
        const inactive = await createWorkflow(u, "inactive", {
            nodes: [node("d", "event:discord-mentioned", { botToken: "x" })],
            edges: [],
        });
        await deactivate(u, inactive.id);
        await createWorkflow(u, "malformed graph", { nodes: "not an array" });
        // a hostile node type that is a key of Object.prototype must not take the
        // whole cross-user feed down
        await createWorkflow(u, "prototype key", {
            nodes: [node("p", "constructor", {}), node("d", "event:discord-mentioned", { botToken: "  " })],
            edges: [],
        });

        const subs = await feed(u);
        const byEvent = (e: string) => subs.filter((s) => s.event === e);

        const discordSubs = byEvent("discord-mentioned");
        expect(discordSubs).toHaveLength(2);
        const d = discordSubs.find((s) => s.workflowId === discord.id)!;
        expect(d.provider).toBe("discord");
        expect(d.nodeId).toBe("d");
        expect(d.userId).toBe(u);
        expect(d.botToken).toBe("literal-token");
        // botToken never rides in config, blanks are dropped, the rest is trimmed
        expect(d.config).toEqual({ channelId: "222" });
        expect(discordSubs.find((s) => s.workflowId !== discord.id)!.botToken).toBe("from-a-string-node");

        const t = byEvent("telegram-message")[0];
        expect(t.workflowId).toBe(telegram.id);
        expect(t.provider).toBe("telegram");
        expect(t.botToken, "the sentinel did not resolve").toBe("1:secret-token");
        expect(t.config).toEqual({});

        const g = byEvent("github-push")[0];
        expect(g.workflowId).toBe(github.id);
        expect(g.provider).toBe("github");
        expect(g.botToken).toBe("");
        expect(g.config).toEqual({ repo: "octocat/hello-world", branch: "main" });

        expect(subs).toHaveLength(4);
        // and the plaintext is nowhere near a log line
        expect(fp(t.botToken)).toBe("…oken");
        expect(JSON.stringify(t)).not.toContain("secret-token");
        expect(JSON.parse(JSON.stringify(t)).botToken).toBe("…oken");
        expect(inspect(t)).not.toContain("secret-token");
        expect(inspect(subs)).not.toContain("secret-token");
    });

    // 500 caps scanned *workflows* per user, so 501 subscribable ones yield 500
    // — and none of them crowds out another user's older workflow
    it("MAX_SUBSCRIPTIONS caps the scan per user", async () => {
        const other = await testUser();
        const u = await testUser();
        try {
            await createWorkflow(other, "older", {
                nodes: [node("t", "event:telegram-message", { botToken: "123:abc" })],
                edges: [],
            });
            const graph = { nodes: [node("d", "event:discord-mentioned", { botToken: "t" })], edges: [] };
            await db.query(
                `insert into workflow (id, user_id, name, graph, created_at, updated_at)
                 select gen_random_uuid(), $1, 'wf ' || i, $2::jsonb, $3, $3 from generate_series(0, 500) i`,
                [u, JSON.stringify(graph), Date.now() + 60_000],
            );
            subscriptionsChanged();
            const all = await getEventSubscriptions();
            expect(all.filter((s) => s.userId === u)).toHaveLength(500);
            expect(all.filter((s) => s.userId === other)).toHaveLength(1);
        } finally {
            // 501 active event workflows would bloat every later feed test
            await db.query(`delete from "user" where id = any($1)`, [[u, other]]);
            subscriptionsChanged();
        }
    });

    // Both the explicit call and the one every workflow write makes for itself
    // (`store.createWorkflow`), which is what stops a transport listening with a
    // stale token. The cache-hit half is not asserted, as in the Rust: a missed
    // hit costs one scan; a missed invalidation is the dangerous direction.
    it("subscriptionsChanged drops the cached feed", async () => {
        const u = await testUser();
        const graph = { nodes: [node("d", "event:discord-mentioned", { botToken: "t" })], edges: [] };
        await createWorkflow(u, "first", graph);

        subscriptionsChanged(); // start from a known-cold cache
        let woke = 0;
        const off = onSubscriptionsChanged(() => woke++);
        const mine = async () => (await getEventSubscriptions()).filter((s) => s.userId === u).length;
        expect(await mine()).toBe(1);

        // a raw insert, deliberately going around `store.createWorkflow`: the feed
        // must not see it until something invalidates
        await db.query(
            `insert into workflow (id, user_id, name, graph, created_at, updated_at)
             values ($1, $2, 'second', $3::jsonb, 0, 0)`,
            [crypto.randomUUID(), u, JSON.stringify(graph)],
        );
        subscriptionsChanged();
        expect(await mine()).toBe(2);
        // …and the ordinary write path invalidates on its own, with no explicit call
        await createWorkflow(u, "third", graph);
        expect(await mine()).toBe(3);
        // and a transport parked on the signal is awake
        expect(woke).toBe(2);
        off();
        subscriptionsChanged();
        expect(woke).toBe(2);
    });

    it("never resolves one user's variable for another user's workflow", async () => {
        const a = await testUser();
        const b = await testUser();
        const bVar = await saveVariable(b, null, "b token", "b-secret-token", false, true);

        // A wires B's variable id into a required field…
        await createWorkflow(a, "steals the token", {
            nodes: [node("v", `variable:${bVar}`, {}), node("d", "event:discord-mentioned", {})],
            edges: [valueEdge("v", "value", "d", "botToken")],
        });
        // …and as a pasted sentinel into an optional filter
        await createWorkflow(a, "steals a filter", {
            nodes: [node("d", "event:discord-mentioned", { botToken: "a-token", guildId: `{{var:${bVar}}}` })],
            edges: [],
        });
        // B's own workflow resolves it
        await createWorkflow(b, "owner", {
            nodes: [node("v", `variable:${bVar}`, {}), node("d", "event:discord-mentioned", {})],
            edges: [valueEdge("v", "value", "d", "botToken")],
        });

        subscriptionsChanged();
        const all = await getEventSubscriptions();
        const aSubs = all.filter((s) => s.userId === a);
        // the required field stayed a sentinel, so no subscription at all
        expect(aSubs).toHaveLength(1);
        // the optional filter stays literal (matches nothing), never B's plaintext
        expect(aSubs[0].config.guildId).toBe(`{{var:${bVar}}}`);
        expect(all.filter((s) => s.userId === a).some((s) => s.botToken === "b-secret-token")).toBe(false);
        expect(all.filter((s) => s.userId === b).map((s) => s.botToken)).toEqual(["b-secret-token"]);
    });
});

describe("ingestEvent", () => {
    // every shape check on the ingest path
    it("validates its input", async () => {
        const u = await testUser();
        const id = crypto.randomUUID();
        await expect(ingestEvent(u, "not-a-uuid", "n", "{}")).rejects.toThrow("invalid workflowId");
        await expect(ingestEvent(u, id, "", "{}")).rejects.toThrow("invalid nodeId");
        await expect(ingestEvent(u, id, "n".repeat(129), "{}")).rejects.toThrow("invalid nodeId");
        expect(await ingestEvent(u, id, "n", "p".repeat(MAX_EVENT_PAYLOAD))).toEqual({ ran: false, reason: "not found" });
        await expect(ingestEvent(u, id, "n", "p".repeat(MAX_EVENT_PAYLOAD + 1))).rejects.toThrow("invalid payload");
        // 8k astral chars: 16k UTF-16 units (under the cap) but 32k bytes
        expect(await ingestEvent(u, id, "n", "😀".repeat(8_000))).toEqual({ ran: false, reason: "not found" });
    });

    // the funnel: what runs, what is refused, and the claim's effect on the
    // ledger the cron tick shares
    it("claims, then runs", async () => {
        const u = await testUser();
        const wf = await createWorkflow(u, "mention → print", {
            nodes: [
                node("d", "event:discord-mentioned", { botToken: "t" }),
                node("p", "print", { message: "ran" }),
            ],
            edges: [flowEdge("d", "p")],
        });
        const ingest = (n: string) => ingestEvent(u, wf.id, n, `{"content":"hi"}`);

        // a node that is not an event node is refused before the claim
        expect(await ingest("p")).toEqual({ ran: false, reason: "no such event node" });
        expect(await ingest("nope")).toEqual({ ran: false, reason: "no such event node" });
        expect(await runs(u)).toBe(0);
        expect(await ingestEvent(u, crypto.randomUUID(), "d", "{}")).toEqual({ ran: false, reason: "not found" });

        const result = await ingest("d");
        expect(result.ran).toBe(true);
        expect(await runs(u)).toBe(1);
        const run = (await latestRun(u, wf.id))!;
        expect(run.id).toBe(result.runId);
        expect(run.trigger).toBe("event");
        expect(run.status, JSON.stringify(run.log)).toBe("success");
        // the wire shape: no `reason` key on a run, no `runId` key on a skip
        expect(Object.keys(result).sort()).toEqual(["ran", "runId"]);

        // the claim stamped the shared ledger, so a cron tick inside its window
        // cannot double-run the same workflow
        expect(await claimWorkflow(u, wf.id, 50)).toBe(false);

        // …but a second delivery DOES run: the event claim has no cooldown
        expect((await ingest("d")).ran).toBe(true);
        expect(await runs(u)).toBe(2);

        // deactivation is re-checked atomically as part of the claim
        await deactivate(u, wf.id);
        expect(await ingest("d")).toEqual({ ran: false, reason: "inactive" });
        expect(await runs(u)).toBe(2);
    });

    // what the transport delivered is what the graph reads off the event node's
    // `payload` port
    it("hands the event payload to the graph", async () => {
        const u = await testUser();
        const wf = await createWorkflow(u, "payload → print", {
            nodes: [
                node("d", "event:discord-mentioned", { botToken: "t" }),
                node("p", "print", { message: "unused" }),
            ],
            edges: [flowEdge("d", "p"), valueEdge("d", "payload", "p", "message")],
        });
        await ingestEvent(u, wf.id, "d", `{"content":"marker"}`);
        const log = JSON.stringify((await latestRun(u, wf.id))!.log);
        expect(log).toContain("marker");
    });

    it("refuses a workflow that is not the caller's", async () => {
        const a = await testUser();
        const b = await testUser();
        const wf = await createWorkflow(a, "a's", {
            nodes: [node("d", "event:discord-mentioned", { botToken: "t" })],
            edges: [],
        });
        expect(await ingestEvent(b, wf.id, "d", "{}")).toEqual({ ran: false, reason: "not found" });
        expect(await runs(a)).toBe(0);
        expect(await runs(b)).toBe(0);
        // and B's attempt did not stamp A's claim ledger
        const { rows } = await db.query("select last_run_at from workflow where id = $1", [wf.id]);
        expect(rows[0].last_run_at).toBeNull();
    });
});
