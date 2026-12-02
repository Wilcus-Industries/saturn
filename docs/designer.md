# Workflow designer (canvas)

> Part of the Saturn docs set indexed in `CLAUDE.md`. Node shapes and the catalog are in `docs/nodes.md`; execution is `docs/workflows.md`.

`/dashboard/workflows/designer?id=` — inside the `(shell)` group, under the
dashboard top bar. ~20 components colocate with it.

**It is not mounted by its route.** `page.tsx` only writes `?id=` into
`openStore.ts`; `(shell)/layout.tsx` renders `host.tsx`, which is what holds the
designer. A route is unmounted on every navigation and this subtree is where the
undo history, the canvas viewport, the selection, the console and the agent
panel's width live — so switching nav tabs sets `display:none` on it instead, and
everything is exactly where it was on the way back. `openStore.ts` has the full
argument, `docs/ui.md` the shell side.

Two things fall out of staying mounted:

- **`active`** — false while hidden, threaded host → `designer.tsx` → `canvas.tsx`
  and `console.tsx`. Hiding DOM does not unhook a `window` listener, and this
  component owns three: the keydown ladder below, the canvas's space-as-pan
  modifier (which `preventDefault`s the space bar — a hidden designer would eat
  it app-wide), and the console's stick-to-bottom, which measures `scrollHeight`
  and would read 0. Anything reaching past this subtree gets the gate; the
  pointer-driven measurements do not need it, since no pointer event reaches a
  hidden node.
- **`openNonce`** — bumped on every arrival at the route, including an arrival at
  the workflow already open. That case used to be impossible and is now ordinary
  (the chat's "open in designer →" for a workflow the hidden designer holds), and
  it remounts nothing, so it is the only signal the handoff effect gets.

`host.tsx` fans out four RPC calls (`get_workflow`, `list_registry`,
`saturn_list_sessions`, `has_github_pat`), plus `list_models` on its own fetch
that is refetched each time the hidden designer is shown again (a key connected
or cleared in Settings changes it), and passes the results to
`designer.tsx`, keyed on the workflow id so switching workflows remounts rather
than re-renders — the graph seeds a reducer at mount. It passes
`useAsync(..., { live: false })`: a background cron run firing `data-changed`
would hand the designer a fresh `userCatalog` array mid-edit and break every
memoized `Node` for nothing. Registry edits refetch explicitly.

## State

`graphReducer.ts` owns the graph with undo/redo. Selection lives **outside**
history so undo doesn't thrash it. Node and edge selection are mutually
exclusive: every node-selection change routes through `selectNodes` (which clears
the edge) and `selectEdge` does the reverse.

**Dirty tracking compares graph references, not serialized JSON.** The reducer
allocates a new `present` per mutation and undo/redo restore the exact snapshot
objects, so identity answers "dirty?" without stringifying the whole document
(agent system prompts included) at pointer-event rate. The deliberate price: an
edit landing back on a JSON-identical graph stays dirty and costs one redundant
autosave.

Autosave is debounced and flushed on unmount (`callVoid("save_workflow")` reading
`graphRef`, since an unmount cannot await). Closing or reloading the tab unmounts
nothing, so a `pagehide` listener does the same two things — save a dirty graph,
`stop_run` a live test run — through `callVoid`'s `keepalive`. It is the one
`window` listener **not** gated on `active`: a hidden designer still holds unsaved
edits. A graph over ~60 KB is too big for `keepalive` and is lost if the tab closes
inside the autosave window. A `beforeunload` prompt guards a dirty graph as well.
Cmd/Ctrl+S saves immediately.

**Arrow-key nudge coalescing:** a burst of presses moves the selection one grid
cell each via *transient* `moveNodes` (the same action a live drag uses
mid-gesture, no history push), and a ~500ms settle timer commits the whole burst
as **one** undo step through the drag path's `commitDrag`. It is flushed early by
any non-arrow action, a selection change, or unmount.

Other shortcuts: Cmd/Ctrl+A select-all (every drawn node), Cmd/Ctrl+D
duplicate, Delete/Backspace removes the selection (including a selected edge) —
duplicate and delete take what is docked only in a selected agent along — and
Escape runs a ladder — cancel an active node drag, then clear edge selection,
then close the agent pod, then clear node selection.
The Escape double-fire is avoided **by phase**: `node.tsx`'s drag-cancel listener
is registered `{capture: true}` and only calls `stopPropagation()` while a drag is
actually active, so cancelling a drag no longer also clears the selection, and an
idle Escape still reaches the ladder.

## Canvas gestures

`canvas.tsx`. Placement is **free-form** — no grid snap, no dotted background
(`GRID` 24 survives only as the nudge and duplicate step).

| gesture | does |
|---|---|
| bare left-drag on empty canvas | pan (any pointer type) |
| middle-drag, space+left-drag | pan (space shows a `grab` cursor) |
| shift+left-drag (mouse/pen) | additive marquee select |
| bare left-click, no drag | clear selection |
| wheel | zoom to cursor |
| ctrl+wheel (trackpad pinch) | zoom |

Two-finger touch pinch is deferred. The space pan-modifier handler skips form
controls and `preventDefault`s so it never scrolls the page. Zoom-to-fit runs on
load, and a bottom-right control cluster holds the ⛶ fit button and the 🤖 toggle
for the docked agent panel.

**Per-node derivation lives in one `nodeProps` memo** keyed on
`[graph, visible, byKey, dock]`. Nothing view-dependent belongs
in it, or every pan/zoom frame redoes all the port geometry.

`byKey` is memoized on the `\0`-joined set of node **types**, never on
`present.nodes`: a position-only change (every drag frame) must not mint a new
`byKey`, or every `Node` memo breaks at once.

## Edges

`edges.tsx`. `Edges` and each per-edge path are `React.memo`ized, and node gesture
handlers read live graph/selection through refs rather than props — keep new
per-render props off `Node` or the memo dies.

**Edge-drag feedback is honest.** During a port drag, a memo (deps = the *fixed*
drag origin + graph + byKey, never the moving pointer) runs the authoritative
`canConnect` for every opposite-direction port and threads each node a
comma-joined `connectable` string. Only genuinely connectable ports scale and
glow; the rest dim, so illegal targets no longer lie.

Port buttons carry an invisible `-inset-x-2 -inset-y-0.5` overlay for a ~26×14px
hit target. The vertical inset is small on purpose: an `if` node's l/in/r inputs
sit only 16px apart and a taller overlay would cross into the neighbour.

Invalid drops surface a terse toast through `notify` (kind mismatch, wrong
direction, self, `accepts` mismatch, chip into an ordinary port, duplicate,
generic fallback). A drop on empty canvas stays silent — that is a cancel
gesture. A successful drop that replaces a single-edge value input says so, and
is still one undo step.

**Edge selection:** clicking an edge (via an invisible 12px "fat twin" hit path)
selects it. A hovered or selected edge wears an emphasized stroke and a circular
× delete button at the bezier midpoint, computed DOM-free from the cubic control
points (`(P0+3·P1+3·P2+P3)/8`). Deletion is the × or Delete/Backspace — one undo
step. Instant-delete-on-click is gone.

## Toolbox

Four tabbed groups — `blocks` / `apps` / `agents` / `models` — over a pinned
bottom **variables** split. The `agents` group is the grant chips in category
order: the agent node (`saturn`, headingless), then
`tools` / `skills` / `memory` / `chats` / `computers` (`AGENTS_CATEGORIES`). Chats come from `saturn_list_sessions`, not the registry,
so their empty state points at Saturn Agent rather than settings (`EMPTY_HINT`). Computers are registry rows made by
setup, so theirs points at the Computers tab. Per-group entry lists are built in `useMemo`s, not
inline JSX.

Search matches a node's label, `key`, app/group name, description, config-field
labels and an MCP server's tool names **across every group**, not just the active
tab: each tab shows a match-count badge, and if the active tab has zero hits
while another has some, a "N matches in {Group} →" hint jumps there. The
`models` tab renders one headed section per connected provider (`list_models`
groups them; a provider that isn't connected is absent, and the tab names its fix
— its key, in settings), each list hundreds of
entries and filtered in one `[providers, q]` memo, counted with plain `.length`
reads — never run through the other groups' match loops. The blank model chip
(editable custom slug) sits above the provider sections.

The variables split stays visible on every tab and keeps its 45% max-height even
when the query filters everything out (empty state: `no variables match "{q}"`).

The `models` tab shows one hint per provider missing from `list_models`
(`PROVIDER_HINT`, keyed by provider id): an OpenRouter key or an Anthropic API
key, in settings.

**Disabled chips** use one affordance (`cursor-not-allowed opacity-40`) and one
prop: `Chip`'s `disabled?: string` — undefined means enabled, a string is the
tooltip explaining which rule applies. Two rules disable chips today: the
one-event rule, and `github-star` with no PAT stored.

Drag-spawn drops route through `designer.tsx`, which toasts on two failure paths:
dropping outside the canvas ("drop on the canvas to place the node") and dropping
a second event node ("one event node per workflow — remove the existing one
first").

## Popovers

`popoverShell.tsx` is shared by all of them: a fixed `z-50` panel over a `z-40`
backdrop (click closes; the backdrop freezes canvas pan/zoom) with
**measure-and-clamp-once** positioning — render `visibility:hidden`, measure in
`useLayoutEffect`, clamp fully into the viewport with 8px margins, then freeze.
The panel is a `role="dialog"` named by the required `label` prop, and the shell
closes on Escape itself, which is what covers the topbar's issues panel (the
designer's Escape ladder does not know it).
Each popover keeps its own before-snapshot and commits through `commitConfig` in
`designer.tsx`, so an editing session is one undo step.

| popover | opened by | writes |
|---|---|---|
| `cronPopover.tsx` | the schedule circle | `config.cron` (hosts `CronBuilder` in callback mode) |
| `pathPicker.tsx` | the `{}` button on `extract.path` | a dot-path, from a JSON tree of the sampled upstream value |
| `chipInfoPopover.tsx` | a loose grant chip, MCP included | nothing — read-only info + "Drop onto an agent to grant it." |
| `variableModal.tsx` | a variable box (or the toolbox row) | the registry, then `onRegistryChange` |
| `webhookPopover.tsx` | an `event:webhook` node | nothing in the graph — see below |

No chip is a dead click. `variableModal` is hosted by `designer.tsx` rather than
the toolbox so both entry points share one instance; the canvas click routes
through a memo-safe `onOpenVariable(nodeId)` that resolves the row against a live
`variablesRef` mirror.

**The webhook popover touches no graph state.** The secret lives on the
`workflow` row (`webhook_secret`), not in node config, so there is no undo step:
it shows the URL `webhook_url` returns (minting the secret on first open) with a
copy button, a two-click regenerate button (`rotate_webhook_secret` — the old
URL stops working at once, so the first click only arms it) and a warning that a leaked URL lets anyone trigger the workflow.
Copy needs a secure context, i.e. https or localhost. The handler is a stable
`onOpenWebhook` prop, the same memo-safe pattern as `onOpenCron`.

The path picker samples the port that actually feeds the clicked config field —
its `overriddenBy` port when declared, else the node's first value input
(`extract.path` has no `overriddenBy`, so it keeps sampling `value`).

## Docking

The `agent` node is an 84px square that holds its model and grant chips. It is
**a view, not a format**: a docked item is still a chip or model node plus a
value edge into the agent's `model` / `tools` / `skills` / `memory` / `session`
port, exactly what the validator and the interpreter read. `dock.ts` (pure,
tested by `dock.test.ts`) derives it, once per graph in `designer.tsx`:

- a **chip** is docked iff it has an edge into its dock port on an agent;
- a **model** is docked iff it has outgoing edges and every one lands on an
  agent's `model` port — one that also feeds a print node stays on the canvas,
  edges drawn, and that agent shows its `model` port;
- docked nodes are `hidden`: the canvas draws and hit-tests the graph minus
  them, and an edge out of a hidden node vanishes with it (`resolveEnd` finds
  no node). A chip wired to two agents is drawn in both.

The square shows the model's logo and up to five chip icons (`dockSummary`, one
comparable string per agent). Clicking it — a press with no drag and no shift —
selects it and opens **the pod** (`agentPod.tsx`); clicking it again closes it.
One pod at a time: `openAgentId` holds only while the selection is exactly that
agent, so any selection change closes it. The pod renders in screen space beside
the zoomed world layer, 320px wide, 12px under the square, clamped into the
canvas, and holds everything inline — model (an unpreset slug stays editable),
tools with each MCP chip's tool checklist (`config.exclude`; a computer chip
sits in the same list with no checklist, because it grants exactly
`use_computer`), skills, memory,
chat, the system prompt (locked while its port is wired) and the output and
reasoning selects, whose options come from the resolved model for the open agent
only. Its pointer-downs and keys stop at the pod (no pan, no window ladder
but Cmd/Ctrl+S; Escape closes it), and the canvas's wheel zoom skips `[data-pod]`.

Gestures, each one undo step through `replaceGraph` (after `flushNudge()`):

| gesture | does |
|---|---|
| toolbox chip/model onto a square or its pod | `dock`, a single slot (model, memory, chat) replaced with a toast, then the pod opens |
| loose chip/model dragged alone onto a square | the same, built from the pre-drag graph so undo puts it back |
| a pod row's × | `undock` — the node goes with its last edge |
| a pod row dragged out | onto another agent: moved there; onto bare canvas: loose there; onto its own square or pod, or off the canvas: cancelled |

A compatible drag glows the square under it (`dockHover`). A loose chip click
opens the info popover. A validation issue on a docked node rolls up onto every
agent it is in, and selecting it in the issues panel opens its agent.

## Validation surfacing

`useDeferredValue(present)` + an effect calling `call("validate_graph", { graph })`
(the server rebuilds `byKey` and reads the PAT itself, so neither is an argument).
The deferral **is** the debounce: `present` settles between edits and the
validator is linear over a graph capped at `MAX_NODES`, so re-running it per
settled edit is cheap. It is suppressed on an empty graph so a fresh workflow
doesn't nag about a missing event node before anything is placed.

The topbar shows a summary badge — red `✕ n` when any errors, else amber `⚠ n` —
opening an issues panel anchored at the badge. Clicking an issue that carries a
`nodeId` selects that node through `selectNodes` and closes the panel. If every
issue clears while the panel is open it closes **during render** rather than in an
effect: the badge that anchored it is gone, and a stale anchor must not linger.

`designer.tsx` also derives `issuesByNode: Map<nodeId, "error" | "warning">`
(error wins), threaded to the canvas as a comparable `issueLevel` string.
`issueDot.tsx` paints a small top-**right** dot on every shape branch — right, so
it never collides with the top-left entry badge, and a dot rather than an outline,
because an outline means selection.

The PAT matters for exactly one node — `github-star`, which cannot be polled
without one. Push/issue/pr/release fire either way, so nothing else warns.

## Test runs

The topbar's right cluster carries a static amber-dot event label (the one-event
rule; a `<select>` appears only for legacy multi-event graphs, and schedules are
labelled by `describeCron`), a runs-history link, and the run button.

Running does three things in order:

1. **subscribes before anything can emit** — `test_run` is the only producer, but
   the run starts on the server the moment the command returns, so it awaits
   `onEvent` (which resolves once the stream is open);
2. **saves the graph first.** `test_run` executes the *saved* graph — the server
   re-reads the row — so an unsaved edit would run the old one;
3. calls `test_run` with the selected event node as `entryNodeIds`.

Sample event payloads are **not** passed in. `runner.executeRun` seeds every
event node from `events.samplePayload`, i.e. from the transports' own production
builders — the webhook's included (`docs/open-decisions.md` §1.4).

Three events come back: `run-log` (console lines, streamed into the resizable
bottom `console.tsx` panel — an `image` line renders inline as an `<img>`),
`run-value` (per-port samples feeding the path picker), and `run-finished`.
The designer filters on `trigger === "manual"` so a concurrent cron run's lines
don't land in the console; `test_run`'s own early failures emit a synthetic
`run-finished` with that same trigger, or the topbar would stay stuck on "stop"
for the life of the mount. For the same reason a stream reconnect mid-run
(`lib/ipc.tsx` `RECONNECTED`: a proxy drop, a server restart that took the run
with it) ends the listening with a "run status unknown, see runs" line — the
`run-finished` may have been sent while the stream was down. Events are per user, so another account's runs never
arrive at all — but two of the *same* user's tabs test-running at once can still
cross: starting a run aborts that user's previous one (`commands.ts` keeps one
controller per user), and its late `run-finished` can end the other tab's
listening early. Filtering on run id would fix it; `test_run` does not return one.

`run-value` text is capped by the server at exactly `MAX_SAMPLE_CHARS` UTF-16 units
with **no truncation marker** — a marker is not a JSON suffix — so the designer
tests `>=` the cap, not `>`, to know a sample was cut and will not parse.

The run button becomes ■ stop, wired to `stop_run`. Stopping is cooperative: an
in-flight HTTP request or model call finishes first.

## The agent panel

`agentPanel.tsx` docks Saturn Agent beside the canvas — the same chat as
`/dashboard/agent`, sharing its conversation through module state
(`docs/ui.md`). Open state and width live in `designer.tsx` and are never
persisted, the same call the console panel makes; they outlive a nav tab switch
only because nothing unmounts, and die with the workflow. Arriving from the
dashboard chat's "open in designer →", `takeHandoff(workflow.id)` opens it in an
effect, not a lazy `useState` initializer — reading an external store during
render desyncs hydration. That effect is keyed on `openNonce` as well as the id,
because the workflow being handed off is now often the one already open and an
id that does not change re-runs nothing.

A `save_graph` targeting **this** workflow arrives as a `g` frame and is adopted
by `handleAgentGraph`: `replaceGraph` (one undo step, so Cmd+Z restores whatever
the canvas had), `setSavedGraph` so the autosave doesn't write it straight back,
and a cleared selection because the new graph may reuse node ids for different
nodes. It is not re-validated here — the server ran `validateGraphStrict` and
`checkGraph` before emitting the frame.

## Geometry

`geometry.ts` is the **single source of truth** for node metrics; `node.tsx` and
`edges.tsx` must match it exactly. Edge anchors are computed, never DOM-measured.

**A node box must never carry its frame as a real CSS `border`.** Ports anchor on
the border box while absolutely-positioned children anchor on the padding box, so
a border pushes every marker inward by its width and grows the box past
`nodeHeight()`. Paint frames with the `nodeFrame.tsx` inset overlay instead, and
hang perimeter ports off the borderless outer box.

Port markers: flow ports are filled diamonds (45°-tilted squares), value ports
hollow circles. Both are rotation-agnostic; no branch rotates them.

Config rows have per-field height (`configRowHeight`: `CONFIG_ROW_H` 36,
textareas `TEXTAREA_ROW_H` 72).

The agent square (`AGENT_S` 84, plus a 24px label strip) has fixed,
graph-independent anchors: flow `in` mid-left, `out` / `result` at 1/3 and 2/3
down the right edge, `system` / `prompt` / `model` at 1/4, 1/2, 3/4 along the
bottom. Any other input (a stray old edge into `tools`) lands on the `prompt`
anchor. `node.tsx` reads its marker positions from `portGeometry` itself.
Grant chips carry no port marker; they only dock. A computer chip
(`isComputerChipEntry`) is part of `isChipEntry` and takes the 48px skill size.

`node.tsx` defines exactly **one** component. `BlockShell` (the borderless outer
wrapper + selection outline + drag handlers all eight shape branches render),
`NodeLabel` and `EntryBadge` live in their own files because a second component
in that module trips a React Compiler ref-analysis false positive on the
memoized `Node`. Non-component helpers stay inside: `outMarker` and
`clickedNotDragged` (a press under `DRAG_SLOP` is a click and opens the shape's
popover).

Selection outlines paint on each shape's outer positioned wrapper, label strips
included. One accepted quirk: an event circle's label strip is wider than its
48px wrapper and overflows the outline.

**An event circle is an event whose only port is the flow `out`** (`isEventEntry`:
no inputs, every output a flow port) — `schedule`, `run`, the legacy `start`.
Every platform event, `event:webhook` included, carries a `payload` output and
renders as a rectangle; a circle draws only `out`, which is why the webhook node
once could not have its payload wired.
