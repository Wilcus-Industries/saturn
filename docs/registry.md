# User registry: MCP servers, skills, memory stores, variables, Saturn's own tools, computers

> Part of the Saturn docs set indexed in `CLAUDE.md`. How each becomes a node is in `docs/nodes.md`; the canvas is `docs/designer.md`.

The registry is each user's own node types. One table, seven kinds, four UI
surfaces:

| kind | managed at | becomes |
|---|---|---|
| `mcp` | `/dashboard/settings` | one purple grant chip per server, `mcp:<uuid>:*` |
| `skill` | `/dashboard/settings` | a green grant chip, `skill:<uuid>` |
| `memory` | `/dashboard/memory` | a fuchsia grant chip, `memory:<uuid>` |
| `variable` | the **designer toolbox** | a value box, `variable:<uuid>` |
| `saturn` | `/dashboard/settings` | **nothing** — see below |
| `computer` | `/dashboard/computers` | a lime grant chip, `computer:<uuid>` — see below |
| `provider` | `/dashboard/settings` (Models) | **no chip** — a section of models in both pickers, slugs `custom:<uuid>:<model id>` |

A `provider` row is a model provider the user added (`registry.saveProvider`,
command `save_model_provider`; `docs/open-decisions.md` §4.17): `config.serverUrl`
is its base URL, `config.spec` is `openai` or `anthropic` and never changes,
`config.icon` is the site's favicon as a `data:` URL the server fetched at save
time (`""` shows a wrench). `getUserRegistry` projects `server_url`, `has_token`
and `provider: { spec, icon }`. At most 10 per user. `buildUserCatalog` returns
nothing for this kind.

`registry_entry` is `(user_id, id, kind, name, emoji, description, config,
created_at, updated_at)` with primary key **`(user_id, id)`**. Kind-specific
fields live in the one `config` jsonb blob, so a new kind needs no schema change;
secrets are never in it.

`lib/registry.ts` (client-safe) holds the types, `buildUserCatalog`,
`canCallTool`, `UUID_RE`, `SATURN_MEMORY_ID`, `MAX_MCP_TOOLS = 40` and the
sentinel helpers; `lib/server/registry.ts` imports them and holds the SQL and
every mutation. Server caps: `MAX_ENTRIES_PER_KIND = 50`, `MAX_NAME = 60`,
`MAX_DESCRIPTION = 2000`, `MAX_TOKEN = 4096` — plain `.length`, i.e. UTF-16
units, what the browser counts. Ids are lowercased at the boundary: Postgres
matches an uppercase uuid against the row, but the secret accounts
(`mcp-token:<id>` …) are text, and an uppercase id would write a secret no read
or delete ever finds again.

## Tenancy and the two seeded rows

Every statement in `registry.ts` filters `user_id`. Every user gets the same two
rows, inserted by `store.seedUser` (`on conflict do nothing`), which
`requireUser()` calls once per user per process:

| id | kind | is |
|---|---|---|
| `00000000-0000-4000-8000-000000000001` (`saturn.MEMORY_ID` = `SATURN_MEMORY_ID`) | `memory` | what Saturn Agent remembers |
| `00000000-0000-4000-8000-000000000002` (`saturn.TOOLS_ID`) | `saturn` | Saturn Agent's own tool surface |

**Same ids for every user, so an id alone identifies nothing** — which is why the
key is `(user_id, id)` and why a query that forgot `user_id` would not just leak,
it would hit every user's copy at once. Both bypass `MAX_ENTRIES_PER_KIND` (a
user with 50 stores of their own still gets Saturn's), and `registry.deleteEntry`
refuses both, ahead of even the uuid shape check. The guard sits on the
**function, not the command** — the same reasoning `subscriptionsChanged()` gets,
so no future RPC command or Saturn tool can route around it. `created_at = 0`
pins the tools row first in the settings list.

## `saturn`: Saturn Agent's own tools are a registry row

Being a registry kind is the entire design. The stored `config.tools` allowlist,
`parseTools`, `canCallTool` and the off / read / read+write tri-state in
`toolListEditor.tsx` all apply to Saturn's builtins with no second
implementation — the only thing written to the row is the user's overrides.
Names, descriptions and defaults come from `saturn.mergeTools`, which derives
them from `saturn.allSpecs` plus the `POLICY` table, so a builtin added later
appears in settings on its own and a stored name that no longer exists is
dropped. `getUserRegistry` runs that merge on the way out, which is why the
settings page needs no read command of its own. Writes go through
`registry.setSaturnTools` (saved by `saturn_save_tools`) off a fresh read.

The row lists 17 tools. There is no shell tool: `run_command` is not in
`allSpecs`, so a stored grant naming it is dropped on the way out like any other
unknown name.

`buildUserCatalog` returns nothing for this kind: the builtins are dispatched by
name inside `saturn.runTurn`, not through `runner.executeTool`, so a grant chip
would resolve to something no run pipeline can execute.

Every builtin ships on. `call_mcp_tool` is the one genuine tri-state: granted
`read`, it refuses a target tool the user themselves classified `read+write`.

`rename_chat` is the one builtin that acts on the chat itself: it renames the
session the turn is running in (never one the model names). It is for "rename
this chat to X" only. A chat that opens as `chat 3` is titled by
`saturn.titleSession`, a model call of its own on the first message
(`docs/ui.md`) and not a tool — so the system prompt states the chat's current
name and tells the model not to name a default one itself. That is a request,
not a guard: refusing by name would also refuse the rename the user asked for.
Switching the tool off in settings therefore stops only on-request renames; new
chats are still titled.

The row holds tools and nothing else.

## Secrets never enter the registry row

`auth_token`, the OAuth token set, and a secret variable's value live in the
`secret` table (`lib/server/secrets.ts`), keyed `(user_id, account)` with the
accounts `mcp-token:<uuid>`, `mcp-oauth:<uuid>`, `variable:<uuid>` and
`computer-token:<uuid>` (a computer daemon's bearer token, minted by the server
at setup and never shown to anyone) and `provider-key:<uuid>` (a custom model
provider's API key, sent only to that row's base URL). The user-level secrets are
`openrouter-key`, `anthropic-key`, `github-pat` and `tailnet-key` (the user's
Tailscale auth key, which `deleteEntrySecrets` must never sweep). Each value is sealed
with AES-256-GCM under `SATURN_SECRET_KEY` (a fresh nonce per write, the user id
and account bound in as additional data, so a ciphertext copied onto another row
fails to open). The account names and the layout are a stored-data format:
changing either, or the key, orphans every secret.

**The read path never returns a secret.** `getUserRegistry` computes `has_token`
and `connected` from the `secret` table but carries nothing out of it. The one
deliberate exception: a *non-secret* variable's value is viewable by the user's
own choice, so it lives in `config` and comes back as `value`.

Two rules the rest of the app depends on:

1. **Write-only.** A blank input KEEPS the stored value, an explicit clear
   removes it, and no read path hands a secret to the UI — only a boolean.
   `secrets.set` is where that is enforced, because it is the one place a mistake
   silently destroys the user's key. (`commands.ts` trims page-level keys first,
   so a pasted trailing newline neither stores nor fails at the provider as an
   opaque 401.)
2. **Nothing outlives its owner.** `registry.deleteEntry` calls
   `secrets.deleteEntrySecrets`, so deleting an MCP server takes its token, its
   OAuth set, (for a variable) its value and (for a computer) its daemon token
   with it. Deleting the user cascades
   everything. An orphaned secret is a real leak — the row that gave it meaning
   is gone, so nothing will ever clean it up.

## MCP servers

`config` (jsonb) carries `serverUrl` — which `list_registry` projects to the client as
`server_url` — and `tools`, the per-tool allowlist:
`[{name, access: "read"|"write", enabled, readOnly?, description?, params?}]`.

`access` is the user's grant, set per tool by a three-position switch (off /
read / read+write) in the edit modal. `readOnly`, `description` and `params` are
**discovery-derived**: the client never submits them, and a save re-attaches the
stored ones by tool name.

`readOnly` is tri-state — `true`/`false` when the server annotates the tool,
absent when it sends no annotations (most of them). `canCallTool` is the
call-time gate and blocks only a **provable** mismatch: the server explicitly
declares the tool write-capable while the user granted read-only. Unknown
capability trusts the user's grant; blocking there adds no safety, it just forces
a pointless flip to read+write.

### One chip per server

`buildUserCatalog` emits a single node keyed `mcp:<uuid>:*`, where `*` is the
`ALL_TOOLS` sentinel. Wired into an agent's `tools` port it grants **every
enabled + callable tool**, minus that node's own `config.exclude` — a JSON array
of names edited through the designer's tool-picker popover. It is an *exclude*
list, so tools discovered later are auto-included unless pruned.

The entry's `tools` field lists exactly the expansion set, so the picker never
shows a tool the runtime would skip. A real tool literally named `*` is skipped so
it cannot collide with the sentinel. The chip is emitted **even with zero enabled
tools** — disabling everything in settings must not flip saved server nodes to
"(deleted)".

Old per-tool node types (`mcp:<uuid>:<toolName>`) and the legacy generic
`mcp:<uuid>` render as inert "(deleted)" placeholders and grant nothing, because
the interpreter gates grants on the source resolving to a live mcp chip entry
rather than on parsing the type string.

### Discovery

`discover_mcp_tools` connects over Streamable-HTTP (`mcp.discoverTools`), calls
`tools/list`, and merges the result into the stored allowlist
(`registry.mergeTools`). Merge keeps the user's `enabled`/`access` choices, caps
`readOnlyHint` tools at `read`, starts new read-only tools on and new
write-capable tools off, and always overwrites `readOnly`/`description`/`params`
with freshly discovered values.

`params` come from each tool's `inputSchema` (`mcp.deriveParams`) — top-level
properties only, required first, capped at `MAX_TOOL_PARAMS = 12`, in the
server's declaration order, which `openrouter.toParameters` keeps on the way out
to the model (the Rust's alphabetized `BTreeMap` is gone — §2.1).

### The URL policy

**Scheme-only plus the egress guard, on every hop** (`docs/integrations.md` → The
URL policy): `http.parseRequestUrl`, then `http.assertPublicUrl`. That
covers the user's configured server URL **and everything a server hands back** —
`authorization_servers`, the authorization/token/registration endpoints, the PRM
resource URL — because all of it comes from an untrusted account. A locally-run
MCP CLI on `http://127.0.0.1:8765/mcp` is therefore not reachable: the guard has
no off switch.

Still exactly **one fetch site**, `mcp.sendGuarded`, which runs both checks on the
start hop and on every redirect — a 30x must not walk the request onto `file:`,
`data:` or `169.254.169.254`. Adding a second fetch site is how the guard gets
skipped; don't. Redirects stay manual for that reason, and cross-origin hops drop
`authorization`.

Save-time validation (`saveMcpServer`) is `parseRequestUrl` only — sync, no DNS,
so a server that is not listening yet still saves; the guard runs at connect
time. It does *not* reject credentials in the URL
(`https://good.example.com@10.0.0.1/`); a phishing-shaped URL survives save and
is shown back (`docs/open-decisions.md` §2.5).

Nothing in `mcp.ts` logs. An access token, a refresh token, an authorization code
and a PKCE verifier all pass through it, and nothing formats a `TokenSet` into a
string or an error message.

### OAuth

Connect is one button for both kinds of server. `discover_mcp_tools` tries
`tools/list` with whatever credential is stored; a 401 with no *manual* token
starts the interactive flow and the command returns `{ authorizeUrl }` instead of
a tool count:

1. `inbound.beginMcpConnect` runs `mcp.beginAuthorize` — protected-resource
   metadata → authorization-server metadata → dynamic client registration →
   PKCE — with `<BETTER_AUTH_URL>/api/mcp/oauth/callback` as the redirect URI,
   and parks the pending half (verifier, client credentials, state) in an
   in-process map keyed by `state`, bound to the user and the server URL.
2. The browser navigates to the authorization server and comes back to
   `app/api/mcp/oauth/callback/route.ts`, which resolves the signed-in user and
   calls `inbound.finishMcpConnect`.
3. That **deletes the pending entry before checking it** (single use, whoever
   presents it), accepts it only for the user who started it and within
   `PENDING_TTL_MS` (5 minutes), refuses if the entry's server URL changed in the
   meantime, exchanges the code, stores the set (`registry.storeMcpOauth`),
   discovers and merges the tools — then redirects to
   `/dashboard/settings?connected=<entryId>`, or `?connect_error=<message>` on any
   failure (an authorization server's `error` is capped at 80 chars).

The guard is `authToken === null`, not "no credential at all", and that
distinction is what makes the button work more than once. A 401 holding the
user's manual token is the server rejecting *that token*, so it surfaces as the
connect error it always was. A 401 holding an OAuth token means the grant is
gone, and re-authorizing is the only way back — there is no disconnect button,
by design. `registry.freshMcpToken` completes the loop: it refreshes an expired
token (one refresh in flight per entry, so a rotating server never sees the same
refresh token twice) and, when the server refuses the refresh, drops the whole
set rather than throwing, so the next call is a 401 with no credential — exactly
the path that re-opens authorization.

Settings reads both credentials. `has_token` renders "token set", `connected`
(the stored set parses *and* carries a non-empty access token) renders
"signed in", and either one turns the button from "connect →" into
"discover tools →".

A server with no `registration_endpoint` still cannot be connected this way:
there is no client id to use, and a manual auth token remains the way through.
A 401 at *tool-call* time fails the call rather than authorizing — a run is the
wrong place to send a browser anywhere.

`mcp.callTool` re-handshakes on every call (the desktop dropped the TypeScript's
session cache — §2.2). The pending map is in-process, so a server restart between
redirect and callback fails that one flow with "Authorization state did not
match"; Connect again.

## Skills

Name, emoji, description. The description **is** the skill: it is injected into
the agent's system prompt server-side, by id. Client-sent instruction text is
never trusted.

`import_skill { filename, text }` creates one from a file the browser read
(`registry.importSkill`, capped at 1 MiB): the name comes from a `name:` line in
the front matter, else the file name (`SKILL.md` takes its directory's name —
which a browser does not send, so it falls back to "SKILL"). The server never
reads a path the user names.

## Memory stores

Name, emoji, description — no tools, no URL. Items live in `memory_item`, scoped
by `(user_id, entry_id)` with a foreign key, so deleting the store deletes its
items. They are managed on their own tab: `/dashboard/memory` lists the stores
with item counts, `/dashboard/memory/store?id=` browses one (search, per-item
delete, wipe). Wipe empties without deleting the row, so every node wired to that
store keeps resolving. A store holds at most `MAX_MEMORY_ITEMS = 2000` items.

The agent-side mechanics are in `docs/nodes.md`.

Saturn's own store (above) cannot be deleted. Rename, wipe and per-item delete
all stay allowed: the store is permanent, its contents are the user's. It is also
an ordinary `memory:<uuid>` chip in the toolbox, so an `agent` node can be granted
what Saturn remembers. `/dashboard/memory` hides its delete button; the button is
UI, the guard is the rule.

## Variables

Name + a `secret` flag. **Two modes, fixed at creation** — the checkbox is
disabled on edit, so a write-only secret can never be flipped to viewable:

- `secret = true` — the value lives in the `secret` table, is never selected
  back, and the field is write-only (blank keeps, clear erases). Violet.
- `secret = false` — the value lives in `config` as plaintext and is prefilled,
  viewable and editable. Sky.

Both colors resolve through `entryStyles`, never a hardcoded hue.

**The graph carries no plaintext for either mode.** A variable node evaluates to
the opaque sentinel `{{var:<uuid>}}`. Configs, logs, prints, `run-value` samples
and agent prompts only ever carry that. Substitution happens at exactly two
points of consumption, both against **the owning user's** variables:

- **`integrations.execute`** — scans config values and the message, resolves the
  ids (`integrations.substituteVariables` over `registry.variableLookup`), and
  does it *before* the per-provider SSRF checks, so a substituted token is
  validated normally. A deleted or unknown uuid stays literal and the validator
  rejects it.
- **`events.getEventSubscriptions`** — resolves event-node config at
  subscription-build time, because a transport cannot dial with a sentinel. The
  feed is cross-user, so each subscription resolves against its own user only.
  This is the one place a plaintext bot token exists in memory, which is why every
  subscription fingerprints it under `JSON.stringify` and `console.log`.

Variables are managed in the designer toolbox's pinned bottom split (visible on
every group tab, filtered by toolbox search), and the same modal opens from
clicking a `variable:<uuid>` box on the canvas. `variableModal.tsx` is hosted by
`designer.tsx` rather than the toolbox so both entry points share one instance.

Every variable mutation calls `subscriptionsChanged()` after the secret write — a
variable-held bot token edit must reconnect the transports within ~2s, not in a
minute.

## Computers

A paired Linux machine on the user's own tailnet (`docs/computers.md`). The
setup job creates the row; there is no "new computer" form. Its `config` holds
the non-secret half, typed `ComputerConfig` in `lib/registry.ts`:

| field | is |
|---|---|
| `host` | the MagicDNS name, `<machine>.<tailnet>.ts.net` |
| `port` | the `tailscale serve` HTTPS port setup used |
| `sessions` | 1 to `MAX_COMPUTER_SESSIONS` (8) names matching `COMPUTER_SESSION_RE`, `main` by default |
| `screen`, `shell` | the two capabilities, both on by default |
| `sshUser` | the login setup used, remembered to prefill a re-run; never a credential |
| `limits` | `rounds`, `turns`, `taskMinutes`, `commandSeconds`, `outputKb` |

`registry.saveComputer` is the one write. Setup calls it with the address half;
the computer's page (`save_computer`) sends the rest. A field left out keeps its
stored value, and a save with no `id` for a host that already has a row updates
that row, so setting one machine up twice makes one computer.
`registry.clampLimits` holds each limit in `[1, MAX_COMPUTER_LIMITS]`, on every
save and every read, so the ceilings hold however the row was written.
`registry.parseSessions` is a trust boundary: every name it lets through
reaches the daemon.

`getUserRegistry` projects the config as `computer` and `has_token` from
`computer-token:<id>`; the token itself never leaves the server.
`registry.computerRow` is the daemon client's read: name and config, with
`user_id`, "Not found" for any other user's id. `registry.deleteEntry` calls the
daemon's `/disable` first, best effort and bounded to 5 seconds, then deletes
the row and its secrets either way.

`buildUserCatalog` emits one `computer:<uuid>` chip per row (`toComputerEntry`):
category `computer`, no inputs, one `computer` value output, the row's emoji or
🖥️. Its meaning is in `docs/nodes.md`.

## Cache coherence

The registry itself is not cached: every read is a query. What is cached is the
**subscription feed** (`events.ts`, 60s TTL), and every workflow or variable
mutation calls `events.subscriptionsChanged()` to drop it and wake the transports.
The call lives on the store/registry functions, not the commands, so no future
RPC command or Saturn tool can forget it. `registry.deleteEntry` calls it
unconditionally — a deleted variable unsubscribes every event node that used it
as a bot token, and the kind is gone with the row.
