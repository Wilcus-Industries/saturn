# Node catalog + the Saturn (agent) node

> Part of the Saturn docs set indexed in `CLAUDE.md`. Canvas in `docs/designer.md`, execution in `docs/workflows.md`, senders/events in `docs/integrations.md`.

## The catalog is data

`catalog.json` is the single source of truth for what nodes exist. The
client-safe `lib/workflow.ts` imports it and the server imports `lib/workflow.ts`,
so the designer and the interpreter read one object.

Its `integration:*` / `event:*` tail is **generated** from the platform
descriptors in `lib/integrations.ts` by `scripts/gen-catalog.mjs`. Before the
desktop's Rust port those two `.map()`s were spread into `CATALOG` at runtime and
drift was impossible; freezing the expansion into JSON (so Rust could
`include_str!` it) made it possible and silent, which is what `npm run lint`'s
`--check` mode guards. The JSON stayed with the web port: it is also what the
golden fixtures' console labels are pinned against. Add an action, rename a config
field, add an event → regenerate.

`lib/workflow.ts` wraps the JSON with everything it cannot express: the types,
the colors and the connection rules (the deep validator is server-side,
`lib/server/workflow.ts`). Its `CATALOG` comment
block carries the per-entry facts JSON has no room for — read it before adding a
node type.

### Categories and shapes

Twelve categories (`events`, `logic`, `data`, `mcp`, `skill`, `memory`,
`session`, `variable`, `saturn`, `gateway`, `model`, `integration`), each with a
color in `CATEGORY_STYLES`. Eleven are a fixed Tailwind hue; `gateway` — the
`saturn-agent` node, alone in its category — paints from the theme's `foreground`
token instead, so it reads black on the light canvas and near-white on the dark
one. A literal black would vanish against `--background: #0a0a0a`.

Four shapes are not rectangles:

| shape | who | geometry.ts |
|---|---|---|
| circle | `events` nodes whose only port is the flow `out` (`schedule`, `run`, legacy `start`), `model` | `isEventEntry`, `isModelEntry` |
| bare value box | `string`, `number`, variable chips | `isLiteralEntry` |
| rounded square | grant chips — mcp (60px, favicon), skill/memory/chat (48px, emoji) | `isChipEntry`, `chipSize` |
| rounded square | `if` | `isIfEntry` |

Platform event nodes carry a `payload` output (and most have config inputs), so
they render as ordinary rectangles despite being in the `events` category — but
they still wear the amber entry-point badge (`entryBadge.tsx`).

**Every non-rectangular shape draws its frame from `entryStyles(entry).border`**,
never a per-branch inline hex or literal class. `entryStyles` handles three cases
indexing `CATEGORY_STYLES` directly would get wrong: a `missing` placeholder
(gray), a non-secret variable (sky, split from secret violet), and an integration
node borrowing its `section`'s color so a Discord webhook in "data" paints teal
like the print node.

### Legacy entries

`start` and `literal` are `legacy: true` — hidden from the toolbox, still
resolvable so graphs saved before the events framework and before the
string/number split keep running. The interpreter keeps their cases.

A node whose type has no catalog entry at all (a deleted registry chip, a graph
from a newer build) resolves to `missingEntry(type)`: a header-only "(deleted)"
placeholder with no ports. The interpreter warns and walks on rather than
failing.

## Connection rules

`canConnect` is the hard gate, `edgesToReplace` handles the soft one:

- kinds must match (`flow`↔`flow`, `value`↔`value`), no self-edges, no duplicates;
- **flow outputs may fan out** — the interpreter runs each downstream chain, one
  after another in edge order (`docs/workflows.md`);
- **value inputs take one edge**, unless the port is `multi` (`await.values`,
  agent `tools`/`skills`). The canvas replaces the old edge rather than rejecting
  the drop;
- **`accepts` ports take only grant chips of that kind** (`"tool"`, `"skill"`,
  `"memory"`, `"session"`), and a chip output connects nowhere else. Gated in both directions,
  so a chip cannot feed an ordinary value input.

`chipKind(entry)` is the shared derivation, exported so the designer's
invalid-drop toast can name the mismatch without re-deriving the rules.

## `validate_graph`

Deep validation for graphs authored without the designer's guardrails
(`workflow.validateGraphStrict` in `lib/server/workflow.ts`, reached as the
`validate_graph` command and by Saturn's `validate_graph` / `save_graph` tools).
It assumes the graph already passed the shape gate `checkGraph` in the same
module and adds the semantic layer. `fixtures/validation.json` pins all 30
branches (`workflow.test.ts`).

**Errors** are states the canvas cannot produce: bad port ids, kind mismatches,
duplicate edges, fan-in on a single-edge value input, a chip wired into a
mismatched `accepts` port, more than one event node.

**Warnings** are legal but probably unintended: an unknown node type, no event
node at all, a blank or invalid schedule cron, a chip output wired into an
ordinary value input, over-cap grants, a malformed or stale `config.exclude`,
blank `requiredConfig` on an integration or event node (unless a value edge feeds
that field's port), `http-request` headers that are not a JSON object of strings,
and two that are worth spelling out:

- **A `github-star` node with no PAT.** Star cannot be polled unauthenticated at
  all (`docs/open-decisions.md` §1.2), so this is the case the greyed-out toolbox
  chip cannot catch: a node placed *before* the PAT was removed. `STAR_EVENT_KEY`
  is spelled once, in `lib/workflow.ts`, and the validator imports it — the
  desktop needed a second spelling in Rust, and a second spelling drifts into a
  chip you can place but that never polls.
- **A dynamic source feeding an event node's config port.** Event config is
  resolved statically by `events.ts` before any run, so only variable / string /
  number sources apply; anything else silently resolves to blank. The validator
  imports `events.ts`'s own `STATIC_VALUE_TYPES`, so the warning and the resolver
  cannot disagree.

Findings are collected as structured `issues` carrying the node or edge they
concern; the flat `errors`/`warnings` arrays are derived from them in push order.
The designer surfaces `issues` live — topbar badge → issues panel → click to
select the node, plus a per-node dot.

## The Saturn node (`agent`)

Cyan, toolbox section "agents". An LLM loop, fully **port-driven**:

| port | kind | notes |
|---|---|---|
| `prompt`, `system`, `model` | value in | usually fed by string/model nodes; the slug also picks the provider (see below) |
| `tools` | value in, multi, accepts `tool` | mcp chip outputs |
| `skills` | value in, multi, accepts `skill` | skill chip outputs |
| `memory` | value in, **single**, accepts `memory` | one store per agent; a second edge replaces the first |
| `session` | value in, **single**, accepts `session` | one chat per agent; makes the conversation persist across runs |
| `result` | value out | final text, or a `data:image/…` URL when `output=image` |

Grants resolve **statically from the source node's type** — chips are never
evaluated as values. `config.system` is the fallback when the `system` port is
unwired (authored via the system-prompt popover), and `config.model` likewise for
`model`. Old JSON config grants (`config.tools`/`config.skills`) no longer apply.

Two config selects are gated on the resolved model: `output` (the model's output
modalities) and `reasoning` (`off`/`low`/`medium`/`high` for a capable model,
`off` only for a known non-reasoning one, locked for an unknown slug). The canvas
resolves the slug once and passes both option sets as comma-joined strings, the
same memo-safe pattern as `overriddenIds`.

`reasoning` threads through as a raw string; `openrouter.toReasoningParam`
allowlists it against `REASONING_MODES` and maps it to OpenRouter's `reasoning`
param (`off` → `{enabled:false}`, a level → `{effort}`, blank or invalid →
omitted). It is dropped entirely for `output=image`, which is single-turn, and
dropped again for any provider whose `extras` flag is false — `reasoning` and
`modalities` are OpenRouter's own body keys, so a Claude Code call sends neither
rather than an empty one. Claude Code's model rows report
`supportsReasoning: false`, so the select locks to `off` on its own before that
ever matters.

`output=image` sends `modalities: ["image","text"]`, drops tool grants with a
console warning (image models don't accept `tools`), and puts the first returned
`data:image/` URL fitting `MAX_IMAGE_DATA_URL` (4 MB) on `result` — riding its
own field past the `MAX_MODEL_CONTENT` slice, never folded into `content`. No
image returned → warn and fall back to text.

### The model node

One static node type (`model`, rose), rendering as a 54px circle with the
company's logo inside (`modelLogo.tsx` maps the slug's author segment to an apex
domain and then to a Google s2 favicon, with a robot fallback; a `claude-code/`
slug has no domain to look up, a loopback server being in nobody's favicon index,
so it short-circuits to `providerLogos.tsx`, which serves the provider marks from
`public/provider_logos/`). The toolbox's per-model chips just prefill
`config.model` on spawn, so **graphs never reference per-model keys** that would
vanish with the list.

**The slug is also the routing key.** `list_models` returns one group per
connected provider (`{provider, label, models}`, the provider's own `id`/`name`;
a provider that isn't connected is absent from the array, so no client re-derives
the prefix), and Claude Code's rows arrive already prefixed — `claude-code/opus`.
`providers.resolve` strips that prefix exactly once at send time, so
`claude-code/a/b` goes on the wire as `a/b`, and a bare slug is OpenRouter's.
`validModelId` already permitted `/`, so nothing about the node, the graph JSON or
the fixtures changed to allow it. Claude Code exists only on a self-hosted server:
hosted, it is absent from `list_models` and a graph naming a `claude-code/` slug
fails at run time with "Claude Code models are not available on this server".
Its rows carry `outputModalities: ["text"]` and `supportsReasoning: false`, which
is what locks the agent node's two selects; both are constants because
`/v1/models` reports neither. A preset-spawned node carries
`config.preset = "1"` and shows a read-only name; a blank one keeps an editable
slug input.

`MODEL_PRESET` is deliberately not declared as a `ConfigField` — a field named
`preset` would surface in any catalog export and leak an internal UI flag.

### Execution

Entirely server-side. `lib/server/agent.ts` holds the graph semantics (the
loop, the caps, grant resolution) with the model turn and the tool call injected
as parameters, which is what lets the golden fixtures exercise it against frozen
transcripts with nothing on the network. `runner.ts` wires the real clients
(`executeAgentTurn`, `executeTool`): `openrouter.chatComplete`, `mcp.callTool`,
`memory.executeMemoryTool` — each as the run's owner, with that user's registry,
key and secrets.

Grants are **re-resolved against the registry on every request** — `enabled` and
`canCallTool` are re-checked, and a mismatch rejects. Skills are injected by id,
server-side: the client never sends instruction text.

Wire-format tool names never leave `openrouter.ts`. A tool call comes back
decoded to `{entryId, toolName}` before any caller sees it, and that decode
(`byWireName`) is also the allowlist that stops a model naming a tool it was
never granted.

### Memory

A memory store is a `registry_entry` of kind `memory`; attaching one prepends
three tools — `memory_search` / `memory_save` / `memory_forget` — to the agent's
tool array (head position, so the wire-name builder reserves clean names) and
injects a `## Memory: <name>` system block. Calls route by
`entryId == memoryId` to `memory.ts`, which searches the `memory_item` table's
generated `tsvector` column with Postgres full-text search, ranked by `ts_rank`.
No embedding call, no key and no network: memory works identically whatever
provider the agent's model runs on, including none (`docs/open-decisions.md`
§1.6, §4.2). The trade is that matching is lexical — the tool description tells
the model to name the terms it expects rather than ask a question, and
`memory.ftsQuery` lifts out the alphanumeric runs and ORs them, so no model text
is ever parsed as query syntax.

Two invariants live in that query. **Every statement filters `user_id` and
`entry_id`** — every user owns a store with the same fixed id, so the entry id
alone identifies nothing, and dropping either filter searches someone else's
store straight into this model's context. And results carry no `score`: rank
order is the signal, not an invented similarity number.

Every failure is a thrown `Error` whose message the caller renders — those
strings are fed back to the model and printed to the run console.

`MAX_MEMORY_ITEMS` (2 000 per store) is back with the web port: the desktop
dropped it because a store was the user's own file, but on a shared database an
uncapped store is a storage-abuse vector. The platform-credits/BYOK fork and the
embedding call it forked on stay gone.

One store is always present: Saturn Agent's own, seeded per user by
`store.seedUser` and undeletable (`docs/registry.md`). It is an ordinary `memory:<uuid>` chip in
the toolbox like any other, so an `agent` node can be granted exactly what Saturn
remembers.

### Chats (the `session` port)

A chat chip is a `saturn_session` row — the same conversations Saturn Agent
talks in — and the **only catalog entry whose subject is
not a `registry_entry`**. `saturn.sessionCatalog` builds them from the user's
`saturn_session` rows with `lib/registry.ts`'s `sessionEntry`, and has to be
merged wherever a `byKey` is assembled: `workflow.byKey` (the validator and
Saturn's tools), `runner.executeRun`, and the designer's fan-out
(`saturn_list_sessions`).

Wiring one into an agent's `session` port is what makes the agent's conversation
outlive the run:

- the chat's window (`MAX_AGENT_MESSAGES` turns, oldest first) seeds
  `req.messages` before `run_loop` pushes this run's prompt onto it;
- the prompt and the final text are appended back to the same chat, so the next
  run — and the user, in the app — sees them.

Both directions are **injected effects** (`Effects.history` / `Effects.record`),
not store calls in the interpreter: the golden fixtures stub them like every
other side effect. Deliberately NOT a field on `agent.Request` — six frozen
`agent-*` expected files digest that object's key list, and a new key would
invalidate all of them for nothing.

Failures degrade rather than abort: an unreadable chat warns and starts fresh, a
failed append warns and the run keeps its result. An `output=image` result is
recorded as its `describeImage` line — a data URL in a transcript is megabytes
the next run would re-send.

### The `saturn-agent` node

The `agent` node's shape in its own black `gateway` category, but it **is** Saturn
Agent: Saturn's own system prompt, its builtin tools (17 hosted, 18
self-hosted — less the two `nested` drops below) and its one memory store. No
`system` port and no grant ports beyond the chat it runs in — that is the point. A
custom prompt would make it an `agent` node with extra steps.

Like the `agent` node it is **port-driven**; there is no literal input for either
binding.

| port / field | notes |
|---|---|
| `in` / `out` | flow, left and right edge |
| `prompt` | value in, bottom |
| `session` | value in, bottom, **single**, accepts `session` — a chat chip |
| `model` | value in, bottom — usually a model node |
| `result` | value out — the assistant's final text |
| `config.reasoning` | `off`/`low`/`medium`/`high`, gated on the resolved model |

`config.session` and `config.model` are **legacy fallbacks with no input on the
node**, kept the way `if`'s `b_literal` is: a graph saved before the ports existed
carries those keys and must keep running. Blank (or absent) → `"workflow"` and
`lib/agent.ts`'s `DEFAULT_MODEL`. The `model` port resolves exactly as the `agent` node's
does, evaluated after `prompt` because both land in the value stream the golden
fixtures pin.

`reasoning` uses the same `dynamicOptions` gate as the agent's: `canvas.tsx`'s
`agentReasoningOptions` resolves the slug and offers the full effort set for a
reasoning-capable model, `off` alone for a known non-reasoning one, and locks on
an unknown one. One difference — `resolveAgentModelSlug` falls back to
`lib/agent.ts`'s `DEFAULT_MODEL` for this node type, because an unwired `model`
port here means the default rather than "no model", and without that the select
would lock on a node that will in fact run on a reasoning-capable model. The mode
threads through `SaturnTurn.reasoning` to `TurnRequest`; `openrouter.toReasoningParam`
is the allowlist, so a blank or unknown value simply omits the parameter.

Both defaults live in the interpreter's `execSaturn` rather than in the injected
effect, so the golden fixture pins them — `fixtures/cases/saturn-agent.json`'s
second node leaves both fields blank, which is a thing a port can silently get
wrong.

**Two ways to bind the chat, port first.** A chat chip dropped on the `session`
port resolves to an id through the same `single_grant` the `agent` node uses —
statically from the chip's node type, never evaluated as a value — and that id is
what the turn runs in. With the port unwired it falls back to `config.session` as
a NAME, which `saturn.sessionByName` get-or-creates against the per-user unique
index,
so a node placed without a chip still costs no UI at all. The ceiling that buys:
renaming that session in the chat's dropdown orphans a *name-bound* node onto a
fresh session of the old name. Cron runs then append to a chat the user reads —
chosen deliberately, and wiring the port is the way out of it.

`fixtures/cases/saturn-agent-session.json` pins the ports and the legacy fallback
in one graph: a chat chip and a model node feed a node whose `config.session` and
`config.model` say something else, and the expected file shows the ports winning.
`saturn-agent.json` — untouched since before the ports — is the other half: it
wires neither, so it still binds by those same config keys.

The node's turn runs with `nested: true`, which **drops two tools from the
surface** — from the offered specs *and* from the state `dispatch` re-checks
against, because a model can name a tool it was never offered. `run_workflow` is
the recursion guard: a workflow run cannot start another workflow run.
`rename_chat` is the binding guard: the node get-or-creates its session by NAME,
so a turn that renamed its own chat would leave the next run building a fresh
empty one under the old name. `run_command` (self-hosted only) is deliberately
NOT dropped — a shell command cannot recurse, and the user's grant applies
identically whether a person or a node asked. It is worth knowing what that
means with no sandbox (`docs/open-decisions.md` §1.7): a `saturn-agent` node
granted read+write runs shell commands as the server's OS user on a cron
schedule, with nobody watching. Everything else, memory included, is the chat's
surface exactly, including the user's own off / read / read+write grants
(`docs/registry.md`, kind `saturn`).

The turn also **streams into the chat window**, on the same
`saturn-delta`/`saturn-done` frames a typed turn uses (to the workflow's owner),
because it is writing into a session the user may have open. `runner.ts` opens
the stream with a `u` frame — the user echo the composer would have made — and
claims the chat first (`saturn.claimTurn`): one turn per chat, or two replies interleave into one
assistant row. A chat already streaming refuses the node, and the run fails with
that message rather than corrupting what is on screen.

Self-hosted, because the node binds a session, it inherits **that session's
working directory** — `run_command` in a headless run starts where the same
chat's composer says it does, and picks up the same `CLAUDE.md`. A node bound to
a session nobody has pointed anywhere runs in `$HOME`, which is the chat default,
not a node-specific one. Hosted, there is no directory and no shell.

It renders with **zero designer code**: `geometry.ts`'s `isAgentEntry` matches
`saturn` and `gateway` alike, so the horizontal layout, the left-edge flow in, the
stacked right-edge outputs, the three bottom ports and the `ConfigControl` select
all fall out of the catalog entry — the category buys the black frame through
`entryStyles` and nothing else. The split exists precisely so neither predicate
special-cases a key, which is what the "resolve colors through `entryStyles`"
invariant is there to prevent.

Execution is the `saturn` field of `Effects`, wired in `runner.ts` — the
whole turn behind one function, which is why `agent.Request` and the six frozen
`agent-*` expected files are untouched. Its `SaturnTurn` carries the resolved chat id
(`chat`; `null` → bind by name), and the fixture stub prints the name-bound case
exactly as it did before the port existed, which is what keeps
`expected/saturn-agent.json` frozen. The turn's deltas go nowhere: the run
console gets the final text, the session transcript gets all of it
(`docs/ui.md`).

### Caps

The grant caps live once, in the client-safe `lib/agent.ts`, imported by the
designer (warnings, tool picker) and by the server, which enforces them. The rest
are server-only constants in the module named.

| cap | value | where |
|---|---|---|
| `MAX_AGENT_TURNS` | 8 | `agent.ts` — the `agent` node only. **The Saturn Agent chat has no turn cap**: it loops until the model stops calling tools, the stream errors, or the user hits stop. A chat is watched and has a stop button; a cron-fired node run has neither |
| `MAX_TOOL_CALLS_PER_TURN` | 5 | `agent.ts` |
| `MAX_AGENT_MCP_CALLS` | 40 | `agent.ts` — memory calls debit the same budget |
| `MAX_AGENT_MESSAGES` | 60 | `agent.ts` — transcript length per model call |
| `COMPACT_AT` / `KEEP_RECENT` | 100 000 / 12 | `saturn.ts` — chat window chars before folding, and the tail never folded |
| `MAX_GRANTED_TOOLS` / `MAX_GRANTED_SKILLS` | 20 / 10 | `lib/agent.ts` |
| `MAX_MODEL_RESULT_CHARS` | 24 000 | `agent.ts` — tool result fed back to the model |
| `MAX_MODEL_CONTENT` | 20 000 | `runner.ts` — model output kept per turn |
| `MAX_SYSTEM_PROMPT` | 8 192 | `runner.ts` |
| `MAX_TOOL_INPUT` | 65 536 | `runner.ts` — the model writes this blob, so it is bounded before parsing |
| `MAX_COMPLETION_TOKENS` | 8 192 | `openrouter.ts` |
| `MAX_IMAGE_DATA_URL` | 4 MiB | `runner.ts` |
| `MAX_MEMORY_ITEMS` / `MAX_MEMORY_CONTENT` | 2 000 / 2 000 | `memory.ts` — items per store, chars per item |

A memory store leaves at most 17 usable MCP grants (20 − 3 memory tools). That
arithmetic is asserted only in a comment; a 21-chip golden fixture would close it
(`docs/open-decisions.md` §3.5).
