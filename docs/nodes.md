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
`session`, `variable`, `saturn`, `model`, `integration`, `computer`), each with a fixed
Tailwind hue in `CATEGORY_STYLES`.

Five shapes are not rectangles:

| shape | who | geometry.ts |
|---|---|---|
| circle | `events` nodes whose only port is the flow `out` (`schedule`, `run`, legacy `start`), `model` | `isEventEntry`, `isModelEntry` |
| bare value box | `string`, `number`, variable chips | `isLiteralEntry` |
| rounded square | grant chips — mcp (60px, favicon), skill/memory/chat/computer (48px, emoji); no port marker, they only dock | `isChipEntry`, `chipSize` |
| rounded square | `if` | `isIfEntry` |
| square | `agent` (84px) — holds its docked model and chips | `isAgentEntry`, `AGENT_S` |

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
  so a chip cannot feed an ordinary value input. A computer chip is a `"tool"`
  chip: it docks into `tools` beside the MCP chips.

`chipKind(entry)` is the shared derivation, exported so the designer's
invalid-drop toast can name the mismatch without re-deriving the rules. In the
designer a chip reaches an `accepts` port only by being docked into the agent
(`docs/designer.md`, Docking) — the edge it makes is the same.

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
| `prompt`, `system`, `model` | value in | `prompt` usually from a string node; `model` from a docked model node |
| `tools` | value in, multi, accepts `tool` | mcp and computer chip outputs |
| `skills` | value in, multi, accepts `skill` | skill chip outputs |
| `memory` | value in, **single**, accepts `memory` | one store per agent; a second edge replaces the first |
| `session` | value in, **single**, accepts `session` | one chat per agent; makes the conversation persist across runs |
| `result` | value out | final text, or a `data:image/…` URL when `output=image` |

On the canvas it is a square: its model and chips are **docked** in it and
edited in its pod (`docs/designer.md`, Docking), but the graph is the same —
each is a node plus an edge into the port above. The square shows `in`, `out`,
`prompt` and `result`; `system` and `model` appear only while an old graph wires
them from something not docked. So a new graph can no longer wire `system` or
`model` from an upstream value — only `prompt`. Old graphs keep working and show
the port.

Grants resolve **statically from the source node's type** — chips are never
evaluated as values. `config.system` is the fallback when the `system` port is
unwired (authored in the agent pod), and `config.model` likewise for
`model`. Old JSON config grants (`config.tools`/`config.skills`) no longer apply.

Two config selects are gated on the resolved model: `output` (the model's output
modalities) and `reasoning` (`off`/`low`/`medium`/`high` for a capable model,
`off` only for a known non-reasoning one, locked for an unknown slug). They live
in the pod, and the canvas resolves both option sets for the open agent only.

`reasoning` threads through as a raw string; `openrouter.toReasoningParam`
allowlists it against `REASONING_MODES` and maps it to OpenRouter's `reasoning`
param (`off` → `{enabled:false}`, a level → `{effort}`, blank or invalid →
omitted). For an `anthropic:` model, `anthropic.reasoningParams` maps the same
allowlisted value onto what that model reports it supports (`output_config.effort`,
adaptive or budgeted thinking); `off` sends no `thinking` and the lowest effort,
never `{type:"disabled"}` (`docs/open-decisions.md` §4.13). It is dropped entirely for `output=image`, which is single-turn.

`output=image` sends `modalities: ["image","text"]`, drops tool grants with a
console warning (image models don't accept `tools`), and puts the first returned
`data:image/` URL fitting `MAX_IMAGE_DATA_URL` (4 MB) on `result` — riding its
own field past the `MAX_MODEL_CONTENT` slice, never folded into `content`. No
image returned → warn and fall back to text.

### The model node

One static node type (`model`, rose), rendering as a 54px circle with the
company's logo inside (`modelLogo.tsx` maps the slug's author segment to an apex
domain — an `anthropic:` slug, which has none, to anthropic.com — and then to a
Google s2 favicon, with a robot fallback). The toolbox's
per-model chips just prefill
`config.model` on spawn, so **graphs never reference per-model keys** that would
vanish with the list.

**The slug names its provider.** An `anthropic:<id>` slug runs on the Anthropic
API with the prefix stripped exactly once; a `custom:<entry uuid>:<model id>`
slug runs on the provider row the user added under that id
(`lib/registry.ts` `customSlug`, resolved in `runner.modelKey`); every other slug
goes to OpenRouter exactly as stored (`providers.resolveModel`). `list_models`
returns one group per connected provider (`{provider, label, models}`, the
provider's own `id`/`name`, OpenRouter first; a provider that isn't connected is
absent from the array), and Anthropic rows already carry the prefix. Custom
providers follow, one group each with `provider` = `custom:<entry uuid>` and ids
that are the full stored slugs. A custom group with no models (its list could not
be fetched) takes a typed model id instead: an input in the toolbox section, the
search box in the composer. A row's `outputModalities` and `supportsReasoning` are
what lock the agent node's two selects. A preset-spawned node carries
`config.preset = "1"` and shows a read-only name; a blank one keeps an editable
slug input.

`MODEL_PRESET` is deliberately not declared as a `ConfigField` — a field named
`preset` would surface in any catalog export and leak an internal UI flag.

### Execution

Entirely server-side. `lib/server/agent.ts` holds the graph semantics (the
loop, the caps, grant resolution) with the model turn and the tool call injected
as parameters, which is what lets the golden fixtures exercise it against frozen
transcripts with nothing on the network. `runner.ts` wires the real clients
(`executeAgentTurn`, `executeTool`): `models.chatComplete` (OpenRouter or
Anthropic, by the slug's provider), `mcp.callTool`, `memory.executeMemoryTool` —
each as the run's owner, with that user's registry, provider key and secrets.

Grants are **re-resolved against the registry on every request** — `enabled` and
`canCallTool` are re-checked, and a mismatch rejects. Skills are injected by id,
server-side: the client never sends instruction text.

Wire-format tool names never leave the two client modules (`openrouter.ts`,
`anthropic.ts`). A tool call comes back
decoded to `{entryId, toolName}` before any caller sees it, and that decode
(`byWireName`) is also the allowlist that stops a model naming a tool it was
never granted.

### Computers (the `use_computer` grant)

A computer chip (`computer:<uuid>`, lime, a `registry_entry` of kind
`computer`) docked into `tools` grants the agent exactly one tool,
`use_computer` (`lib/agent.ts` `USE_COMPUTER`), bound to that computer.
`execAgent` resolves it from the chip's type like an MCP grant
(`agent.computerIdFromNodeType`), only from a live entry, with no `exclude`,
and counts it against `MAX_GRANTED_TOOLS`. The validator skips the exclusion
check for it, since there is nothing to prune. A computer chip is a grant only:
evaluated as a value it is `""`, and as a flow step it warns "is not
executable" and is skipped. There is no plain computer node.

At run time `runner.agentTurn` turns the grant into one tool spec,
`use_computer(task, session?)`, whose description names the computer, what it
can do and its sessions. The run's `tool` effect routes the call to
`computerLoop.useComputer` with `runner.modelKey` for **the calling agent's own
model** (`ToolFn`'s fifth argument is that slug). That inner loop takes a
screenshot before every model turn and returns only the final text, which is
the tool result. Each `use_computer` call debits one call from the agent's
`MAX_AGENT_MCP_CALLS` budget; the inner loop has its own limits, set per
computer (`docs/computers.md`). Saturn Agent's chat has no `use_computer`.

The golden case `computer-agent-grant` pins the grant; two validator cases pin
the chip into `tools` and the chip into an ordinary value input.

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
| `MAX_OUTPUT_TOKENS` | 16 000 | `anthropic.ts` — thinking included, clamped to the model's own `max_tokens` |
| `MAX_IMAGE_DATA_URL` | 4 MiB | `runner.ts` |
| `MAX_MEMORY_ITEMS` / `MAX_MEMORY_CONTENT` | 2 000 / 2 000 | `memory.ts` — items per store, chars per item |

A memory store leaves at most 17 usable MCP grants (20 − 3 memory tools). That
arithmetic is asserted only in a comment; a 21-chip golden fixture would close it
(`docs/open-decisions.md` §3.5).
