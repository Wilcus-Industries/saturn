// Port of memory.rs. A memory store is a `registry_entry` of kind `memory`; its
// items are `memory_item` rows. An agent with a store attached gets three tools
// — memory_search / memory_save / memory_forget — resolved to tool specs like
// MCP tools but executed here against the local table instead of an external
// server.
//
// Every failure is a thrown Error whose message the caller renders: these
// strings are fed back to the model and printed to the run console, exactly as
// the TypeScript's `{ error }` results were.
//
// Search is lexical relevance over a Postgres tsvector, not vector similarity.
// The embedding call this module used to make was the last thing in the app
// that *required* an OpenRouter key — an agent running entirely on a local
// provider still could not use its own memory — and it bought semantic recall
// the rest of the design does not need: a personal store of short notes,
// queried by a model that is perfectly able to phrase a keyword query
// (`docs/open-decisions.md` §1.6). The cost is real and accepted: "car" no
// longer retrieves "automobile". What that bought back: no key, no network, no
// 30 s timeout inside a run, no vector width baked into the table.
//
// The desktop searched with FTS5 BM25. Postgres full-text search reproduces its
// semantics (OR of sanitized terms, best first, store-scoped) with these
// divergences, all in what counts as a match or a better match:
//   - tokenizing: the generated `tsv` column is `to_tsvector('simple', …)` over
//     the content with every non-alphanumeric run blanked out, which is FTS5's
//     unicode61 split (lowercased alphanumeric runs, no stemming, no stop
//     words). 'english' would stem and drop stop words, which FTS5 never did.
//     Unlike unicode61, accents are NOT folded: "cafe" does not find "café".
//   - ranking: `ts_rank(tsv, q, 1)` (term frequency, divided by 1 + log of the
//     item's length) instead of BM25; it has no inverse document frequency, so
//     a rare term does not outweigh a common one. Ties go oldest first, which is
//     the rowid order FTS5 left them in.
//
// Tenancy: every statement filters `user_id` AND `entry_id`. Leaving either off
// searches someone else's store straight into this model's context — and every
// user owns a store with the same fixed id (`SATURN_MEMORY_ID`), so the entry id
// alone identifies nothing.
//
// The hosted version's per-store cap (`MAX_MEMORY_ITEMS`) is back: the desktop
// dropped it because a store was the user's own file, but on a shared database
// an uncapped store is a storage-abuse vector.
import type { ToolSpec } from "@/lib/server/openrouter";
import { db } from "@/lib/server/db";
import { UUID_RE } from "@/lib/registry";
import type { McpToolParam } from "@/lib/workflow";

/** Chars per saved item. Bounds what a model can shove into the store in one
 *  call; over-cap is REJECTED rather than truncated so the model summarizes
 *  instead of silently losing the tail. */
export const MAX_MEMORY_CONTENT = 2000;
/** Items per store — a tenant's slice of a shared table. */
export const MAX_MEMORY_ITEMS = 2000;

/** Search query length cap — same reason as MAX_MEMORY_CONTENT. */
const MAX_QUERY = 1000;
/** The settings list is a browse view, not the store. */
const MAX_LIST_ITEMS = 500;

/** The tool names that route to the local store instead of an MCP server. */
export const MEMORY_TOOL_NAMES = ["memory_search", "memory_save", "memory_forget"] as const;
const [MEMORY_SEARCH, MEMORY_SAVE] = MEMORY_TOOL_NAMES;

// --- tool specs -------------------------------------------------------------

export const param = (
    name: string,
    type: McpToolParam["type"],
    required: boolean,
    description: string,
): McpToolParam => ({ name, type, required, description });

/** One memory tool as `buildToolDefs` consumes it — the same `ToolSpec` a
 *  granted MCP tool resolves to, with the ref flattened: `entryId` is the
 *  memory store id, mirroring an MCP tool ref, and it is what makes
 *  `agent.runLoop`'s `isMemory` test (`req.memoryId === call.entryId`) fire. */
export const spec = (memoryId: string, toolName: string, description: string, params: McpToolParam[]): ToolSpec => ({
    toolRef: { entryId: memoryId, toolName, exclude: [] },
    description,
    params,
});

/** The three tools one attached memory store contributes. */
export function memoryToolSpecs(memoryId: string): ToolSpec[] {
    return [
        spec(
            memoryId,
            MEMORY_TOOL_NAMES[0],
            "Keyword search over the attached memory store. Matches on the words in the query, so name the terms you expect to appear in a saved item rather than asking a question. Returns the best-matching items, most relevant first, with their ids, content and timestamps.",
            [
                param("query", "string", true, "words to look for"),
                param("limit", "number", false, "max results, 1-20, default 5"),
            ],
        ),
        spec(
            memoryId,
            MEMORY_TOOL_NAMES[1],
            "Store a durable fact, preference, or summary in the memory store (max 2000 chars). For lasting knowledge worth recalling later — not raw transcripts.",
            [param("content", "string", true, "the fact or summary to remember")],
        ),
        spec(
            memoryId,
            MEMORY_TOOL_NAMES[2],
            "Permanently delete one memory item by its id (ids come from memory_search results).",
            [param("id", "string", true, "id of the memory item to delete")],
        ),
    ];
}

// --- dispatch ---------------------------------------------------------------

/** Executes one memory tool call against `userId`'s store. Throws the message
 *  the agent loop feeds back to the model, same contract as the MCP tool path. */
export async function executeMemoryTool(userId: string, memoryId: string, op: string, input: string): Promise<string> {
    if (!UUID_RE.test(memoryId)) throw new Error("invalid memory id");
    if (!(MEMORY_TOOL_NAMES as readonly string[]).includes(op)) throw new Error("unknown memory operation");
    const { rowCount } = await db.query(
        `select 1 from registry_entry where user_id = $1 and id = $2 and kind = 'memory'`,
        [userId, memoryId],
    );
    if (!rowCount) throw new Error("memory store not found");

    const args = parseArgs(input);
    if (op === MEMORY_SEARCH) {
        const [query, limit] = searchArgs(args);
        return search(userId, memoryId, query, limit);
    }
    if (op === MEMORY_SAVE) return save(userId, memoryId, saveContent(args));
    return forget(userId, memoryId, typeof args.id === "string" ? args.id : "");
}

/** The model-built argument object. Anything that is not a JSON object (array,
 *  scalar, null, junk) is refused with the shape hint — same convention as
 *  `executeMcpTool`. */
function parseArgs(input: string): Record<string, unknown> {
    if (!input.trim()) return {};
    let parsed: unknown;
    try {
        parsed = JSON.parse(input);
    } catch {
        parsed = null;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error('input must be a JSON object, e.g. {"query":"..."}');
    }
    return parsed as Record<string, unknown>;
}

// --- the three operations ---------------------------------------------------

/** `[query, limit]`. The query is trimmed then cut to MAX_QUERY *before* the
 *  emptiness test, exactly as the TypeScript ordered it. */
export function searchArgs(args: Record<string, unknown>): [string, number] {
    const query = typeof args.query === "string" ? args.query.trim().slice(0, MAX_QUERY) : "";
    if (!query) throw new Error("query must be a non-empty string");
    // JSON cannot carry NaN/Infinity, so only the non-number fallback is
    // reachable — kept anyway because that is what the original decided
    const floored = typeof args.limit === "number" ? Math.floor(args.limit) : 5;
    return [query, Math.max(1, Math.min(20, Number.isFinite(floored) ? floored : 5))];
}

export function saveContent(args: Record<string, unknown>): string {
    const content = typeof args.content === "string" ? args.content.trim() : "";
    if (!content) throw new Error("content must be a non-empty string");
    // reject over-cap rather than silently truncate — the model should know
    if (content.length > MAX_MEMORY_CONTENT) {
        throw new Error(`content too long (max ${MAX_MEMORY_CONTENT} chars) — summarize it first`);
    }
    return content;
}

/** Relevance over one store, best first.
 *
 *  No `score` in the result: ts_rank is an unnormalized number, not the 0-1
 *  similarity the vector version returned, and normalizing it into one would be
 *  an invented number the model would then reason about. Rank order is the
 *  signal. */
async function search(userId: string, memoryId: string, query: string, limit: number): Promise<string> {
    const terms = ftsQuery(query);
    // nothing tokenizable ("???", "…"): there is no query to run
    if (terms === null) return "[]";
    const { rows } = await db.query<{ id: string; content: string; created_at: number }>(
        `select id, content, created_at from memory_item, to_tsquery('simple', $3) q
          where user_id = $1 and entry_id = $2 and tsv @@ q
          order by ts_rank(tsv, q, 1) desc, created_at, id
          limit $4`,
        [userId, memoryId, terms, limit],
    );
    // key order is what the model reads back
    return JSON.stringify(
        rows.map((r) => ({ id: r.id, content: r.content, created_at: new Date(r.created_at).toISOString() })),
    );
}

async function save(userId: string, memoryId: string, content: string): Promise<string> {
    const id = crypto.randomUUID();
    let rowCount: number | null;
    try {
        // ponytail: count-then-insert is not serialized, so concurrent saves can
        // overshoot the cap by a few; lock the store row if that ever matters
        ({ rowCount } = await db.query(
            `insert into memory_item (id, user_id, entry_id, content, created_at)
             select $1::uuid, $2, $3::uuid, $4, $5::bigint
              where (select count(*) from memory_item where user_id = $2 and entry_id = $3::uuid) < $6`,
            [id, userId, memoryId, content, Date.now(), MAX_MEMORY_ITEMS],
        ));
    } catch (e) {
        // the store was deleted after executeMemoryTool checked it
        if ((e as { code?: string }).code === "23503") throw new Error("memory store not found");
        throw e;
    }
    if (!rowCount) throw new Error(`memory store is full (${MAX_MEMORY_ITEMS} items) — memory_forget items first`);
    return JSON.stringify({ id, saved: true });
}

/** Scoped by entry_id as well as id, so an id lifted from another store's search
 *  results cannot be forgotten through this store's tool. */
async function forget(userId: string, memoryId: string, id: string): Promise<string> {
    if (!UUID_RE.test(id)) throw new Error("invalid memory item id");
    const { rowCount } = await db.query(`delete from memory_item where id = $1 and user_id = $2 and entry_id = $3`, [
        id,
        userId,
        memoryId,
    ]);
    if (!rowCount) throw new Error("memory not found");
    return JSON.stringify({ forgotten: true });
}

// --- the query expression ---------------------------------------------------

/** Turns a model-written query into a `to_tsquery` argument, or null when
 *  nothing is left to match on.
 *
 *  This is not cosmetic. to_tsquery's argument is a *query language*, not a
 *  string: `&`, `|`, `!`, `<->`, `:*`, `(` and `'` are all operators a model
 *  would otherwise trip by accident (a hard syntax error), or use to rewrite the
 *  query. So no user or model text is ever passed through — every alphanumeric
 *  run (Rust's `char::is_alphanumeric`, the same split the `tsv` column makes) is
 *  lifted out and re-emitted as a quoted term, which cannot carry syntax.
 *
 *  Joined with OR, not AND: a natural-language query carries filler words no
 *  saved item contains, and AND would return nothing at all for most of them.
 *  OR plus ranking orders partial matches instead, which is the closest lexical
 *  search gets to what the vector search used to do. */
export function ftsQuery(query: string): string | null {
    const terms = query
        .split(/[^\p{Alphabetic}\p{N}]+/u)
        .filter((t) => t)
        .map((t) => `'${t}'`);
    return terms.length ? terms.join(" | ") : null;
}

// --- settings views ---------------------------------------------------------

/** `created_at` is epoch millis; the UI builds its own Date from it. */
export type MemoryItemRow = { id: string; content: string; created_at: number };

/** Items in one of `userId`'s stores, newest first, optional content substring
 *  filter (case-insensitive, as the hosted `ilike` was). */
export async function listMemoryItems(userId: string, entryId: string, q: string): Promise<MemoryItemRow[]> {
    // a non-uuid can name no store; the uuid column would raise a raw pg error
    if (!UUID_RE.test(entryId)) return [];
    // escape LIKE metacharacters so a stray %/_ can't widen the match
    const pattern = `%${q.trim().replace(/[\\%_]/g, "\\$&")}%`;
    const { rows } = await db.query<MemoryItemRow>(
        `select id, content, created_at from memory_item
          where user_id = $1 and entry_id = $2 and content ilike $3 escape '\\'
          order by created_at desc limit ${MAX_LIST_ITEMS}`,
        [userId, entryId, pattern],
    );
    return rows;
}

/** Port of `deleteMemoryItem`. `id` is `MemoryItemRow.id`. */
export async function deleteMemoryItem(userId: string, id: string): Promise<void> {
    if (!UUID_RE.test(id)) throw new Error("Not found");
    const { rowCount } = await db.query(`delete from memory_item where id = $1 and user_id = $2`, [id, userId]);
    if (!rowCount) throw new Error("Not found");
}

/** entry_id → item count, for the stores list. */
export async function countMemoryItems(userId: string): Promise<Record<string, number>> {
    const { rows } = await db.query<{ entry_id: string; n: number }>(
        `select entry_id, count(*) as n from memory_item where user_id = $1 group by entry_id`,
        [userId],
    );
    return Object.fromEntries(rows.map((r) => [r.entry_id, r.n]));
}

/** Empties a store without deleting it (`wipeMemoryStore`, main.rs). The store's
 *  own row stays, so every node wired to it keeps resolving. Returns the number
 *  of items removed — 0 for a store that is not `userId`'s. */
export async function wipeMemoryStore(userId: string, entryId: string): Promise<number> {
    if (!UUID_RE.test(entryId)) throw new Error("Invalid id");
    const { rowCount } = await db.query(`delete from memory_item where user_id = $1 and entry_id = $2`, [
        userId,
        entryId,
    ]);
    return rowCount ?? 0;
}
