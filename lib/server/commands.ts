// Every RPC the browser can make: command name → handler. This is what
// `main.rs`'s `#[tauri::command]` functions and `generate_handler!` were, and
// `app/api/rpc/[cmd]/route.ts` is the only caller. Names, argument names (the
// camelCase keys the pages passed to Tauri's `invoke`) and returned JSON shapes
// are the Tauri ones, unchanged, so the pages barely move.
//
// The rules every entry keeps:
//   - The route has already authenticated; a handler receives the caller's
//     `userId` and must scope every read and write to it.
//   - A handler is a few lines: check the arguments, call the lib/server entry
//     point. No business logic here — validation, caps and the
//     `subscriptionsChanged()` wake live on the store/registry methods, so no
//     future command or Saturn tool can route around them.
//   - A handler returns a value or throws an Error whose message is meant for
//     the user (Rust's `Err(String)`) — the route sends it as `{ error }`.
//     Expected failures are never anything else, and a raw pg or fetch message
//     must not stand in for a curated one.
//   - `args` is untrusted JSON from the network: check every field's type, and
//     every id with the uuid check before it reaches SQL (`checkId`, "Invalid
//     id"). Postgres throws 22P02 on a malformed uuid; a typo'd id should read
//     as "invalid", not as a database error or "already deleted".
//   - A mutation made through a command emits no `data-changed`: its caller
//     awaits it and refetches (lib/ipc.tsx). Only mutations nobody is awaiting —
//     a background run, a Saturn turn — emit it, from runner.ts and saturn.ts.
//
// Not ported: `autostart_enabled` / `set_autostart` (a macOS login item — there
// is no host app to launch), and everything in main.rs's `main()` (the tray,
// single-instance, window lifetime). The four background loops it started are
// `background.ts`'s, started from instrumentation.ts.
import { CUSTOM_MODEL_PREFIX } from "@/lib/agent";
import { UUID_RE } from "@/lib/registry";
import { emit } from "@/lib/server/bus";
import { subscriptionsChanged } from "@/lib/server/events";
import { daemonJson, daemonScreen, startSetup } from "@/lib/server/computer";
import { beginMcpConnect, rotateWebhookSecret, webhookUrl } from "@/lib/server/inbound";
import { discoverTools, McpAuthRequired } from "@/lib/server/mcp";
import { countMemoryItems, deleteMemoryItem, listMemoryItems, wipeMemoryStore } from "@/lib/server/memory";
import { listModels as anthropicModels } from "@/lib/server/anthropic";
import { listModels, type Model } from "@/lib/server/openrouter";
import { listCustomModels } from "@/lib/server/models";
import { ANTHROPIC, customProvider, type Provider, PROVIDERS } from "@/lib/server/providers";
import {
    computerRow,
    deleteEntry,
    freshMcpToken,
    getUserRegistry,
    importSkill,
    MAX_TOKEN,
    mcpSecrets,
    mergeTools,
    parseTools,
    saveComputer,
    saveEntry,
    saveMcpServer,
    saveProvider,
    saveVariable,
    setMcpTools,
    setSaturnTools,
} from "@/lib/server/registry";
import { executeRun, providerSecret } from "@/lib/server/runner";
import {
    cancelSession,
    createSession,
    deleteSession,
    getMessages,
    listSessions,
    renameSession,
    sendTurn,
} from "@/lib/server/saturn";
import { get, has, Secret, set } from "@/lib/server/secrets";
import {
    createWorkflowWith,
    deleteWorkflow,
    listRuns,
    listWorkflowCards,
    setActive,
    setGraph,
    updateWorkflowMeta,
    workflow,
} from "@/lib/server/store";
import { available, machines, stop as stopTailnet } from "@/lib/server/tailnet";
import { errMsg } from "@/lib/server/util";
import { validateGraph } from "@/lib/server/workflow";

type Args = Record<string, unknown>;

// --- argument checks ---------------------------------------------------------
// What Tauri's serde deserialize of each parameter did, and what the network
// now needs said out loud: a missing or mistyped key is refused before the
// handler body runs, with a message naming the key.

const bad = (key: string) => new Error(`Invalid argument: ${key}`);

/** A Rust `String` parameter. */
function str(a: Args, key: string): string {
    const v = a[key];
    if (typeof v !== "string") throw bad(key);
    return v;
}

/** A Rust `Option<String>`: absent and `null` are both `None`. */
function optStr(a: Args, key: string): string | null {
    const v = a[key];
    if (v === undefined || v === null) return null;
    if (typeof v !== "string") throw bad(key);
    return v;
}

/** A Rust `bool`. */
function bool(a: Args, key: string): boolean {
    const v = a[key];
    if (typeof v !== "boolean") throw bad(key);
    return v;
}

/** A Rust `serde_json::Value`: any JSON, including `null` — but present. */
function json(a: Args, key: string): unknown {
    if (!(key in a)) throw bad(key);
    return a[key];
}

/** The id shape every workflow command checks before it reaches SQL (main.rs
 *  `check_id`). Postgres throws 22P02 on a malformed uuid; a typo'd id must read
 *  as "invalid", not as a database error or "already deleted". */
function checkId(id: string): string {
    if (!UUID_RE.test(id)) throw new Error("Invalid id");
    return id;
}

/**
 * `parseWorkflowFields` — shared by create and update, and it has to stay
 * shared. The create path dropping the emoji and description the modal submits,
 * or skipping the blank-name check, is exactly what happens when only one of the
 * two gets ported.
 */
function parseMeta(name: string, emoji: string | null, description: string | null): [string, string, string] {
    name = name.trim();
    if (!name) throw new Error("Name is required");
    return [name, emoji?.trim() || "⚙️", (description ?? "").trim()];
}

/**
 * Trim, then cap. Both halves matter:
 *
 * - a key pasted with a trailing newline is stored verbatim otherwise, and then
 *   fails at the provider as an opaque 401 that looks nothing like its cause;
 * - trimming to empty means "keep the stored value", which is the write-only
 *   convention's blank case — so whitespace-only input correctly changes nothing.
 *
 * The cap lives here rather than in `secrets.set`, which also writes the MCP
 * OAuth blob — legitimately larger than a token. Same ceiling (`MAX_TOKEN`) as
 * `registry.saveVariable` and `saveMcpServer`.
 */
function trimmedSecret(value: string | null, tooLong: string): string | null {
    const v = value?.trim() ?? null;
    if ((v ?? "").length > MAX_TOKEN) throw new Error(tooLong);
    return v;
}

// --- test runs -----------------------------------------------------------------

// Shared across module copies (route handlers vs instrumentation), as bus.ts is.
const g = globalThis as typeof globalThis & { __saturnTestRunSets?: Map<string, Set<AbortController>> };

/**
 * The designer's stop button, per USER — the desktop's single
 * `TEST_RUN_CANCEL` flag, made per tenant: a stop ends every test run the user
 * has in flight (a second tab can have one too), and a start ends none, as the
 * desktop's start only cleared the flag. A fresh controller per run, so a stop
 * can never leak into the next one — nor be undone by it, which clearing the
 * shared flag could do to a run still unwinding.
 */
const testRuns = (g.__saturnTestRunSets ??= new Map<string, Set<AbortController>>());

// --- models ----------------------------------------------------------------------

/** One provider's slice of the model picker — `Provider.id` and `Provider.name`
 *  verbatim. */
type ProviderModels = { provider: string; label: string; models: Model[] };

/** One tile in Settings' provider grid. `enabled` means connected: a stored
 *  key. */
type ProviderStatus = { id: string; name: string; enabled: boolean };

/** One provider's catalogue on this user's key. OpenRouter's is public and
 *  needs none; Anthropic's is authenticated (and cached per key there). */
function providerModels(p: Provider, key: string): Promise<Model[]> {
    return p.id === ANTHROPIC.id ? anthropicModels(key) : listModels();
}

/** One picker section per provider the user added and gave a key, in creation
 *  order. `provider` is `custom:<entry id>`, which is also the prefix of every
 *  model id in it. A list that cannot be fetched is [], where the pickers let
 *  the user type the model id. */
async function customModels(userId: string): Promise<ProviderModels[]> {
    const rows = (await getUserRegistry(userId)).filter((e) => e.kind === "provider" && e.has_token && e.provider);
    return Promise.all(
        rows.map(async (e) => {
            const key = await get(userId, Secret.ProviderKey(e.id));
            const p = customProvider(e.name, e.server_url, e.provider!.spec);
            const models = key === null ? [] : await listCustomModels(e.id, p, key).catch((): Model[] => []);
            return { provider: CUSTOM_MODEL_PREFIX + e.id, label: e.name, models };
        }),
    );
}

// --- the command map ---------------------------------------------------------------

export const commands: Record<string, (userId: string, args: Args) => Promise<unknown>> = {
    // --- workflows ---

    /** The workflow list, each card carrying its newest run. Does NOT include
     *  the graph — the cards never draw it and it is the largest column. */
    list_workflows: async (u) => listWorkflowCards(u),

    /** The designer's page load. `Not found` is an ordinary error — a stale tab
     *  pointing at a deleted workflow is a normal thing to hit. */
    get_workflow: async (u, a) => {
        const wf = await workflow(u, checkId(str(a, "id")));
        if (!wf) throw new Error("Not found");
        return wf;
    },

    create_workflow: async (u, a) => {
        const [name, emoji, description] = parseMeta(str(a, "name"), optStr(a, "emoji"), optStr(a, "description"));
        const graph = a.graph ?? { nodes: [], edges: [] };
        return createWorkflowWith(u, name, emoji, description, graph);
    },

    /** Metadata only — the graph, and the schedule inside it, belong to `save_workflow`. */
    update_workflow: async (u, a) => {
        const id = checkId(str(a, "id"));
        const [name, emoji, description] = parseMeta(str(a, "name"), str(a, "emoji"), str(a, "description"));
        if (!(await updateWorkflowMeta(u, id, name, emoji, description))) throw new Error("Not found");
    },

    /** The designer's autosave. Validation and the `subscriptionsChanged()` wake
     *  both live in `store.setGraph` so no future caller can save a graph past them. */
    save_workflow: async (u, a) => {
        const id = checkId(str(a, "id"));
        if (!(await setGraph(u, id, json(a, "graph")))) throw new Error("Not found");
    },

    /** Deep validation for the designer's issues panel and per-node dots — the
     *  one implementation there is. `byKey` is deliberately NOT an argument:
     *  `workflow.validateGraph` rebuilds it from the database, which is what
     *  makes the designer and the run pipeline *unable* to disagree about the
     *  same graph. Advisory only — `save_workflow` keeps `checkGraph` and nothing
     *  more, because the designer autosaves half-wired graphs constantly. */
    validate_graph: async (u, a) => validateGraph(u, json(a, "graph")),

    /** `active` gates scheduled and event execution only — a test run still
     *  works when it is off. Explicit desired state, so a double-click is idempotent. */
    set_workflow_active: async (u, a) => {
        const id = checkId(str(a, "id"));
        if (!(await setActive(u, id, bool(a, "active")))) throw new Error("Not found");
    },

    /** Idempotent: a workflow another tab already deleted is not an error. */
    delete_workflow: async (u, a) => deleteWorkflow(u, checkId(str(a, "id"))),

    /** Run history for one workflow, newest first. 50 was the TypeScript's fixed
     *  page size and stays the default. */
    list_runs: async (u, a) => {
        const workflowId = checkId(str(a, "workflowId"));
        const limit = a.limit ?? 50;
        if (!Number.isSafeInteger(limit)) throw bad("limit");
        return listRuns(u, workflowId, Math.min(Math.max(limit as number, 1), 200));
    },

    /**
     * Test-runs a workflow. Returns as soon as the run is started; console lines
     * arrive as `run-log` events while it walks, the extract path-picker's
     * per-port samples as `run-value`, and `run-finished` closes it out — all
     * emitted by `executeRun` to this user.
     *
     * `entryNodeIds` is the event node the designer selected — a test run starts
     * from exactly one entry point, not from every event node in the graph.
     * Sample event payloads are not passed in: `executeRun` seeds every event
     * node from `events.samplePayload`, i.e. from the transports' own builders.
     */
    test_run: async (u, a) => {
        const workflowId = checkId(str(a, "workflowId"));
        const ids = a.entryNodeIds ?? null;
        if (ids !== null && !(Array.isArray(ids) && ids.every((s) => typeof s === "string"))) {
            throw bad("entryNodeIds");
        }
        const wf = await workflow(u, workflowId);
        if (!wf) throw new Error("workflow not found");
        const run = new AbortController();
        const mine = testRuns.get(u) ?? new Set<AbortController>();
        testRuns.set(u, mine.add(run));
        void executeRun(u, wf, "manual", ids, null, run.signal)
            .catch((e) => {
                const error = errMsg(e);
                console.error(`[run] ${error}`);
                // executeRun's own failures (a malformed graph, a failed row
                // write) throw before it can emit `run-finished`, and the
                // designer clears `running` on nothing else — so the topbar
                // would stay on "stop" and every later test run would be
                // blocked for the life of the mount. Same payload shape as the
                // normal close-out, and `trigger` must be "manual" or the
                // designer's filter drops it on the floor.
                emit(u, "run-finished", { runId: null, trigger: "manual", status: "error", error });
            })
            .finally(() => {
                mine.delete(run);
                if (mine.size === 0 && testRuns.get(u) === mine) testRuns.delete(u);
            });
    },

    /** Stops this user's test runs. Cooperative: the interpreter checks the
     *  signal between flow steps and between agent turns/tool calls, so a run
     *  unwinds with "run stopped". Always succeeds — stopping nothing is a no-op. */
    stop_run: async (u) => {
        for (const run of testRuns.get(u) ?? []) run.abort();
    },

    // --- saturn agent ---

    /** Streams one Saturn Agent turn. Returns as soon as the turn is started —
     *  `saturn.sendTurn` checks ownership and claims the chat first, so "Not
     *  found" and "already has a turn running" still reach this caller — then
     *  `saturn-delta` frames stream, `saturn-done` closes it out, and
     *  `data-changed` follows (a turn mutates the user's data behind their back). */
    saturn_send: async (u, a) =>
        sendTurn(u, {
            sessionId: str(a, "sessionId"),
            model: str(a, "model"),
            reasoning: optStr(a, "reasoning"),
            text: str(a, "text"),
            workflowId: optStr(a, "workflowId"),
        }),

    /** Stops the turn streaming in ONE session — per session because a turn
     *  keeps running when the user switches chats, so the one they land on can
     *  start its own. Always succeeds; stopping nothing is a no-op. */
    saturn_stop: async (u, a) => cancelSession(u, str(a, "sessionId")),

    saturn_list_sessions: async (u) => listSessions(u),
    saturn_create_session: async (u, a) => createSession(u, optStr(a, "name")),
    saturn_rename_session: async (u, a) => renameSession(u, str(a, "id"), str(a, "name")),
    saturn_delete_session: async (u, a) => deleteSession(u, str(a, "id")),
    saturn_get_messages: async (u, a) => getMessages(u, str(a, "sessionId")),

    /** Saturn Agent's own builtin tools, saved exactly like an MCP server's
     *  allowlist: the same `parseTools` trust boundary, the same
     *  `{name, access, enabled}` submission, the same tri-state. The list
     *  arrives whole, so a tool the client drops is simply off — and one it
     *  invents is discarded by `saturn.mergeTools`, both as it is stored and as
     *  it is read. */
    saturn_save_tools: async (u, a) => setSaturnTools(u, parseTools(str(a, "tools"))),

    // --- secrets ---

    /** The whole read path for the OpenRouter key: a boolean. The key itself
     *  never crosses the wire — that is the write-only convention. */
    has_openrouter_key: async (u) => has(u, Secret.OpenRouterKey),

    /** Blank keeps the stored key, `clear` removes it. */
    set_openrouter_key: async (u, a) => {
        const value = trimmedSecret(optStr(a, "value"), "Key too long");
        await set(u, Secret.OpenRouterKey, value, bool(a, "clear"));
    },

    /** The GitHub poller's PAT, same write-only convention. Optional for push,
     *  issue, pr and release — those poll public repos at the 60 req/hr
     *  unauthenticated budget instead of 5,000. **Required for `github-star`**,
     *  which cannot 304 and would overrun that budget on its own. */
    has_github_pat: async (u) => has(u, Secret.GithubPat),

    set_github_pat: async (u, a) => {
        const value = trimmedSecret(optStr(a, "value"), "Token too long");
        await set(u, Secret.GithubPat, value, bool(a, "clear"));
        // Not in the Rust, which re-read the Keychain on its next pass (up to
        // 30s, or 300s under X-Poll-Interval). The only wake the poller has is
        // the subscription feed's; it is debounced, and also nudges the other
        // two transports, which costs one feed scan.
        subscriptionsChanged();
    },

    /** The Anthropic API key — the same write-only shape as the OpenRouter
     *  one. Not validated upstream on write: a bad key surfaces on first use. */
    has_anthropic_key: async (u) => has(u, Secret.AnthropicKey),

    set_anthropic_key: async (u, a) => {
        const value = trimmedSecret(optStr(a, "value"), "Key too long");
        await set(u, Secret.AnthropicKey, value, bool(a, "clear"));
    },

    // --- models ---

    /**
     * The model picker's catalogue, grouped by provider.
     *
     * **A provider that is not connected is absent from the list** — that IS the
     * "don't render a section you can't use" rule, so no caller branches on
     * credentials. An empty list means nothing is connected at all (the toolbox
     * hints at settings); an entry whose `models` is empty means connected but
     * the fetch failed, which falls back to the blank model chip.
     */
    list_models: async (u): Promise<ProviderModels[]> => {
        const keys = await Promise.all(PROVIDERS.map((p) => get(u, providerSecret(p))));
        // concurrently, in PROVIDERS order; a failed fetch is [], not an error:
        // connected-but-empty is a distinct UI state
        const groups = PROVIDERS.flatMap((p, i) => {
            const key = keys[i];
            return key === null ? [] : [{ p, models: providerModels(p, key).catch((): Model[] => []) }];
        });
        const [builtin, custom] = await Promise.all([
            Promise.all(groups.map(async ({ p, models }) => ({ provider: p.id, label: p.name, models: await models }))),
            customModels(u),
        ]);
        return [...builtin, ...custom];
    },

    /** The Settings provider grid: one tile per provider, in PROVIDERS order,
     *  connected when a key is stored. Never fetches a catalogue. */
    provider_status: async (u): Promise<ProviderStatus[]> =>
        Promise.all(PROVIDERS.map(async (p) => ({ id: p.id, name: p.name, enabled: await has(u, providerSecret(p)) }))),

    // --- registry ---

    list_registry: async (u) => getUserRegistry(u),

    save_mcp_server: async (u, a) =>
        saveMcpServer(
            u,
            optStr(a, "id"),
            str(a, "name"),
            str(a, "serverUrl"),
            str(a, "authToken"),
            bool(a, "clearToken"),
            str(a, "tools"),
        ),

    /** A model provider the user defines: a base URL, which of the two APIs it
     *  speaks, and a write-only key (blank keeps, `clearKey` removes). Deleted
     *  through `delete_registry_entry`, like every registry row. */
    save_model_provider: async (u, a) =>
        saveProvider(
            u,
            optStr(a, "id"),
            str(a, "name"),
            str(a, "baseUrl"),
            str(a, "spec"),
            str(a, "apiKey"),
            bool(a, "clearKey"),
        ),

    save_skill: async (u, a) =>
        saveEntry(u, "skill", optStr(a, "id"), str(a, "name"), str(a, "emoji"), str(a, "description")),

    /** The browser reads the file and sends its name and text — the server never
     *  reads a path the user names (contract §5). */
    import_skill: async (u, a) => importSkill(u, str(a, "filename"), str(a, "text")),

    save_memory_store: async (u, a) =>
        saveEntry(u, "memory", optStr(a, "id"), str(a, "name"), str(a, "emoji"), str(a, "description")),

    save_variable: async (u, a) =>
        saveVariable(u, optStr(a, "id"), str(a, "name"), str(a, "value"), bool(a, "clearValue"), bool(a, "secret")),

    delete_registry_entry: async (u, a) => deleteEntry(u, str(a, "id")),

    /**
     * Connects to an MCP server and merges its advertised tools into the stored
     * allowlist. Returns the merged tool count.
     *
     * A 401 with no *manual* token starts the interactive OAuth flow — and that
     * is the one place this differs from main.rs, which ran the whole flow
     * inline over a loopback redirect. Here it returns `{ authorizeUrl }`: the
     * browser navigates there, and app/api/mcp/oauth/callback finishes the job
     * (exchange, store, discover, merge). That keeps Connect one button for both
     * kinds of server, and is also the only way back from a revoked grant.
     */
    discover_mcp_tools: async (u, a) => {
        const entry = await mcpSecrets(u, str(a, "id"));
        if (!entry) throw new Error("Not found");
        const [token] = await freshMcpToken(u, entry);
        let discovered;
        try {
            discovered = await discoverTools(entry.serverUrl, token);
        } catch (e) {
            // a 401 while holding the user's *manual* token is the server
            // rejecting that token, not an invitation to authorize. A 401 on an
            // OAuth token means the grant is gone — re-authorizing is the whole
            // way back, since nothing else clears a stale set.
            if (e instanceof McpAuthRequired && entry.authToken === null) {
                return { authorizeUrl: await beginMcpConnect(u, entry.id, e.challenge) };
            }
            throw e;
        }
        const merged = mergeTools(entry.tools, discovered);
        await setMcpTools(u, entry.id, merged);
        return merged.length;
    },

    // --- memory ---

    list_memory_items: async (u, a) => listMemoryItems(u, str(a, "entryId"), str(a, "q")),
    count_memory_items: async (u) => countMemoryItems(u),
    /** `id` is `MemoryItemRow.id`. */
    delete_memory_item: async (u, a) => deleteMemoryItem(u, str(a, "id")),
    /** Empties a store without deleting it. The store's own row stays, so every
     *  node wired to it keeps resolving. */
    wipe_memory_store: async (u, a) => wipeMemoryStore(u, checkId(str(a, "entryId"))),

    // --- new with the web port ---

    // --- computers (docs/computers.md) ---

    /** Which of tailscale, tailscaled and ssh this server lacks. */
    computers_available: async () => available(),

    has_tailnet_key: async (u) => has(u, Secret.TailnetKey),

    /** Write-only like every key: blank keeps, `clear` removes. Either way the
     *  user's running tailnet stops, so the next call joins with what is stored. */
    set_tailnet_key: async (u, a) => {
        const key = trimmedSecret(optStr(a, "key"), "Key too long");
        if (key && !/^tskey-[A-Za-z0-9_-]+$/.test(key)) throw new Error("That isn't a Tailscale auth key (tskey-…)");
        await set(u, Secret.TailnetKey, key, bool(a, "clear"));
        stopTailnet(u);
        return null;
    },

    list_tailnet_machines: async (u) => machines(u),

    /** Returns `{ runId }` at once; progress streams as `computer-setup`. */
    setup_computer: async (u, a) => {
        const id = optStr(a, "id");
        return startSetup(u, {
            dns: str(a, "dns"),
            sshUser: str(a, "sshUser"),
            password: str(a, "password"),
            id: id === null ? null : checkId(id),
        });
    },

    save_computer: async (u, a) => {
        await saveComputer(u, checkId(str(a, "id")), {
            name: str(a, "name"),
            emoji: str(a, "emoji"),
            description: str(a, "description"),
            sessions: json(a, "sessions"),
            screen: bool(a, "screen"),
            shell: bool(a, "shell"),
            limits: json(a, "limits"),
        });
        return null;
    },

    /** Wipes every session's browser profile and restarts the displays. */
    reset_computer: async (u, a) => {
        await daemonJson(u, checkId(str(a, "id")), "POST", "/reset", {});
        return null;
    },

    /** The configured sessions, each with what the daemon reports and whether a
     *  use_computer task holds it (computerLoop.ts keeps that lock on
     *  globalThis). An unreachable computer is `online: false`, not an error. */
    computer_status: async (u, a) => {
        const id = checkId(str(a, "id")).toLowerCase();
        const { config } = await computerRow(u, id);
        const live = await daemonJson(u, id, "GET", "/status", undefined, 10_000).catch(() => null);
        const running = new Set(
            ((live as { sessions?: { name?: unknown; running?: unknown }[] } | null)?.sessions ?? [])
                .filter((s) => s?.running === true)
                .map((s) => s.name),
        );
        const busy = (globalThis as { __saturnComputerBusy?: Set<string> }).__saturnComputerBusy;
        return {
            online: live !== null,
            sessions: config.sessions.map((name) => ({
                name,
                running: running.has(name),
                busy: busy?.has(`${id}:${name}`) ?? false,
            })),
        };
    },

    computer_screen: async (u, a) => {
        const jpeg = await daemonScreen(u, checkId(str(a, "id")), str(a, "session"));
        return `data:image/jpeg;base64,${jpeg.toString("base64")}`;
    },

    // --- new with the web port ---

    /** The `event:webhook` node's public URL, minting its secret on first call. */
    webhook_url: async (u, a) => webhookUrl(u, str(a, "workflowId")),

    /** The webhook popover's "regenerate": a fresh secret, so a leaked URL stops working at once. */
    rotate_webhook_secret: async (u, a) => rotateWebhookSecret(u, str(a, "workflowId")),
};
