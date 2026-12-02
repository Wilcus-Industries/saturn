# Integration actions + event transports

> Part of the Saturn docs set indexed in `CLAUDE.md`. Node shapes and the catalog are in `docs/nodes.md`; the run pipeline is in `docs/workflows.md`.

## One descriptor per platform

`lib/integrations.ts` is the client-safe half. Each `PlatformExtension` in
`EXTENSIONS` bundles one app's `app` name and `logoDomain` plus its outbound
`actions` and inbound `events`; the flat views at the bottom
(`INTEGRATIONS`, `INTEGRATIONS_BY_ID`, `EXTENSION_EVENTS`,
`EXTENSION_EVENTS_BY_KEY`) are what every consumer reads — the server included:
`events.ts` reads an event's `platform` and `requiredConfig` straight from
`EXTENSION_EVENTS_BY_KEY`.

Adding a platform, action or event is **one descriptor here**, plus:

- for an action — a sender in `lib/server/integrations.ts`;
- for an event — a handler and a production payload builder in the matching
  transport (`gateway.ts`, `telegram.ts`, `github.ts`), with its sample wired into
  `events.samplePayload`;
- `node scripts/gen-catalog.mjs` to regenerate `catalog.json`.

The designer, toolbox and interpreter need no changes. A provider whose color
category is not yet in `INTEGRATION_SECTIONS` needs that name added too; a new
`app` value just heads a new toolbox subsection.

`lib/integrations.ts` may only `import type` from `lib/workflow.ts` —
`workflow.ts` value-imports this file, so a value import back cycles at runtime.

**The payload shape is not described here.** It is defined once, on the server,
by the builder its transport dispatches through, and a designer test run seeds
event nodes from those same builders via `events.samplePayload`
(`docs/open-decisions.md` §1.4).

## Action nodes

Orange, toolbox group "Apps", keys `integration:<provider>`. Ordinary rectangles:
flow in, flow out, and **one value input per config field** (same id, with
`overriddenBy` auto-derived) that overrides the field's literal when connected —
so tokens, channel ids and messages are all wireable from upstream nodes. Paired
ports render inline on the config row's left edge rather than as a separate port
row (`pairedInputIds` / `unpairedInputs` in `geometry.ts`).

An action may declare one **value output** (`IntegrationAction.output`); the
interpreter stashes the sender's result under that port, which is what makes
read-style actions possible.

Each descriptor carries two fields that split **grouping** from **color**: `app`
names the app and heads its toolbox subsection; `section` names one of
`INTEGRATION_SECTIONS` (`events`/`logic`/`data`) and supplies only the color, so
a Discord webhook in "data" paints teal like the `print` node. Resolve it through
`entryStyles(entry)` or integrations revert to orange.

| node | does |
|---|---|
| `discord-webhook` | POSTs a pasted webhook URL. The URL is stored plaintext in the graph — the user's own graph, accepted |
| `discord-send-message` | bot API `POST /channels/{id}/messages` |
| `discord-read-messages` | `GET /channels/{id}/messages?limit=N` (1–100, default 20) → compact chronological JSON array on the `messages` output. No Telegram counterpart: the Bot API has no history endpoint |
| `discord-typing` | `POST /channels/{id}/typing`. "off" is a no-op — Discord auto-expires after ~10s and has no cancel call |
| `telegram-send-message` | `sendMessage`, or `sendPhoto` multipart when the message is an image data URL |
| `telegram-typing` | `sendChatAction`. Same auto-expiry (~5s), same no-op "off" |
| `http-request` | any REST call. `method`/`url`/`headers` (JSON object)/`body`; result on `response` is `{status, contentType, body, truncated?}`. **Non-2xx comes back as data, not an error**, so graphs branch on `status` |

Images: a `message` that is a `data:image/…;base64,…` URL (e.g. an agent node's
`output=image` result) is uploaded as an attachment rather than sent as text —
`files[0]` multipart on Discord (8 MiB cap), `sendPhoto` on Telegram (10 MiB).
The 4096-char message cap exempts image data URLs and allows up to
`MAX_INTEGRATION_IMAGE` (4 MiB), mirroring the runner's `MAX_IMAGE_DATA_URL`.

Budget: `MAX_INTEGRATION_CALLS = 20` per run.

### The SSRF guards

`lib/server/integrations.ts` is security-critical and translated as-is, not
improved. Config arrives from the graph and is untrusted, so **every value that
reaches a URL path is shape-checked first**. Two guards carry the weight:

- **Exact-host allowlists** (`===`, never `includes`) for the Discord webhook URL
  — the only sender whose URL is user-supplied. https + `discord.com` /
  `discordapp.com` + an `/api/webhooks/` path prefix.
- **Charset checks on ids and tokens**, because a Discord channel id and a
  Telegram bot token are interpolated straight into the request path. Anything
  admitting `/`, `?`, `#` or `%` would let config re-aim the request at another
  endpoint of the same host. Snowflakes are `^\d{17,20}$`; Telegram tokens
  `^\d{1,20}:[A-Za-z0-9_-]{25,64}$`; chat ids numeric or `@username`.

Every other host in that file is a fixed literal (`discord.com`,
`api.telegram.org`), so the egress guard has nothing to add there. A bot token
must never appear in an error: every fetch failure is rendered through
`http.netError`, which echoes neither the URL nor the headers.

### The URL policy — `http.ts`

The http-request node (`http.send`) and the MCP client share one policy, in two
layers:

- **`parseRequestUrl`** — scheme only: `http` or `https`, any host.
- **`assertPublicUrl`** — the egress guard, always on. It resolves the host and
  refuses the request if *any* address is loopback, private (RFC 1918),
  link-local (incl. `169.254.169.254`), CGNAT, unique-local, multicast,
  documentation, NAT64 or otherwise special-use; an IP literal is checked
  directly. There is no mode that turns it off (`docs/open-decisions.md` §4.7,
  §4.12): Ollama on 11434, a NAS or Home Assistant are out of reach by design.
  The only switch is `http.egress.allowPrivateForTests`, a seam the test suites
  flip to reach their loopback peers.

Both run on the first hop **and on every redirect**, through a manual loop
(`redirect: "manual"`, max 5; 301/302/303 downgrade to GET and drop the body).
Header names are charset-checked and CRLF-rejected, hop-by-hop headers and `host`
silently dropped (the client owns them), the response read capped at 1 MiB, the whole request bounded by
a 20s deadline. `http.send` is the template for any future sender fetching an
attacker-influenced URL.

The guard checks the addresses DNS returns *now*; `fetch` resolves again, so a
host that answers public to the check and private a moment later (DNS rebinding)
gets through. That residual is a `ponytail:` comment on `assertPublicUrl`.

## Event nodes

Keys `event:<id>`, catalog category `events` — so entry resolution, the one-event
rule and the spawn guard all come free. They render as ordinary rectangles in
amber (they carry **no** `section`, unlike action nodes), with no flow input
(they are entry points), a flow `out`, a `payload` value output carrying the
event as a JSON string, and the same per-config value inputs action nodes have.

| node | required | optional |
|---|---|---|
| `event:discord-mentioned` | `botToken` | `guildId`, `channelId` filters |
| `event:telegram-message` | `botToken` | `chatId` (numeric or `@username`) |
| `event:github-push` | `repo` (`owner/repo`) | `branch` |
| `event:github-issue` / `-pr` / `-release` / `-star` | `repo` | — |
| `event:webhook` | — | — (the URL lives on the workflow row; see below) |

**Event config is read statically by `events.ts`, never by the interpreter.** A
value edge into a config port replaces the literal, but only three source kinds
resolve: a variable node (substituted per the sentinel rules), or a
`string`/`number`/`literal` node (`config.value`). Anything dynamic resolves to
blank, and `validate_graph` warns on such an edge. An unresolved sentinel in
a *required* field drops the subscription; in an optional filter it stays literal
and matches nothing.

## The event spine — `events.ts`

Every transport reads the same feed and pushes every delivery through the same
funnel.

```ts
getEventSubscriptions(): Promise<EventSubscription[]>
ingestEvent(userId, workflowId, nodeId, payload): Promise<IngestResult>
```

Subscriptions are normalized to
`{userId, workflowId, nodeId, provider, event, botToken, config}` for every
`active` workflow's transport-backed event nodes with non-blank required config —
**across all users**. This is the one legitimate cross-user read of workflows:
one transport serves everyone, each subscription carries its owner, its
variables resolve against that owner only, and its deliveries run as that owner.
`provider` is the routing key each transport filters on; `botToken` is the
connection-grouping key. Webhook events are not in the feed at all, so their
workflows stay off the `MAX_SUBSCRIPTIONS = 500` budget (per user, so no
account can crowd out another's; there is no ceiling across users — a
`ponytail:` comment says so) and out of every poller.

The feed is cached in-process for 60s. `subscriptionsChanged()` drops the cache
and wakes every listener registered with `onSubscriptionsChanged`; the
store/registry functions call it on every workflow and variable mutation.

**`botToken` is plaintext.** This is one of only two places a `{{var:}}` sentinel
becomes a real secret (the other is `integrations.execute`), because a transport
cannot dial with a sentinel. That plaintext must never reach a log line, an error
string or the database: every subscription the feed hands out fingerprints the
token under `JSON.stringify` and `console.log` (`events.fp`), while
`sub.botToken` itself still reads the plaintext.

**`ingestEvent` runs the workflow inline** and resolves only when the run is
done: it re-validates the payload (≤ `MAX_EVENT_PAYLOAD`, a JSON object), loads
the workflow *as `userId`* (another user's workflow is "not found"), requires a
known event node, claims the workflow while atomically re-checking `active`, and
calls `runner.executeRun`. So it is **always fire-and-forget** —
`void ingestEvent(...).catch(...)` — never awaited on a socket, poll or request
path.

The reconcile loop every transport runs is written out in `events.ts`'s header;
copy it rather than reinventing it. Two things it gets right that are easy to get
wrong: the change listener is registered **once, before the first read** (a
listener only sees changes published after it was added), and a failed
subscription read **keeps** the current connection set — `[]` means "disconnect
everything", a transient database error must not.

**The claim guard is 0 seconds, not the cron path's 50.** Every mention runs. A
50s window would silently drop the second of two Discord messages a minute
apart, which is exactly what a chat bot must not do. The 0 short-circuits to "no
predicate" rather than `last_run_at <= now`, because the latter dropped
deliveries whenever an NTP step put the clock behind the stamp
(`docs/open-decisions.md` §2.3).

All three transports start once per process from `background.ts`, each guarded by
a `globalThis` flag so `next dev`'s HMR does not start a second. **Run one server
instance**: two would open two Gateway sockets per bot and two Telegram
consumers per token (`docs/open-decisions.md` §4.6).

## Discord — `gateway.ts`

One WebSocket (Node's built-in `WebSocket`) per distinct bot token **across all
users**, keyed by the token *value*, so a rotated token arrives as a new key and
gets a fresh socket, and two users' workflows sharing a bot share one socket.
This is the only place in the app that holds a socket open; everything else
polls.

On `MESSAGE_CREATE` it skips bot authors (loop guard), matches plain @-mentions
of the connected bot (role and @everyone mentions do not count), applies each
subscription's optional guild/channel filters, and hands one `ingestEvent` per
match to the spine, as that subscription's owner.

**Fatal closes must stay fatal.** 4004/4010/4011/4012/4013 mean reconnecting can
never help; retrying them forever is a hammering loop against Discord with a
credential it has already rejected. 4014 (Message Content intent not enabled) is
the one exception and only once — it retries with `GUILD_MESSAGES` alone, because
mention messages carry `content` even without the privileged intent.

The protocol state machine (`Conn`) holds **no token at all**: the three frames
that carry one are built by free functions taking it as an argument, so a
`console.log` of the connection state cannot leak it.

## Telegram — `telegram.ts`

One `getUpdates` long-poll loop per distinct bot token **across all users**,
holding the request open 25s server-side; each update fans out to every matching
subscription, each run as its own subscription's user.

Three load-bearing facts:

- **`getUpdates` is single-consumer.** Telegram answers a second concurrent
  consumer of the same token with 409, and the two then steal each other's
  updates. The poller map is keyed by token value and touched only by
  `reconcile`, which is synchronous and serialized, so a token can never have two
  loops — which means a 409 is *external* (a webhook is set, or another Saturn
  instance is running) and is retried slowly rather than "healed" by deleting the
  webhook.
- **The token rides in the URL path**, so a fetch error's cause could print it
  into a log line. Nothing in the module ever formats one or the URL.
- **The offset is the ack.** It advances past every update in a batch — including
  ones this poller skips or filters — and stays put on any failed response, which
  is what makes a dropped batch redeliver instead of vanish.

401/404 kill the token until its value changes (mirroring Discord's 4004); 429
honors `retry_after`; backlog older than 5 minutes is skipped, so downtime does
not replay. Bots never receive their own messages through `getUpdates`, so no
loop guard is needed.

## GitHub — `github.ts`, a poller

GitHub events arrive by polling one endpoint per watched resource. The pre-pivot
GitHub App and its HMAC-verified webhook were decommissioned with the desktop
pivot and **were not restored by the web port** (`docs/open-decisions.md` §4.9):
polling needs no app registration and no per-installation secrets.

| node | endpoint | cursor |
|---|---|---|
| `github-push` | `/git/refs/heads/{branch}` + the compare API | head SHA |
| `github-issue` | `/issues?sort=created&direction=desc&state=all` | issue number |
| `github-pr` | `/pulls?sort=created&direction=desc&state=all` | PR number |
| `github-release` | `/releases` | release id |
| `github-star` | `/stargazers` (star+json, last page) | `starred_at` |

The deleted poller used `/repos/{o}/{r}/events` and was blamed for lag; its own
comment named the real cause — that endpoint is documented as *not* real-time
(30s–6h, 60s cache). These five read primary data and carry no such caveat, so
latency becomes the poll interval (`POLL_S = 30`).

**One loop serves every user, but watches are per user.** Each user authenticates
with their own fine-grained read-only PAT (the `github-pat` secret), and each
watch polls with its owner's. Two users watching the same repo are two fetches
with two cursors — `github_cursor` is keyed `(user_id, id)` — because a cursor
advanced by one user's poll must never swallow the other's events, and one
user's PAT must never read for another. "The PAT changed" is not signalled: each
pass re-reads every watching user's PAT, and a 401 tombstone holds only while the
stored value is the one that failed. `set_github_pat` also pokes
`subscriptionsChanged()` so the next pass re-reads a new PAT within seconds —
but a watch already parked on a 404 (what GitHub answers for a private repo with
no token), on the poll itself or on a push watch's default-branch lookup, keeps its 15-minute retry
(`NOT_FOUND_RETRY_MS`), so adding a PAT for a private repo takes effect on that
timer, as it did on the desktop.

Three things are load-bearing:

1. **The baseline cursor.** The first poll of a resource records the current max
   and dispatches nothing. Without it, saving a workflow replays the repo's
   entire history the first time it polls.
2. **The error taxonomy.** 401 kills the poller until the PAT changes (a bad
   token never fixes itself); 404/451 retry at 15 min (a renamed repo, or a token
   without access, is fixable outside Saturn); 403/429 sleep to the rate-limit
   reset; everything else backs off exponentially.
3. **Conditional requests.** A 304 costs no rate-limit quota, which is the only
   reason a 30s interval is free. The ETag is stored per resource next to its
   cursor.

Cursors live in `github_cursor` rather than in memory — a memory-only cursor
re-baselines on every restart, which is the history-replay bug with extra steps.

**What a persisted cursor does not buy is catch-up.** A poll waking to a backlog
advances past all of it and dispatches only what is younger than
`SKIP_OLDER_THAN_S = 900`. If something happens while the server is down, it does
not fire on restart. The cursor still advances on a skip — skipping means
"acknowledge without dispatching", never "leave for next time"
(`docs/open-decisions.md` §1.1).

**The rate-limit budget is per PAT — and every PAT-less user shares one.** GitHub
counts anonymous requests per source IP, and on a server every user shares the
server's IP, so a 403 for one tokenless user parks every tokenless user (and
nobody with a PAT). A `ponytail:` comment names the fix if it bites: require a
PAT for GitHub watches.

**`github-star` requires a PAT.** Page 1 of `/stargazers` is fetched *without*
`if-none-match` on purpose (it holds the oldest stars and would 304 forever), so
it cannot 304, and at a 30s interval one watch is ~120 counted requests/hour
against a 60/hr unauthenticated budget — which would park every other tokenless
watch with it, and events arriving during a park are discarded. Three layers
enforce it: `github.pollable` (the one that matters — a star node already in a
saved graph would otherwise keep polling), the greyed-out toolbox chip, and a
`validate_graph` warning for a node placed before the PAT was removed (§1.2). The
other four resources poll public repos fine unauthenticated.

Push is the one event needing a second call: the refs endpoint carries only a
SHA, so `enrichPush` fetches the compare API for the pusher, commit count and
messages. That is why the push *sample* is the unenriched shape — all keys
present, those four empty.

Every GitHub host is a fixed literal and `repo`/`branch` are charset-checked
before they reach a URL path, so the poller needs no egress guard.

## The webhook — `inbound.ts`

`event:webhook` has a public URL again:
`<BETTER_AUTH_URL>/api/hooks/<workflowId>/<secret>`. The designer's webhook
popover shows it (`webhook_url` mints the secret on first call — 24 random bytes,
base64url, stored in `workflow.webhook_secret`) and can regenerate it
(`rotate_webhook_secret`; the old URL stops working at once).

`app/api/hooks/[workflowId]/[secret]/route.ts` is a thin shell over
`inbound.deliverWebhook` — unauthenticated by design, the secret path segment is
the credential. Every verification failure is the same 404, the secret compare is
constant-time, and a verified delivery answers 202 and runs fire-and-forget as the
workflow's owner: `inbound.ts`'s header and `deliverWebhook` carry the reasoning.
The per-workflow rate limit (60/min, in-process) counts only *after* the secret
verifies, so a stranger flooding wrong secrets cannot lock the real caller out.
The payload is `inbound.webhookPayload`'s `{ method, contentType, query, body,
receivedAt }`, which a designer test run's sample uses too.

## Adding a transport

Copy the reconcile loop from `events.ts`'s header and start it from
`background.ts`. Then, in order of how easy each is to get wrong: fingerprint the
token in every log line, never await `ingestEvent` on the socket or poll path,
keep the connection set on a failed subscription read, key connections by token
across users (and run each delivery as the subscription's own user), and decide
explicitly which failures are fatal-until-the-credential-changes versus
retryable.
