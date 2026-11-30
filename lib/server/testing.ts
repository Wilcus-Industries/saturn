// Test helpers. Tests share one database with other test files running at the
// same time, so each makes its own user and touches only that user's rows.
import { db } from "@/lib/server/db";

/** Inserts a fresh better-auth user and returns its id. */
export async function testUser(): Promise<string> {
    const id = crypto.randomUUID();
    await db.query(`insert into "user" (id, name, email, "emailVerified") values ($1, 'test', $2, false)`, [
        id,
        `${id}@test.invalid`,
    ]);
    return id;
}
