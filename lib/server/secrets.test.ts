import { createCipheriv, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { db } from "@/lib/server/db";
import { env } from "@/lib/server/env";
import { deleteEntrySecrets, get, has, Secret, set } from "@/lib/server/secrets";
import { testUser } from "@/lib/server/testing";

describe("secrets", () => {
    /**
     * The single most likely place to silently destroy the user's key: a save
     * that leaves the (necessarily blank) secret field alone must KEEP, and only
     * the explicit clear checkbox may remove. Both directions are tested because
     * a `set` that always writes and a `set` that never writes both pass a
     * one-sided test.
     */
    it("blank keeps and only the checkbox clears", async () => {
        const u = await testUser();
        const key = Secret.OpenRouterKey;

        expect(await has(u, key)).toBe(false);
        await set(u, key, "sk-or-real", false);
        expect(await get(u, key)).toBe("sk-or-real");

        // a save with the field untouched — both spellings of "untouched"
        await set(u, key, "", false);
        expect(await get(u, key)).toBe("sk-or-real");
        await set(u, key, null, false);
        expect(await get(u, key)).toBe("sk-or-real");

        // a filled field overwrites
        await set(u, key, "sk-or-new", false);
        expect(await get(u, key)).toBe("sk-or-new");

        // clear wins over whatever is in the box, exactly as the SQL's
        // `if (clearToken) ... else if (authToken)` ordering did
        await set(u, key, "sk-or-ignored", true);
        expect(await has(u, key)).toBe(false);
        expect(await get(u, key)).toBeNull();
        await set(u, key, null, true); // clearing what is gone is not an error
    });

    /**
     * An empty stored value must not read as "present" — the Postgres original
     * wrote `''` on clear and every caller compared `<> ''`. The row is sealed by
     * hand, which also pins the stored layout (nonce || tag || ciphertext, AAD
     * `userId \0 account`): changing it orphans every secret ever written.
     */
    it("empty reads as unset, and the stored layout is pinned", async () => {
        const u = await testUser();
        const seal = (account: string, value: string) => {
            const iv = randomBytes(12);
            const c = createCipheriv("aes-256-gcm", env.secretKey, iv).setAAD(Buffer.from(`${u}\0${account}`));
            const ct = Buffer.concat([c.update(value, "utf8"), c.final()]);
            return Buffer.concat([iv, c.getAuthTag(), ct]);
        };
        const put = (s: Secret, value: string) =>
            db.query(`insert into secret (user_id, account, ciphertext) values ($1, $2, $3)`, [
                u,
                s.account(),
                seal(s.account(), value),
            ]);
        await put(Secret.McpToken("id"), "");
        expect(await has(u, Secret.McpToken("id"))).toBe(false);
        await put(Secret.Variable("id"), "hand-sealed");
        expect(await get(u, Secret.Variable("id"))).toBe("hand-sealed");
    });

    it("stores ciphertext, never the plaintext, with a fresh nonce per write", async () => {
        const u = await testUser();
        await set(u, Secret.GithubPat, "ghp_plaintext", false);
        const first = (await db.query(`select ciphertext from secret where user_id = $1`, [u])).rows[0].ciphertext;
        expect(first.toString("latin1")).not.toContain("ghp_plaintext");
        await set(u, Secret.GithubPat, "ghp_plaintext", false);
        const second = (await db.query(`select ciphertext from secret where user_id = $1`, [u])).rows[0].ciphertext;
        expect(second.equals(first)).toBe(false);
    });

    /** The account scheme is a permanent migration surface — pin it. */
    it("account scheme is stable and unambiguous", () => {
        const id = "3f1a2b4c-0000-4000-8000-000000000001";
        expect(Secret.OpenRouterKey.account()).toBe("openrouter-key");
        expect(Secret.AnthropicKey.account()).toBe("anthropic-key");
        expect(Secret.GithubPat.account()).toBe("github-pat");
        expect(Secret.McpToken(id).account()).toBe(`mcp-token:${id}`);
        expect(Secret.McpOauth(id).account()).toBe(`mcp-oauth:${id}`);
        expect(Secret.Variable(id).account()).toBe(`variable:${id}`);
        // the three per-entry secrets of the same entry never collide
        const accounts = [Secret.McpToken(id), Secret.McpOauth(id), Secret.Variable(id)].map((s) => s.account());
        expect(new Set(accounts).size).toBe(3);
    });

    /** Deleting an entry must take all of its secrets, not just the one the caller thought of. */
    it("deleteEntrySecrets sweeps every account", async () => {
        const u = await testUser();
        const id = "3f1a2b4c-0000-4000-8000-000000000002";
        await set(u, Secret.McpToken(id), "t", false);
        await set(u, Secret.McpOauth(id), "{}", false);
        await set(u, Secret.Variable(id), "v", false);
        // neighbours that must survive
        await set(u, Secret.Variable("other"), "keep", false);
        await set(u, Secret.OpenRouterKey, "sk", false);
        await set(u, Secret.AnthropicKey, "sk-ant", false);

        await deleteEntrySecrets(u, id);

        expect(await has(u, Secret.McpToken(id))).toBe(false);
        expect(await has(u, Secret.McpOauth(id))).toBe(false);
        expect(await has(u, Secret.Variable(id))).toBe(false);
        expect(await has(u, Secret.Variable("other"))).toBe(true);
        expect(await has(u, Secret.OpenRouterKey)).toBe(true);
        expect(await has(u, Secret.AnthropicKey)).toBe(true); // user-level, never swept
        // idempotent: sweeping an already-swept entry is not an error
        await deleteEntrySecrets(u, id);
    });

    it("user B can neither read, overwrite, clear nor replay user A's secrets", async () => {
        const a = await testUser();
        const b = await testUser();
        const id = crypto.randomUUID();
        await set(a, Secret.McpToken(id), "a-token", false);
        await set(a, Secret.OpenRouterKey, "a-key", false);

        expect(await has(b, Secret.McpToken(id))).toBe(false);
        expect(await get(b, Secret.OpenRouterKey)).toBeNull();
        await set(b, Secret.OpenRouterKey, "b-key", false);
        await set(b, Secret.McpToken(id), null, true);
        await deleteEntrySecrets(b, id);
        expect(await get(a, Secret.McpToken(id))).toBe("a-token");
        expect(await get(a, Secret.OpenRouterKey)).toBe("a-key");
        expect(await get(b, Secret.OpenRouterKey)).toBe("b-key");

        // a's ciphertext copied onto b's row (or onto another account of a's)
        // fails to open: user_id and account are authenticated data
        await db.query(
            `update secret set ciphertext = (select ciphertext from secret where user_id = $1 and account = 'openrouter-key')
              where user_id = $2 and account = 'openrouter-key'`,
            [a, b],
        );
        expect(await get(b, Secret.OpenRouterKey)).toBeNull();
        await db.query(
            `insert into secret (user_id, account, ciphertext)
             select user_id, 'github-pat', ciphertext from secret where user_id = $1 and account = 'openrouter-key'`,
            [a],
        );
        expect(await get(a, Secret.GithubPat)).toBeNull();
    });
});
