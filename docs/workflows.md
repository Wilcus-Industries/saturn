# Workflows: data model, run pipeline, interpreter

> Part of the Saturn docs set indexed in `CLAUDE.md`. Node catalog lives in `docs/nodes.md`, canvas in `docs/designer.md`, senders + event transports in `docs/integrations.md`.

A workflow is a node graph. It triggers from its **event node** (any node in the
catalog's `events` category): the `schedule` node whose `config.cron` fires from
the per-minute tick, the `run` node that fires only on a manual run, or an
`event:<id>` node delivered by one of the three transports or the webhook route.

Entry resolution is catalog-driven — `byKey[type].category === "events"` — so a
new event type is one descriptor in `lib/integrations.ts` plus its transport, and
neither the interpreter nor the designer changes.

**A workflow holds at most one event node.** The designer disables the event chip
once one exists and `validate_graph` errors on two or more. The interpreter
still walks every event-category node, so a legacy multi-event graph stays
correct.

**`active` is the master switch for triggering.** It gates scheduled runs, the
transports *and* the webhook route — the claim, the subscription query and the
webhook's own check all re-read it. Manual and test runs ignore it.

## Storage

Postgres, one `pg` Pool (`lib/server/db.ts`), raw SQL. The whole schema is
`db/schema.sql`: one idempotent file (`create … if not exists` throughout),
applied by `npm run db:migrate` and by vitest's global setup against
`saturn_test`. A schema change is an edit to that file — there is no migration
machinery yet (`docs/open-decisions.md` §4.1). The better-auth tables at its top are generated (see the comment
there) and not hand-edited.

| table | holds |
|---|---|
| `workflow` | id, `user_id`, name, emoji, description, `graph` (jsonb), `active`, `webhook_secret` (null until the designer first asks for the URL), `last_run_at` (the claim stamp), timestamps |
| `workflow_run` | `user_id`, `workflow_id`, `trigger` (cron/manual/event), `status` (running/success/error), `error`, `log` (jsonb array of `ConsoleLine`), `started_at`/`finished_at`. Cascades from `workflow` |
| `registry_entry` | the user's own node types, keyed `(user_id, id)` — see `docs/registry.md` |
| `memory_item` | one row per memory, with a generated `tsvector` column under a GIN index; FK to its store `(user_id, entry_id)` |
| `saturn_session` | Saturn Agent's chats: id, `user_id`, name (unique per user), timestamps |
| `saturn_message` | one row per message: `session_id`, `role`, `content` (plain text), `parts` (jsonb, display only), `created_at`. Identity `id`, the ordering key. Cascades from `saturn_session` |
| `github_cursor` | per-user, per-resource poll cursor + ETag — see `docs/integrations.md` |
| `secret` | `(user_id, account)` → AES-256-GCM ciphertext — see `docs/registry.md` |

**Every app table carries `user_id` → `"user"(id) on delete cascade`**, and every
statement on one filters or inserts it (`CLAUDE.md` → Tenancy). Ids are uuids
from `crypto.randomUUID()`, timestamps `bigint` epoch milliseconds (parsed to
`number` by `db.ts`), JSON is `jsonb` — never `JSON.parse`d on the way out.

**One row per message rather than a JSON blob per session**, because there are
two writers: the chat and an `agent` node's `session` port, both appending to the
same session. A read-modify-write of one blob loses whichever landed first. The
message `id` stays an increasing integer rather than a uuid because messages are
ordered by it and a summary row's `parts.upto` is a watermark on it; `content`
is stored alongside `parts` so the re-sent transcript reads one column.

The five sparse kind-specific columns the pre-pivot `registry_entry` had are one
`config` jsonb blob, and secrets are in their own table — which is why no column
of any other table holds one.

`store.ts` owns the workflow and run queries; `registry.ts`, `memory.ts`,
`saturn.ts`, `github.ts` and `inbound.ts` keep their own SQL next to the code that
gives it meaning and share only `db`. A multi-statement write uses `withTx`, and
no pool client is held across a network call.

## The list page

`/dashboard/workflows` renders one floating pod per workflow from `list_workflows`
(`store.listWorkflowCards`) — one query, not N+1: a correlated subquery picks
each workflow's newest run off the `workflow_run_recent` index. The graph column
is deliberately **not** selected; it is the largest column and the pods never
draw it. The stage itself is `app/dashboard/podStage.tsx` (`docs/ui.md`).

`WorkflowForm` (`workflowCard.tsx`) is one inline form for both create (the "+"
pod) and edit (an open pod), **metadata only** — name, emoji, description. The
schedule is authored in the graph, not here.
`activeToggle.tsx` is optimistic and calls `set_workflow_active` with an explicit
desired state, so a double-click is idempotent. Delete is idempotent too: a
workflow another tab already removed is not an error.

`update_workflow` deliberately does **not** fire `subscriptionsChanged()` — a
name or emoji cannot change a subscription, and it would fire on every save of
the metadata form.

## Cron

`lib/cron.ts` is the one implementation, used by the designer and the scheduler
alike: `*` or a plain integer per field, plus `*/n` for n ∈ [2,30] in the
**minute field only**. Five fields, UTC.

It is hand-written rather than delegated to a cron package on purpose: it ANDs
day-of-month with day-of-week where standard cron ORs them (the visual builder
never restricts both), and it accepts only the grammar that builder emits. A
package would silently disagree on exactly that rule.

`cronBuilder.tsx` is a callback component (`onChange(cron)`) hosted by the
designer's cron popover; it emits minutes / hourly / daily / weekly / monthly
shapes. `describeCron` humanizes them under the schedule node and in the topbar's
event label; `isValidCron` backs the validator's "will never fire" warning.

## The scheduler

`runner.startScheduler` is a self-arming `setTimeout` tick aligned just past :00
of each minute, started once per process from `background.ts`. Per tick
`runDueWorkflows`:

1. reads every **active** workflow holding a `schedule` node, **across all
   users** (`runner.scheduledWorkflows` — one of the commented cross-user scans;
   a jsonb containment test skips graphs that could never fire before their graph
   column crosses the wire), and keeps the `schedule` nodes whose cron matches
   that UTC minute — a workflow may hold several with different crons, and only
   the matching ones fire;
2. caps each **owner** at `MAX_RUNS_PER_TICK = 25` workflows a minute, so one
   account's many workflows cannot starve everyone else's;
3. skips a workflow whose previous scheduled run is still going (an in-process
   in-flight set — the desktop joined its run threads before the next tick, and
   ticks no longer wait);
4. **claims** each candidate with a conditional `UPDATE` on `last_run_at`
   (`CLAIM_GUARD_S = 50`), which collapses a catch-up burst or a stray second
   tick for the same minute into one run;
5. starts the claimed runs **concurrently**, each as its owner, passing the
   matching node ids as `entryNodeIds`. A tick only dispatches; one slow HTTP node
   must not hold up another user's schedule.

`finishRun` deliberately does **not** re-stamp `last_run_at`. That column is the
claim ledger and the guard is measured from it, so re-stamping at completion
would make any run outlasting (interval − guard) turn the following minute into a
silent no-op — indistinguishable from ordinary guard suppression.

Missed-minute catch-up is capped at `MAX_CATCHUP_MINUTES = 5`, so a stalled event
loop or a suspended host recovers sparse crons without burst-firing history.
There is **no global concurrency cap** — N users can start N × 25 runs in one
minute (a `ponytail:` comment in `runDueWorkflows` names the fix).

## One run

`runner.executeRun(userId, wf, trigger, entryNodeIds, eventPayloads, signal)` is
the single path. Every trigger goes through it:

| trigger | from | entry nodes |
|---|---|---|
| `cron` | the tick | the schedule nodes due this minute |
| `manual` | the designer's `test_run` | the one event node the designer selected |
| `event` | `events.ingestEvent` (a transport or the webhook route) | the node the delivery matched |

It records a `workflow_run` row (`store.insertRun` copies the `user_id` off the
workflow row it selects, so a run can never land under a workflow its caller does
not own), builds `byKey` from the catalog, that user's registry and chats,
captures a log capped at 300 lines × 2 000 chars, runs the interpreter, and
persists status/error/log. Every side effect runs as `userId`: the registry, the
variables, the model provider's key, the MCP credentials.

A run is an awaited async function on the server's one event loop. Console lines
stream to the owner's tabs as `run-log` events while the walk proceeds, per-port
samples as `run-value`, and `run-finished` closes it out — all through
`bus.emit(userId, …)`, so nobody else sees them. An `image` console line carries
a `data:image/…` URL that the designer renders inline; the persisted log keeps a
`[image · mime · KB]` placeholder instead — base64 never enters
`workflow_run.log`. A cron or event run emits `data-changed` when it finishes; a
test run does not (`docs/ui.md`).

Runs are **not pruned**. Nothing trims `workflow_run`, so it grows without bound.
Each row is bounded (the log cap above, and images persist as placeholders), so
this is a disk-usage question rather than a correctness one — but on a shared
database it is also a per-user storage question nothing meters yet
(`docs/open-decisions.md` §4.10).

There is **no whole-run timeout.** `MAX_STEPS` bounds the walk and every node has
a per-call timeout, but no single deadline covers a run (`docs/open-decisions.md`
§3.4).

### Stopping a run

`stop_run` aborts the calling user's test-run `AbortController` — one per user,
kept in `commands.ts`. Not a map keyed by run id: the designer refuses to start a
second test run while one is going and is the only surface that can start one.
Each run gets a fresh controller, so a stop can never leak into the next one, and
starting a run aborts that user's previous one (a second tab).

It is **cooperative** — the interpreter checks the signal between flow steps and
between agent turns and tool calls, and hands it to the integration senders'
fetches; a model call or MCP call already in flight finishes first. The run then
unwinds with "run stopped". Cron and event runs have no stop.

## The interpreter

`lib/server/interpreter.ts` — flow-edge traversal, per-step memoized value
resolution, per-chain visited-set cycle detection, `MAX_STEPS = 10_000`.

Every side effect is an injected `Effects` field (`send`, `model`, `tool`,
`saturn`, `history`, `record`); console lines go to an `emit` callback. Production
wires the real clients in `runner.ts`; the golden-fixture harness wires
deterministic stubs. That seam is the whole reason the walk is checkable.

The walk is `async` (effects do I/O) but deliberately **sequential**: fan-out
branches and entry points run one after another, in edge order. That is what the
original TypeScript's `Promise.allSettled` over synchronous-until-first-await
chains produced, and the golden fixtures pin it; the `suspended` /
`branchFailed` pair in `fanOut` reproduces the one observable consequence of the
original's concurrency. Making branches truly concurrent changes the transcript.

Values are `RunValue` (`string | number | boolean`) with JavaScript's own
semantics — `String(n)`, `Number(s)`, UTF-16 code-unit ordering, `.length` and
`.slice` caps, `JSON.stringify`'s key order. The desktop's Rust had to emulate
every one of those by hand; in TypeScript they are the platform, and the
fixtures that existed to catch a wrong emulation now pin the platform.

`await` is a join barrier: the last incoming flow edge to arrive continues the
chain and fills `results` with a JSON array of its `values` edges in edge order.
A barrier an upstream `if` diverged past warns once the outermost fan-out settles.

## Golden fixtures

`fixtures/cases/*.json` are graphs; `fixtures/expected/*.json` are the exact
console transcript and the exact per-port value stream each one produces.
`lib/server/interpreter.fixtures.test.ts` replays all 47 through `runWorkflow`
with its stubs and compares byte for byte —
`npx vitest run lib/server/interpreter.fixtures.test.ts`. It also asserts the case
count, so a deleted or unread case fails rather than vanishing.

**`expected/` is frozen.** The TypeScript oracle that produced it is deleted, so
there is nothing to regenerate from and no `--update` mode to reach for. A diff
means the interpreter is wrong, unless the semantics were deliberately changed —
in which case the expected file is hand-edited in the same commit, with the
reason in the message. `docs/open-decisions.md` §1.5 records what that bought and
what it gave up; `fixtures/README.md` has the stubs and the traps.

## Saving a graph

`store.setGraph` is the only write path, and validation plus the
`subscriptionsChanged()` wake both live inside it so no future caller can save
past them. `workflow.checkGraph` is that gate: node/edge count caps
(`MAX_NODES = 300`, `MAX_EDGES = 600`, `MAX_GRAPH_JSON = 256 KiB`), unique node
ids, edge endpoints that exist, node-type length.

The interpreter itself ignores unknown fields and never reads `x`/`y`, but the
run pipeline does not lean on that: `runner.executeRun`, `runDueWorkflows`,
`events.loadEventSubscriptions` and `events.ingestEvent` all gate on the same
shape test (`workflow.isWorkflowGraph`) and skip or refuse a row that fails it
("workflow graph is malformed"). Every production write passes `checkGraph`, so
the two agree on real rows; a row written past it (a manual DB edit) does not
run. `checkGraph` decides what is allowed to get *in* — so it is strict about
exactly the things a designer bug or a hand-written graph could break.

Deep per-node validation is `workflow.validateGraphStrict` in the same module,
reached as the `validate_graph` command through `workflow.validateGraph`, which
rebuilds `byKey` from the database itself (`CATALOG` + the user's registry + their
chats), so the designer's issues panel and the run pipeline cannot disagree about
the same graph. `fixtures/validation.json` — 30 cases captured from the deleted
TypeScript — is its frozen specification, asserted whole by `workflow.test.ts`.

## Run history

`/dashboard/workflows/runs?id=` lists the newest 50 runs (`list_runs`, clamped
1–200), each with a `<details>` log viewer. Times render as UTC, because that is
the clock the schedule runs on.
