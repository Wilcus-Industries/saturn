import { describe, expect, it } from "vitest";
import { db, withTx } from "@/lib/server/db";
import { testUser } from "@/lib/server/testing";

describe("db", () => {
    it("testUser inserts a user row other tables can reference", async () => {
        const userId = await testUser();
        const id = crypto.randomUUID();
        await db.query(
            `insert into workflow (id, user_id, name, created_at, updated_at) values ($1, $2, 'w', $3, $3)`,
            [id, userId, Date.now()],
        );
        const { rows } = await db.query(`select graph, active, created_at from workflow where id = $1 and user_id = $2`, [
            id,
            userId,
        ]);
        expect(rows[0].graph).toEqual({ nodes: [], edges: [] }); // jsonb comes back parsed
        expect(rows[0].active).toBe(true);
        expect(typeof rows[0].created_at).toBe("number"); // int8 parsed to number
    });

    it("withTx commits on return and rolls back on throw", async () => {
        const userId = await testUser();
        const insert = (tx: { query: typeof db.query }, name: string) =>
            tx.query(`insert into saturn_session (id, user_id, name, created_at, updated_at) values ($1, $2, $3, 0, 0)`, [
                crypto.randomUUID(),
                userId,
                name,
            ]);

        expect(await withTx(async (tx) => (await insert(tx, "kept"), 1))).toBe(1);
        await expect(
            withTx(async (tx) => {
                await insert(tx, "dropped");
                throw new Error("boom");
            }),
        ).rejects.toThrow("boom");

        const { rows } = await db.query(`select name from saturn_session where user_id = $1 order by name`, [userId]);
        expect(rows.map((r) => r.name)).toEqual(["kept"]);
    });

    it("deleting the user cascades to every app table", async () => {
        const userId = await testUser();
        const entry = crypto.randomUUID();
        await db.query(
            `insert into registry_entry (user_id, id, kind, name, created_at, updated_at) values ($1, $2, 'memory', 'm', 0, 0)`,
            [userId, entry],
        );
        await db.query(`insert into memory_item (id, user_id, entry_id, content, created_at) values ($1, $2, $3, 'the deploy key', 0)`, [
            crypto.randomUUID(),
            userId,
            entry,
        ]);
        const hit = await db.query(
            `select content from memory_item where user_id = $1 and entry_id = $2 and tsv @@ to_tsquery('simple', 'deploy')`,
            [userId, entry],
        );
        expect(hit.rows).toHaveLength(1);

        await db.query(`delete from "user" where id = $1`, [userId]);
        const left = await db.query(`select count(*) as n from memory_item where user_id = $1`, [userId]);
        expect(left.rows[0].n).toBe(0);
    });
});
