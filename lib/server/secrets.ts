// The secrets layer: port of the desktop app's secrets.rs. The desktop kept these
// in the macOS Keychain; the web app keeps them in the `secret` table, sealed
// with AES-256-GCM under `env.secretKey` (SATURN_SECRET_KEY). Everything the
// Postgres schema once kept in plaintext columns — the OpenRouter key, a
// registry entry's `auth_token`, the `oauth` set, a secret variable's value —
// lives here instead, which is why those columns do not exist in db/schema.sql.
//
// Two rules the rest of the app depends on:
//
// 1. **Write-only.** A blank input KEEPS the stored value, an explicit clear
//    removes it, and no read path hands a secret to the UI — only a boolean
//    (`has`). `set` is where that convention is enforced, because it is the one
//    place a mistake silently destroys the user's key.
// 2. **Nothing outlives its owner.** `registry.deleteEntry` calls
//    `deleteEntrySecrets`, so deleting an MCP server takes its token, its OAuth
//    set and (for a variable) its value with it. An orphaned token is a real
//    leak — the row that gave it meaning is gone, so nothing will ever clean it
//    up. Deleting the user cascades every row of theirs.
//
// Stored layout: `ciphertext` = nonce (12 bytes) || GCM tag (16) || ciphertext,
// a fresh random nonce per write. The row's user_id and account are bound in as
// additional authenticated data, so a ciphertext copied onto another user's row,
// or onto another account of the same user, fails to open instead of decrypting.
// The layout and the AAD are a stored-data format: changing either orphans every
// secret ever written.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { db } from "@/lib/server/db";
import { env } from "@/lib/server/env";

/**
 * The account-name scheme. This is a migration surface forever: an account
 * string that ships once is a key in the `secret` table, so these formats are
 * permanent.
 *
 * - `openrouter-key`   — the user's single BYOK OpenRouter key
 * - `anthropic-key`    — the user's single BYOK Anthropic API key. User-level,
 *   like the OpenRouter key: `deleteEntrySecrets` must never sweep it.
 * - `github-pat`       — the single fine-grained read-only PAT the GitHub
 *   poller authenticates with. Like the OpenRouter key it belongs to the user,
 *   not to a registry entry, so `deleteEntrySecrets` must never sweep it.
 * - `mcp-token:<uuid>` — a registry entry's manual bearer token (`auth_token`)
 * - `mcp-oauth:<uuid>` — that entry's whole `McpOauth` set, as JSON
 * - `variable:<uuid>`  — a *secret* variable's plaintext value
 * - `tailnet-key`      — the user's Tailscale auth key (tailnet.ts). User-level:
 *   `deleteEntrySecrets` must never sweep it.
 * - `computer-token:<uuid>` — a computer's daemon bearer token, minted by the
 *   server at setup (computer.ts) and never shown to anyone
 * - `provider-key:<uuid>` — the API key of a model provider the user added
 *   (registry kind `provider`). Sent only to that row's own base URL.
 *
 * The `<kind>:<uuid>` shape is what makes an entry id unambiguous: three
 * different secrets can belong to the same registry entry, and
 * `deleteEntrySecrets` sweeps all of them by id.
 *
 * A non-secret variable's value is deliberately NOT here — it is viewable
 * plaintext by the user's own choice (`secret=false`) and lives in the row's
 * `config` blob, so the registry read path never has to touch this table for
 * it. See `registry.getUserRegistry`.
 */
export class Secret {
    private constructor(private readonly name: string) {}

    static readonly OpenRouterKey = new Secret("openrouter-key");
    static readonly AnthropicKey = new Secret("anthropic-key");
    // must stay exactly this string — github.rs shipped reading it
    static readonly GithubPat = new Secret("github-pat");
    static McpToken = (id: string) => new Secret(`mcp-token:${id}`);
    static McpOauth = (id: string) => new Secret(`mcp-oauth:${id}`);
    static Variable = (id: string) => new Secret(`variable:${id}`);
    static readonly TailnetKey = new Secret("tailnet-key");
    static ComputerToken = (id: string) => new Secret(`computer-token:${id}`);
    static ProviderKey = (id: string) => new Secret(`provider-key:${id}`);

    account(): string {
        return this.name;
    }
}

const aad = (userId: string, account: string) => Buffer.from(`${userId}\0${account}`);

function seal(userId: string, account: string, value: string): Buffer {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", env.secretKey, iv).setAAD(aad(userId, account));
    const ct = Buffer.concat([c.update(value, "utf8"), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), ct]);
}

function open(userId: string, account: string, blob: Buffer): string {
    const d = createDecipheriv("aes-256-gcm", env.secretKey, blob.subarray(0, 12)).setAAD(aad(userId, account));
    d.setAuthTag(blob.subarray(12, 28));
    return Buffer.concat([d.update(blob.subarray(28)), d.final()]).toString("utf8");
}

/**
 * The stored secret, or `null` when unset. An empty string reads as unset: the
 * Postgres original stored `''` for "cleared" and every call site tested
 * `auth_token <> ''`, so an empty value must never look like a present one.
 *
 * A row that fails to open (a rotated SATURN_SECRET_KEY, a tampered or
 * replayed row) is "no secret" to every caller, as a broken Keychain was —
 * the alternative is threading "maybe there is a token, maybe not" through the
 * whole registry read path. It is logged by account (never by value) because
 * it is an operator problem the user cannot see.
 */
export async function get(userId: string, secret: Secret): Promise<string | null> {
    const account = secret.account();
    const { rows } = await db.query(`select ciphertext from secret where user_id = $1 and account = $2`, [
        userId,
        account,
    ]);
    if (!rows[0]) return null;
    try {
        return open(userId, account, rows[0].ciphertext) || null;
    } catch {
        console.error(`[secrets] cannot open ${account}: wrong SATURN_SECRET_KEY or a tampered row`);
        return null;
    }
}

/**
 * The whole read path the UI gets. `has_token` / `connected` in the registry
 * row are booleans for this reason — the client never sees a secret.
 */
export async function has(userId: string, secret: Secret): Promise<boolean> {
    return (await get(userId, secret)) !== null;
}

/**
 * The write-only convention, verbatim from the TypeScript's SQL: `clear` wins,
 * a non-blank `value` overwrites, and **blank keeps** — a form that renders a
 * stored secret as an empty box (which is the only way to render one) must not
 * erase it on every unrelated save.
 *
 * `null`, `undefined` and `""` are the same thing: the field was left alone.
 */
export async function set(userId: string, secret: Secret, value: string | null, clear: boolean): Promise<void> {
    const account = secret.account();
    if (clear) {
        // erasing what is already gone is success
        await db.query(`delete from secret where user_id = $1 and account = $2`, [userId, account]);
        return;
    }
    if (!value) return; // KEEP — never an overwrite-with-empty
    await db.query(
        `insert into secret (user_id, account, ciphertext) values ($1, $2, $3)
         on conflict (user_id, account) do update set ciphertext = excluded.ciphertext`,
        [userId, account, seal(userId, account, value)],
    );
}

/**
 * Every secret belonging to one registry entry. Called from
 * `registry.deleteEntry` and nowhere else, so the sweep cannot be forgotten at
 * a call site — if a new per-entry secret is ever added to `Secret`, add it
 * here in the same change. Idempotent.
 */
export async function deleteEntrySecrets(userId: string, entryId: string): Promise<void> {
    const accounts = [
        Secret.McpToken(entryId),
        Secret.McpOauth(entryId),
        Secret.Variable(entryId),
        Secret.ComputerToken(entryId),
        Secret.ProviderKey(entryId),
    ].map((s) => s.account());
    await db.query(`delete from secret where user_id = $1 and account = any($2)`, [userId, accounts]);
}
