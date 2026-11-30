import { describe, expect, it } from "vitest";
import { db } from "@/lib/server/db";
import { onSubscriptionsChanged } from "@/lib/server/events";
import {
    claimWorkflow,
    createWorkflow,
    createWorkflowWith,
    deleteWorkflow,
    finishRun,
    insertRun,
    latestRun,
    listRuns,
    listWorkflowCards,
    listWorkflows,
    seedUser,
    setActive,
    setGraph,
    updateWorkflowMeta,
    workflow,
} from "@/lib/server/store";
import { testUser } from "@/lib/server/testing";
import { MAX_GRAPH_JSON, MAX_NODES } from "@/lib/server/workflow";

const stamp = (userId: string, id: string, at: number) =>
    db.query(`update workflow set last_run_at = $3 where id = $1 and user_id = $2`, [id, userId, at]);

describe("store", () => {
    /**
     * A long run must not eat the next tick. `last_run_at` is the claim ledger
     * and `claimWorkflow`'s guard is measured from it, so if `finishRun` were to
     * re-stamp it at completion, any run outlasting (interval - guard) — 10s on a
     * `* * * * *` schedule — would make the following minute a silent no-op.
     */
    it("finishRun leaves the claim stamp alone", async () => {
        const u = await testUser();
        const wf = await createWorkflow(u, "every minute", {});

        // minute N: the tick claims it
        expect(await claimWorkflow(u, wf.id, 50)).toBe(true);
        // …60s ago, i.e. the claim belongs to the previous minute's tick
        const claimedAt = Date.now() - 60_000;
        await stamp(u, wf.id, claimedAt);
        // that run took ~60s and finishes now
        const run = await insertRun(u, wf.id, "cron");
        await finishRun(u, run, "success", "", []);

        expect((await workflow(u, wf.id))!.last_run_at).toBe(claimedAt);
        // minute N+1's tick: the claim is a full minute past the stamp, so it takes
        expect(await claimWorkflow(u, wf.id, 50)).toBe(true);
    });

    /**
     * The event path claims with guard 0, which must mean "no cooldown at all".
     * Computing `now - 0` instead refuses every claim while `last_run_at` sits in
     * the future, so one NTP step backwards silently drops every delivery.
     */
    it("a zero-guard claim survives a clock step backwards", async () => {
        const u = await testUser();
        const wf = await createWorkflow(u, "mention", {});
        await stamp(u, wf.id, Date.now() + 600_000);

        expect(await claimWorkflow(u, wf.id, 0)).toBe(true);
        // the cron guard is unchanged: it still suppresses inside its window
        expect(await claimWorkflow(u, wf.id, 50)).toBe(false);
        // and an inactive workflow is never claimed
        await setActive(u, wf.id, false);
        expect(await claimWorkflow(u, wf.id, 0)).toBe(false);
    });

    /**
     * The list page's newest-run chip. The lateral subquery has to pick the
     * LATEST run per workflow and leave a never-run workflow null.
     */
    it("cards carry each workflow's newest run", async () => {
        const u = await testUser();
        const a = await createWorkflow(u, "first", {});
        const b = await createWorkflow(u, "second", {});
        const never = await createWorkflow(u, "never ran", {});
        // space created_at so the ORDER BY is what is actually under test
        for (const [i, id] of [a.id, b.id, never.id].entries()) {
            await db.query(`update workflow set created_at = $2 where id = $1`, [id, i]);
        }

        // two runs on `a`: an older success, then a newer error
        const old = await insertRun(u, a.id, "cron");
        await finishRun(u, old, "success", "", []);
        const fresh = await insertRun(u, a.id, "manual");
        await finishRun(u, fresh, "error", "boom", []);
        await db.query(`update workflow_run set started_at = 1000 where id = $1`, [old]);
        await db.query(`update workflow_run set started_at = 2000 where id = $1`, [fresh]);
        // one still-running run on `b`
        await insertRun(u, b.id, "event");

        const cards = await listWorkflowCards(u);
        expect(cards.map((c) => c.name)).toEqual(["never ran", "second", "first"]);
        const card = (id: string) => cards.find((c) => c.id === id)!;
        expect(card(a.id).last_run_status).toBe("error");
        expect(card(a.id).last_run_started_at).toBe(2000);
        expect(card(b.id).last_run_status).toBe("running");
        expect(card(never.id).last_run_status).toBeNull();
        expect(card(never.id).last_run_started_at).toBeNull();
        expect(Object.keys(card(a.id)).sort()).toEqual(
            ["active", "description", "emoji", "id", "last_run_started_at", "last_run_status", "name"].sort(),
        );

        // run history is scoped and newest-first
        const runs = await listRuns(u, a.id, 50);
        expect(runs).toHaveLength(2);
        expect(runs[0].status).toBe("error");
        expect(runs[0].error).toBe("boom");
        expect(runs[1].trigger).toBe("cron");
        expect(await listRuns(u, a.id, 1)).toHaveLength(1);
        expect(await listRuns(u, never.id, 50)).toEqual([]);
        expect((await latestRun(u, a.id))!.id).toBe(fresh);
        expect(await latestRun(u, never.id)).toBeNull();
    });

    /**
     * `setGraph` is the only writer of the `graph` column the designer can
     * reach, so every cap has to be enforced here.
     */
    it("setGraph enforces the shape and the caps", async () => {
        const u = await testUser();
        const wf = await createWorkflow(u, "wf", {});
        const node = (i: number, config: Record<string, string> = {}) => ({
            id: `n${i}`,
            type: "print",
            x: 0,
            y: 0,
            config,
        });
        const good = { nodes: [node(0)], edges: [] };
        expect(await setGraph(u, wf.id, good)).toBe(true);
        expect((await workflow(u, wf.id))!.graph).toEqual(good);

        await expect(setGraph(u, wf.id, {})).rejects.toThrow("Invalid graph");
        const tooMany = Array.from({ length: MAX_NODES + 1 }, (_, i) => node(i));
        await expect(setGraph(u, wf.id, { nodes: tooMany, edges: [] })).rejects.toThrow("Graph too large");
        // under the node cap but over the serialized-JSON cap
        const fat = Array.from({ length: 10 }, (_, i) => node(i, { text: "x".repeat(MAX_GRAPH_JSON / 5) }));
        await expect(setGraph(u, wf.id, { nodes: fat, edges: [] })).rejects.toThrow("Graph too large");
        // a rejected save must not have touched the row
        expect((await workflow(u, wf.id))!.graph).toEqual(good);
        // an id that is not there reports it rather than silently succeeding
        expect(await setGraph(u, crypto.randomUUID(), good)).toBe(false);

        // the create path shares the gate, and the row must not exist afterwards
        const before = (await listWorkflows(u)).length;
        await expect(createWorkflowWith(u, "x", "⚙️", "", {})).rejects.toThrow("Invalid graph");
        expect(await listWorkflows(u)).toHaveLength(before);
    });

    it("round trip", async () => {
        const u = await testUser();
        const wf = await createWorkflow(u, "nightly digest", { nodes: [], edges: [] });
        const listed = await listWorkflows(u);
        expect(listed).toHaveLength(1);
        expect(listed[0]).toEqual(wf);
        expect(listed[0].active).toBe(true);
        expect(listed[0].last_run_at).toBeNull();

        const run = await insertRun(u, wf.id, "manual");
        await finishRun(u, run, "error", "boom", [{ kind: "log", text: "hello" }]);
        const back = (await latestRun(u, wf.id))!;
        expect([back.status, back.error]).toEqual(["error", "boom"]);
        expect(back.log).toEqual([{ kind: "log", text: "hello" }]);
        expect(back.finished_at).not.toBeNull();
        // never claimed, so nothing stamped the workflow — only claimWorkflow does
        expect((await workflow(u, wf.id))!.last_run_at).toBeNull();

        expect(await updateWorkflowMeta(u, wf.id, "renamed", "🌙", "d")).toBe(true);
        expect(await workflow(u, wf.id)).toMatchObject({ name: "renamed", emoji: "🌙", description: "d" });

        await deleteWorkflow(u, wf.id);
        await deleteWorkflow(u, wf.id); // idempotent
        expect(await workflow(u, wf.id)).toBeNull();
        const { rows } = await db.query(`select count(*)::int as n from workflow_run where workflow_id = $1`, [wf.id]);
        expect(rows[0].n).toBe(0); // runs cascade
    });

    it("every mutation but a metadata edit wakes the transports", async () => {
        const u = await testUser();
        let woken = 0;
        const off = onSubscriptionsChanged(() => woken++);
        const wf = await createWorkflowWith(u, "wf", "⚙️", "", { nodes: [], edges: [] });
        expect(woken).toBe(1);
        await updateWorkflowMeta(u, wf.id, "n", "⚙️", "");
        expect(woken).toBe(1);
        await setGraph(u, wf.id, { nodes: [], edges: [] });
        await setActive(u, wf.id, false);
        await deleteWorkflow(u, wf.id);
        expect(woken).toBe(4);
        off();
    });

    it("seedUser inserts Saturn's two fixed rows, once", async () => {
        const u = await testUser();
        await seedUser(u);
        await seedUser(u);
        const { rows } = await db.query(
            `select id, kind, name, emoji, created_at from registry_entry where user_id = $1 order by created_at, id`,
            [u],
        );
        expect(rows.map((r) => [r.id, r.kind, r.name, r.emoji])).toEqual([
            ["00000000-0000-4000-8000-000000000002", "saturn", "Saturn Agent", "🪐"],
            ["00000000-0000-4000-8000-000000000001", "memory", "Saturn", "🪐"],
        ]);
        expect(rows[0].created_at).toBe(0); // pinned first in settings
        // the same fixed ids for a second user
        const v = await testUser();
        await seedUser(v);
        const { rows: other } = await db.query(`select count(*)::int as n from registry_entry where user_id = $1`, [v]);
        expect(other[0].n).toBe(2);
    });

    it("user B can neither read, change, claim nor delete user A's workflows and runs", async () => {
        const a = await testUser();
        const b = await testUser();
        const wf = await createWorkflow(a, "a's", { nodes: [], edges: [] });
        const run = await insertRun(a, wf.id, "manual");

        expect(await workflow(b, wf.id)).toBeNull();
        expect(await listWorkflows(b)).toEqual([]);
        expect(await listWorkflowCards(b)).toEqual([]);
        expect(await listRuns(b, wf.id, 50)).toEqual([]);
        expect(await latestRun(b, wf.id)).toBeNull();
        expect(await updateWorkflowMeta(b, wf.id, "pwned", "⚙️", "")).toBe(false);
        expect(await setGraph(b, wf.id, { nodes: [], edges: [] })).toBe(false);
        expect(await setActive(b, wf.id, false)).toBe(false);
        expect(await claimWorkflow(b, wf.id, 0)).toBe(false);
        await expect(insertRun(b, wf.id, "manual")).rejects.toThrow("workflow not found");
        await finishRun(b, run, "error", "pwned", []);
        await deleteWorkflow(b, wf.id);

        const mine = (await workflow(a, wf.id))!;
        expect(mine).toMatchObject({ name: "a's", active: true, last_run_at: null });
        const r = (await latestRun(a, wf.id))!;
        expect([r.status, r.error]).toEqual(["running", ""]);
    });
});
