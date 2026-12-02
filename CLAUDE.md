# CLAUDE.md

File guides Claude Code (claude.ai/code) working with code in this repo.

@AGENTS.md

> **Keep this current:** a change altering anything documented here or in `docs/` (routes, commands, schema, conventions, invariants) → update the matching section or doc in the same change. Detail lives in `docs/`; this file stays an index plus the things that must hold everywhere.

Saturn is a **multi-user web app**: one long-lived Next.js 16 server (App
Router, `next start`) with better-auth for sign-in and Postgres for data. The
pages are client components that talk to the server through one RPC route and
one event stream; the server side is `lib/server/*.ts`. Each account sees only
its own workflows, registry, chats and secrets. Every account is untrusted and
there is no mode that changes it: the Saturn server gives no account a shell
tool, file access, a local model provider or private-network egress
(`docs/open-decisions.md` §4.12). What an account may do is drive a **computer**
it paired: a Linux machine on its own tailnet, reached only through its own
tailnet (`docs/computers.md`).

It was a single-user Tauri desktop app (Rust backend) until the 2026-11-30 port;
`docs/open-decisions.md` keeps that history, marked where the port superseded it.

## Docs

Subsystem detail lives in `docs/` — read the one your task touches, not all of them.

| file | covers |
|---|---|
| `docs/ui.md` | routes, sign-in, the dashboard shell, the Saturn Agent chat, the client seam (`lib/ipc.tsx`) |
| `docs/designer.md` | designer canvas: gestures, toolbox, popovers, docking and the agent pod, validation surfacing, the docked agent panel, `geometry.ts` |
| `docs/nodes.md` | node catalog (`catalog.json` / `lib/workflow.ts`) + the `agent` node, grants, memory tools |
| `docs/workflows.md` | Postgres schema, the run pipeline, the cron scheduler, the interpreter and its golden fixtures |
| `docs/registry.md` | `registry_entry` — MCP servers, skills, memory stores, variables, computers, custom model providers, and Saturn's own builtin tools; the `secret` table |
| `docs/integrations.md` | outbound senders (Discord/Telegram/HTTP) + inbound events (Discord Gateway, Telegram poller, GitHub poller, webhook route) |
| `docs/computers.md` | paired computers: the per-user tailnet, setup over ssh, the `saturnd` daemon and its HTTP contract, the `use_computer` loop, sessions, reset/delete, manual uninstall |
| `docs/open-decisions.md` | decisions taken, deliberate divergences, and deferred work. **Read before "fixing" anything that looks wrong.** |

## Commands

- `npm run db:migrate` — applies `db/schema.sql` (idempotent) to `DATABASE_URL`, else the one in `.env.local`. Run it after pulling a schema change
- `npm run dev` — `next dev` on :3000, with all four background loops live (`instrumentation.ts`). One `next dev` per checkout: a second is refused. Hot reload works from `localhost` and from `BETTER_AUTH_URL`'s hostname only (`allowedDevOrigins` in `next.config.ts`, read through `env.baseUrl`)
- `npm run build` / `npm start` — `next build`, then `next start`: the production server. The build starts no loop and opens no database connection (`env.ts` getters, `instrumentation.ts`)
- `npm test` — `vitest run`: 37 files, 405 tests, including the 48 golden interpreter fixtures and the 32 validator cases in `fixtures/validation.json`. **The only test suite.** It migrates and uses `saturn_test`, never the dev database (`vitest.config.ts` pins the env)
- `npm run lint` — regenerates-and-compares `catalog.json`, then ESLint. **`catalog.json` is generated** from `lib/integrations.ts`; edit a descriptor there and run `node scripts/gen-catalog.mjs` or the check fails
- `npx tsc --noEmit -p .` — the type check. `call()` is untyped, so a renamed command still compiles: grep `lib/server/commands.ts`

## Environment

Every variable is listed, with its meaning, in `.env.example`; copy it to
`.env.local` for development.

| variable | required | read by |
|---|---|---|
| `DATABASE_URL` | yes | `lib/server/env.ts` (and `scripts/migrate.mjs`) |
| `SATURN_SECRET_KEY` | yes — 32 bytes, hex or base64 | `lib/server/env.ts` → `secrets.ts` |
| `BETTER_AUTH_SECRET` | yes | better-auth itself |
| `BETTER_AUTH_URL` | yes — the public origin | better-auth itself, and `env.baseUrl` |
| `GOOGLE_CLIENT_ID` / `_SECRET` | to sign in — Google is the only way in; without both, `/login` shows a notice instead of a button | `lib/auth.ts` |

**Only `lib/server/env.ts` and `lib/auth.ts` read `process.env`.** The framework's
own variables are the exception and stay where Next needs them (`NODE_ENV` in
`next.config.ts`, `NEXT_RUNTIME` in `instrumentation.ts`, `NEXT_PHASE` inside
`env.ts`). `env`'s required values are getters checked at first use, so `next
build` imports server modules without any of them.

Local Postgres 16: `postgres://saturn:saturn@127.0.0.1:5432/saturn` (dev) and
`…/saturn_test` (tests). If a connection is refused, `pg_ctlcluster 16 main start`.

## Stack

Next.js 16 App Router on Node (no `output: "export"`, no serverless), React 19,
Tailwind CSS 4 (no config file — theme and keyframes live in `app/globals.css`),
TypeScript. better-auth (Google sign-in only — email + password is off) over
the same `pg` Pool everything else uses. Postgres through `pg`, raw SQL, no ORM;
the schema is one idempotent file, `db/schema.sql`. vitest for tests. Fonts are
Geist + Geist Mono through `next/font`, self-hosted from the build, so they load
under `default-src 'self'`. The Saturn Agent transcript renders through
assistant-ui's unstyled primitives over `agentChatStore.ts` (`docs/ui.md`).

The Anthropic SDK (`@anthropic-ai/sdk`) is the one API client dependency, used
only in `lib/server/anthropic.ts`, and its fetch is ours (`redirect: "manual"`).
Otherwise no HTTP client, no cron package, no WebSocket package, no crypto
package: global `fetch` with `redirect: "manual"`, `lib/cron.ts`, Node's built-in
`WebSocket`, `node:crypto`. The security headers and CSP live in `next.config.ts`.

Computers need three system binaries on the server, `tailscale`, `tailscaled`
and `ssh`; without them the Computers page shows a "not available" notice and
nothing else changes. The daemon (`computer/saturnd.py`) is stdlib-only Python 3
and runs on the paired box, never on the server.

## Architecture map

**The graph is the product.** A workflow is a node graph (`graph` jsonb on the
`workflow` row) authored in the designer canvas and executed by one interpreter
(`lib/server/interpreter.ts`) that is pure graph-walking with every side effect
passed in as an `Effects` parameter. That seam is what makes it checkable:
`lib/server/interpreter.fixtures.test.ts` drives the same walk against
`fixtures/expected/` with deterministic stubs.

**The browser talks to the server in two shapes.** `call(cmd, args)` in
`lib/ipc.tsx` is `POST /api/rpc/<cmd>` (`app/api/rpc/[cmd]/route.ts`), which
authenticates, checks the origin, and dispatches into one map,
`lib/server/commands.ts`. `onEvent(name, fn)` listens on one shared
`EventSource` on `/api/events`, fed per user by `lib/server/bus.ts`. Command
names, argument names and returned JSON are the desktop's Tauri commands
unchanged, which is why the pages barely moved.

**Runs start in four ways.** A manual test run from the designer (`test_run`),
the per-minute cron scheduler (`runner.startScheduler`), an inbound event — one
of the three transports, or `POST /api/hooks/<workflowId>/<secret>` — or nothing
at all. Events funnel through `events.ingestEvent`, which validates the
delivery, claims the workflow, and runs it as the workflow's owner.

**The background belongs to the process.** `instrumentation.ts` starts
`lib/server/background.ts` once per server: the scheduler, the Discord Gateway,
the Telegram poller and the GitHub poller. Each serves **every** user from one
loop — the scheduler scans every user's workflows, a transport holds one
connection per distinct bot token across all users.

**What nodes exist** comes from `catalog.json` — imported by the client-safe
`lib/workflow.ts` and by the server alike — merged with the user's own registry
entries (`lib/registry.ts` `buildUserCatalog`, which includes one `computer:<uuid>`
chip per paired computer, granting an agent `use_computer`) and one chip per Saturn Agent
chat (`saturn.sessionCatalog`) into one `byKey` map (`workflow.byKey`) threaded
through designer and interpreter alike.

**Saturn Agent is the front door.** `/` is the public landing page for strangers; `proxy.ts` sends a session-cookie holder on to `/dashboard/agent`, and the same
chat docks beside the designer canvas. `lib/server/saturn.ts` owns all of it —
the persisted sessions, the builtin tool surface it drives Saturn's own data
with (17 tools), and the turn loop that streams over
`saturn-delta` / `saturn-done`. Every tool wraps a `store`/`registry`/`workflow`/
`runner` entry point that already exists. It is a general assistant, not only a graph author:
`call_mcp_tool` routes to `runner.executeMcpTool`. It has no shell and no file
access. **That surface is itself a registry entry** — one
row of `kind = "saturn"` per user, so every builtin gets the settings tri-state
(off / read / read+write) for free (`docs/registry.md`).

**The frontend is a client.** Every dashboard page is `"use client"`, fetches
through `call()`, and refetches on `data-changed`, which the server emits after
mutations nobody is awaiting (a background run, a Saturn turn). The only server
components are `app/(saturn)/login/page.tsx` (session check, whether Google is configured) and the `/`
landing page (`app/(saturn)/page.tsx`, static marketing, no `call()`); there are no server actions.

## Invariants

Things that break non-locally when violated. Reasoning lives in the linked doc
or in the named module's header comment.

**Process model** (`docs/open-decisions.md` §4.6)

- **One long-lived Node process, one instance.** In-process state is relied on, not incidental — the event bus, the OAuth pending map, turn claims, cancel signals, the background loops and the rest that §4.6 lists; a second instance would miss events and double-poll Telegram (409s) and Discord. Never serverless, never two replicas. State that both the loops and the route handlers touch lives on `globalThis`, so HMR and Next's separate bundling of `instrumentation.ts` and the route handlers share one copy. The computer state is there too: `__saturnTailnets` (each user's `tailscaled` child), `__saturnComputerSetups` (one setup per user) and `__saturnComputerBusy` (one `use_computer` task per session).
- **A delivery is fire-and-forget.** `events.ingestEvent` runs the whole workflow and resolves when it is done: `void ingestEvent(...).catch(...)`, never awaited on a socket, poll or HTTP request path. The webhook route answers 202 before the run starts.
- **Hold no pool client across a network call.** `db` is one `pg` Pool; take a client (`withTx`) only for a multi-statement write and release it before any fetch.

**Tenancy** (`docs/open-decisions.md` §4.3)

- **Every statement on an app table carries `user_id`** — in the `where` or in the insert. Ids arriving from a client are checked against it, so another user's id reads as "Not found", exactly like an unknown one. The only exceptions are commented on the query: `events.getEventSubscriptions` and `runner.scheduledWorkflows` (one loop serves every user; each row carries its owner, and the run executes as that owner) and `inbound.deliverWebhook` (unauthenticated by design; the secret is the credential).
- **`registry_entry`'s key is `(user_id, id)`.** The two seeded rows — `saturn.MEMORY_ID` (`…0001`, kind `memory`) and `saturn.TOOLS_ID` (`…0002`, kind `saturn`) — have the same ids for every user, inserted by `store.seedUser` (called once per user per process from `requireUser`). An entry id alone identifies nothing.
- **A variable sentinel resolves against its owner's variables only.** The cross-user feed resolves each subscription's `{{var:<uuid>}}` against that subscription's user; resolving it against anyone else's would hand out their secret.
- Every app table cascades from `"user"(id)`: deleting an account deletes everything it owned, secrets included.

**Authentication and the RPC boundary**

- **`requireUser()` (`lib/server/session.ts`) is the authority, on every server entry point** — the RPC route, the event stream, the OAuth callback. Everything below it takes `userId`. `proxy.ts` only checks that a session cookie is *present* on `/dashboard/*`, to keep strangers out of the page shells (and on `/`, where a cookie holder is sent into the app and a stranger sees the landing page); it is an optimistic gate, never a security check, and does not cover `/api/*` (which answers 401).
- **The RPC route rejects a cross-origin `Origin`** (403) — the session cookie rides along on a foreign page's POST, so this is the CSRF guard. It compares against `env.baseUrl`, so `BETTER_AUTH_URL` must be the exact public origin.
- **`args` is untrusted JSON.** Every handler in `commands.ts` reads its fields through the typed checks there (`str`, `optStr`, `bool`, `json`) and every id through the uuid check (`checkId`, or the module's own `UUID_RE` test) before it reaches SQL — Postgres throws on a malformed uuid, and a typo'd id must read as "Invalid id", not as a database error. A handler throws an `Error` whose message is meant for the user; a raw `pg` or `fetch` message must not stand in for a curated one.
- **A handler is a few lines.** Validation, caps and the `subscriptionsChanged()` wake live on the store/registry functions so no future command or Saturn tool can route around them.

**Secrets** (`docs/registry.md`, `lib/server/secrets.ts`)

- **They live in the `secret` table, sealed with AES-256-GCM under `SATURN_SECRET_KEY`**, with `user_id` and the account name bound in as additional data, so a ciphertext copied onto another row fails to open. The layout and the account names (`Secret`) are a stored-data format; losing or changing the key makes every secret unreadable.
- **Write-only, everywhere** (MCP `auth_token`, the OAuth set, secret variable values, the OpenRouter key, the Anthropic key, a custom provider's key, the GitHub PAT, the Tailscale auth key): blank input keeps the stored value, an explicit clear removes it, and no read path returns a secret — only a boolean. `secrets.set` enforces it; `registry.getUserRegistry` projects `has_token`/`connected` and never the value.
- **Nothing outlives its owner.** `registry.deleteEntry` calls `secrets.deleteEntrySecrets`; deleting the user cascades the rest. An orphaned secret is a real leak — the row that gave it meaning is gone.
- **The two computer secrets.** `tailnet-key` is user-level (`deleteEntrySecrets` must never sweep it) and reaches `tailscale up` on stdin, never argv. `computer-token:<id>` is minted by the server at setup and sealed only after the row is saved; it is never shown to anyone, `getUserRegistry` projects only `has_token`, and `deleteEntrySecrets` removes it with the row. The ssh password is never stored, and setup's console drops any line carrying it or the token.
- **Graphs and logs only ever carry the `{{var:<uuid>}}` sentinel.** Plaintext substitution happens at exactly two points of consumption: `integrations.execute` and `events.getEventSubscriptions`.
- **A bot token may only ever appear as `events.fp(token)`.** Every subscription the feed hands out fingerprints its token under `JSON.stringify` and `console.log`; `telegram.ts` never formats a fetch error or URL (the token rides in the path); `gateway.ts`'s `Conn` holds no token at all; senders render failures through `http.netError`, which echoes neither.
- **Nothing in `mcp.ts` or `inbound.ts` logs** a token, code, PKCE verifier, webhook secret or payload. The OAuth callback returns to settings with `?connected=<entryId>` or `?connect_error=<message>`, never a token or code in a URL.

**Every account is untrusted** (`docs/open-decisions.md` §4.12)

- **There is no self-hosted mode and no flag that grants an account more.** The shell tool (`run_command`, `bash.ts`), the per-chat working directory, the local Claude Code provider and the private-network egress bypass were removed together with `SATURN_SELF_HOSTED`; none of them may come back behind a setting an account can reach.
- **The ban covers the Saturn server** (amended 2026-12-02, §4.12 and §4.16). No account gets a shell, file access or private-network reach *on the server*. An account may drive a computer it paired on its own tailnet: a `use_computer` task clicks, types and, with the computer's shell toggle on, runs commands there as the box's unprivileged `saturn` user.
- **Saturn Agent has no shell and no file access.** `run_command` is in neither `allSpecs` nor `dispatch`; a stored or forged grant naming it is dropped by `saturn.mergeTools` and reaches `unknown tool`. `saturn.test.ts` "run_command does not exist on any path" pins it. The computer loop's `run_command` is an action sent to the paired computer's daemon, offered only inside `computerLoop.ts`; it is not a Saturn tool and runs nothing on the server. The chat has no `use_computer` either.
- **`http.egress.allowPrivateForTests` is a test seam, not a mode.** It exists so suites can point the guarded fetch paths at a loopback peer; nothing but a test file may set it, and no environment variable, setting or request does.

**Model calls**

- **Two built-in hosted providers, both `const` rows in `providers.ts`: OpenRouter and the Anthropic API.** The slug names its provider (`providers.resolveModel`): one starting `anthropic:` (`lib/agent.ts` `ANTHROPIC_MODEL_PREFIX`) is an Anthropic model id, and the prefix is stripped exactly once on the way to the wire; every other slug — OpenRouter's own `anthropic/…` included — goes to OpenRouter exactly as stored. No provider id is stored anywhere else, so graphs and fixtures are unchanged (`docs/open-decisions.md` §4.13). Both are fixed-URL hosted APIs on the user's own key; neither is a local model provider, and a local one may not come back (§4.12).
- **A custom provider is a registry row of kind `provider`, and its base URL is account input** (`docs/open-decisions.md` §4.17). Its slug is `custom:<entry uuid>:<model id>` (`lib/agent.ts` `CUSTOM_MODEL_PREFIX`, parsed by `lib/registry.ts` `customSlug`), and it speaks the OpenAI or the Anthropic wire format through the same two client modules. Four things must hold for every request to one: `providers.guardBase` runs right before the fetch (public addresses only, so still no local provider); no redirect is followed, so the key and the conversation reach one host; the key is `Secret.ProviderKey(id)` and goes to that row's base URL only, never to a built-in origin through a default or a fall-through; and the response is read under a byte cap. `runner.modelKey` throws on a `custom:` slug it cannot resolve instead of handing it to `resolveModel`.
- **`runner.modelKey(userId, slug)` is the only key path for a model call**: it resolves the slug and reads that provider's key from `secrets.ts`, or throws a user-facing error. The other reads are in `list_models` (`commands.ts`), which reads the Anthropic key and each custom provider's key to fetch that key's own model list. Callers get chat functions from `models.ts` only, which dispatches to `openrouter.ts` or `anthropic.ts`. Memory search needs no key at all (a Postgres full-text index).
- Both built-in provider origins are consts, never user input — which is why calls to them skip the egress guard. The Anthropic client is built per call with an explicit key, `authToken: null` and a const `baseURL`, so no `ANTHROPIC_*` variable picks the endpoint, key or logging. The SDK's constructor still reads `ANTHROPIC_CUSTOM_HEADERS` (only the operator sets it) and would apply it over the auth header, so `anthropic.ts`'s fetch wrapper re-sets `authorization` to the user's key on every request: that variable can add headers, never swap the credential.
- **Thinking blocks ride as opaque `native` content inside one turn and are never persisted.** `native` goes back to `anthropic.ts` verbatim within the tool loop; OpenRouter never sends it, and history rebuilt from the database is plain text.

**Outbound fetch** (`docs/integrations.md`, `lib/server/http.ts`)

- **Two layers, both on every hop.** `http.parseRequestUrl` is scheme-only (`http`/`https`). `http.assertPublicUrl` is the egress guard, always on: it resolves DNS and refuses loopback, private, link-local, CGNAT, unique-local and metadata addresses. Both run on the first hop and on every redirect, for the http-request node (`http.send`) and for every MCP and OAuth hop.
- **Every fetch in `mcp.ts` goes through the single `sendGuarded` site.** Adding a second fetch site is how the guard gets skipped.
- **Redirects are followed manually** (`redirect: "manual"`) and re-checked per hop; fetch's own follower would chase a 30x onto `169.254.169.254` or off http(s).
- **Every call to a computer's daemon goes through the single private `connect` in `computer.ts`** (`daemonJson`, `daemonScreen`). It reads the row with `user_id`, pins the target with `checkTarget` — a `*.ts.net` name in that user's own peer list with an IPv4 in `100.64.0.0/10` — dials through that user's own tailscaled proxy, verifies TLS against the name, uses a const path set and follows no redirect. The tailnet proxy would dial loopback or metadata addresses, so the peer-list pin is the guard; `http.assertPublicUrl` is untouched. A second way to reach a daemon is how the guard gets skipped. `computer.seam` is a test seam, like `allowPrivateForTests`.
- Per-provider senders keep untrusted config out of the fetch target — exact-host allowlists (`===`, never `includes`) and strict id/token charset checks, because a Discord channel id and a Telegram bot token are interpolated into the request path.

**Inbound HTTP** (`lib/server/inbound.ts`)

- **The webhook route is no oracle.** Every verification failure — malformed id, unknown workflow, unprovisioned or wrong secret, inactive workflow, no webhook node — is the same 404; the secret is compared in constant time (a missing secret still pays one compare). It is rate-limited per workflow only *after* the secret verifies, so wrong guesses cannot lock out the real caller.
- **MCP OAuth pending state is single-use and user-bound.** `finishMcpConnect` deletes the `state` entry before checking it, accepts it only from the user who began the flow and within `PENDING_TTL_MS`, and refuses a token for a server whose URL changed mid-flow. The PKCE verifier and client secret never leave the process.

**Computers** (`docs/computers.md`, `docs/open-decisions.md` §4.16)

- **`lib/server/tailnet.ts` is the only module on the server that spawns a child process** — `tailscaled`, `tailscale` and `ssh`, resolved on a const `PATH`. Every child gets `childEnv`: that `PATH`, a private `HOME` and `LANG`, never `process.env`, which holds `SATURN_SECRET_KEY` and `DATABASE_URL`. Secrets reach a child on stdin or through askpass's env, never argv.
- **`tailscale up` always carries `--shields-up`** (`tailnet.upArgs`). A userspace `tailscaled` forwards inbound tailnet connections to this host's loopback; without the flag any machine on a user's tailnet reaches Postgres, the app and other users' proxy ports.
- **One userspace `tailscaled` per user, joined with that user's own key.** A user's computers are reached only through that process (its HTTP proxy, or `tailscale nc` for setup's ssh), never through the server's network or another user's tailnet. Started lazily, `--state=mem:`, stopped after 10 idle minutes or when the key changes, at most 20 at once.
- **The model loop runs on the server.** `use_computer` runs on the calling agent's own model through `runner.modelKey`; a computer only ever receives its own daemon token and the actions, never a model key or any other secret, and the screenshot is never stored.

**Cache coherence**

- **Every workflow or variable mutation must call `events.subscriptionsChanged()`** — it drops the cached subscription feed and wakes all three transports. It lives on the `store`/`registry` functions, not the commands, so no future RPC command or tool can forget it. Without it a saved bot token is invisible for up to 60s and a deleted event node keeps delivering.
- **A command's mutation emits no `data-changed`** — its caller awaits it and refetches. Only mutations nobody is awaiting (runs, Saturn turns) emit it.

**Module graph**

- **Nothing under `app/` (outside `app/api/` and the login page) and no client-side `lib/*.ts(x)` may import `lib/server/`** — it would pull `pg` and the secret key toward the browser bundle. Nothing enforces this but review.
- **Server modules import from the client-safe `lib/agent.ts`, `lib/registry.ts`, `lib/workflow.ts`, `lib/integrations.ts`, `lib/cron.ts`, never re-declare** a constant, type or helper that exists there. That is what stopped the caps and the uuid check from drifting between two languages; a second copy brings the drift back.
- `lib/integrations.ts` may only `import type` from `lib/workflow.ts` — a value import back cycles at runtime.
- `catalog.json` is generated, not authored. `npm run lint` fails on drift.

**Graph validation**

- **`validate_graph` has exactly one implementation** — `workflow.validateGraphStrict` — and `workflow.validateGraph` builds its `byKey` from the database itself (`CATALOG` + `registry.getUserRegistry` + `saturn.sessionCatalog`) instead of taking it as an argument. That is what makes the designer's issues panel, the `save_graph` tool and the run pipeline *unable* to disagree about one graph. `fixtures/validation.json` is the frozen oracle (`docs/open-decisions.md` §3.9).

**Event payloads**

- **The server owns every event payload shape.** There is no second definition. A designer test run seeds event nodes from `events.samplePayload`, which calls each transport's *production* builder (and `inbound.webhookPayload`) over a canned input. Never write out a payload literal (`docs/open-decisions.md` §1.4).

**Interpreter**

- `fixtures/expected/` is the frozen specification. It cannot be regenerated — the TypeScript oracle that produced it is deleted. A diff means the interpreter is wrong, unless the semantics were deliberately changed, in which case the expected file is hand-edited in the same commit.
- The walk is async but deliberately **sequential**: fan-out branches run one after another in edge order, which is what the fixtures pin. See `interpreter.ts`'s header before adding concurrency.

**Designer rendering** (`docs/designer.md`, `docs/nodes.md`)

- `geometry.ts` is the single source of node metrics; `node.tsx` and `edges.tsx` must match it exactly — edge anchors are computed, never DOM-measured.
- A node box must never carry its frame as a real CSS `border` — ports anchor on the border box and every marker would shift inward. Paint frames with the `nodeFrame.tsx` inset overlay.
- Resolve node colors through `entryStyles(entry)`, never by indexing `CATEGORY_STYLES` with `entry.category`.
- `Node` and per-edge paths are memoized and read live state through refs — a new per-render prop on `Node` kills the memo.
- **Docking is derived in `designer/dock.ts`, never stored** — a chip or model "inside" an agent is an ordinary node plus an edge into the agent's port; the saved graph has no dock field (`docs/open-decisions.md` §4.15).
- **The designer is mounted by `(shell)/layout.tsx`, not by its route** — switching nav tabs hides it (`display:none`) so its undo history, viewport, selection, console and panel width survive; its `page.tsx` only writes `?id=` into `openStore.ts` (`docs/open-decisions.md` §2.11). Every `window` listener the subtree owns must be gated on the `active` prop (a hidden `canvas.tsx` still `preventDefault`s the space bar, app-wide) — except `pagehide`, which must fire hidden too. And every `delete_workflow` caller must `closeDesigner(id)`, or the hidden editor retries `save_workflow` against a deleted row forever; there are two such sites, `designer/topbar.tsx` and `workflowCard.tsx`.

**Routing**

- No dynamic route segments under `/dashboard`: ids ride the query string (`?id=`), so every page that reads one uses `useSearchParams` behind a `Suspense` boundary. The only dynamic segments are the API routes'.
- Internal hrefs are slash-less (`/dashboard/agent`); there is no `trailingSlash`, which would 308 every API route and better-auth callback.

## Conventions

- Components colocate with the route that uses them (e.g. `app/dashboard/topBar.tsx`); only cross-cutting code goes in `lib/`. Server-only code goes in `lib/server/`.
- Every command returns its JSON or throws an `Error` with a user-facing message; the RPC route sends it as `{ error }` with status 400, and `lib/ipc.tsx` `call()` rethrows it as an `Error`. Expected failures are never anything else.
- Timestamps are `bigint` epoch milliseconds (`db.ts` parses int8 to `number`); ids are uuids from `crypto.randomUUID()`; JSON columns are `jsonb`, passed as `JSON.stringify(x)` with a `::jsonb` cast and never `JSON.parse`d on the way out. A multi-statement write uses `withTx`.
- Tests that need Postgres make their own user with `testUser()` (`lib/server/testing.ts`) and touch only its rows — test files run in parallel against one database.
- A known limit gets a `// ponytail: <the limit>, <when to upgrade>` comment on the code it sits on.
- Animations respect `prefers-reduced-motion` throughout.
- Each `lib/server/<mod>.ts` carries its reasoning in its header comment. That is the durable location for subsystem detail — `docs/` indexes and connects, it does not duplicate.
