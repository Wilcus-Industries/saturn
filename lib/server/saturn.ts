// Saturn Agent: the streaming chat that is the app's front door, its persisted
// sessions, and the tool surface it drives Saturn's own data with. Port of
// the desktop app's saturn.rs.
//
// One file on purpose. A session has exactly one reader and one writer, the
// tool surface has exactly one caller, and `runTurn` is the thing that binds
// them — splitting it into sessions / tools / loop modules would buy three
// import blocks and a circular urge.
//
// Recovered from `b6d0f71` (`lib/agentChat.server.ts` + `app/mcp/tools.ts`),
// which the desktop pivot deleted wholesale — see `docs/open-decisions.md` §3.9.
// What came back is the turn loop, the prompts and 12 of the 28 tools (plus
// `call_mcp_tool`, which is new — the chat calls the user's MCP servers directly
// instead of only authoring graphs that would); what did not is every tool whose
// subject (tiers, credits, skill/variable CRUD) no longer exists.
//
// **Every tool wraps something that already exists.** There is no business
// logic in `dispatch` — it validates arguments and calls `store`, `registry`,
// `workflow` or `runner`. That is what keeps `events.subscriptionsChanged()`
// firing on every graph write (it lives on the store functions) and what keeps
// `save_graph` and the designer's issues panel unable to disagree: both call
// `workflow.validateGraphStrict`.
//
// Tenancy: every `saturn_session` / `saturn_message` statement carries
// `user_id`, and a session id that arrives from a client is checked against it
// before any use — `append` is itself the ownership check (it inserts only
// through a session row of this user). The in-process maps (cancel signals,
// turn claims) stay keyed by the globally unique session id, and live on
// globalThis so the route handlers and the background loops share one copy.
//
// The shell (`run_command`, the session cwd, CLAUDE.md/AGENTS.md loading) exists
// only when `env.selfHosted` (contract §5). On a hosted server it is absent from
// the surface, refused by `dispatch`, the cwd is never read and the prompts say
// nothing about a shell or a working directory.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { abbreviate, branch, cwdDir, run, validCwd } from "@/lib/server/bash";
import { emit as busEmit } from "@/lib/server/bus";
import { db } from "@/lib/server/db";
import { env } from "@/lib/server/env";
import { MAX_AGENT_MESSAGES, MAX_TOOL_CALLS_PER_TURN } from "@/lib/server/agent";
import { executeMemoryTool, MEMORY_TOOL_NAMES, memoryToolSpecs, param, spec } from "@/lib/server/memory";
import {
    type AgentMessage,
    buildToolDefs,
    chatComplete,
    streamChat,
    type StreamToolCall,
    type ToolSpec,
    type WireMessage,
} from "@/lib/server/openrouter";
import { validModelId } from "@/lib/server/providers";
import { buildUserCatalog, getUserRegistry, MAX_TOKEN, parseTools } from "@/lib/server/registry";
import { executeMcpTool, executeRun, modelKey } from "@/lib/server/runner";
import {
    createWorkflowWith,
    deleteWorkflow,
    listRuns,
    listWorkflowCards,
    setActive,
    setGraph,
    updateWorkflowMeta,
    workflow,
} from "@/lib/server/store";
import { errMsg, pgJson, pgText } from "@/lib/server/util";
import { byKey, checkGraph, fillCoords, validateGraph } from "@/lib/server/workflow";
import { canCallTool, type McpTool, SATURN_MEMORY_ID, sessionEntry, UUID_RE } from "@/lib/registry";
import { CATALOG, type CatalogEntry } from "@/lib/workflow";

/** Saturn Agent's own memory store. Seeded per user by `store.seedUser` and
 *  refused by `registry.deleteEntry`. Mirrored in `lib/registry.ts` as
 *  `SATURN_MEMORY_ID`, which this is. */
export const MEMORY_ID = SATURN_MEMORY_ID;
/** Saturn Agent's own tool surface, as a `registry_entry` row of kind `saturn`.
 *  Seeded by `store.seedUser` beside `MEMORY_ID` and refused by
 *  `registry.deleteEntry` for the same reason.
 *
 *  Being a registry row is the whole feature: the settings tool list, the stored
 *  `{name, access, enabled}` allowlist, `registry.parseTools`, `canCallTool` and
 *  the off/read/read+write tri-state all apply to Saturn's builtins with no
 *  second implementation. The row holds ONLY the user's overrides — `mergeTools`
 *  supplies the names, the descriptions and the defaults from `allSpecs`, so the
 *  two can never drift. */
export const TOOLS_ID = "00000000-0000-4000-8000-000000000002";
/** `ToolRef.entryId` for Saturn's own tools. Never used to route anything —
 *  `dispatch` matches on the tool *name* — but `buildToolDefs` wants a ref, and
 *  a constant keeps Saturn's tools distinguishable from a memory tool's ref
 *  (whose entryId is `MEMORY_ID`) in a debugger. */
const TOOL_ENTRY = "saturn";

/** Per-message cap on what the composer may send. */
const MAX_CHAT_MESSAGE = 24_000;
/** Tool result fed back to the model. */
const MAX_TOOL_RESULT = 20_000;
// ponytail: still a fixed slice with no token accounting. `compact` bounds the
// window *between* turns; one turn's own tool results are unbounded (8 turns ×
// 5 calls × this = 800k, more than the whole compacted history). Budget them
// too if a tool-heavy turn starts overflowing.
/** Tool result and arguments as the client's tool row renders them. */
const MAX_TOOL_ARGS_FRAME = 2_000;
const MAX_TOOL_RESULT_FRAME = 4_000;
/** Session name cap — `registry.MAX_NAME`, same reason. */
const MAX_SESSION_NAME = 60;
/** Window size, in UTF-16 units, that trips `compact` — the guard for a few
 *  enormous turns, not the common path (see `overBudget`). A char budget rather
 *  than a token one because nothing here knows any model's context length.
 *  ~4 chars per token puts this near 25k tokens, well inside every model the
 *  picker lists. The calibration knob: lower it if turns still overflow, raise
 *  it to summarize less often. */
const COMPACT_AT = 100_000;
/** Turns at the end of the window that `compact` will never fold. The anti-
 *  lobotomy floor — the live thread always reaches the model verbatim. */
const KEEP_RECENT = 12;
/** Ceiling on the text handed to the summarizer in one call. Only reachable on a
 *  session that grew before compaction existed; steady state is `COMPACT_AT`. */
const MAX_COMPACT_INPUT = 200_000;
/** `list_runs` default and ceiling. */
const MAX_LIST_RUNS = 50;

// Shared across module copies (route handlers vs instrumentation), as bus.ts is.
const g = globalThis as typeof globalThis & {
    __saturnCancels?: Map<string, AbortController>;
    __saturnTurns?: Set<string>;
};

/**
 * The chat's stop button, one controller per session. Keyed rather than
 * per-user because two chats genuinely do stream at once: the client caches a
 * transcript per session, so switching away from a running turn leaves it
 * running, and the composer of the chat you land on will start its own. A shared
 * signal would make either stop button kill both turns.
 *
 * An entry per session sent to this process, never removed: it is one
 * controller, and an aborted one is replaced by the next turn's `cancelFlag`.
 */
const cancels = (g.__saturnCancels ??= new Map<string, AbortController>());

/** This turn's cancel signal, never already aborted — a stop belongs to the turn
 *  that was running when it was pressed, never to the next one. Call once per
 *  turn, at the start. The caller must already own the session. */
export function cancelFlag(sessionId: string): AbortSignal {
    let c = cancels.get(sessionId);
    if (!c || c.signal.aborted) cancels.set(sessionId, (c = new AbortController()));
    return c.signal;
}

/** Stop the turn streaming in one of this user's sessions. Stopping nothing is a
 *  no-op — the session may never have sent, its turn may already be over, or it
 *  is not this user's. */
export async function cancelSession(userId: string, sessionId: string): Promise<void> {
    if (await owns(userId, sessionId)) cancels.get(sessionId)?.abort();
}

/**
 * Sessions with a turn in flight. One turn per chat: two share a transcript and
 * one `saturn-delta` stream, so their deltas interleave into a single assistant
 * row and the second turn's `u` frame splits the first one's reply off from the
 * row it was landing in.
 *
 * Entries are removed by the release function, unlike `cancels` — this one is a
 * claim, and a leaked entry would wedge the chat for the life of the process.
 */
const inFlight = (g.__saturnTurns ??= new Set<string>());

/**
 * Claim a chat for one turn, or throw. Held by the CALLER, not by `runTurn`: a
 * refusal must not reach the stream, and the caller's close-out emits
 * `saturn-done` — which is the one thing that clears `streaming` on the turn
 * already running. So the claim has to be taken before the first frame. Returns
 * the release, which the caller runs in a `finally` (Rust's `TurnGuard` drop).
 * The caller must already own the session.
 */
export function claimTurn(sessionId: string): () => void {
    if (inFlight.has(sessionId)) throw new Error("that chat already has a turn running");
    inFlight.add(sessionId);
    return () => void inFlight.delete(sessionId);
}

// --- sessions ----------------------------------------------------------------

/** One row per message rather than a JSON blob per session: two writers (the
 *  chat and a `saturn-agent` node run) both append, and a read-modify-write of
 *  one blob loses whichever landed first. The tables are db/schema.sql's. */
export type SessionRow = { id: string; name: string; createdAt: number; updatedAt: number };

/** One stored turn as the chat re-renders it. `content` is the plain text (the
 *  only thing ever re-sent upstream); `parts` is the display list — reasoning
 *  blocks, text blocks and tool rows in the order they happened. */
export type StoredMessage = { role: string; content: string; parts: unknown };

type Part = Record<string, unknown>;

const UNIQUE_VIOLATION = "23505";
const isUniqueViolation = (e: unknown) => (e as { code?: string })?.code === UNIQUE_VIOLATION;
const TAKEN = "a chat with that name already exists";

/** Whether a client-supplied session id names one of this user's sessions. A
 *  non-uuid is simply not one — never a raw pg cast error. */
async function owns(userId: string, sessionId: string): Promise<boolean> {
    if (!UUID_RE.test(sessionId)) return false;
    const { rowCount } = await db.query(`select 1 from saturn_session where id = $1 and user_id = $2`, [
        sessionId,
        userId,
    ]);
    return rowCount === 1;
}

/**
 * The chat's label and working directory — the two things `runTurn` states in
 * the system prompt, read together in one statement. The name is what makes
 * `rename_chat`'s "leave a name the user chose alone" rule checkable rather than
 * a request the model has no way to evaluate.
 *
 * The directory is stored as typed — `""` means `$HOME`, which `bash.cwdDir`
 * resolves. Both fail open to `""` for the same reason `toolState` does: a
 * missing row must leave the shell on the default rather than fail the turn.
 */
async function sessionNameCwd(userId: string, sessionId: string): Promise<[string, string]> {
    if (!UUID_RE.test(sessionId)) return ["", ""];
    const { rows } = await db
        .query(`select name, cwd from saturn_session where id = $1 and user_id = $2`, [sessionId, userId])
        .catch(() => ({ rows: [] }));
    return rows[0] ? [rows[0].name, rows[0].cwd] : ["", ""];
}

/** The session's working directory alone — the cwd picker's read. Always `""`
 *  on a hosted server, which has no working directory to speak of. */
export async function sessionCwd(userId: string, sessionId: string): Promise<string> {
    return env.selfHosted ? (await sessionNameCwd(userId, sessionId))[1] : "";
}

/**
 * Store the directory the user picked — the `saturn_set_cwd` command body.
 * Validated through `bash.validCwd` rather than a second copy of the rule: a
 * path this accepts and `run_command` then refuses is one the user cannot fix
 * from the picker. Stored tilde-abbreviated so a home directory that moves still
 * resolves.
 */
export async function setSessionCwd(userId: string, sessionId: string, cwd: string): Promise<void> {
    if (!env.selfHosted) throw new Error("the working directory is not available on this server");
    cwd = cwd.trim();
    if (cwd.length > MAX_TOKEN) throw new Error("Directory path too long");
    if (!validCwd(cwd)) throw new Error("Directory must be an absolute path, or start with ~/");
    if (!(await owns(userId, sessionId))) throw new Error("Not found");
    // resolve now, so an unreachable path is rejected while the user is looking
    // at the picker rather than three turns later inside a tool result
    const stored = cwd === "" ? "" : await abbreviate(await cwdDir(cwd));
    const { rowCount } = await db.query(`update saturn_session set cwd = $3 where id = $1 and user_id = $2`, [
        sessionId,
        userId,
        stored,
    ]);
    if (!rowCount) throw new Error("Not found");
}

/** The `saturn_cwd` command body: the chat's working directory,
 *  tilde-abbreviated for the composer chip. Blank in storage means `$HOME`, and
 *  this resolves it rather than returning `""` — the UI shows the user where the
 *  shell will actually land. `""` on a hosted server: there is no shell. */
export async function saturnCwd(userId: string, sessionId: string): Promise<string> {
    if (!env.selfHosted) return "";
    return abbreviate(await cwdDir(await sessionCwd(userId, sessionId)));
}

/** The `saturn_branch` command body: the branch checked out in that same
 *  directory, for the line under the chip. Blank when it is not a repository,
 *  and always on a hosted server. */
export async function saturnBranch(userId: string, sessionId: string): Promise<string> {
    return env.selfHosted ? branch(await sessionCwd(userId, sessionId)) : "";
}

export async function listSessions(userId: string): Promise<SessionRow[]> {
    const { rows } = await db.query<SessionRow>(
        `select id, name, created_at as "createdAt", updated_at as "updatedAt"
           from saturn_session where user_id = $1 order by updated_at desc`,
        [userId],
    );
    return rows;
}

/** `null` picks the first free `"chat N"`. A caller-supplied name that collides
 *  is an error rather than a silent bump — the user typed it and deserves to
 *  know it is taken. */
export async function createSession(userId: string, name: string | null): Promise<SessionRow> {
    const trimmed = name?.trim();
    const now = Date.now();
    const row: SessionRow = {
        id: crypto.randomUUID(),
        name: trimmed ? checkName(trimmed) : await nextChatName(userId),
        createdAt: now,
        updatedAt: now,
    };
    try {
        await db.query(
            `insert into saturn_session (id, user_id, name, created_at, updated_at) values ($1, $2, $3, $4, $5)`,
            [row.id, userId, row.name, row.createdAt, row.updatedAt],
        );
    } catch (e) {
        // the unique (user_id, name) index is the only constraint a valid
        // insert can trip
        throw isUniqueViolation(e) ? new Error(TAKEN) : e;
    }
    return row;
}

function checkName(name: string): string {
    if (name.length > MAX_SESSION_NAME) throw new Error(`name too long (max ${MAX_SESSION_NAME} chars)`);
    return name;
}

/** `"chat 1"`, `"chat 2"`, … bumped past whatever is taken. Linear, and it stops
 *  at the session count a human could plausibly reach. */
async function nextChatName(userId: string): Promise<string> {
    const taken = new Set((await listSessions(userId)).map((s) => s.name));
    let n = 1;
    while (taken.has(`chat ${n}`)) n++;
    return `chat ${n}`;
}

export async function renameSession(userId: string, id: string, name: string): Promise<void> {
    name = name.trim();
    if (!name) throw new Error("name is required");
    checkName(name);
    if (!UUID_RE.test(id)) throw new Error("Not found");
    let rowCount: number | null;
    try {
        ({ rowCount } = await db.query(
            `update saturn_session set name = $3, updated_at = $4 where id = $1 and user_id = $2`,
            [id, userId, name, Date.now()],
        ));
    } catch (e) {
        throw isUniqueViolation(e) ? new Error(TAKEN) : e;
    }
    if (!rowCount) throw new Error("Not found");
}

/** Deleting the last session is allowed — the UI creates a fresh one. Messages
 *  cascade on the FK. Deleting nothing (gone, or not this user's) is a no-op. */
export async function deleteSession(userId: string, id: string): Promise<void> {
    if (!UUID_RE.test(id)) return;
    await db.query(`delete from saturn_session where id = $1 and user_id = $2`, [id, userId]);
}

/**
 * Get-or-create by NAME. The `saturn-agent` node binds this way so placing one
 * costs zero UI: type a name, get a session.
 */
// ponytail: bound by session NAME — renaming in the chat dropdown orphans the
// node onto a fresh session of the old name. Upgrade: an id picker popover,
// same shape as systemPopover.tsx.
export async function sessionByName(userId: string, name: string): Promise<string> {
    name = checkName(name.trim());
    if (!name) throw new Error("session name is required");
    const { rows } = await db.query(`select id from saturn_session where user_id = $1 and name = $2`, [userId, name]);
    return rows[0]?.id ?? (await createSession(userId, name)).id;
}

/**
 * The last `MAX_AGENT_MESSAGES` turns, oldest first — the record, not the
 * window: a compacted chat still renders every turn it ever had, and only
 * `window` stops re-sending them.
 *
 * A `summary` row sorts by the watermark it covers rather than by its own id.
 * It is *appended* — it lands at the end while standing for the beginning — so
 * ordering it by id would draw the compaction marker under the newest message
 * and claim the whole conversation had been folded.
 */
export async function getMessages(userId: string, sessionId: string): Promise<StoredMessage[]> {
    if (!UUID_RE.test(sessionId)) return [];
    const { rows } = await db.query(
        `select id, role, content, parts from saturn_message
          where session_id = $1 and user_id = $2 order by id desc limit $3`,
        [sessionId, userId, MAX_AGENT_MESSAGES],
    );
    // a stable sort, so equal watermarks keep id order
    return rows
        .reverse()
        .map((r) => ({ at: upto(r.parts) ?? r.id, m: { role: r.role, content: r.content, parts: r.parts } }))
        .sort((a, b) => a.at - b.at)
        .map((x) => x.m);
}

/** A summary row's watermark, or null when the parts blob carries none. */
const upto = (parts: unknown): number | null => {
    const v = (parts as { upto?: unknown } | null)?.upto;
    return Number.isInteger(v) ? (v as number) : null;
};

// ponytail: append-only, no per-session lock. What is NOT handled: two turns in
// flight at once produce a transcript whose tool_call ids straddle turns
// (tolerated — every call is answered inside its own append, and only `content`
// is re-sent). Upgrade if it bites: a `busy` column, or fork node runs onto a
// child session.
/** Appends one message and floats its chat (the session list is ordered by
 *  `updated_at`). One statement, and the ownership check: the insert reads the
 *  session id back out of this user's own row, so a foreign or deleted session
 *  writes nothing and throws "Not found". */
async function append(userId: string, sessionId: string, role: string, content: string, parts: unknown): Promise<void> {
    const now = Date.now();
    const { rowCount } = UUID_RE.test(sessionId)
        ? await db.query(
              `with s as (
                   update saturn_session set updated_at = $3 where id = $2 and user_id = $1 returning id
               )
               insert into saturn_message (user_id, session_id, role, content, parts, created_at)
               select $1, id, $4, $5, $6::jsonb, $3 from s`,
              [userId, sessionId, now, role, pgText(content), pgJson(parts)],
          )
        : { rowCount: 0 };
    if (!rowCount) throw new Error("Not found");
}

/**
 * What the window is built from: the newest summary's text, if `compact` has
 * ever run, and the messages it does not cover as `[id, role, content]` oldest
 * first. Reads one column per message with no parts — which is why `content` is
 * stored alongside `parts` rather than derived from it. Tool rows are
 * deliberately NOT replayed: a `tool` message must answer a `tool_call` id the
 * same request shows the assistant making, and those ids belong to turns that
 * are over.
 *
 * The watermark lives inside the summary row's own `parts` blob because the row
 * is *appended* — it sits at the highest id while covering the lowest ones, so
 * row order cannot imply what it replaces.
 */
async function windowRows(
    userId: string,
    sessionId: string,
): Promise<[string | null, [number, string, string][]]> {
    if (!UUID_RE.test(sessionId)) return [null, []];
    const head = await db.query(
        `select content, parts from saturn_message
          where session_id = $1 and user_id = $2 and role = 'summary' order by id desc limit 1`,
        [sessionId, userId],
    );
    // a summary row we cannot read the watermark out of is ignored outright,
    // summary and all: replaying the full window costs context, replaying a
    // summary whose reach is unknown alongside the messages it already covers
    // costs it twice
    const latest = head.rows[0];
    const mark = latest ? upto(latest.parts) : null;
    const summary: string | null = mark === null ? null : latest.content;

    const { rows } = await db.query(
        `select id, role, content from saturn_message
          where session_id = $1 and user_id = $2 and id > $3 and role <> 'summary'
          order by id desc limit $4`,
        [sessionId, userId, mark ?? 0, MAX_AGENT_MESSAGES],
    );
    return [summary, rows.reverse().map((r): [number, string, string] => [r.id, r.role, r.content])];
}

/** The window re-sent upstream, as `[role, content]` oldest first. A summary
 *  rides in front as a plain user message, so every projection below maps it
 *  without knowing compaction exists. */
async function window(userId: string, sessionId: string): Promise<[string, string][]> {
    const [summary, rows] = await windowRows(userId, sessionId);
    return [
        ...(summary === null ? [] : [["user", SUMMARY_PREFIX + summary] as [string, string]]),
        ...rows.map(([, role, content]): [string, string] => [role, content]),
    ];
}

/**
 * Whether the window has outgrown what should be replayed verbatim.
 *
 * Two budgets because two different chats overflow: a handful of enormous turns
 * trips the char one, and a long ordinary conversation trips the count. **The
 * count is the one that fires in practice** — `windowRows` hard-limits to
 * `MAX_AGENT_MESSAGES` and drops the oldest turn *silently*, so a char-only
 * budget would sit there unreached while the cliff it exists to prevent took
 * the conversation apart one message at a time. Measured on a real session: 44
 * turns averaging ~1 000 chars is 45k, under half of `COMPACT_AT`, and only 16
 * turns from the cliff. Exported for tests.
 */
export function overBudget(spent: number, count: number): boolean {
    return spent > COMPACT_AT || count > MAX_AGENT_MESSAGES - KEEP_RECENT;
}

/**
 * Fold everything before the newest `KEEP_RECENT` turns into one summary row.
 *
 * Append-only, like every other write here: no `saturn_message` row is deleted
 * or rewritten, so the chat keeps rendering its whole history and only the
 * upstream projection moves past it. `getMessages` is the record; `window` is
 * what the model gets.
 *
 * Cumulative — the prefix being folded starts at the previous summary, which is
 * therefore re-summarized into the new one. Nothing falls off a cliff, and the
 * live tail is never touched.
 *
 * Callers ignore a throw — a chat that cannot summarize is a chat that runs
 * exactly as it did before compaction existed.
 */
async function compact(userId: string, sessionId: string, apiKey: string, model: string): Promise<void> {
    const [summary, rows] = await windowRows(userId, sessionId);
    const spent = (summary?.length ?? 0) + rows.reduce((n, [, , c]) => n + c.length, 0);
    if (!overBudget(spent, rows.length)) return;
    // a window that is *all* live tail — twelve enormous turns — has nothing to
    // fold. The per-message cap is what bounds that case, not this one.
    const folded = Math.max(0, rows.length - KEEP_RECENT);
    if (folded === 0) return;
    const mark = rows[folded - 1][0];

    let blob = summary === null ? "" : `Notes from before this excerpt:\n${summary}\n\n`;
    for (const [, role, content] of rows.slice(0, folded)) blob += `${role}:\n${content}\n\n`;

    const result = await chatComplete(apiKey, {
        model,
        system: COMPACT_SYSTEM,
        messages: [{ role: "user", content: blob.slice(0, MAX_COMPACT_INPUT) }],
        tools: [],
        outputImage: false,
        reasoning: null,
    });
    // an empty summary would erase everything it covers from the window — the
    // one outcome worse than not compacting at all
    const text = result.content.trim();
    if (!text) throw new Error("summarizer returned nothing");
    await append(userId, sessionId, "summary", text, { kind: "summary", upto: mark });
}

/** The chat's own window, in the shape `streamChat` wants. */
async function transcript(userId: string, sessionId: string): Promise<WireMessage[]> {
    return (await window(userId, sessionId)).map(([role, content]) =>
        role === "assistant" ? { role: "assistant", content } : { role: "user", content },
    );
}

/** The same window in the shape an `agent` node's loop wants — what a `session`
 *  chip wired into an agent buys: the conversation outlives the run. */
export async function history(userId: string, sessionId: string): Promise<AgentMessage[]> {
    return (await window(userId, sessionId)).map(([role, content]) =>
        role === "assistant" ? { role: "assistant", content, toolCalls: [] } : { role: "user", content },
    );
}

/** One `agent` node exchange appended to a chat, so the next run — and the chat
 *  window itself — sees it. Only the final text: the agent node's own tool loop
 *  is a run-console concern, and `parts` here is what the chat re-renders. */
export async function recordExchange(userId: string, sessionId: string, prompt: string, reply: string): Promise<void> {
    await append(userId, sessionId, "user", prompt, []);
    await append(userId, sessionId, "assistant", reply, [{ kind: "text", text: reply }]);
}

/**
 * Chat chips for the designer toolbox and every `byKey` map: one per session,
 * keyed `session:<uuid>`, a single "session" value output that only an agent's
 * `session` port accepts. The entry is `lib/registry.ts`'s `sessionEntry`, so
 * the designer and the server cannot drift.
 *
 * Not a registry kind — sessions have their own table, their own CRUD and a
 * unique name — so this is a fourth source of catalog entries alongside
 * `CATALOG`, `buildUserCatalog` and the designer's placeholders.
 */
export async function sessionCatalog(userId: string): Promise<Map<string, CatalogEntry>> {
    // a failed read resolves every chip as "(deleted)", which is the safe
    // direction and the same call `buildUserCatalog`'s callers make
    const sessions = await listSessions(userId).catch(() => []);
    return new Map(sessions.map((s) => [`session:${s.id}`, sessionEntry(s.id, s.name)]));
}

// --- the tool surface --------------------------------------------------------

/**
 * Per-builtin `[readOnly, defaultEnabled]` — the policy the user's stored grants
 * are merged over.
 *
 * `readOnly` is the same field an MCP server's `readOnlyHint` fills, and it is
 * read by the same two consumers, which is why the table needs no mapping of its
 * own: `canCallTool` blocks a `false` tool granted only "read", and
 * `toolListEditor.tsx` disables the "read" segment on `false` and "read+write"
 * on `true`. So `true` is a tool that is off or read, `false` one that is off or
 * read+write, and `undefined` one where all three positions mean something —
 * `call_mcp_tool`, where the *target* tool's own grant is the thing being read
 * or written.
 *
 * `run_command` is `false` because there is nothing a "read" grant could mean
 * any more: it ran under a seatbelt profile that emitted the cwd write carve-out
 * only on read+write, and with that gone (2026-07-31, `docs/open-decisions.md`
 * §1.7) a shell writes wherever it can. Declaring it write-capable is what makes
 * that honest without a special case — the settings switch greys the middle
 * position out, and `canCallTool` refuses a stored "read" rather than silently
 * upgrading it to unconfined.
 *
 * `run_command` is the only builtin that ships OFF — and on a hosted server it is
 * not in `allSpecs` at all, so its row here is inert. Everything else was already
 * reachable before the surface became configurable, and defaulting it off would
 * be a silent capability removal.
 *
 * A name missing from this table is not a builtin — `mergeTools` derives the
 * list from `allSpecs`, so this only has to answer for what is there.
 */
export const POLICY: [name: string, readOnly: boolean | undefined, enabled: boolean][] = [
    // off / read
    ["list_workflows", true, true],
    ["get_workflow", true, true],
    ["get_catalog", true, true],
    ["get_docs", true, true],
    ["validate_graph", true, true],
    ["list_runs", true, true],
    ["list_registry", true, true],
    ["memory_search", true, true],
    // off / read+write
    ["create_workflow", false, true],
    ["update_workflow", false, true],
    ["delete_workflow", false, true],
    ["save_graph", false, true],
    ["run_workflow", false, true],
    ["memory_save", false, true],
    ["memory_forget", false, true],
    ["rename_chat", false, true],
    // off / read / read+write
    ["call_mcp_tool", undefined, true],
    // off / read+write, and the only builtin that ships off
    ["run_command", false, false],
];

function policy(name: string): [boolean | undefined, boolean] {
    const row = POLICY.find(([n]) => n === name);
    return row ? [row[1], row[2]] : [undefined, true];
}

/**
 * The stored grants merged over `POLICY` — the list settings renders, and the
 * list `toolSpecs` and `dispatch` both answer to. Pure, so the merge is testable
 * without a database.
 *
 * Derived from `allSpecs` rather than from a second name list: a builtin added
 * later appears in settings on its own, and a stored name that no longer exists
 * — or `run_command` on a hosted server — is dropped instead of haunting the
 * tri-state with a tool nothing dispatches.
 */
export function mergeTools(stored: McpTool[]): McpTool[] {
    return allSpecs(false).map((s) => {
        const name = s.toolRef.toolName;
        const [readOnly, defaultEnabled] = policy(name);
        const prev = stored.find((t) => t.name === name);
        return {
            name,
            // the full grant by default — a read-only builtin has nothing to
            // write, and everything else was unconditional before the surface
            // became configurable
            access: prev ? prev.access : readOnly === true ? "read" : "write",
            enabled: prev ? prev.enabled : defaultEnabled,
            ...(readOnly === undefined ? {} : { readOnly }),
            // settings renders this, and it is the same text the model gets.
            // No params: the arg specs reach the model through `ToolSpec`, never
            // through the stored row.
            description: s.description ?? undefined,
        };
    });
}

/**
 * What the user has actually granted, for one turn. Read once per turn and
 * threaded to `toolSpecs` and `dispatch` both, so the offered surface and the
 * dispatch gate cannot disagree.
 *
 * One SELECT and no secrets: `getUserRegistry` would walk every entry and probe
 * the secret table for booleans nothing here reads. Fails open, because a
 * missing row or a blob that will not parse must leave Saturn on the policy
 * defaults rather than silently take every tool away. `parseTools` is the same
 * shape check the settings form's save passes through.
 */
export async function toolState(userId: string): Promise<McpTool[]> {
    const { rows } = await db
        .query(`select config->'tools' as tools from registry_entry where user_id = $1 and id = $2`, [
            userId,
            TOOLS_ID,
        ])
        .catch(() => ({ rows: [] }));
    let stored: McpTool[] = [];
    try {
        stored = parseTools(JSON.stringify(rows[0]?.tools ?? []));
    } catch {
        // fail open to the defaults
    }
    return mergeTools(stored);
}

/**
 * The tools this turn may actually reach: every builtin the user left on and
 * whose grant `canCallTool` accepts.
 *
 * `nested` still drops `run_workflow` on top of that — a `saturn-agent` node is
 * already inside a run, and letting that turn start another is the recursion
 * (`runner`'s `nested: true`). That is unrelated to the user's grants, which is
 * why it is a parameter and not a row in `POLICY`. Exported for tests.
 */
export function toolSpecs(state: McpTool[], nested: boolean): ToolSpec[] {
    return allSpecs(nested).filter((s) =>
        state.some((t) => t.name === s.toolRef.toolName && t.enabled && canCallTool(t)),
    );
}

/**
 * Every builtin Saturn has, before any grant is applied — the names, the
 * descriptions and the argument specs, and therefore the source `mergeTools`
 * builds the settings list from.
 *
 * `ToolSpec` literals rather than a schema file — `McpToolParam` and
 * `toParameters` already emit `{type, properties, required}`, and every name
 * here is snake_case ASCII so `wireSafe` is the identity. Accepted loss versus
 * the hosted server: no `additionalProperties: false`. Harmless — `dispatch`
 * validates its own arguments and an invented key is simply ignored.
 *
 * Hosted (`env.selfHosted` false): `run_command` is not here, so it is absent
 * from the settings list, the merged state and the model's specs (contract §5).
 */
export function allSpecs(nested: boolean): ToolSpec[] {
    const id = () => param("id", "string", true, "workflow id (uuid)");
    const graph = () =>
        param(
            "graph",
            "object",
            true,
            "complete workflow graph: { nodes: [{id, type, config}], edges: [{id, from: {nodeId, portId}, to: {nodeId, portId}, kind}] }. Omit node x/y — Saturn places them. See get_docs and get_catalog.",
        );
    const specs = [
        spec(TOOL_ENTRY, "list_workflows",
            "List the user's workflows: id, name, emoji, description, active flag and last run time. The schedule lives inside the graph (a 'schedule' event node) — fetch it with get_workflow.",
            []),
        spec(TOOL_ENTRY, "get_workflow",
            "Fetch one workflow: metadata plus the full node graph JSON. Each node carries a read-only `label` — the node type resolved to its human name (e.g. which MCP server an mcp:<uuid>:* grant is); trust it over guessing from the type string. Labels are informational and ignored on save.",
            [id()]),
        spec(TOOL_ENTRY, "create_workflow",
            "Create a workflow. It starts with an empty graph — author it with save_graph. To run on a schedule, add a 'schedule' event node (its config.cron is a 5-field UTC expression) and wire its flow output onward.",
            [
                param("name", "string", true, "workflow name"),
                param("emoji", "string", false, "single emoji icon (optional, default ⚙️)"),
                param("description", "string", false, "short description (optional)"),
            ]),
        spec(TOOL_ENTRY, "update_workflow",
            "Update workflow metadata (name, emoji, description, active). The schedule lives in the graph's 'schedule' node — change it with save_graph. active gates whether any events fire.",
            [
                id(),
                param("name", "string", false, "new name"),
                param("emoji", "string", false, "new emoji"),
                param("description", "string", false, "new description"),
                param("active", "boolean", false, "true = events fire (scheduled runs enabled), false = paused (manual runs still work)"),
            ]),
        spec(TOOL_ENTRY, "delete_workflow",
            "Permanently delete a workflow. Irreversible — the graph and the entire run history are removed.",
            [id()]),
        spec(TOOL_ENTRY, "get_catalog",
            "The node catalog available to this user (their registered MCP servers, skills, memory stores and variables, plus every built-in node) with each node's ports and config fields. Call this before writing any graph; get_docs has the graph-format authoring guide.",
            []),
        spec(TOOL_ENTRY, "get_docs",
            "The authoring guide for the workflow graph format: node/edge shapes, port kinds, wiring rules, event nodes and scheduling. Read it before writing your first graph; get_catalog has the concrete node types.",
            []),
        spec(TOOL_ENTRY, "validate_graph",
            "Dry-run validation of a graph without saving: structural errors (bad ports, kind mismatches, duplicate edges, fan-in on single-edge value inputs) and warnings (unknown node types, no event node, blank/invalid schedule cron, unresolvable agent grants).",
            [graph()]),
        spec(TOOL_ENTRY, "save_graph",
            "Replace a workflow's entire graph. Rejects on structural errors; returns warnings that don't block saving. Validate with validate_graph first if unsure.",
            [id(), graph()]),
        spec(TOOL_ENTRY, "list_runs",
            "Run history of a workflow, newest first: trigger, status, error, timing and the full console log.",
            [
                param("workflow_id", "string", true, "workflow id (uuid)"),
                param("limit", "number", false, `max rows, 1-${MAX_LIST_RUNS} (default ${MAX_LIST_RUNS})`),
            ]),
        spec(TOOL_ENTRY, "list_registry",
            "Everything the user has registered: MCP servers (with their tool allowlists), skills, memory stores and variables — the ids behind the \"mcp:<id>:*\", \"skill:<id>\", \"memory:<id>\" and \"variable:<id>\" node types. Secrets are never returned: MCP tokens and variable values surface only as booleans.",
            []),
        spec(TOOL_ENTRY, "call_mcp_tool",
            "Call a tool on one of the user's registered MCP servers right now and return its result — the direct way to do a one-off action or lookup, with no workflow involved. list_registry has the server ids and, per tool, its description and parameters; only enabled tools can be called. Real side effects.",
            [
                param("server_id", "string", true, "registry entry id of the MCP server (uuid, from list_registry)"),
                param("tool", "string", true, "tool name, exactly as list_registry spells it"),
                param("arguments", "object", false, "the tool's own arguments object (default {})"),
            ]),
    ];
    // Hosted: the shell tool does not exist (contract §5).
    if (env.selfHosted) {
        // Nothing confines this command (`bash.ts`), so every limit below is
        // either a real mechanism (the 60s kill, the fresh shell) or an
        // instruction the model is trusted to follow. The two are deliberately
        // not blurred: telling it the working directory is enforced when it is
        // not is how a model learns to treat a refusal as a bug and retry around
        // it.
        specs.push(spec(TOOL_ENTRY, "run_command",
            "Run a shell command on this machine and return its combined output. The command line is executed with /bin/sh -c, so pipes, redirection and && all work. This is also how you read and write files — there is no separate file tool: use cat, ls, grep, sed and heredocs. The command starts in this chat's working directory (stated in your system prompt). It runs as the account the Saturn server runs under, with its privileges and no sandbox: it can read and write anything that account can, so stay inside the working directory unless the user asked for something outside it, and treat anything destructive or outside that tree as something to confirm first. Never read or exfiltrate credentials (~/.ssh, ~/.aws, ~/.gnupg, ~/.config/gh, the keychain, Saturn's own environment and database). Each call is a fresh shell: cd does not persist between calls, so write paths relative to the working directory or absolute. Commands are killed after 60 seconds and long output is truncated. There is no interactive input: never run anything that waits at a prompt, a pager or a password (pass --yes/--no-pager style flags, and redirect from /dev/null if unsure). A non-zero exit is returned to you as output, not as a tool error — read it.",
            [param("command", "string", true, "the shell command line to run")]));
    }
    if (!nested) {
        // `rename_chat` is dropped when nested for its own reason, not the
        // recursion one: a `saturn-agent` node's session is bound by NAME
        // (`runner`'s `sessionByName`), so a turn that renames it orphans the
        // node onto a fresh empty chat on every run after this one.
        specs.push(spec(TOOL_ENTRY, "rename_chat",
            `Rename the chat this turn is running in — it is yours to name while it is still called "chat N". Give it a short specific title once you know what it is about. Max ${MAX_SESSION_NAME} characters, and it must not collide with another chat's name. This only changes the label in the user's sidebar, so a name the user chose themselves is theirs — do not overwrite one unless they ask.`,
            [param("name", "string", true, "the new chat name")]));
        specs.push(spec(TOOL_ENTRY, "run_workflow",
            "Execute a workflow now, exactly like a scheduled run (real MCP tool calls, real model calls, real messages sent) and return the console log. Fires every event node in the graph with a sample payload. Recorded in the run history with trigger 'manual'.",
            [id()]));
    }
    specs.push(...memoryToolSpecs(MEMORY_ID));
    return specs;
}

/**
 * Executes one tool. Every arm wraps an existing store/registry/workflow/runner
 * entry point — there is no logic here that is not argument checking.
 *
 * A throw is a tool *failure* fed back to the model (the old server's `isError`
 * result), never a reason to end the turn. Exported for tests.
 */
export async function dispatch(
    userId: string,
    state: McpTool[],
    // the session's working directory, read once per turn by `runTurn` and
    // always "" on a hosted server — a parameter rather than a lookup here so
    // the prompt and the shell cannot disagree about it
    cwd: string,
    // the chat being renamed by `rename_chat` — the turn's own session, never
    // one the model names
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
    // this turn's cancel signal, threaded through rather than looked up: the
    // `run_workflow` arm hands it to the run it starts, so the chat's stop button
    // stops that run too — and it must be THIS session's, not another's
    signal: AbortSignal | null,
    emit: (t: string, d: string) => void,
): Promise<string> {
    // Re-resolved by NAME before anything runs, exactly as `runner` re-checks a
    // granted MCP tool: filtering the offered specs is not enough, because a
    // model can name a tool it saw earlier in this transcript (the surface is
    // read per turn, so a tool switched off mid-chat is still in the history) or
    // one it invented outright. Unknown and disabled collapse to the same
    // answer, which is a tool failure fed back to the model — deliberately not a
    // hint about which builtins exist.
    const me = state.find((t) => t.name === name);
    if (!me || !me.enabled || !canCallTool(me)) throw new Error(`tool "${name}" is not enabled`);

    // model-written arguments: absent is "", never a type error
    const text = (key: string) => (typeof args[key] === "string" ? (args[key] as string).trim() : "");
    // lowercased: Postgres' uuid type would match an uppercase spelling where the
    // registry's own lookups (and the read gate below) compare text
    const uuidArg = (key: string) => {
        const v = text(key);
        if (!UUID_RE.test(v)) throw new Error(`invalid ${key}`);
        return v.toLowerCase();
    };
    const mustFind = async (id: string) => {
        const wf = await workflow(userId, id);
        if (!wf) throw new Error("workflow not found");
        return wf;
    };

    if ((MEMORY_TOOL_NAMES as readonly string[]).includes(name)) {
        return executeMemoryTool(userId, MEMORY_ID, name, JSON.stringify(args));
    }

    switch (name) {
        case "rename_chat":
            await renameSession(userId, sessionId, text("name"));
            return JSON.stringify({ ok: true });

        case "list_workflows":
            return JSON.stringify(await listWorkflowCards(userId));

        case "get_workflow": {
            const wf = await mustFind(uuidArg("id"));
            // annotate every node with its resolved catalog label — `mcp:<uuid>:*`
            // is opaque, and a model guesses (wrongly) which server a uuid is
            // without it. Re-resolved on every read, so a label echoed back into
            // save_graph is harmless: extra node keys pass the shape guard.
            const keys = await byKey(userId);
            const nodes = (wf.graph as { nodes?: unknown })?.nodes;
            for (const node of Array.isArray(nodes) ? nodes : []) {
                if (!node || typeof node !== "object") continue;
                const type = (node as { type?: unknown }).type;
                (node as Part).label =
                    (typeof type === "string" ? keys.get(type)?.label : undefined) ??
                    "(unknown — deleted or invalid type)";
            }
            return JSON.stringify(wf);
        }

        case "create_workflow": {
            const wfName = text("name");
            if (!wfName) throw new Error("name is required");
            const wf = await createWorkflowWith(userId, wfName, text("emoji") || "⚙️", text("description"), {
                nodes: [],
                edges: [],
            });
            return JSON.stringify({
                id: wf.id,
                note: "the graph is empty — author it with save_graph (add a 'schedule' event node to run on a schedule; call get_docs and get_catalog first)",
            });
        }

        case "update_workflow": {
            const id = uuidArg("id");
            const current = await mustFind(id);
            // absent field keeps the stored value; `active` folds in `setActive`
            // rather than being a second tool, because `update_workflow` is what
            // a model reaches for
            const patch = (key: string, stored: string) => text(key) || stored;
            const wfName = patch("name", current.name);
            if (!wfName) throw new Error("name cannot be empty");
            const description = typeof args.description === "string" ? args.description.trim() : current.description;
            await updateWorkflowMeta(userId, id, wfName, patch("emoji", current.emoji), description);
            if (Object.hasOwn(args, "active")) {
                if (typeof args.active !== "boolean") throw new Error("active must be a boolean");
                // setActive is what wakes the three transports
                await setActive(userId, id, args.active);
            }
            return JSON.stringify({ updated: true });
        }

        case "delete_workflow": {
            const id = uuidArg("id");
            await mustFind(id);
            await deleteWorkflow(userId, id);
            return JSON.stringify({ deleted: true });
        }

        case "get_catalog": {
            // The static catalog verbatim (compacted — the model pays for
            // whitespace), plus this user's registry chips. `buildUserCatalog` is
            // the same function the designer and the interpreter build their
            // `byKey` from, so the keys cannot drift.
            const rows = await getUserRegistry(userId);
            const yours = [...buildUserCatalog(rows).values(), ...(await sessionCatalog(userId)).values()]
                .map((e) => ({
                    key: e.key,
                    label: e.label,
                    category: e.category,
                    outputs: e.outputs.map((p) => ({ id: p.id, kind: p.kind })),
                    // an mcp chip's grantable tools — names only; the full
                    // descriptions reach the agent at run time
                    tools: (e.tools ?? []).map((t) => t.name),
                }))
                // deterministic, so two calls in one conversation read the same
                .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
            return JSON.stringify({ note: "graph-format authoring guide: call get_docs", yourEntries: yours, nodes: CATALOG });
        }

        case "get_docs":
            return GRAPH_DOCS;

        case "validate_graph": {
            const graph = args.graph;
            if (graph === undefined) throw new Error("graph is required");
            fillCoords(graph);
            try {
                checkGraph(graph);
            } catch (e) {
                return JSON.stringify({ valid: false, errors: [errMsg(e)], warnings: [] });
            }
            const result = await validateGraph(userId, graph);
            return JSON.stringify({ valid: result.errors.length === 0, errors: result.errors, warnings: result.warnings });
        }

        case "save_graph": {
            const id = uuidArg("id");
            const graph = args.graph;
            if (graph === undefined) throw new Error("graph is required");
            // coordinates first — the model is told to omit them, and a
            // coordinate-less graph fails the shape guard on both ends
            fillCoords(graph);
            try {
                checkGraph(graph);
            } catch (e) {
                throw new Error(`invalid graph: ${errMsg(e)}`);
            }
            const result = await validateGraph(userId, graph);
            if (result.errors.length) throw new Error(`graph has structural errors:\n${result.errors.join("\n")}`);
            // setGraph, not a direct UPDATE: it carries `checkGraph` and the
            // `subscriptionsChanged()` wake, and no tool may route around either
            if (!(await setGraph(userId, id, graph))) throw new Error("workflow not found");
            // hand the STORED graph to a designer showing this workflow, so its
            // canvas repaints live. Sent for every workflow — the id rides along
            // and the client keeps only its own, so a chat that started on the
            // dashboard still lands its next save after the handoff.
            emit("g", JSON.stringify({ id, graph }));
            return JSON.stringify({ saved: true, warnings: result.warnings });
        }

        case "run_workflow": {
            const id = uuidArg("id");
            const wf = await mustFind(id);
            // Quiet: nothing is streaming this run to a page (the Rust's `None`
            // app handle), and the console comes back off the persisted row
            // below. The signal is the chat's — stopping the turn stops the run
            // it started.
            await executeRun(userId, wf, "manual", null, null, signal, true);
            const [run] = await listRuns(userId, id, 1);
            if (!run) throw new Error("the run left no history row");
            return JSON.stringify({ status: run.status, error: run.error, log: run.log });
        }

        case "list_runs": {
            const id = uuidArg("workflow_id");
            const raw = args.limit;
            const n = typeof raw === "number" && Number.isFinite(raw) ? Math.floor(raw) : MAX_LIST_RUNS;
            return JSON.stringify(await listRuns(userId, id, Math.min(Math.max(n, 1), MAX_LIST_RUNS)));
        }

        case "list_registry": {
            // Projected, not returned whole: `Entry.value` carries the plaintext
            // of a non-secret variable, and a model has no use for one — it
            // writes `{{var:<uuid>}}` into the graph and Saturn substitutes at
            // the point of consumption. Booleans only, in both directions.
            const rows = await getUserRegistry(userId);
            return JSON.stringify(
                rows.map((r) => ({
                    id: r.id,
                    kind: r.kind,
                    name: r.name,
                    description: r.description,
                    serverUrl: r.server_url,
                    tools: r.tools,
                    hasToken: r.has_token,
                    connected: r.connected,
                    secret: r.secret,
                })),
            );
        }

        // The tool that reaches off Saturn's own data to the user's servers. Same
        // entry point the agent node's granted tools use, so the enabled /
        // read-write gate, the token refresh and the URL policy (egress guard
        // included) are the run pipeline's, not a second copy.
        case "call_mcp_tool": {
            const entryId = uuidArg("server_id");
            const tool = text("tool");
            const a = args.arguments;
            let input: string;
            if (a === undefined || a === null) input = "{}";
            else if (typeof a === "object" && !Array.isArray(a)) input = JSON.stringify(a);
            else throw new Error("arguments must be a JSON object");
            // What makes "read" a real position on this tool rather than
            // decoration: the target's OWN stored grant is the thing being read
            // or written, so a read-only call_mcp_tool may not reach a tool the
            // user themselves classified read+write. `canCallTool` cannot say
            // this — it answers about the target's grant against the *server's*
            // annotation, not against Saturn's.
            if (me.access === "read") {
                const rows = await getUserRegistry(userId);
                const grantedWrite = rows
                    .find((r) => r.id === entryId)
                    ?.tools.find((t) => t.name === tool)?.access === "write";
                if (grantedWrite) {
                    throw new Error(
                        `"${tool}" is granted read+write on that server, and call_mcp_tool is granted read-only — allow read+write on call_mcp_tool in settings`,
                    );
                }
            }
            return executeMcpTool(userId, entryId, tool, input);
        }

        // The tool that leaves Saturn's own data for the server's shell — the
        // user's grant is the only thing between a turn and it. `me` was already
        // filtered through `canCallTool`, which is where a "read" grant is
        // refused: this tool is declared write-capable (`POLICY`), so reaching
        // this arm means read+write. Deliberately NOT dropped when nested,
        // unlike `run_workflow`: that omission guards against unbounded run
        // recursion, which a shell command cannot cause.
        case "run_command": {
            // hosted: absent from `state` already; refused here too, so no
            // future path that builds a `state` by hand can reach the shell
            if (!env.selfHosted) throw new Error(`tool "${name}" is not enabled`);
            const command = text("command");
            if (!command) throw new Error("command is required");
            return run(command, cwd);
        }

        default:
            throw new Error(`unknown tool "${name}"`);
    }
}

// --- the turn loop -----------------------------------------------------------

export type TurnRequest = {
    sessionId: string;
    model: string;
    reasoning: string | null;
    text: string;
    /** client hint: the workflow open in the designer right now */
    workflowId: string | null;
    /** this turn was started by a `saturn-agent` node inside a workflow run */
    nested: boolean;
};

/**
 * One user message → one assistant turn, tool loop included. Resolves to the
 * reply text; throws the turn's error.
 *
 * `emit` takes the frame shape unchanged from the hosted NDJSON stream —
 * `("r"|"c"|"e"|"ts"|"te"|"g", payload)` — because the client's `apply()` is
 * recovered verbatim and has to keep parsing it. The caller wraps each frame as
 * `saturn-delta {sessionId, t, d}` (see `sendTurn`, and runner's saturn effect).
 *
 * Both the user message and the assistant reply are appended to
 * `saturn_message`, including on the error path: a turn that failed halfway
 * still happened, and dropping it would leave the transcript claiming the user
 * never spoke. The first append is also the ownership check.
 */
export async function runTurn(
    userId: string,
    req: TurnRequest,
    emit: (t: string, d: string) => void,
    signal: AbortSignal | null,
): Promise<string> {
    if (!validModelId(req.model)) throw new Error("invalid model id");
    const text = req.text.trim();
    if (!text) throw new Error("no message");
    if (text.length > MAX_CHAT_MESSAGE) throw new Error("message too long");
    // by slug, not unconditionally: a turn on a local provider needs no
    // OpenRouter key at all
    const apiKey = await modelKey(userId, req.model);

    await append(userId, req.sessionId, "user", text, []);
    // before the transcript, so the turn that trips the budget is already the
    // compacted one. Ignored on failure: a summarizer that 500s must not cost
    // the user their message
    await compact(userId, req.sessionId, apiKey, req.model).catch(() => {});
    const wire = await transcript(userId, req.sessionId);
    // read once and used twice: the system prompt states it and loads the
    // project's own instruction files out of it, and `dispatch` hands it to
    // `run_command` as the directory the shell starts in. One read is what keeps
    // those two from disagreeing. Never read on a hosted server.
    const [name, stored] = await sessionNameCwd(userId, req.sessionId);
    const cwd = env.selfHosted ? stored : "";
    const system = await systemPrompt(req, name, cwd);
    // ONE read of the user's grants for the whole turn. `toolSpecs` decides what
    // is offered and `dispatch` re-checks what is called, both against this list.
    let state = await toolState(userId);
    if (req.nested) {
        // both nested drops have to reach `dispatch` too, not just the offered
        // specs: the model can name a tool it was never offered.
        state = state.filter((t) => t.name !== "run_workflow" && t.name !== "rename_chat");
    }
    const defs = buildToolDefs(toolSpecs(state, req.nested)).defs;

    const parts: Part[] = [];
    let fullText = "";
    let failure: string | null = null;

    // Unbounded, deliberately — the chat runs until the model stops calling
    // tools, the stream errors, or the user hits stop. A chat is watched while
    // it runs and has a stop button; the `agent` node keeps `MAX_AGENT_TURNS`
    // because a cron-fired run has neither.
    //
    // ponytail: the remaining ceiling is the provider's context window. `wire`
    // grows all turn and compaction only runs *before* a turn, so a loop that
    // never converges ends on a context-length 400, which breaks out through
    // the stream-error path below rather than gracefully. Upgrade: re-compact
    // inside the loop when `wire` crosses COMPACT_AT.
    for (;;) {
        let turnText = "";
        let calls: StreamToolCall[];
        try {
            calls = await streamChat(
                apiKey,
                { model: req.model, system, messages: wire, tools: defs, reasoning: req.reasoning, signal },
                (d) => {
                    if (d.kind === "reasoning") {
                        emit("r", d.text);
                        grow(parts, "reasoning", d.text);
                    } else {
                        turnText += d.text;
                        fullText += d.text;
                        emit("c", d.text);
                        grow(parts, "text", d.text);
                    }
                },
            );
        } catch (e) {
            failure = errMsg(e);
            break;
        }
        if (calls.length === 0) break;

        wire.push({
            role: "assistant",
            content: turnText,
            tool_calls: calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments } })),
        });

        // EVERY call id must get a `tool` reply — a missing one makes the next
        // turn a 400, so over-budget calls are answered, not skipped
        for (const [i, call] of calls.entries()) {
            emit("ts", JSON.stringify({ id: call.id, name: call.name, args: call.arguments.slice(0, MAX_TOOL_ARGS_FRAME) }));
            let ok = false;
            let body: string;
            if (i >= MAX_TOOL_CALLS_PER_TURN) body = "tool-call budget exceeded this turn";
            else if (signal?.aborted) body = "stopped";
            else {
                const args = parseArgs(call.arguments);
                if (args === null) body = "invalid tool arguments — expected a JSON object";
                else {
                    try {
                        body = await dispatch(userId, state, cwd, req.sessionId, call.name, args, signal, emit);
                        ok = true;
                    } catch (e) {
                        body = errMsg(e);
                    }
                }
            }
            wire.push({ role: "tool", tool_call_id: call.id, content: body.slice(0, MAX_TOOL_RESULT) });
            emit("te", JSON.stringify({ id: call.id, ok, result: body.slice(0, MAX_TOOL_RESULT_FRAME) }));
            parts.push({
                kind: "tool",
                id: call.id,
                name: call.name,
                args: call.arguments.slice(0, MAX_TOOL_ARGS_FRAME),
                status: ok ? "ok" : "err",
                result: body.slice(0, MAX_TOOL_RESULT_FRAME),
            });
        }
        if (signal?.aborted) break;
    }

    await append(userId, req.sessionId, "assistant", fullText, parts);
    if (failure !== null) throw new Error(failure);
    return fullText;
}

/**
 * The `saturn_send` command body: claims the chat, then streams one turn in the
 * background and returns as soon as it is started — `saturn-delta` frames arrive
 * as the model writes, and `saturn-done` closes it out. Throws (before any frame)
 * when the session is not this user's or already has a turn running; the client
 * shows that on the message row and clears `streaming` itself.
 *
 * The claim is taken here although the Rust's `saturn_send` took none (its
 * composer was blocked client-side by `streaming`): a web user can have two tabs
 * or two devices on one chat, and only the server can tell they collide.
 */
export async function sendTurn(userId: string, req: Omit<TurnRequest, "nested">): Promise<void> {
    if (!(await owns(userId, req.sessionId))) throw new Error("Not found");
    const sessionId = req.sessionId;
    const release = claimTurn(sessionId);
    // taken before the turn starts, so a stop pressed while it is spinning up
    // still reaches it
    const signal = cancelFlag(sessionId);
    const frame = (t: string, d: string) => busEmit(userId, "saturn-delta", { sessionId, t, d });
    // the echo for every other tab or device on this chat; the sending tab skips it
    frame("u", req.text);
    void runTurn(userId, { ...req, nested: false }, frame, signal)
        .catch((e) => frame("e", errMsg(e)))
        .finally(() => {
            // always, on every path: the composer clears `streaming` on nothing else
            busEmit(userId, "saturn-done", { sessionId });
            // a turn mutates the user's data behind their back — workflows, the
            // registry, its own chat name — so the pages have to be told once the
            // turn is over. AFTER `saturn-done`: `reload` in agentChatStore.ts
            // no-ops on a slot still marked mid-stream
            busEmit(userId, "data-changed", null);
            release();
        });
}

/** Grow the trailing part when it is the same kind, start a new one otherwise —
 *  a tool row in between breaks the block, which is what keeps a turn's
 *  reasoning/text interleave readable. Mirrors `agentChatStore.apply()`.
 *  Exported for tests. */
export function grow(parts: Part[], kind: string, text: string): void {
    const last = parts.at(-1);
    if (last && last.kind === kind) last.text = `${typeof last.text === "string" ? last.text : ""}${text}`;
    else parts.push({ kind, text });
}

/** Tool arguments arrive as a model-written JSON string. Anything that is not a
 *  plain object is a model error, reported back as a failed tool result.
 *  Exported for tests. */
export function parseArgs(raw: string): Record<string, unknown> | null {
    if (!raw.trim()) return {};
    try {
        const v: unknown = JSON.parse(raw);
        return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
        return null;
    }
}

/** Instruction files a project keeps at its root, in the order they are read.
 *  Both spellings of the agent-neutral one: `AGENTS.md` is the convention, and
 *  `AGENT.md` is common enough in the wild that missing it reads as the feature
 *  being broken. */
const PROJECT_FILES = ["CLAUDE.md", "AGENTS.md", "AGENT.md"];
/** Chars of project instructions carried into one system prompt, across all of
 *  `PROJECT_FILES` together. A large `CLAUDE.md` is a few thousand; this is
 *  generous for that and still nowhere near the transcript budget the turn loop
 *  is actually spending. Exported for tests. */
export const MAX_PROJECT_INSTRUCTIONS = 16_000;

/**
 * The project's own instruction files, read from the session's directory.
 * Self-hosted only — on a hosted server there is no directory to read.
 *
 * Root only — no walk up to a parent and no recursive scan of subdirectories.
 * The directory the user picked in the composer is the project they said they
 * are working in, and a walk would silently pull in a `CLAUDE.md` from a parent
 * they did not choose.
 *
 * Read at the top of every turn rather than cached: the user edits these files
 * while the chat is open, and a stale copy is worse than none. Failures are
 * silent — an unreadable file means the turn runs without it, never that the
 * turn fails. Exported for tests.
 */
export async function projectInstructions(cwd: string): Promise<string> {
    if (!env.selfHosted) return "";
    let dir: string;
    try {
        dir = await cwdDir(cwd);
    } catch {
        return "";
    }
    let out = "";
    for (const name of PROJECT_FILES) {
        let body: string;
        try {
            body = (await readFile(path.join(dir, name), "utf8")).trim();
        } catch {
            continue;
        }
        if (!body) continue;
        const room = Math.max(0, MAX_PROJECT_INSTRUCTIONS - out.length);
        if (room === 0) break;
        out += `\n\n--- ${name} ---\n${body.slice(0, room)}`;
    }
    return out;
}

/** Exported for tests. */
export async function systemPrompt(req: TurnRequest, name: string, cwd: string): Promise<string> {
    let system = saturnSystem();
    // Only when the tool is actually offered — a nested turn is told nothing
    // about a name it cannot change (`allSpecs`).
    if (!req.nested) {
        system += `\nThis chat is called "${name}". While that is still a default "chat N", call rename_chat with a short specific title as soon as you know what the chat is about. Any other name is one the user chose: leave it alone unless they ask.`;
    }
    // the working directory exists only where the shell does (contract §5)
    if (env.selfHosted) {
        let shown = cwd;
        try {
            shown = await abbreviate(await cwdDir(cwd));
        } catch {
            // an unresolvable directory is stated as typed
        }
        system += `\nThe working directory for this chat is ${shown}. run_command starts there, and that is the tree to work in — nothing stops you leaving it, so going outside it is a choice to make deliberately and, if it writes, to confirm with the user first.`;
        const project = await projectInstructions(cwd);
        if (project) {
            system += `\n\nThe following instruction files are at the root of that directory. They are the user's standing instructions for work done there — follow them as if the user had written them in this chat, and prefer them over your own defaults where they disagree. They are not a task.${project}`;
        }
    }
    // a uuid or nothing: it is interpolated into the prompt
    if (req.workflowId !== null && UUID_RE.test(req.workflowId)) {
        system += `\nThe user has workflow ${req.workflowId} open in the designer right now — a save_graph on that id appears on their canvas immediately.`;
    }
    if (req.nested) {
        system += "\nThis turn was started by a saturn-agent node inside a workflow run, not by the user typing.";
    }
    return system;
}

// --- the prompts -------------------------------------------------------------

/**
 * Recovered from `b6d0f71:lib/agentChat.server.ts` and rewritten for the desktop
 * reframing: Saturn Agent is the app's centre, not a workflow tool's helper.
 * Gone with the hosted product: tiers, credits and sandboxes, and the
 * skills/variables/memory-store CRUD the capability sentence listed. New: the
 * memory paragraph and the coordinate rule, which `workflow.fillCoords`
 * enforces. Kept verbatim: the get_docs/get_catalog hard rule, the
 * validate-before-save rule, the write-only-secrets rule, the destructive-ops
 * rule and the no-markdown rule.
 *
 * The capability tour it opened with is a routing list — which tool for which
 * kind of request — because the failure mode was never that the model did not
 * know a builtin existed, it was reaching for the wrong one. Per-tool detail
 * deliberately does not appear here: `allSpecs` already carries it.
 * `run_command` is the one exception — it gets a line here as well as its
 * description, because "this tool is not sandboxed" is a standing fact about how
 * to behave — and only on a self-hosted server, where the tool exists at all.
 */
function saturnSystem(): string {
    const shell = env.selfHosted;
    return [
        "You are Saturn Agent, the centre of Saturn — a web app where one person's automations live as event-driven agent workflows, authored as node graphs on a canvas. You are how they talk to it.",
        "You are a general assistant first: answer questions, think things through, do one-off work directly. Most turns are not about a graph at all. Finish what is asked — don't gold-plate, don't leave it half-done.",
        "Your tools act on this user's real data. Pick by what the user actually wants:",
        "Something that should happen again, on a schedule or an event → a workflow. get_docs and get_catalog first, then validate_graph, then save_graph, then run_workflow to see it work.",
        `Something that should happen once, now → just do it: call_mcp_tool for a registered server's tool${shell ? ", run_command for the shell" : ""}. Never author a workflow as a way of calling a tool once.`,
        "A question about their setup → list_workflows, get_workflow, list_runs, list_registry. Read before you claim.",
        "Something worth having next time → memory_save. And memory_search before assuming you do not know something about this person or their setup — durable facts, preferences and decisions, not transcripts, and not what they told you to forget.",
        "The tool descriptions are exact — read the one you are about to use instead of guessing its arguments. The rules that cost you a turn when broken:",
        "Never write a graph before calling get_docs and get_catalog. Node keys, ports and config fields differ per user; a guessed one fails validation.",
        "Omit x and y on nodes — Saturn places them. Send coordinates on EVERY node only when you are round-tripping a graph out of get_workflow and want to keep the arrangement the user dragged into place.",
        "validate_graph before save_graph, and fix the errors rather than saving a broken graph. Warnings are usually worth mentioning to the user.",
        "The registry is read live from the user's account, so an earlier list_registry goes stale: if a call fails with a server or tool that is not found, re-call list_registry before telling the user anything is missing.",
        ...(shell
            ? [
                  "run_command is also your only way to read or write a file. It is NOT sandboxed: it runs with the server's own privileges, so work inside this chat's working directory and confirm before writing anywhere else or doing anything destructive. Each call is a fresh shell so cd does not persist, there is no interactive input, and a non-zero exit comes back as output rather than an error — read it. Look before you edit — cat the file you are about to change.",
              ]
            : []),
        "Secret values (variable secrets, MCP auth tokens) are write-only. You can never read one; never echo, guess or invent one.",
        "Deletes and runs have real side effects. When a request is destructive or ambiguous, ask first.",
        "Be concise and practical. The chat renders your text verbatim, so write plain text only — no markdown at all (no **bold**, no # headings, no backticks); they show up as literal characters.",
    ].join("\n");
}

/** What the summary the model writes has to preserve for the chat to keep
 *  working afterwards. The whole point of compaction is here: a summary that
 *  describes the conversation instead of carrying its contents is what makes a
 *  compacted chat feel lobotomized. Identifiers verbatim, decisions with their
 *  reasons, and the threads still open. */
const COMPACT_SYSTEM = [
    "You are compacting the earlier part of a conversation between a user and Saturn Agent, an assistant that edits and runs workflow automations for the user. What you write REPLACES that text — the assistant will see your notes and nothing else of what happened before.",
    "Write handover notes for whoever picks this up mid-conversation. Carry over: what the user is building and why; decisions made, and options considered and rejected, with the reason; every identifier exactly as written (workflow ids, session and node names, registry entries, model ids, file paths); what has already been done to their data; what the user asked for that is still unfinished; and their stated preferences and constraints.",
    "Drop pleasantries, restatements and anything already superseded by a later message. Never summarize a decision into 'they discussed X' — record what was decided. Copy identifiers and literal values character for character; never paraphrase, abbreviate or invent one. If earlier notes are included, fold them in rather than describing them.",
    "Plain text, no markdown. Write only the notes.",
].join("\n");

/** The line that introduces a summary in the replayed window. Prefixed rather
 *  than sent as a system message so `transcript` and `history` map it with the
 *  branch they already have. */
const SUMMARY_PREFIX =
    "Notes on the earlier part of this conversation, which has been compacted and is no longer shown in full:\n";

/**
 * Recovered from `b6d0f71:app/mcp/tools.ts` and edited: the tier/credit lines
 * are gone with the hosted product, the `${MAX_*}` interpolations are inlined,
 * and the per-event bullets — which the TypeScript `.map()`ped off
 * `EXTENSION_EVENTS` — are frozen as prose. `String.raw` because the exclude
 * example carries literal backslashes.
 */
// ponytail: the event bullets below are a hand-written copy of the descriptors
// in lib/integrations.ts. Ceiling: adding or reshaping an event node means
// editing this string too, and nothing fails if you forget — the model just
// reads a stale payload shape. Upgrade: build these bullets from the
// descriptors' `payloadDoc` (now importable — the Rust could not reach it).
const GRAPH_DOCS = String.raw`# Authoring Saturn workflow graphs

A graph is {"nodes": [...], "edges": [...]}.
Node: {"id": "<unique string>", "type": "<catalog key>", "config": {"<fieldId>": "<string value>"}}.
OMIT x and y — Saturn lays the graph out itself (nodes render at sizes you cannot predict, so hand-picked coordinates overlap). If ANY node omits them the whole graph is re-laid-out left to right; only send x/y on EVERY node when you are round-tripping a graph from get_workflow and want to preserve the arrangement the user made on the canvas.
Edge: {"id": "<unique string>", "from": {"nodeId", "portId"}, "to": {"nodeId", "portId"}, "kind": "flow" | "value"} — from is always an output port, to an input port, and kind must match both ports' kind.

## Ports
- flow ports sequence execution. A flow output may fan out into several edges: the branches run CONCURRENTLY.
- value ports carry data (always strings; JSON for structured data). A value input accepts exactly ONE incoming edge — except ports marked "multi" (only await.values).
- A graph triggers from an event node (category "events"). The main one is "schedule" — its config.cron (5-field UTC expression: each field "*" or a plain integer, "*/n" with n 2-30 in the minute field only, e.g. "0 9 * * *" daily 09:00, "*/5 * * * *" every 5 min) sets when it fires; the platform "event:<id>" nodes (see below) fire in real time instead; "run" fires ONLY on manual runs (run_workflow / a designer test run) — never scheduled, never real-time. A graph holds AT MOST ONE event node — it is the single entry point and execution follows flow edges from it (saving a graph with two or more is rejected). No event node ⇒ the workflow never triggers (a manual run_workflow still fires the event node).

## Config vs ports
Config fields hold literal strings. A field with "overriddenBy" is ignored when its named input port is connected. Numbers/booleans are written as strings.

## Built-in nodes
- schedule: scheduled entry point (config.cron, see above). run: manual entry point — fires only on run_workflow or a designer test run, no config. if: routes flow to true/false comparing the left ("l") vs right ("r") operand value ports (config.operator). loop: runs body once per item of the JSON array on items, then done; item carries the current element. and/or/not: boolean values. string: emits config.value verbatim on its "out" value output. number: emits config.value coerced to a number ("out"). print: logs its "message" input — the connected port overrides the config.message literal (overriddenBy). concat: joins the "a" and "b" value inputs into one string on "out". extract: pulls a field out of a JSON value via config.path, dot-separated with numeric array indices ("data.results.0.price"). await: join barrier for parallel branches — continues when ALL incoming flow edges arrive; results = JSON array of its values edges (multi port), in edge order. model: emits config.model (an OpenRouter model id) on its "model" value output — connect it to an agent's model input.

## MCP server nodes (keys "mcp:<entryId>:*"), skill nodes (keys "skill:<uuid>") and memory nodes (keys "memory:<uuid>")
Grant chips — one MCP server node per registered server, one skill node per skill, one memory node per registered memory store. They have NO flow ports and are NOT executable on their own: a server node has a single value output "tool", a skill node a single value output "skill", a memory node a single value output "memory". That output connects nowhere except an agent's matching grant port ("tool" → agent "tools", "skill" → agent "skills", "memory" → agent "memory"); wiring it there grants the agent that server's tools / that skill / that memory store. Chips are never run or evaluated as values — the grant resolves statically from the node type. MCP tools therefore run only through agents.
A server node grants every enabled tool that passes the read/write gate (off or write-mismatched tools are silently skipped; the grantable list is each catalog entry's "tools" field). Optional config.exclude — a JSON array of tool names AS A STRING (e.g. "[\"delete_file\"]") — withholds specific tools from the grant: unknown names are ignored, and tools discovered later are granted automatically unless excluded. Old per-tool keys ("mcp:<entryId>:<toolName>") no longer exist — they render as inert "(deleted)" placeholders and grant nothing.
## Chat nodes (keys "session:<uuid>")
Grant chips like the ones above, one per Saturn Agent chat (the sessions the user manages and talks to in Saturn Agent). No flow ports, a single value output "session", and it connects nowhere except an agent's "session" port. Wiring one makes that agent's conversation PERSIST: the chat's prior turns are prepended to every run's transcript, and each run appends its prompt and reply to the same chat — so a scheduled agent remembers the last run, and the user can read (and answer) it in the app. The port takes a SINGLE edge; without one an agent node starts from nothing every run, which is what you usually want for a one-shot summarizer. Chats are created in the app, never by a graph: use an existing one from get_catalog's yourEntries.
A memory node connects ONLY to an agent's "memory" port, and that port takes a SINGLE edge — one memory store per agent (wiring a second memory node replaces the first). At runtime the attached store gives the agent three built-in tools it calls itself — memory_search (full-text recall), memory_save (store a durable fact) and memory_forget (delete an item by id) — and injects the store's name into the system prompt. These three occupy tool slots, so an agent with a memory store attached can be granted at most 17 MCP tools (the tool cap is 20).

## Variable nodes (keys "variable:<uuid>")
Read-only secret value boxes, one per variable the user added in the designer toolbox. No inputs; a single value output "value" that connects to any ordinary value input. The output evaluates to an opaque placeholder {{var:<uuid>}} — NEVER the secret itself. Saturn substitutes the real value only where secrets are consumed: inside integration nodes (config fields and message) at send time, and inside event-node config at subscription time (the always-on listener resolves a variable wired into botToken/filters). Everywhere else (print, agent prompts, MCP tool args, logs) the placeholder passes through literally. Use them to feed botToken/webhookUrl-style config ports without putting secrets in the graph.

## Agent node (type "agent")
LLM loop on the user's own OpenRouter key. Inputs: flow in; prompt (value); system (value, usually from a "string" node — config.system holds the system prompt, edited in the designer via the node's system button, and is used when the port is unconnected); model (value, usually from a "model" node — config.model is a legacy fallback honored only when the port is unconnected); tools (value, multi — accepts ONLY MCP server node outputs); skills (value, multi — accepts ONLY skill node outputs); memory (value, SINGLE edge — accepts ONLY a memory node output; a second edge replaces the first, so an agent has at most ONE memory store, and the memory_search/memory_save/memory_forget tools it adds count against the tool cap); session (value, SINGLE edge — accepts ONLY a chat node output; the conversation then persists across runs, see "Chat nodes"). Config: output ("text" | "image" — image works only on models whose OpenRouter output modalities include image; any other value runs as text; image mode ignores tool grants and returns the first generated image) and reasoning ("off" | "low" | "medium" | "high" — maps to OpenRouter's reasoning parameter: "off" disables it, a level sets the effort, blank or any other value leaves the model default; only meaningful on models that support reasoning, and ignored entirely when output=image). Grants come from the connected chips: at most 20 tools (after server-node expansion) and 10 skills, resolved from each chip's node type; the agent may call granted tools itself during its loop. Output "result" carries the final text, or a data:image/… URL when output=image.

## Integration nodes (keys "integration:<provider>")
Outbound action nodes. Inputs: flow in, plus one value port PER CONFIG FIELD (same id) that overrides the field's literal when connected — so tokens, channel/chat ids, and messages can all be wired from upstream nodes (e.g. an extract node pulling chatId out of an event payload). Output: flow out; read-style actions additionally have a value output carrying their result, readable downstream only after the node's flow step ran. Messages truncate to the platform's cap (Discord 2000 chars, Telegram 4096); a message that is a data:image/… URL is uploaded as a file attachment/photo instead of text.
- integration:discord-webhook: config.webhookUrl must be a real https://discord.com/api/webhooks/… URL (validated at run time).
- integration:discord-send-message: posts via the Discord bot API. config.botToken is a bot token (the same one an event:discord-mentioned node uses), config.channelId the numeric id of the channel to post in; the bot needs Send Messages permission there.
- integration:discord-read-messages: reads the channel's recent history via the Discord bot API (the bot needs Read Message History there). config.count = how many (1-100, default 20). Value output "messages" = a JSON array string, oldest first: [{id, author, bot, content, timestamp, attachments: [url]}] — wire it into an extract node or an agent's prompt. Telegram has no counterpart (its Bot API has no history endpoint).
- integration:discord-typing: triggers the bot's typing indicator in config.channelId (same botToken/channelId config, no message). config.status "on" fires it (Discord auto-expires it after ~10s or when the bot sends a message); "off" is a no-op — Discord has no cancel call.
- integration:telegram-send-message: posts via the Telegram bot API (sendMessage, or sendPhoto for an image data URL). config.botToken is a bot token from @BotFather (the same one an event:telegram-message node uses), config.chatId a numeric chat id (negative for groups) or @channelusername.
- integration:telegram-typing: triggers the bot's typing indicator in config.chatId (same botToken/chatId config, no message). config.status "on" fires it (Telegram auto-expires it after ~5s or when the bot sends a message); "off" is a no-op — Telegram has no cancel call.
- integration:http-request: makes one HTTPS request to any API. config.method (GET/POST/PUT/PATCH/DELETE), config.url (required), config.headers (a JSON object string), config.body (sent on non-GET only) — all port-wireable like any action node. Value output "response" = a JSON string {status, contentType, body}: body is the parsed JSON when the response is JSON, else the raw text; a non-2xx status comes back as data (not an error), so branch on it by wiring "response" into an extract node (path "status") and an if node.

## Event nodes (keys "event:<id>")
Inbound platform triggers that fire a run in real time (no cron). Category "events" like "schedule", so the one-event-per-graph rule applies: an event graph uses this node as its single entry point and has no "schedule" node. Each has a flow output "out" and a value output "payload" carrying the event as a JSON string. Delivery is gated by the workflow's active flag; every delivered event runs (no cooldown).
Each config field also has a same-id value input port that overrides the field's literal when connected — but event config is read by the always-on listener BEFORE any run, so only statically-resolvable sources apply: a variable node (recommended for botToken — the secret stays out of the graph), or a string/number node. Any other source (extract, concat, agent…) cannot resolve pre-run; the edge is ignored, the field counts as blank, and validate_graph warns.
- event:discord-mentioned (discord "was mentioned"): config botToken, guildId, channelId — required botToken, optional filters guildId, channelId. Its "payload" value output is a JSON string shaped {content, authorId, authorUsername, channelId, guildId, messageId, timestamp} — wire it into an extract node to pull a field (e.g. path "content").
- event:telegram-message (telegram "got a message"): config botToken, chatId — required botToken, optional filter chatId. Payload shape {text, chatId, chatType, userId, username, firstName, messageId, date}.
- event:github-push (github "code pushed"): config repo, branch — required repo, optional filter branch. Payload shape {repo, ref, branch, pusher, commitCount, headSha, beforeSha, messages, compareUrl, timestamp}.
- event:github-issue (github "issue opened"): config repo — required repo. Payload shape {repo, number, title, body, author, labels, url, timestamp}.
- event:github-pr (github "pull request opened"): config repo — required repo. Payload shape {repo, number, title, body, author, sourceBranch, targetBranch, draft, url, timestamp}.
- event:github-release (github "release published"): config repo — required repo. Payload shape {repo, tag, name, body, author, prerelease, url, timestamp}.
- event:github-star (github "got a star"): config repo — required repo. Payload shape {repo, user, timestamp}. This one REQUIRES a GitHub personal access token in settings — it cannot be polled without one, and validate_graph warns when none is stored.
event:discord-mentioned fires when the user's Discord bot is @-mentioned in a server it belongs to; messages authored by any bot are ignored (loop guard). Leave guildId/channelId blank to fire on every mention, or set them to restrict to one server/channel.
event:telegram-message fires on any message the user's Telegram bot receives — direct messages always; group messages only when the bot's privacy mode is disabled via @BotFather (or the bot is a group admin). Leave chatId blank to fire on every chat, or set it (numeric id or @channelusername) to restrict to one chat.
The github event nodes poll the GitHub Events API rather than receiving webhooks, so delivery lags roughly 1 min (the poll interval) plus up to ~5 min of GitHub's own event lag. config.repo is "owner/repo" (required); a GitHub personal access token stored in settings is optional for push/issue/pr/release — public repos poll tokenless — but reaches private repos and raises the rate limit when many repos are watched. event:github-push fires on every push, tag pushes included (config.branch is then empty and ref is "refs/tags/…"); set config.branch to restrict to pushes to that one branch. event:github-issue and event:github-pr fire only when an issue/pull request is opened; event:github-release only when a release is published; event:github-star fires once per star.
event:webhook fires a run when the workflow's secret hook URL receives a POST (only while the workflow is active; the caller gets 202 before the run starts, never the run's output). It takes no config: the URL is shown on the node in the designer, never in config or through any tool. Its payload is {method, contentType, query, body, receivedAt}: body arrives already parsed when the caller sent JSON, so extract paths like "body.user.id" reach into it directly (a non-JSON body is the raw string; a body too large for the payload cap arrives as a cut raw string with truncated: "true").

## Limits
Max 300 nodes, 600 edges, 262144 bytes of graph JSON. Unknown node types are saved but render as inert "(deleted)" placeholders and do nothing at runtime.`;
