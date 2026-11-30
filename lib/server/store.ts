// Workflows and their runs: port of the desktop app's store.rs.
//
// The desktop's `Store` was one SQLite connection behind a Mutex; here every
// method is a function over the one `pg` pool (`db`), taking `userId` first,
// and every statement carries `user_id`. A `workflow_run` belongs to its
// workflow's user: `insertRun` copies the user_id off the workflow row it
// selects, so a run can never be inserted under a workflow its caller does not
// own. Modules that own their own tables (registry, memory, saturn) keep their
// SQL next to the code that gives it meaning and use `db` directly, as they used
// `Store::conn()`. The schema is db/schema.sql; `Store::open`, the vec0 → FTS5
// migration and the Mutex were desktop mechanics and are gone.
//
// No CHECK constraints: `RunTrigger` / `RunStatus` are the source of truth for
// the text columns. The Postgres original accumulated three drop/add constraint
// dances from enum widenings — exactly the drift a CHECK causes.

import { db } from "@/lib/server/db";
import { subscriptionsChanged } from "@/lib/server/events";
import { pgJson, pgText } from "@/lib/server/util";
import { checkGraph } from "@/lib/server/workflow";
import { SATURN_MEMORY_ID } from "@/lib/registry";

export type RunTrigger = "cron" | "manual" | "event";
export type RunStatus = "running" | "success" | "error";

export type Workflow = {
    id: string;
    name: string;
    emoji: string;
    description: string;
    graph: unknown;
    active: boolean;
    last_run_at: number | null;
    created_at: number;
    updated_at: number;
};

/** A `workflow_run` row, read back — the run-history list renders exactly this. */
export type RunRow = {
    id: string;
    trigger: RunTrigger;
    status: RunStatus;
    error: string;
    log: unknown[];
    started_at: number;
    finished_at: number | null;
};

/**
 * A workflow as the list page draws it: metadata plus the newest run's status
 * chip. Deliberately NOT a `Workflow` — the graph is the biggest column in the
 * database and the cards never look at it.
 */
export type WorkflowCard = {
    id: string;
    name: string;
    emoji: string;
    description: string;
    active: boolean;
    /** "running" | "success" | "error", or null when the workflow never ran */
    last_run_status: RunStatus | null;
    last_run_started_at: number | null;
};

// explicit columns: `webhook_secret` must never ride along into a Workflow
const WORKFLOW_SELECT = `select id, name, emoji, description, graph, active, last_run_at, created_at, updated_at
       from workflow`;

const RUN_SELECT = `select id, trigger, status, error, log, started_at, finished_at from workflow_run`;

/**
 * Saturn's two fixed registry rows, per user. `requireUser()` calls this once
 * per user per process, so `on conflict do nothing` makes it idempotent and
 * also reaches an account that existed before a row was added here.
 *
 * Saturn Agent's own memory store: MAX_ENTRIES_PER_KIND is a create-time check
 * this deliberately bypasses — a user with 50 stores of their own must still
 * get Saturn's. registry.deleteEntry refuses to remove it.
 *
 * Saturn Agent's own builtin tools, seeded the same way and for the same
 * reasons: being a registry row is what gives them the settings tool list, the
 * stored allowlist and the off/read/read+write tri-state with no second
 * implementation. created_at 0 pins it FIRST in `order by created_at, id` —
 * Saturn's own tools belong at the top of settings, above whatever the user
 * registered. config stays '{}': the defaults live in saturn.mergeTools, so a
 * builtin added later shows up on its own instead of needing a migration here.
 *
 * The tools id is saturn.TOOLS_ID written out, not imported: saturn.ts imports
 * this module.
 */
export async function seedUser(userId: string): Promise<void> {
    const now = Date.now();
    await db.query(
        `insert into registry_entry (user_id, id, kind, name, emoji, description, config, created_at, updated_at)
         values ($1, $2, 'memory', 'Saturn', '🪐',
                 'What Saturn Agent remembers across conversations.', '{}', $3, $3),
                ($1, '00000000-0000-4000-8000-000000000002', 'saturn', 'Saturn Agent', '🪐',
                 'What Saturn Agent itself can do. Turn a tool off and it leaves the chat.', '{}', 0, $3)
         on conflict do nothing`,
        [userId, SATURN_MEMORY_ID, now],
    );
}

/**
 * Name-and-graph only, and deliberately the *unvalidated* insert: several tests
 * need a row whose graph is malformed, to prove the scanner and the runner
 * survive one. Test-only in the Rust (`#[cfg(test)]`); no production caller.
 */
export async function createWorkflow(userId: string, name: string, graph: unknown): Promise<Workflow> {
    return insertWorkflow(userId, name, "⚙️", "", graph, JSON.stringify(graph));
}

/**
 * The `create_workflow` command. A create that carries a graph passes the same
 * gate `setGraph` applies, so no write path can leave a graph in the database
 * that the designer would refuse to save and `executeRun` would refuse to
 * deserialize.
 */
export async function createWorkflowWith(
    userId: string,
    name: string,
    emoji: string,
    description: string,
    graph: unknown,
): Promise<Workflow> {
    const json = checkGraph(graph);
    return insertWorkflow(userId, name, emoji, description, graph, json);
}

async function insertWorkflow(
    userId: string,
    name: string,
    emoji: string,
    description: string,
    graph: unknown,
    json: string,
): Promise<Workflow> {
    const now = Date.now();
    const wf: Workflow = {
        id: crypto.randomUUID(),
        name,
        emoji,
        description,
        graph,
        active: true,
        last_run_at: null,
        created_at: now,
        updated_at: now,
    };
    await db.query(
        `insert into workflow (id, user_id, name, emoji, description, graph, active, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)`,
        [wf.id, userId, wf.name, wf.emoji, wf.description, json, wf.active, wf.created_at, wf.updated_at],
    );
    // The subscription feed is derived from these rows, so every workflow write
    // invalidates it and wakes the transports. It lives here rather than at the
    // call sites because an RPC command or an agent tool that forgets it leaves
    // a deleted event node delivering, and a saved bot token invisible, for a
    // full minute.
    subscriptionsChanged();
    return wf;
}

export async function listWorkflows(userId: string): Promise<Workflow[]> {
    const { rows } = await db.query(`${WORKFLOW_SELECT} where user_id = $1 order by updated_at desc`, [userId]);
    return rows;
}

/**
 * One row by id. Not `listWorkflows().find(…)`: `graph` is the largest column
 * in the database, and that shape read and parsed *every* workflow's graph — on
 * the designer's page load and, worse, once per delivered Discord/Telegram
 * message through `ingestEvent`.
 */
export async function workflow(userId: string, id: string): Promise<Workflow | null> {
    const { rows } = await db.query(`${WORKFLOW_SELECT} where id = $1 and user_id = $2`, [id, userId]);
    return rows[0] ?? null;
}

/**
 * The workflow list, each row carrying its newest run. One query, not N+1: the
 * lateral subquery picks the newest run off `workflow_run_recent`
 * (workflow_id, started_at desc).
 *
 * `created_at desc` — the list page's order, not `listWorkflows`'
 * `updated_at desc`. Cards must not reshuffle under the user every time an
 * autosave touches a row.
 */
export async function listWorkflowCards(userId: string): Promise<WorkflowCard[]> {
    const { rows } = await db.query(
        `select w.id, w.name, w.emoji, w.description, w.active,
                r.status as last_run_status, r.started_at as last_run_started_at
           from workflow w
           left join lateral (
               select status, started_at from workflow_run
                where workflow_id = w.id order by started_at desc limit 1
           ) r on true
          where w.user_id = $1
          order by w.created_at desc`,
        [userId],
    );
    return rows;
}

/** Run history for one workflow, newest first. */
export async function listRuns(userId: string, workflowId: string, limit: number): Promise<RunRow[]> {
    const { rows } = await db.query(
        `${RUN_SELECT} where workflow_id = $1 and user_id = $2 order by started_at desc limit $3`,
        [workflowId, userId, limit],
    );
    return rows;
}

/**
 * Metadata only — the graph is the designer's to write. No
 * `subscriptionsChanged()`: a name or emoji cannot change which events are
 * subscribed to, and this fires on every keystroke-close of the edit modal.
 */
export async function updateWorkflowMeta(
    userId: string,
    id: string,
    name: string,
    emoji: string,
    description: string,
): Promise<boolean> {
    const { rowCount } = await db.query(
        `update workflow set name = $3, emoji = $4, description = $5, updated_at = $6
          where id = $1 and user_id = $2`,
        [id, userId, name, emoji, description, Date.now()],
    );
    return rowCount === 1;
}

/**
 * The designer's autosave. Validates before writing: a graph that fails
 * `isWorkflowGraph` deserializes into something the interpreter chokes on, and
 * the only symptom would be "workflow graph is malformed" the next time the
 * schedule fires.
 */
export async function setGraph(userId: string, id: string, graph: unknown): Promise<boolean> {
    const json = checkGraph(graph);
    const { rowCount } = await db.query(
        `update workflow set graph = $3::jsonb, updated_at = $4 where id = $1 and user_id = $2`,
        [id, userId, json, Date.now()],
    );
    // graph edits add and remove event nodes and change bot tokens. Cheap by
    // design: the transports debounce, so an autosave burst collapses.
    subscriptionsChanged();
    return rowCount === 1;
}

/**
 * Explicit desired state, never a flip — a double-click must be idempotent.
 * `active` gates event delivery as well as cron, so the transports have to be
 * woken.
 */
export async function setActive(userId: string, id: string, active: boolean): Promise<boolean> {
    const { rowCount } = await db.query(
        `update workflow set active = $3, updated_at = $4 where id = $1 and user_id = $2`,
        [id, userId, active, Date.now()],
    );
    subscriptionsChanged();
    return rowCount === 1;
}

/**
 * Idempotent: a row already gone (another tab deleted it) is not an error.
 * `workflow_run` cascades on its FK.
 */
export async function deleteWorkflow(userId: string, id: string): Promise<void> {
    await db.query(`delete from workflow where id = $1 and user_id = $2`, [id, userId]);
    // unconditional, like `registry.deleteEntry`: the workflow's event nodes are
    // gone and a spurious wake costs one feed scan.
    subscriptionsChanged();
}

/**
 * Atomically claims a workflow for this tick: stamps `last_run_at` only if the
 * workflow is active and has not run inside the guard window. `false` means
 * someone else (a catch-up replay, a duplicate tick) already has it. One
 * conditional UPDATE is atomic under Postgres row locking, so two claimers race
 * safely: the loser re-checks the predicate against the winner's stamp.
 */
export async function claimWorkflow(userId: string, id: string, guardSecs: number): Promise<boolean> {
    const now = Date.now();
    // guard 0 is the event path, and it means "no cooldown whatsoever" — the
    // TypeScript's claim UPDATE carried no time predicate at all. `now - 0` is
    // not the same thing: it refuses the claim whenever last_run_at sits in the
    // FUTURE, so one NTP step backwards silently drops every Discord/Telegram
    // delivery as "inactive" until wall clock catches up. A null cutoff is the
    // Rust's i64::MAX.
    const cutoff = guardSecs <= 0 ? null : now - guardSecs * 1000;
    const { rowCount } = await db.query(
        `update workflow set last_run_at = $3
          where id = $1 and user_id = $2 and active
            and (last_run_at is null or $4::bigint is null or last_run_at <= $4::bigint)`,
        [id, userId, now, cutoff],
    );
    return rowCount === 1;
}

/**
 * The newest run, or null. No production caller in the Rust either — the
 * run-history UI reads `listRuns` and the list page's chip comes from
 * `listWorkflowCards` — but other modules' tests read it.
 */
export async function latestRun(userId: string, workflowId: string): Promise<RunRow | null> {
    const { rows } = await db.query(
        `${RUN_SELECT} where workflow_id = $1 and user_id = $2 order by started_at desc limit 1`,
        [workflowId, userId],
    );
    return rows[0] ?? null;
}

/**
 * Returns the run id; the run is left `running` until `finishRun`. Throws when
 * the workflow is not this user's (the Rust's FK failure, now also the tenancy
 * check: the run's user_id is copied off the workflow row).
 */
export async function insertRun(userId: string, workflowId: string, trigger: RunTrigger): Promise<string> {
    const id = crypto.randomUUID();
    const { rowCount } = await db.query(
        `insert into workflow_run (id, user_id, workflow_id, trigger, status, started_at)
         select $1::uuid, user_id, id, $4::text, 'running', $5::bigint from workflow where id = $2 and user_id = $3`,
        [id, workflowId, userId, trigger, Date.now()],
    );
    if (rowCount !== 1) throw new Error("workflow not found");
    return id;
}

/**
 * Deliberately does NOT touch `workflow.last_run_at`. That column is the claim
 * ledger, not a completion record: `claimWorkflow`'s guard window is measured
 * from it, so stamping it again here would push the next eligible claim to
 * finish+guard instead of claim+guard, and any run outlasting
 * (interval - guard) would silently swallow the following tick. The TypeScript
 * wrote it in the two claim UPDATEs only (acf6fc6 lib/runner.server.ts:277,
 * lib/events.server.ts:217).
 */
export async function finishRun(
    userId: string,
    id: string,
    status: RunStatus,
    error: string,
    log: unknown[],
): Promise<void> {
    await db.query(
        `update workflow_run set status = $3, error = $4, log = $5::jsonb, finished_at = $6
          where id = $1 and user_id = $2`,
        [id, userId, status, pgText(error), pgJson(log), Date.now()],
    );
}
