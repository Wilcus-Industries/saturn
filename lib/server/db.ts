// The one Postgres pool. Raw SQL, no ORM; the schema is db/schema.sql.
//
// int8 (bigint ms timestamps, count(*)) is parsed to a JS number: every value
// this app stores fits in 2^53, and the wire shapes are JSON numbers, as the
// Rust's i64 serialized.
//
// Kept on globalThis so `next dev` HMR re-evaluating this module reuses the pool
// instead of leaking a new one per edit.
import pg from "pg";
import { env } from "@/lib/server/env";

pg.types.setTypeParser(pg.types.builtins.INT8, Number);

const g = globalThis as { saturnPool?: pg.Pool };

if (!g.saturnPool) {
    g.saturnPool = new pg.Pool({ connectionString: env.databaseUrl });
    // an idle client dropped by the server emits here; unhandled, it would kill
    // the process and every background loop with it
    g.saturnPool.on("error", (e) => console.error("postgres pool:", e.message));
}

export const db: pg.Pool = g.saturnPool;

/** Runs `fn` in one transaction on one client: commits on return, rolls back on throw. */
export async function withTx<T>(fn: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
    const tx = await db.connect();
    try {
        await tx.query("begin");
        const out = await fn(tx);
        await tx.query("commit");
        tx.release();
        return out;
    } catch (e) {
        // a failed rollback means the connection is in an unknown state: destroy it
        await tx.query("rollback").then(
            () => tx.release(),
            (err: Error) => tx.release(err),
        );
        throw e;
    }
}
