// Applies db/schema.sql (idempotent) to DATABASE_URL — taken from the
// environment, else from .env.local. `npm run db:migrate`; also vitest's
// globalSetup (the default export), which runs it against the test database.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import pg from "pg";

const root = new URL("..", import.meta.url);

export default async function migrate() {
    if (!process.env.DATABASE_URL) {
        try {
            process.loadEnvFile(new URL(".env.local", root));
        } catch {
            // no .env.local: DATABASE_URL must come from the environment
        }
    }
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is not set (and no .env.local provides it)");

    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
        // concurrent `create … if not exists` can still collide in the catalog,
        // and every vitest run applies this to the shared test database —
        // serialize (the lock is released when the session ends)
        await client.query("select pg_advisory_lock(727272)");
        await client.query(readFileSync(new URL("db/schema.sql", root), "utf8"));
        console.log(`schema applied to ${new URL(url).pathname.slice(1)}`);
    } finally {
        await client.end();
    }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await migrate();
