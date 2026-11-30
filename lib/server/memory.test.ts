import { describe, expect, it } from "vitest";
import { db } from "@/lib/server/db";
import {
    countMemoryItems,
    deleteMemoryItem,
    executeMemoryTool,
    ftsQuery,
    listMemoryItems,
    MAX_MEMORY_CONTENT,
    MAX_MEMORY_ITEMS,
    MEMORY_TOOL_NAMES,
    memoryToolSpecs,
    saveContent,
    searchArgs,
    wipeMemoryStore,
} from "@/lib/server/memory";
import { seedUser } from "@/lib/server/store";
import { testUser } from "@/lib/server/testing";
import { SATURN_MEMORY_ID } from "@/lib/registry";

const STORE_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const STORE_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

/** A fresh user owning two memory stores, so the existence check passes. */
async function user(): Promise<string> {
    const userId = await testUser();
    for (const id of [STORE_A, STORE_B]) {
        await db.query(
            `insert into registry_entry (user_id, id, kind, name, created_at, updated_at)
             values ($1, $2, 'memory', 'notes', 0, 0)`,
            [userId, id],
        );
    }
    return userId;
}

const save = (u: string, store: string, content: string) =>
    executeMemoryTool(u, store, "memory_save", JSON.stringify({ content }));
const search = (u: string, store: string, query: string, limit = 5) =>
    executeMemoryTool(u, store, "memory_search", JSON.stringify({ query, limit }));
const forget = (u: string, store: string, id: string) =>
    executeMemoryTool(u, store, "memory_forget", JSON.stringify({ id }));
const hits = async (u: string, store: string, query: string, limit = 5) =>
    JSON.parse(await search(u, store, query, limit)) as { id: string; content: string; created_at: string }[];

describe("memory", () => {
    it("save, search, forget round trip", async () => {
        const u = await user();
        const saved = await save(u, STORE_A, "the deploy key lives in 1password");
        expect(saved).toContain('"saved":true');
        const id = (JSON.parse(saved) as { id: string }).id;
        await save(u, STORE_A, "unrelated note about coffee");
        await save(u, STORE_A, "the deploy runbook");

        const raw = await search(u, STORE_A, "deploy key");
        // key order is JSON.stringify's — this whole string is what the model reads back
        expect(raw.startsWith('[{"id":')).toBe(true);
        const parsed = JSON.parse(raw) as Record<string, string>[];
        // the coffee note shares no term, so OR does not drag it in
        expect(parsed).toHaveLength(2);
        // and ranking puts the item matching both terms above the one matching
        // only "deploy" — the whole point of ranking rather than filtering
        expect(parsed[0].content).toBe("the deploy key lives in 1password");
        expect(parsed[1].content).toBe("the deploy runbook");
        expect(parsed[0].id).toBe(id);
        expect(parsed[0].created_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
        // a rank is not the old 0-1 "score"; emitting it would hand the model a
        // number it would misread
        expect(parsed[0]).not.toHaveProperty("score");

        const one = await hits(u, STORE_A, "deploy key", 1);
        expect(one.map((h) => h.id)).toEqual([id]);

        expect(await forget(u, STORE_A, id)).toBe('{"forgotten":true}');
        await expect(forget(u, STORE_A, id)).rejects.toThrow("memory not found");
        expect(await hits(u, STORE_A, "deploy key")).toHaveLength(1);
    });

    /** Identical text makes a leak unmissable if the entry_id scope breaks. */
    it("stores are isolated by entry_id", async () => {
        const u = await user();
        await save(u, STORE_A, "a-secret");
        const bId = (JSON.parse(await save(u, STORE_B, "b-secret")) as { id: string }).id;

        for (const [entry, expected] of [
            [STORE_A, "a-secret"],
            [STORE_B, "b-secret"],
        ]) {
            const found = await hits(u, entry, "secret", 20);
            expect(found.map((h) => h.content)).toEqual([expected]);
        }
        // the store id is not in the text, so it can never be matched *on*
        expect(await search(u, STORE_A, STORE_A, 20)).toBe("[]");

        // an id lifted from B's results cannot be forgotten through A
        await expect(forget(u, STORE_A, bId)).rejects.toThrow("memory not found");
        await forget(u, STORE_B, bId);

        // the browse views scope the same way
        const listed = await listMemoryItems(u, STORE_A, "");
        expect(listed.map((r) => r.content)).toEqual(["a-secret"]);
        expect(Object.keys(listed[0])).toEqual(["id", "content", "created_at"]);
        expect(typeof listed[0].created_at).toBe("number");
        expect(await listMemoryItems(u, STORE_A, "b-sec")).toEqual([]);
        expect(await listMemoryItems(u, STORE_A, "SECRET")).toHaveLength(1); // ilike
        // a bare % must not widen the match
        expect(await listMemoryItems(u, STORE_A, "%")).toEqual([]);
        expect(await listMemoryItems(u, "not-a-uuid", "")).toEqual([]);
        expect(await countMemoryItems(u)).toEqual({ [STORE_A]: 1 });
    });

    it("caps bound the query, the content and the store", async () => {
        // an astral char is 2 UTF-16 units, so 500 of them are exactly MAX_QUERY
        const astral = "😀".repeat(600);
        const [query, limit] = searchArgs({ query: `  ${astral}  ` });
        expect(query.length).toBe(1000);
        expect([...query]).toHaveLength(500);
        expect(limit).toBe(5); // absent limit

        for (const [given, want] of [
            [0, 1],
            [0.4, 1],
            [7.9, 7],
            [999, 20],
            [-5, 1],
        ]) {
            expect(searchArgs({ query: "q", limit: given })[1]).toBe(want);
        }
        // a non-number limit falls back to the default rather than failing
        expect(searchArgs({ query: "q", limit: "9" })[1]).toBe(5);
        expect(() => searchArgs({ query: "   " })).toThrow("query must be a non-empty string");

        expect(saveContent({ content: "  hi  " })).toBe("hi");
        expect(() => saveContent({ content: "😀".repeat(1001) })).toThrow(
            `content too long (max ${MAX_MEMORY_CONTENT} chars) — summarize it first`,
        );
        // exactly at the cap is fine — the check is `>`, not `>=`
        expect(saveContent({ content: "😀".repeat(1000) })).toHaveLength(2000);
        expect(() => saveContent({ content: 5 })).toThrow("content must be a non-empty string");

        // the per-store item cap: a full store refuses, a sibling store does not
        const u = await user();
        await db.query(
            `insert into memory_item (id, user_id, entry_id, content, created_at)
             select gen_random_uuid(), $1, $2, 'filler ' || g, 0 from generate_series(1, $3::int) g`,
            [u, STORE_A, MAX_MEMORY_ITEMS],
        );
        await expect(save(u, STORE_A, "one too many")).rejects.toThrow(
            `memory store is full (${MAX_MEMORY_ITEMS} items) — memory_forget items first`,
        );
        await save(u, STORE_B, "fine");
    });

    /** to_tsquery's argument is a query *language*, so a model writing the most
     *  ordinary question — an apostrophe, a question mark, a `|` — is a hard SQL
     *  error unless `ftsQuery` rebuilds it. */
    it("a model-written query never reaches to_tsquery as syntax", async () => {
        expect(ftsQuery("what's the deploy pipeline?")).toBe("'what' | 's' | 'the' | 'deploy' | 'pipeline'");
        expect(ftsQuery(`a AND b* NOT "c" | !d <-> e:*`)).toBe(
            "'a' | 'AND' | 'b' | 'NOT' | 'c' | 'd' | 'e'",
        );
        expect(ftsQuery("  ???  ")).toBeNull();
        expect(ftsQuery("")).toBeNull();

        const u = await user();
        await save(u, STORE_A, "the deploy pipeline runs nightly on ci.example.com");
        for (const q of [
            "what's the deploy pipeline?",
            "^pipeline:",
            "-deploy",
            "pipeline*",
            "NEAR(pipeline)",
            "'pipeline' & !x",
            "pipeline\\",
            // the content's host splits into words, as FTS5's tokenizer split it
            "example",
        ]) {
            expect(await hits(u, STORE_A, q), q).toHaveLength(1);
        }
        // bare operator words are terms like any other: no error, no match
        expect(await search(u, STORE_A, "AND OR NOT")).toBe("[]");
        // nothing tokenizable is an empty result, not an empty query
        for (const q of ["???", '""""', "…"]) expect(await search(u, STORE_A, q), q).toBe("[]");
    });

    it("dispatch guards run before any search", async () => {
        const u = await user();
        const call = (id: string, op: string, input: string) => executeMemoryTool(u, id, op, input);

        await expect(call("not-a-uuid", "memory_search", "{}")).rejects.toThrow("invalid memory id");
        await expect(call(STORE_A, "memory_wipe", "{}")).rejects.toThrow("unknown memory operation");
        await expect(call("cccccccc-cccc-4ccc-8ccc-cccccccccccc", "memory_search", "{}")).rejects.toThrow(
            "memory store not found",
        );
        for (const junk of ["[]", "null", '"q"', "{oops}"]) {
            await expect(call(STORE_A, "memory_search", junk), junk).rejects.toThrow(
                'input must be a JSON object, e.g. {"query":"..."}',
            );
        }
        // item ids are uuids now, not FTS rowids
        await expect(call(STORE_A, "memory_forget", '{"id":"7"}')).rejects.toThrow("invalid memory item id");
        await expect(call(STORE_A, "memory_forget", `{"id":"${crypto.randomUUID()}"}`)).rejects.toThrow(
            "memory not found",
        );
        // and the whole surface runs with no key of any kind in scope
        expect(await call(STORE_A, "memory_search", '{"query":"x"}')).toBe("[]");
    });

    /** Every user owns a store with the fixed SATURN_MEMORY_ID, so knowing the id
     *  is free: only user_id stands between B and A's items. */
    it("one user can never reach another user's store, even by its id", async () => {
        const a = await user();
        const b = await testUser();
        await seedUser(a);
        await seedUser(b);
        const aSaturn = (JSON.parse(await save(a, SATURN_MEMORY_ID, "a-private fact")) as { id: string }).id;
        const aNotes = (JSON.parse(await save(a, STORE_A, "a-private note")) as { id: string }).id;

        // the shared fixed id: B reaches only B's own (empty) store
        expect(await search(b, SATURN_MEMORY_ID, "private fact")).toBe("[]");
        await expect(forget(b, SATURN_MEMORY_ID, aSaturn)).rejects.toThrow("memory not found");
        await save(b, SATURN_MEMORY_ID, "b-own fact");
        expect((await hits(a, SATURN_MEMORY_ID, "fact")).map((h) => h.content)).toEqual(["a-private fact"]);

        // a store only A owns does not exist for B
        for (const op of MEMORY_TOOL_NAMES) {
            await expect(executeMemoryTool(b, STORE_A, op, '{"query":"x","content":"x"}')).rejects.toThrow(
                "memory store not found",
            );
        }

        // browse views, delete, count and wipe
        expect(await listMemoryItems(b, SATURN_MEMORY_ID, "")).toHaveLength(1);
        expect(await listMemoryItems(b, STORE_A, "")).toEqual([]);
        await expect(deleteMemoryItem(b, aNotes)).rejects.toThrow("Not found");
        expect(await countMemoryItems(b)).toEqual({ [SATURN_MEMORY_ID]: 1 });
        expect(await wipeMemoryStore(b, STORE_A)).toBe(0);
        expect(await wipeMemoryStore(b, SATURN_MEMORY_ID)).toBe(1);
        expect(await countMemoryItems(a)).toEqual({ [SATURN_MEMORY_ID]: 1, [STORE_A]: 1 });

        // the owner can
        await deleteMemoryItem(a, aNotes);
        await expect(deleteMemoryItem(a, aNotes)).rejects.toThrow("Not found");
        await expect(deleteMemoryItem(a, "7")).rejects.toThrow("Not found");
        expect(await wipeMemoryStore(a, SATURN_MEMORY_ID)).toBe(1);
        await expect(wipeMemoryStore(a, "nope")).rejects.toThrow("Invalid id");
    });

    it("specs carry the store id and the tool names", () => {
        const specs = memoryToolSpecs(STORE_A);
        expect(specs.every((s) => s.toolRef.entryId === STORE_A)).toBe(true);
        expect(specs.map((s) => s.toolRef.toolName)).toEqual([...MEMORY_TOOL_NAMES]);
    });
});
