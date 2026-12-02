# Routes, shell and the client seam

> Part of the Saturn docs set indexed in `CLAUDE.md`. Update both in the same change.

## Routes

| route | file | notes |
|---|---|---|
| `/` | `(saturn)/page.tsx` | public landing page; `proxy.ts` sends a session-cookie holder to `/dashboard/agent` |
| `/login` | `app/login/page.tsx` + `loginForm.tsx` | sign in with Google |
| `/dashboard/agent` | `(shell)/agent/page.tsx` | Saturn Agent — the front door |
| `/dashboard/workflows` | `(shell)/workflows/page.tsx` | |
| `/dashboard/workflows/runs?id=` | `(shell)/workflows/runs/page.tsx` | |
| `/dashboard/workflows/designer?id=` | `(shell)/workflows/designer/page.tsx` | renders nothing — see below |
| `/dashboard/memory` | `(shell)/memory/page.tsx` | |
| `/dashboard/memory/store?id=` | `(shell)/memory/store/page.tsx` | |
| `/dashboard/computers` | `(shell)/computers/page.tsx` | the tailnet key, the computer list, Add computer |
| `/dashboard/computers/computer?id=` | `(shell)/computers/computer/page.tsx` | one computer — see Computers below |
| `/dashboard/settings` | `(shell)/settings/page.tsx` | reads `?connected=` / `?connect_error=` |

And the server's own routes, none of which renders a page:

| route | file | does |
|---|---|---|
| `POST /api/rpc/<cmd>` | `app/api/rpc/[cmd]/route.ts` | every `call()` — see below |
| `GET /api/events` | `app/api/events/route.ts` | the per-user Server-Sent Events stream |
| `/api/auth/*` | `app/api/auth/[...all]/route.ts` | better-auth (`lib/auth.ts`) |
| `GET /api/mcp/oauth/callback` | `app/api/mcp/oauth/callback/route.ts` | an MCP server's OAuth redirect (`docs/registry.md`) |
| `POST /api/hooks/<workflowId>/<secret>` | `app/api/hooks/[workflowId]/[secret]/route.ts` | a workflow's inbound webhook (`docs/integrations.md`) |

`/` is the marketing landing page: its own `(saturn)/layout.tsx`, no `call()`,
and inert Get Started / Sign In buttons.

There is **no `/dashboard` index.** Saturn Agent lives at `/dashboard/agent`, not
`/dashboard`: `nav.ts:isActive` matches on a segment boundary, so a base of
`/dashboard` would light the Agent tab on every page in the shell.

Ids ride the **query string**, not a route segment. That started as a static
export constraint (`docs/open-decisions.md` §2.6) and stayed: the URLs are the
ones users already have, and a dynamic segment buys nothing a query string does
not. Every page reading an id calls `useSearchParams` behind a `Suspense`
boundary. Hrefs are slash-less — there is no `trailingSlash`, which would 308
every API route — and `isActive` trims slashes on both sides, so an old
slash-suffixed link still lights the right chip.

**The designer route renders nothing.** It is the one page in the app that is
not mounted by its own route: `(shell)/layout.tsx` mounts it, and
`(shell)/workflows/designer/page.tsx` is reduced to reading `?id=` and handing it
to `designer/openStore.ts`. The reason is that an App Router page is unmounted on
every navigation, and the designer's undo history, canvas viewport, selection,
console and agent panel width live nowhere but that subtree — none of it is in
the database and none of it is worth persisting, so switching nav tabs hides the
designer (`display:none`) rather than tearing it down. `openStore.ts` carries the
full argument; the layout cannot read `?id=` itself, because by the time the user
is on another tab the query string is gone and that is exactly when the designer
has to stay open.

Two consequences worth knowing before touching either file. **The top bar's
"Workflows" chip points at the open editor** while there is one — the chip is the
way back, since leaving is a hide, not a close — and falls back to the list when
`closeDesigner` clears it (both delete sites call it). And **a hidden designer is
still mounted**, so every `window` listener it owns is gated on an `active` prop
threaded from the host; see `docs/designer.md`.

## Signing in

`proxy.ts` (Next 16's name for middleware) redirects any `/dashboard/*` request
without a session cookie to `/login`. It checks only that the cookie is
*present* — an optimistic gate that keeps strangers out of the page shells, not a
security check. The authority is `requireUser()` on every RPC call and on the
event stream, which is why `/api/*` is not matched: an API caller gets a 401, not
an HTML redirect.

`/login` is a server component for the two things the form cannot know from the
browser: it does a **real** session check (a stale cookie bounced by a presence
check would leave its owner unable to sign in again) and reads whether
`lib/auth.ts` registered Google, so the page follows the server's env rather
than the build machine's. **Google is the only way in**: `loginForm.tsx` is one
"Continue with Google" button (`authClient.signIn.social` through
`lib/auth-client.ts`, landing on `/dashboard/agent`) — or, with no Google
credentials set, a notice naming the two variables. There is no sign-up step: a
Google account's first sign-in creates its user, and nothing closes sign-up
behind the first one.

**Sign-out lives in the chat sidebar's account menu** (`agent/sessionSidebar.tsx`
`UserRow`) — the top bar's email and "Sign out" button were removed on
2026-12-01. It is therefore reachable from `/dashboard/agent` only; the other
pages have no sidebar and no sign-out control. It is a full reload to `/login`,
not a router push: the chat transcript and the open designer live in module
state, and none of it may survive into the next account. `call()` sends the
browser to `/login` itself on any 401, so an expired session ends in the same
place.

## Shell

`(shell)/layout.tsx` is `topBar.tsx` + a `max-w-5xl` content column, stacked:
one 3rem bar across the window — the ascii mark, then a chip per destination —
and `<main>` under it as the only scroller. It is a **client** component, because
it decides on `usePathname()` which of its two lower children is showing:
`<main>` or the designer host (above). They are siblings, never nested, and
exactly one is `display:none` — which is why the designer needs no height calc of
its own, just `flex-1` in the `h-dvh` column. `nav.ts` holds the five
destinations (Agent, Workflows, Memory, Computers, Settings) and `isActive`.

**There is no sidebar** and the shell stores no UI preference: nothing on
`<html>`, no `<head>` script. If one comes back, a `<head>` script plus
`localStorage` is still the pattern — cookies would work now, but nothing on the
server needs to know.

**`<main>` is `overflow-x-hidden`**, which is what lets a page break out of the
content column to the window's full width — the agent page does, so its chat
sidebar can sit at the window's left edge (a card `m-2` off it), with
`left-1/2 w-screen -translate-x-1/2`. That is sound only because the bar is
*above* `<main>` rather than beside it, and the part hanging past `<main>`'s
padding box would otherwise be a horizontal scrollbar.

**The agent page's height is a hand-computed calc** —
`h-[calc(100dvh-3rem-1px)]`, being the viewport less the bar's `h-12` and the
shell's one-pixel `border-t` (the bar has no `border-b`), with `-my-8`
cancelling `<main>`'s `p-8` so the box *consumes* exactly `<main>`'s content
height. That is the price of `<main>` never scrolling; the terms live in
`(shell)/layout.tsx` and `topBar.tsx`, and changing either is what makes it
stale. Growing the calc to "pay for" the negative margin is what hangs the box
past the padding box and puts a scrollbar back.

**The workflows tab is a stage of floating pods** (`app/dashboard/podStage.tsx`),
breaking out of the column the same way (`w-[calc(100vw-4rem)]`, `<main>`'s
width less its `p-8`). `PodStage` knows nothing about workflows: it takes
`{ key, label, render(open) }` per pod plus `open` / `onOpenChange`, and owns
the physics (centre magnet, collisions, drag and fling, a rAF loop that stops
once the pods are still) and each pod's frame. Tap opens a pod in place; the
caller's `render(true)` is what shows. A closed pod must hold no interactive
element, because a pointer-down anywhere else on it starts a drag. Below 48rem
the open pod's contents go in a still panel above the stage; under
`prefers-reduced-motion` there is no physics, only a wrapping row of the same
pods. `workflowCard.tsx` is one workflow's pod — closed: emoji, name, last run,
"Off"; open: the designer link, the runs chip, `ActiveToggle`, delete and the
create/edit form (`WorkflowForm`, also inside the dashed "+" pod). There is no
workflow modal any more.

**The memory tab is the same stage.** `memory/page.tsx` renders one pod per
store — closed: emoji, name, item count; open: the link into the store, delete
(never for Saturn's own store) and the name/emoji/note form (`StoreForm`, also
inside the dashed "+" pod). `EntryModal` no longer has a `memory` kind; skills
are its only caller.

Fonts come from `next/font/google`, downloaded at **build** time and served from
the app's own origin, which is what lets them load under `default-src 'self'`.
The CSP and the other security headers are `next.config.ts`'s `headers()`.

## The client seam — `lib/ipc.tsx`

The one place the React app talks to the server. Two shapes, because the
backend speaks in exactly two:

- **`call<T>(cmd, args)`** — `POST /api/rpc/<cmd>` with the args as JSON. The
  route authenticates (`requireUser`), refuses a cross-origin `Origin` (403),
  looks `cmd` up in `lib/server/commands.ts` (404 if absent) and returns the
  handler's JSON — or `{ error }` with 400 when the handler threw, which `call()`
  rethrows as an `Error` carrying that message. A 401 sends the browser to
  `/login`. `callVoid` is the fire-and-forget variant for paths that genuinely
  cannot await (unmount and `pagehide` flushes); it sets `keepalive` for bodies
  under ~60 KB so the request outlives a closing tab.
- **`onEvent(name, fn)`** — the server pushing without being asked. One
  `EventSource` on `/api/events` per tab, opened on the first listener and shared
  by all of them, multiplexed by event name (each message is `{ name, payload }`).
  It carries `run-log`, `run-value` and `run-finished` during a test run,
  `saturn-delta` / `saturn-done` during an agent turn, `computer-setup` during
  a computer's setup (see Computers below), and `data-changed` after
  mutations nobody was awaiting. Every event is emitted **per user**
  (`bus.emit(userId, …)`), so a tab only ever sees its own account's. `onEvent`
  resolves once the stream is open — the server subscribes before it answers —
  so a caller that awaits it and then starts a run cannot miss the first lines.

Events sent while a stream is down are gone. On reconnect the client fires every
`data-changed` listener, which is all a missed one would have done, and every
listener of the client-only `RECONNECTED` pseudo-event — the designer's test run
ends its listening on it, since its `run-finished` may be among the lost. A
dropped `saturn-done` is not replayed, so a chat cut mid-turn stays marked
streaming until a reload. EventSource retries a dropped connection itself but gives up on a
non-200 (a 401, a proxy's 502), so `openEvents` retries those every 5s. The
route sends a comment heartbeat every 25s to keep proxies from idling it out,
and re-checks the session on each beat: a signed-out stream closes, and its
reconnect gets the 401.

**`useAsync(load, opts)`** replaces a server component's `await db.query(...)`.
Pass a stable `load` (it is the dependency). Four behaviours worth knowing:

- `loading` is true only until the **first** load resolves — a background refetch
  keeps stale rows on screen rather than flashing the skeleton again.
- A sequence guard drops a slow first request that resolves after a fast second
  one.
- A failed refetch keeps the last good `data`. A transient error must not blank a
  page that was rendering fine.
- It subscribes to `data-changed` unless `opts.live === false`. The designer
  passes `false`: a background cron run firing `data-changed` would hand it a
  fresh `userCatalog` array mid-edit and break every memoized `Node` for nothing.

`Loading` and `ErrorNote` are the shared placeholders — deliberately plain text,
because every page here is monospace rows on a dark ground and a skeleton that
doesn't match its content reads worse than one line admitting what it's doing.

## Saturn Agent

Two surfaces, one conversation: `/dashboard/agent` and the `<aside>` docked
beside the designer canvas (`(shell)/workflows/designer/agentPanel.tsx`, toggled
from the canvas control cluster, width local and never persisted). Both render
the same `agentChat.tsx` and drive the same four session commands, but switch
chats differently: the page uses `agent/sessionSidebar.tsx`, a collapsible column
down the window's left edge (the open chat carries a pencil and a delete —
double-click is the pencil's mouse shortcut; collapsed it is a 3rem rail of
status glyphs alone, remembered in `localStorage` under `saturnChatRail`), while
the panel keeps the `agent/sessionPicker.tsx` dropdown (`compact`) — a column does
not fit a 300px aside. The column is a floating card with no tint — it shares the
window's background, framed by a hairline `rounded-xl` inset ring (not a `border`,
which would take 2px from the rail's exact `w-12`) and held `m-2` off the window's
left edge and the bar above. The header is the collapse toggle (a `PanelLeft`
glyph, top left) and, across from it in the top right corner, a `Plus` that
starts a chat; the plus fades with the column and the rail clips it, so a chat is
started from the open column only. Every chat is a card of its own — a hairline
`rounded-lg` tile (an inset ring again) holding its name over when it was last
written to, with a gap to the next; the open one is filled and framed stronger,
and on the rail the same tiles are squares around a glyph. The bottom
row, ruled off from the scrolling list, is who is signed in
(`authClient.useSession()`): their Google picture in the gutter cell — all the
rail shows of it — with the name and, smaller, the address beside it when open.
Everything under that rule is one button, edge to edge and down to the card's
bottom edge, opening the account menu: `settings` (a placeholder that only
closes the menu) and a red `sign out`. The menu is portalled to
`<body>` and placed with `fixed` off the row's rect, opening upward — the aside
is `overflow-hidden`, so anything positioned inside it is clipped to the column.
The picture loads from `lh3.googleusercontent.com`, which `next.config.ts`'s
`img-src` allows for exactly this; an account without one, or a failed load,
gets its initial on a tile.

**The collapse is one animated width and nothing else.** `w-56` ⇄ `w-12` on
ease-out-quint, with the labels cross-fading against it, over one markup — no
branch on the open state, because two markups pop where one slides. Every
leading cell is the *same* `w-10` (`GUTTER` in that file), and the rail is that
plus the aside's `px-1` either side, which is what holds a status glyph at the
identical pixel throughout: the cell is `shrink-0`, so the aside narrowing around
it cannot move it. The curve is deliberately not an overshoot one — a back-out on
`width` dips the rail below `w-12` and clips the glyphs it exists to show. Both
hang `agent/runGlyph.tsx` off every chat they list, and it has three states: the
braille `Spinner` while that session's turn is in flight (`agentChatStore.ts`
`getRunning`), a **green ●** for a reply that landed while the user was reading a
different chat (`getFinished`), and a hollow circle for idle. One component,
because a backgrounded turn keeps streaming and the two switchers have to say so
identically.

The green mark is set by the `saturn-done` listener only when the session is not
the store's current one, and cleared by `setSession` — "until visited" is
literally that. It is tab state, so a reload loses it, and the store's
`sessionId` stays set while the designer panel holds that chat, so a turn
finishing there reads as already visited.

Either surface can be the first one a session is needed on, so both call
`agent/useEnsureSession.ts`. It rescues off the **session list** alone and reads
the open chat imperatively: a rescue means "the list changed and no longer holds
the open chat", never "the store switched to something this list has not caught
up with". The second is every freshly created chat — the creator selects it
before the refetch lands — and firing on it is what threw the user back to
`sessions[0]` the instant they pressed the plus. A remembered session id that
belongs to another account (two accounts in one browser) simply is not in the
list and falls back the same way.

**A chat is named by the model, from the message that opens it.** A new session
is `chat N` (`saturn.createSession`), a placeholder. The first turn sent to a
chat still called that starts `saturn.titleSession` beside the turn: one small
completion on the chat's own model, shown only the opening message, whose reply
(`cleanTitle`: first line, no quotes or markdown, 60 chars) replaces the
placeholder — bumped to `title 2` … when another chat already has it, since
names are unique per user. It is never awaited: it emits its own `data-changed`
so the sidebar shows the title while the reply is still streaming, and a failed
or slow title call leaves `chat N` for the next turn to retry. The write is
conditional on the name still being the default, so a rename by the user (the
pencil) or by the `rename_chat` tool wins, and a name anybody chose is never
replaced.

**The server owns the stream.** `saturn_send` returns the moment the turn is
started — after `saturn.sendTurn` has checked the session is the caller's and
claimed it, so "Not found" and "already has a turn running" still reach the
caller — and pushes frames to that user:

| event | payload |
|---|---|
| `saturn-delta` | `{ sessionId, t: "u" \| "r" \| "c" \| "e" \| "ts" \| "te" \| "g", d }` |
| `saturn-done` | `{ sessionId }` |

`d` is text for `u` (the user's message), `r` (reasoning), `c` (content) and `e`
(error), and a JSON string for the rest: `ts` `{id,name,args}`, `te`
`{id,ok,result}`, `g` `{id,graph}`. Every turn opens with `u`: a tab that did
not send it — another tab, another device — has no optimistic echo, and `u` is what gives the later frames a fresh assistant
row to land in instead of the previous reply. The sending tab is already
`streaming` and skips it. The rest is the hosted NDJSON stream's vocabulary
unchanged, which is why the client's decoder is the same code it was. `saturn-done` is emitted on every path including
failure — nothing else clears `streaming` — and `data-changed` follows it, since a
turn may have changed the user's workflows or memory behind their back.

**The transcript renders through assistant-ui, but the store stays the record.**
`agentChat.tsx` hands `getMessages()` to `useExternalStoreRuntime` with a
`convert` from `ChatMessage` to assistant-ui's message shape (a compaction
marker becomes a `system` message, a failed turn's error rides in
`metadata.custom`), and renders it with the unstyled primitives —
`ThreadPrimitive.Viewport` for stick-to-bottom scrolling, `MessagePrimitive.Parts`
with `MarkdownTextPrimitive` (+ `remark-gfm`) for text and `ToolRow` as the
tool-call fallback. No shadcn scaffold; the markdown styles are the `.md` rules
in `globals.css`. The composer is still ours, not `ComposerPrimitive` — the
per-session drafts and the model and effort pickers live there — so the runtime's
`onNew` is a required no-op. **A markdown link is model-written**: only an
`http(s)` href becomes a link, opened in a new tab with `noopener noreferrer`;
anything else (`javascript:`, a relative path) stays text with the href on hover.

**The conversations live in module state (`agentChatStore.ts`), not React** —
a slot per visited session, `{ messages, streaming, draft }`, written by two
`onEvent` listeners registered once per tab (skipped on the server render, where
Node has no `EventSource`). Why, and why keyed by session, is that file's header.
Frames route to their own session's slot; **having a slot** is what stops a
turn typed in another tab writing into a chat this one never opened.

Two chats can stream at once, which is why `saturn_stop` takes a session
id: `saturn.cancelFlag` / `cancelSession` keep one `AbortController` per session
(the test run's is per user, in `commands.ts`), or either stop button would end
both turns.

Neither surface gates the transcript on a fetch — only on `sessionId`.
`agent/page.tsx`'s loader includes `list_models`, a network command, and blanking
a live chat until that lands made a running turn look dead on every navigation. `models` is
therefore `ProviderModels[] | undefined`, and the "connect a model provider →"
line waits for a *resolved* empty list.

A reply in progress lives only on the server and in the slot, so a server
restart mid-turn loses it.

**Compaction is a projection, never a deletion.** Once a session's replayed
window passes `COMPACT_AT` characters, `saturn.ts`'s `compact` summarizes
everything before the newest `KEEP_RECENT` turns into one appended
`saturn_message` row with `role = 'summary'`, whose `parts` blob carries
`{"upto": <id>}` — the last message it stands for. No row is ever deleted or
rewritten: the window (what the model gets) starts at the summary and skips what
the watermark covers, while `saturn_get_messages` (what the chat renders) still
returns everything. Summaries are cumulative — each fold re-summarizes the
previous one — and the tail always reaches the model verbatim, which together
are what keep a long chat from reading as amnesiac. The row renders as a
`<details>` divider in `agentChat.tsx`, sorted to its watermark rather than its
own id, since it is appended at the end while standing for the beginning. A
failed summarizer call is swallowed: the turn runs uncompacted.

Prefs (`agentModel`, `agentEffort`, `saturnSession`) are `localStorage` read in a
mount effect — none of them shifts layout, and the composer already enters on a
delay. They are per browser, shared by every account signed in on it; that is
harmless (above). The remembered model may be one no connected provider lists (an
Anthropic-only account, or a provider disconnected since): once `list_models` has
rows, `agentComposer.tsx`'s `effectiveModel` shows and sends a listed one instead
(the first Sonnet, else the first row) without overwriting the stored pick. The
pick stands when its own provider is connected but returned no list (a failed
catalogue fetch): it may well run, and the other provider is never swapped in.
When every connected provider's list is empty, the chat shows "couldn't load
models — check your provider key in settings", and an Anthropic-only account
gets no OpenRouter fallback rows.

An empty chat shows **starter prompts** in a bordered box directly above the
input — two of them. They live in `agentComposer.tsx` rather than in the hero overlay for
two reasons: the hero is `pointer-events-none`, and `setDraft` does not `emit()`,
so a chip anywhere else could write the draft and the composer would never
re-render. Inside the composer a click is one call to the `write()` that already
backs the textarea — it **prefills and focuses, it does not send**.
`agentChat.tsx` passes the box its className (`suggest`), not a boolean, so it
carries the hero's own `agent-enter`/`agent-exit`: a click leaves both on screen,
and the first real send takes the planet and the prompts out together on one
curve.

**There is no working-directory chip.** The agent has no shell, so a chat has no
directory; an empty `ml-auto` spacer at the end of the model/effort row is what
keeps the send button on the right. The composer takes no `sessionId` prop; it
reads `getSessionId()` off `agentChatStore` through `useSyncExternalStore` for
the per-session draft, which is what makes that correct in both of `AgentChat`'s
mount points.

## There is no invalidation bus

23 `revalidatePath` calls did not become 23 event channels. A mutation the user
just made is awaited by its own caller, so **the caller refetches** — commands
emit nothing. The only changes nobody asked for are background ones — a cron
firing, a Discord message landing, a Saturn turn — and those emit one
`data-changed` with no payload, to that user only.

Test runs deliberately do **not** emit it: the designer is already following that
run over `run-log`/`run-finished`, and firing it too would make every open page
refetch twice. Full reasoning in `docs/open-decisions.md` §2.7.

## Settings

One page, four groups: **Models**, **Tools** (MCP servers, and Saturn Agent's
own builtins — `docs/registry.md`), **Skills**, and **GitHub** (the poller's
PAT). Memory stores have their own tab; variables live in the designer toolbox.

**Models is a grid of provider tiles**, one per row of `provider_status` in the
server's order — OpenRouter, then Anthropic (`providers.PROVIDERS`) —
each a 56px `rounded-[22%]` squircle holding the provider's mark, served by
`providerLogos.tsx` from `public/provider_logos/`. Those are same-origin PNGs, so
`img-src 'self'` covers them and the full-colour brand art survives (unlike
`icons.tsx`'s currentColor glyphs, which a theme recolours). Not connected renders
`opacity-40 grayscale` and is still clickable: the tile is never `disabled`,
because the modal behind it is where you go to *fix* being disconnected.
The modal body is `SecretForm`, posting to that provider's own command
(`set_openrouter_key` / `set_anthropic_key`, looked up in `KEY_FORMS` by provider
id); an id with no entry gets its tile and heading but no form.

After the built-in tiles come the user's own providers (registry rows of kind
`provider`, in creation order), then a dashed **+** tile labelled "Custom",
always last. All of them are `customProviderModal.tsx`, on `ModalShell`: name,
API (OpenAI-compatible or Anthropic-compatible, create only), base URL and a
write-only key, saved by `save_model_provider`; editing shows a delete too. A
custom tile shows the site's favicon (`entry.provider.icon`, a `data:` URL the
server fetched — the CSP would block the site's own) or the `Wrench` glyph, with
the user's name underneath, greyed when no key is stored.

`providerModal.tsx` uses a native `<dialog>`, **not** `modalShell.tsx`.
ModalShell wraps its children in its own `<form>`, and `SecretForm`
(`settings/secretForm.tsx`) is a `<form>` — nesting is invalid HTML, and
re-implementing the write-only convention to fit ModalShell's `action` would put
the "blank means keep" rule in two places (§2.10).

`SecretForm` is the shape every page-level secret shares (the OpenRouter key, the
Anthropic key, the GitHub PAT) — a password field, a clear checkbox that only exists once something
is stored, and a save. **Write-only both ways:** the value never comes back over
RPC, so blank means "keep" and there is nothing to prefill.

**Skill import** is a label over a hidden `<input type=file>` (`.md`,
`.markdown`, `.txt`): the browser reads the file and sends `import_skill
{ filename, text }`; the server never reads a path the user names. A browser
file carries no folder name, so a `SKILL.md` without a `name:` in its front
matter imports as "SKILL".

**MCP Connect** (`settings/connectButton.tsx`) handles both answers
`discover_mcp_tools` can give: a tool count, or `{ authorizeUrl }`, to which the
same tab navigates (http(s) only — anything else shows an error). The callback
route sends the browser back to `/dashboard/settings?connected=<entryId>` or
`?connect_error=<message>`; the page shows the notice once and clears the query
with `history.replaceState`.

## Computers

How computers work is `docs/computers.md`; this is the UI. Both pages share
`computers/shared.tsx`.

**The Computers tab** (`computers/page.tsx`) first asks `computers_available`.
When the server lacks `tailscale`, `tailscaled` or `ssh`, it shows a "not
available on this server" notice naming what is missing, and nothing else.
Otherwise it shows:

- the Tailscale auth key, through the shared `SecretForm` (its `arg` prop sends
  the value as `key` to `set_tailnet_key`), with a note asking for a reusable,
  ephemeral key and saying keys expire within 90 days;
- the computer list, from `list_registry` filtered to kind `computer`, each
  with an online dot from `computer_status`, polled every 10 seconds;
- **+ Add computer**, disabled until a key is saved. Its dialog lists
  `list_tailnet_machines` (offline machines disabled) and takes an ssh login and
  an optional password. The form is uncontrolled: the password is read once from
  the `FormData` on submit and never held in React state.

**The setup console** (`useSetup`, `SetupConsole`) subscribes to
`computer-setup` *before* calling `setup_computer`, keeps the early events until
the `runId` is known, then shows only that run's lines in a polite live log.
The last event is `{ runId, done: true, ok, error?, computerId? }`; success
offers "Open computer →". Closing the console does not stop the run; the server
finishes it and emits `data-changed`.

**The computer page** (`computers/computer/page.tsx`) reads `?id=` behind
`Suspense`. It holds:

- a session picker and that session's live screen (`computer_screen`), polled
  every 1.5 seconds while the page is mounted, the tab is visible and the
  computer is online. `computer_status` is polled every 5 seconds and labels the
  session busy, idle, stopped or offline;
- the settings form (`save_computer`): name, emoji, note, the screen and shell
  toggles, the session list and the five limits;
- **Run setup again**, which re-runs `setup_computer` with the stored host and
  the row's id, to upgrade the daemon and mint a new token;
- **Reset** (`reset_computer`) and **Delete** (`delete_registry_entry`), both
  behind `ConfirmButton`. Reset passes a `label`, which shows that word instead
  of the bin icon.

`usePoll` uses chained timeouts, not an interval, so a slow call never overlaps
the next, and skips its ticks while the tab is hidden, so a background tab asks
the computer for nothing.

The commands, all in `lib/server/commands.ts`:

| command | does |
|---|---|
| `computers_available` | `{ available, missing }` for the three binaries |
| `has_tailnet_key` / `set_tailnet_key { key, clear }` | the write-only tailnet key; a save or clear stops the user's tailnet |
| `list_tailnet_machines` | the Linux peers of the user's tailnet: `{ name, dns, os, online }` |
| `setup_computer { dns, sshUser, password, id? }` | starts setup and returns `{ runId }` at once |
| `save_computer { id, name, emoji, description, sessions, screen, shell, limits }` | the page's settings form |
| `reset_computer { id }` | the daemon's `/reset` |
| `computer_status { id }` | `{ online, sessions: [{ name, running, busy }] }` |
| `computer_screen { id, session }` | one session's screen as a `data:image/jpeg;base64,…` URL |

The screen preview needs no CSP change: `img-src` already allows `data:`.

## Duplication left over from the parallel build

`docs/open-decisions.md` §3.10 tracks what the four concurrent UI lanes solved
separately — ten copies of a dead error
fallback, `relativeTime` living in `workflowCard.tsx`. None of it is broken; all
of it is code someone will read.
