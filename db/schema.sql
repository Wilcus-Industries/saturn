-- The whole Postgres schema, in one idempotent file. Apply it with
--   npm run db:migrate        (scripts/migrate.mjs; DATABASE_URL, else .env.local)
-- or  psql "$DATABASE_URL" -f db/schema.sql
-- Every statement is `if not exists`, so re-running it is a no-op. There is no
-- migration machinery because no deployed database exists yet: until one does,
-- a schema change is an edit to this file. The first change after a real
-- deployment needs an `alter table … add column if not exists` here instead.
--
-- Conventions (docs: the port contract §3/§4): every app table carries
-- user_id → "user"(id) on delete cascade, so deleting an account deletes
-- everything it owned; ids are uuid, generated in code with crypto.randomUUID();
-- timestamps are bigint epoch milliseconds, written with Date.now(); JSON is
-- jsonb. Nothing is seeded here — store.ts `seedUser(userId)` inserts the two
-- fixed registry rows per user.

-- ---------------------------------------------------------------------------
-- better-auth. Generated from lib/auth.ts with `npx auth@1.7.29 generate`, then
-- made idempotent. Regenerate (and diff) whenever lib/auth.ts gains a plugin or
-- a user field; do not hand-edit the columns.
-- ---------------------------------------------------------------------------

create table if not exists "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" boolean not null, "image" text, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz default CURRENT_TIMESTAMP not null);

create table if not exists "session" ("id" text not null primary key, "expiresAt" timestamptz not null, "token" text not null unique, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz not null, "ipAddress" text, "userAgent" text, "userId" text not null references "user" ("id") on delete cascade);

create table if not exists "account" ("id" text not null primary key, "accountId" text not null, "providerId" text not null, "userId" text not null references "user" ("id") on delete cascade, "accessToken" text, "refreshToken" text, "idToken" text, "accessTokenExpiresAt" timestamptz, "refreshTokenExpiresAt" timestamptz, "scope" text, "password" text, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz not null);

create table if not exists "verification" ("id" text not null primary key, "identifier" text not null, "value" text not null, "expiresAt" timestamptz not null, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz default CURRENT_TIMESTAMP not null);

create index if not exists "session_userId_idx" on "session" ("userId");
create index if not exists "account_userId_idx" on "account" ("userId");
create index if not exists "verification_identifier_idx" on "verification" ("identifier");

-- ---------------------------------------------------------------------------
-- workflows and their runs (store.ts)
-- ---------------------------------------------------------------------------

create table if not exists workflow (
    id          uuid primary key,
    user_id     text not null references "user"(id) on delete cascade,
    name        text not null,
    emoji       text not null default '⚙️',
    description text not null default '',
    graph       jsonb not null default '{"nodes":[],"edges":[]}',
    -- gates scheduled and event runs; a manual test run ignores it
    active      boolean not null default true,
    -- the inbound event:webhook URL's secret (app/api/hooks/[workflowId]/[secret]);
    -- null until provisioned. Has no Rust original: the desktop had no ingress.
    webhook_secret text,
    -- the claim stamp (store.claimWorkflow), not "when the last run finished"
    last_run_at bigint,
    created_at  bigint not null,
    updated_at  bigint not null
);
-- the workflow list: `where user_id = $1 order by created_at desc`
create index if not exists workflow_user_created on workflow (user_id, created_at desc);

create table if not exists workflow_run (
    id          uuid primary key,
    user_id     text not null references "user"(id) on delete cascade,
    workflow_id uuid not null references workflow(id) on delete cascade,
    trigger     text not null,  -- 'cron' | 'manual' | 'event'
    status      text not null,  -- 'running' | 'success' | 'error'
    error       text not null default '',
    log         jsonb not null default '[]',  -- ConsoleLine[]
    started_at  bigint not null,
    finished_at bigint
);
-- run history, and the newest-run chip on each workflow card
create index if not exists workflow_run_recent on workflow_run (workflow_id, started_at desc);

-- ---------------------------------------------------------------------------
-- the registry (registry.ts): MCP servers, skills, memory stores, variables,
-- and Saturn's own builtin tools (kind 'saturn'). Keyed per user, because the
-- two seeded rows keep the same fixed ids for every user (saturn.MEMORY_ID,
-- saturn.TOOLS_ID).
-- ---------------------------------------------------------------------------

create table if not exists registry_entry (
    user_id     text not null references "user"(id) on delete cascade,
    id          uuid not null,
    kind        text not null,  -- 'mcp' | 'skill' | 'memory' | 'variable' | 'saturn' | 'computer' | 'provider'
    name        text not null,
    emoji       text not null default '',
    description text not null default '',
    -- kind-specific, never a secret (those are in `secret`)
    config      jsonb not null default '{}',
    created_at  bigint not null,
    updated_at  bigint not null,
    primary key (user_id, id)
);

-- Memory store items (memory.ts). The desktop's FTS5 virtual table becomes a
-- plain table with a generated tsvector: search is still lexical relevance over
-- the text, with no embedding call. 'simple' over the text with every
-- non-alphanumeric run blanked out is FTS5's default unicode61 tokenizer —
-- lowercased alphanumeric runs, no stemming, no stop words. Without the
-- regexp_replace the pg parser keeps "api.example.com", "me@x.io" and
-- "/etc/x.conf" as single lexemes, so "example" would not find them
-- (memory.ts splits the query the same way). The FTS rowid the Rust handed
-- out as an item id is now a real uuid `id`.
-- The FK replaces the desktop's manual `delete from memory_item where entry_id`
-- sweep: deleting the store deletes its items.
create table if not exists memory_item (
    id         uuid primary key,
    user_id    text not null references "user"(id) on delete cascade,
    entry_id   uuid not null,
    content    text not null,
    created_at bigint not null,
    tsv        tsvector generated always as
                   (to_tsvector('simple', regexp_replace(content, '[^[:alnum:]]+', ' ', 'g'))) stored,
    foreign key (user_id, entry_id) references registry_entry (user_id, id) on delete cascade
);
create index if not exists memory_item_tsv on memory_item using gin (tsv);
-- browse view (newest first) and the per-store counts
create index if not exists memory_item_entry on memory_item (user_id, entry_id, created_at desc);

-- ---------------------------------------------------------------------------
-- Saturn Agent chats (saturn.ts)
-- ---------------------------------------------------------------------------

create table if not exists saturn_session (
    id         uuid primary key,
    user_id    text not null references "user"(id) on delete cascade,
    name       text not null,
    created_at bigint not null,
    updated_at bigint not null,
    -- names are unique per user: the chat dropdown tells chats apart by name
    unique (user_id, name)
);
-- the per-chat working directory went with the shell tool; a database created
-- before that still carries the column
alter table saturn_session drop column if exists cwd;

-- One row per message, not a blob per session: the chat and an agent node's
-- session port both append. `id` stays an increasing integer, not a uuid: messages are
-- ordered by it, and a summary row's `parts.upto` is a watermark on it.
create table if not exists saturn_message (
    id         bigint generated always as identity primary key,
    user_id    text not null references "user"(id) on delete cascade,
    session_id uuid not null references saturn_session(id) on delete cascade,
    role       text not null,  -- 'user' | 'assistant' | 'summary'
    content    text not null default '',  -- plain text; the ONLY thing re-sent upstream
    parts      jsonb not null default '[]',  -- Part[] for display (a summary: {upto, …})
    created_at bigint not null
);
create index if not exists saturn_message_session on saturn_message (session_id, id);

-- ---------------------------------------------------------------------------
-- GitHub poller cursors (github.ts). Their own table rather than the graph or a
-- registry row: keyed by "repo\nresource\nbranch", written ~120 times an hour.
-- ---------------------------------------------------------------------------

create table if not exists github_cursor (
    user_id    text not null references "user"(id) on delete cascade,
    id         text not null,
    cursor     text not null,
    etag       text not null default '',
    updated_at bigint not null,
    primary key (user_id, id)
);

-- ---------------------------------------------------------------------------
-- Secrets (secrets.ts), replacing the macOS Keychain. `account` is the
-- Keychain account name the desktop derived from the Secret; `ciphertext` is
-- AES-256-GCM under SATURN_SECRET_KEY. Write-only: no read path returns it.
-- ---------------------------------------------------------------------------

create table if not exists secret (
    user_id    text not null references "user"(id) on delete cascade,
    account    text not null,
    ciphertext bytea not null,
    primary key (user_id, account)
);
