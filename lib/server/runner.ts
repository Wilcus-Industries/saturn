// Run execution + the cron scheduler. Port of the desktop app's runner.rs, which
// ported executeWorkflowRun, executeAgentTurn, executeMcpTool and
// runDueWorkflows (lib/runner.server.ts) and startScheduler
// (lib/scheduler.server.ts).
//
// This is also where the interpreter's effects are wired to the real clients —
// `integrations.execute`, `models.chatComplete`, `mcp.callTool` /
// `memory.executeMemoryTool`, `computerLoop.useComputer` (a computer chip's
// use_computer, on the calling agent's own model), and the chat store. The seam stays a
// parameter rather than a hard-coded call so the golden fixtures keep driving
// the same walk with deterministic stubs.
//
// Everything is per user: the registry read, the variable lookup, the model
// key, every run row and every event. A run was a std thread blocking on
// reqwest; it is now an awaited async function, and the run's AbortSignal is
// what the cancel flag was. Console lines stream to the owner's browsers over
// the bus as they are produced, not batched at the end.
//
// Cron matching lives in lib/cron.ts (`cronMatches`, `isValidCron`), not a
// cron package, on purpose: it deliberately ANDs day-of-month with day-of-week
// where standard cron ORs them (the visual builder never restricts both), and
// it accepts only the grammar that builder emits. A package would silently
// disagree on exactly that rule. Schedules are evaluated in UTC.

import { ALL_TOOLS, CUSTOM_MODEL_PREFIX, MAX_GRANTED_SKILLS, MAX_GRANTED_TOOLS, USE_COMPUTER } from "@/lib/agent";
import { cronMatches } from "@/lib/cron";
import type { ConsoleLine } from "@/lib/ipc";
import { canCallTool, type ComputerConfig, customSlug, UUID_RE } from "@/lib/registry";
import { describeImage, type Request, type Turn } from "@/lib/server/agent";
import { emit as busEmit } from "@/lib/server/bus";
// renamed so react-hooks/rules-of-hooks does not read it as a React hook
import { useComputer as runComputerTask } from "@/lib/server/computerLoop";
import { db } from "@/lib/server/db";
import { samplePayload } from "@/lib/server/events";
import { execute } from "@/lib/server/integrations";
import { type Effects, runWorkflow } from "@/lib/server/interpreter";
import { callTool, McpAuthRequired } from "@/lib/server/mcp";
import { executeMemoryTool, memoryToolSpecs } from "@/lib/server/memory";
import { chatComplete, type ModelCred } from "@/lib/server/models";
import type { ToolSpec } from "@/lib/server/openrouter";
import { ANTHROPIC, customProvider, type Provider, resolveModel, validModelId } from "@/lib/server/providers";
import {
    buildUserCatalog,
    type Entry,
    freshMcpToken,
    getProvider,
    getUserRegistry,
    mcpSecrets,
    variableLookup,
} from "@/lib/server/registry";
import { history, recordExchange, sessionCatalog } from "@/lib/server/saturn";
import { get, Secret } from "@/lib/server/secrets";
import { claimWorkflow, finishRun, insertRun, type RunTrigger, type Workflow } from "@/lib/server/store";
import { errMsg } from "@/lib/server/util";
import { isWorkflowGraph } from "@/lib/server/workflow";
import type { WorkflowGraph } from "@/lib/workflow";

const MAX_RUNS_PER_TICK = 25;
// duplicate-tick protection: a catch-up burst or a stray second tick for the
// same minute must be a no-op, not a second run
const CLAIM_GUARD_S = 50;
const MAX_CATCHUP_MINUTES = 5; // a long sleep must not burst-fire history
const MINUTE_MS = 60_000;
const MAX_LOG_LINES = 300;
const MAX_LOG_LINE_CHARS = 2_000;
/** Per-port sample cap for the `run-value` events. Deliberately NOT
 *  `MAX_LOG_LINE_CHARS`: these feed the designer's extract path-picker, which
 *  JSON.parses them, and every real event payload is longer than 2 000 chars —
 *  cutting there would leave the picker with nothing to walk. This is the
 *  picker's own MAX_SAMPLE_CHARS, so the cap costs nothing it was going to use.
 *  No "… (truncated)" marker either: a marker is not a JSON suffix. */
const MAX_SAMPLE_CHARS = 500_000;
/** The model writes this argument blob, so it is bounded before it is parsed. */
const MAX_TOOL_INPUT = 65_536;
/** The system prompt is graph-authored and re-sent on every turn of the loop. */
const MAX_SYSTEM_PROMPT = 8192;
/** Model output kept per turn. Bounds what one reply can push into the
 *  transcript the next turn re-sends, and into the run log. */
const MAX_MODEL_CONTENT = 20_000;
/** A generated-image data URL (~3 MB decoded). An image over this is dropped,
 *  and the agent loop falls back to text with a warning. */
const MAX_IMAGE_DATA_URL = 4_194_304;

// --- the effects -------------------------------------------------------------

/** The account a provider's key is stored under. Also what `list_models` and
 *  `provider_status` check, so "connected" means exactly "modelKey succeeds". */
export const providerSecret = (p: Provider): Secret =>
    p.id === ANTHROPIC.id ? Secret.AnthropicKey : Secret.OpenRouterKey;

/**
 * The credential for a chat call: which provider serves `slug`
 * (`providers.resolveModel`), the model id that goes on its wire, and the
 * user's own key for that provider. BYOK — no platform key, no credits ledger,
 * no fallback to the other provider — so a missing key is a user-facing error
 * here, at the point of use. A `custom:` slug names a provider row the user
 * added: its key is that row's own (`Secret.ProviderKey`) and goes to that
 * row's base URL only. This is the only read of a model key for a model
 * call; `list_models` reads the Anthropic key once to fetch that key's own
 * catalogue. Memory search is a local full-text index and needs none.
 */
export async function modelKey(userId: string, slug: string): Promise<ModelCred> {
    // A provider the user added. Decided on the prefix alone and never handed
    // to `resolveModel`, whose catch-all would send a slug that fails to parse
    // to OpenRouter on the OpenRouter key. The row is read with `user_id`, so
    // another user's provider id reads like a deleted one.
    if (slug.startsWith(CUSTOM_MODEL_PREFIX)) {
        const custom = customSlug(slug);
        const row = custom && (await getProvider(userId, custom.id));
        const customKey = row && (await get(userId, Secret.ProviderKey(custom.id)));
        if (!custom || !row || !customKey) {
            throw new Error("no connected provider for this model: connect one in settings");
        }
        return { provider: customProvider(row.name, row.baseUrl, row.spec), model: custom.model, key: customKey };
    }
    const { provider, model } = resolveModel(slug);
    const key = await get(userId, providerSecret(provider));
    if (key === null) throw new Error("no connected provider for this model: connect one in settings");
    return { provider, model, key };
}

const writeMismatch = (name: string) =>
    `the server declares "${name}" write-capable but it's granted read-only — allow read+write in settings`;

/** The model wrote `input`; anything that is not a JSON *object* is refused
 *  before it can reach a server or a computer (an array or a scalar is not
 *  arguments). Blank is `{}`. */
function toolArgs(input: string): Record<string, unknown> {
    if (input.length > MAX_TOOL_INPUT) throw new Error("input too long");
    if (!input.trim()) return {};
    let parsed: unknown = null;
    try {
        parsed = JSON.parse(input);
    } catch {
        // falls through to the shape error below
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error('input must be a JSON object, e.g. {"symbol":"NVDA"}');
    }
    return parsed as Record<string, unknown>;
}

/** One MCP tool call for a workflow run (`executeMcpTool`). Throws the message
 *  the console, the run log and the model render. */
export async function executeMcpTool(userId: string, entryId: string, toolName: string, input: string): Promise<string> {
    if (!UUID_RE.test(entryId)) throw new Error("invalid entry id");
    if (!toolName) throw new Error("no tool selected");
    if (input.length > MAX_TOOL_INPUT) throw new Error("input too long");

    const entry = await mcpSecrets(userId, entryId);
    if (!entry) throw new Error("MCP server not found");
    const tool = entry.tools.find((t) => t.name === toolName);
    if (!tool?.enabled) throw new Error(`tool "${toolName}" is not enabled`);
    if (!canCallTool(tool)) throw new Error(writeMismatch(toolName));
    const args = toolArgs(input);

    const [token] = await freshMcpToken(userId, entry);
    try {
        return await callTool(entry.serverUrl, toolName, args, token);
    } catch (e) {
        // deliberately not `beginAuthorize` here: a run is the wrong place to
        // start an interactive authorization and wait on a human. Connect is
        // where authorization happens, and a scheduled run at 3am gets a failed
        // step instead of a consent page nobody is there to click
        if (e instanceof McpAuthRequired) throw new Error("authorization required — connect the server in settings");
        throw e;
    }
}

/** The `tool` effect: an agent's granted-tool call, routed to the user's memory
 *  store or to its MCP server. `isMemory` is decided by the interpreter (the
 *  decoded call's entryId is the attached store's id), never re-derived here. */
export function executeTool(
    userId: string,
    isMemory: boolean,
    entryId: string,
    toolName: string,
    input: string,
): Promise<string> {
    if (isMemory) return executeMemoryTool(userId, entryId, toolName, input);
    return executeMcpTool(userId, entryId, toolName, input);
}

/**
 * One LLM turn of an agent node's loop (`executeAgentTurn`): resolve grants
 * against the registry, inject skill instructions **by id** (never
 * caller-supplied text), call the model on the user's own key. A failure is a
 * `{ error }` value, never a throw.
 *
 * `rows` is read once per run rather than per turn. The hosted version re-read
 * it behind a TTL cache, so it was already stale within a run.
 */
export async function executeAgentTurn(userId: string, rows: Entry[], req: Request): Promise<Turn> {
    try {
        return await agentTurn(userId, rows, req);
    } catch (e) {
        return { error: errMsg(e) };
    }
}

async function agentTurn(userId: string, rows: Entry[], req: Request): Promise<Turn> {
    if (!validModelId(req.model)) throw new Error("invalid model id");
    if (req.system.length > MAX_SYSTEM_PROMPT) throw new Error("system prompt too long");
    if (req.skillIds.length > MAX_GRANTED_SKILLS) throw new Error("too many skills");
    if (!req.skillIds.every((id) => UUID_RE.test(id))) throw new Error("invalid skill id");
    if (req.memoryId !== null && !UUID_RE.test(req.memoryId)) throw new Error("invalid memory store");
    if (req.tools.length > MAX_GRANTED_TOOLS) throw new Error("too many tools");

    // Resolve grants against the registry — reject outright on any mismatch
    // instead of silently dropping (a granted-but-unavailable tool is a
    // misconfiguration the user must see, not something the model should
    // hallucinate around). `executeMcpTool` re-checks at execution time.
    //
    // A server chip (toolName == ALL_TOOLS) is the exception: it expands to
    // every enabled + callable tool minus the node's exclude selection,
    // silently skipping off, write-mismatched or excluded ones — "all the tools
    // that are usable", never an error. Stale excluded names simply never match.
    const specs: ToolSpec[] = [];
    const seen = new Set<string>(); // "<entry>:<tool>", across chips
    for (const grant of req.tools) {
        const row = rows.find((r) => r.id === grant.entryId && r.kind === "mcp");
        // a computer chip's grant (an MCP tool that merely shares the name
        // resolves through its own row below)
        if (grant.toolName === USE_COMPUTER && !row) {
            const pc = rows.find((r) => r.id === grant.entryId && r.kind === "computer");
            if (!pc?.computer) throw new Error("computer not found");
            if (!seen.has(`${pc.id}:${USE_COMPUTER}`)) specs.push(computerSpec(pc.id, pc.name, pc.computer));
            seen.add(`${pc.id}:${USE_COMPUTER}`);
            continue;
        }
        if (grant.toolName === ALL_TOOLS) {
            if (!row) throw new Error("MCP server not found");
            for (const tool of row.tools) {
                if (!tool.enabled || !canCallTool(tool) || grant.exclude.includes(tool.name)) continue;
                const key = `${grant.entryId}:${tool.name}`;
                if (seen.has(key)) continue;
                seen.add(key);
                specs.push({
                    toolRef: { entryId: grant.entryId, toolName: tool.name, exclude: [] },
                    description: tool.description ?? null,
                    params: tool.params ?? null,
                });
            }
            continue;
        }
        const tool = row?.tools.find((t) => t.name === grant.toolName);
        if (!tool?.enabled) throw new Error(`tool "${grant.toolName}" is not enabled`);
        if (!canCallTool(tool)) throw new Error(writeMismatch(grant.toolName));
        const key = `${grant.entryId}:${grant.toolName}`;
        if (seen.has(key)) continue;
        seen.add(key);
        specs.push({ toolRef: grant, description: tool.description ?? null, params: tool.params ?? null });
    }
    // one general-server chip is a single edge but expands past the grant cap
    specs.length = Math.min(specs.length, MAX_GRANTED_TOOLS);

    let system = req.system;
    for (const id of req.skillIds) {
        const row = rows.find((r) => r.id === id && r.kind === "skill");
        if (!row) throw new Error("skill not found");
        system += `\n\n## Skill: ${row.name}\n${row.description}`;
    }
    // A missing memory store is rejected outright, never silently dropped — a
    // granted-but-gone resource is a misconfiguration the user must see. Its
    // tools are prepended AFTER the MAX_GRANTED_TOOLS truncation above, so they
    // always survive the cap AND sit at the head: head position reserves the
    // clean wire names (buildToolDefs renames the later collider, not the
    // first). With memory attached an agent gets at most 17 MCP tools.
    if (req.memoryId !== null) {
        const row = rows.find((r) => r.id === req.memoryId && r.kind === "memory");
        if (!row) throw new Error("memory store not found");
        system += `\n\n## Memory: ${row.name}\n${row.description}\nSearch before answering questions that may involve prior context; save durable facts (not transcripts); forget stale items by id.`;
        specs.unshift(...memoryToolSpecs(req.memoryId));
    }

    const cred = await modelKey(userId, req.model);
    const { content, toolCalls, images, native } = await chatComplete(cred, {
        model: req.model,
        system,
        messages: req.messages,
        tools: specs,
        outputImage: req.outputImage,
        // image output is single-turn — reasoning does not apply
        reasoning: req.outputImage ? null : req.reasoning,
    });

    // the image rides its own field so the content cap never touches the data
    // URL; an oversized one is dropped and the loop falls back to text
    const image = req.outputImage ? (images.find((u) => u.length <= MAX_IMAGE_DATA_URL) ?? null) : null;
    // `native` (the provider's verbatim reply, thinking blocks included) rides
    // back untouched so the loop can replay it on the next turn; absent, not
    // undefined, when the provider sets none
    return {
        content: content.slice(0, MAX_MODEL_CONTENT),
        toolCalls,
        image,
        ...(native !== undefined ? { native } : {}),
    };
}

/** The one `use_computer` tool a computer chip grants. The description names
 *  the computer so two granted computers read apart; buildToolDefs prefixes the
 *  second one's wire name with its entry id, so they decode apart too. */
function computerSpec(id: string, name: string, c: ComputerConfig): ToolSpec {
    const can = [c.screen && "see its screen and drive its Chromium browser", c.shell && "run shell commands"]
        .filter(Boolean)
        .join(" and ");
    return {
        toolRef: { entryId: id, toolName: USE_COMPUTER, exclude: [] },
        description: `Hand a task to the computer "${name}", a Linux machine that can ${can || "do nothing (screen and shell are both off)"}. It works the task on its own and returns a plain-text answer.`,
        params: [
            { name: "task", type: "string", required: true, description: "what to do, in plain language, with everything needed to finish it" },
            {
                name: "session",
                type: "string",
                required: false,
                description: `the persistent session to work in, one of: ${c.sessions.join(", ")} (default ${c.sessions[0]})`,
            },
        ],
    };
}

// --- one run -----------------------------------------------------------------

/**
 * Executes one workflow as `userId` and persists its `workflow_run` row.
 * Resolves when the run finishes, to the run id; console lines stream to the
 * owner's browsers as `run-log` events as they are produced.
 *
 * `eventPayloads`: node id → the trigger payload JSON that node's value port
 * hands the graph. Only the event path seeds this; cron passes null, and a
 * manual (designer test) run seeds itself below. An event node with no entry
 * evaluates to "".
 *
 * `signal`: the designer's stop button, or the chat's when the run was started
 * by the `run_workflow` tool. A cron or event run has no UI to press either from
 * and passes null. Cooperative, as the flag was: an in-flight request finishes
 * before the walk unwinds with "run stopped".
 *
 * `quiet`: the Rust's `app: None` — no event at all (`run-log`, `run-value`,
 * `run-finished`, `saturn-delta`/`saturn-done`, `data-changed`). The
 * `run_workflow` tool passes it: its run is "manual", and the designer's own
 * test run listens for exactly that trigger, so a chat-started run would
 * otherwise end the designer's run early. The chat reads the console back off
 * the persisted row instead.
 *
 * Throws (before any `run-finished`) only when the graph is malformed or the
 * run row cannot be written.
 */
export async function executeRun(
    userId: string,
    wf: Workflow,
    trigger: RunTrigger,
    entryNodeIds: string[] | null,
    eventPayloads: Map<string, string> | null,
    signal: AbortSignal | null,
    quiet = false,
): Promise<string> {
    const emit: typeof busEmit = quiet ? () => {} : busEmit;
    // ponytail: `isWorkflowGraph` is the save-time gate, stricter than the
    // serde shape the Rust walked (it also wants x/y and no dangling edges);
    // every stored graph passed it, so they agree on real rows. Swap in
    // workflow.ts's lenient `asGraph` if it is ever exported.
    if (!isWorkflowGraph(wf.graph)) throw new Error("workflow graph is malformed");
    const graph = wf.graph as WorkflowGraph;
    // A designer test run seeds every event node with its canned sample so a
    // payload → extract chain walks realistic data. Built here rather than
    // passed in from the browser: the samples come from the same builders the
    // transports dispatch through (`events.samplePayload`), so what a test run
    // sees cannot drift from what a real delivery sends.
    if (eventPayloads === null && trigger === "manual") {
        eventPayloads = new Map();
        for (const n of graph.nodes) {
            const sample = samplePayload(n.type);
            if (sample !== null) eventPayloads.set(n.id, sample);
        }
    }
    const runId = await insertRun(userId, wf.id, trigger);
    // a run that nobody asked for has just appeared in the history — nudge any
    // open page. Manual runs already have a caller that will refetch.
    if (!quiet) dataChanged(userId, trigger);

    // One registry read per run feeds both the chip overlay (so an `mcp:…` node
    // renders as itself rather than "(deleted)") and every agent turn's grant
    // resolution. A read failure is not fatal: the walk still runs, chips just
    // resolve as missing, which is the safe direction.
    const rows = await getUserRegistry(userId).catch(() => [] as Entry[]);
    const catalog = buildUserCatalog(rows);
    // chat chips come from `saturn_session`, not the registry — a fourth source
    // of catalog entries, merged everywhere `byKey` is built. Only THIS user's
    // sessions resolve, which is what makes the chat ids the interpreter hands
    // `history` / `record` below ids this user owns (the
    // interpreter's `singleGrant` refuses a chip with no live catalog entry).
    for (const [k, v] of await sessionCatalog(userId)) catalog.set(k, v);
    // Plaintext variable resolution happens ONLY here, at the point of
    // consumption. Without this lookup every `{{var:<uuid>}}` reaches the sender
    // literally and each sender's own validator rejects it.
    const lookup = variableLookup(userId);
    const effects: Effects = {
        send: (provider, config, message) => execute(provider, config, message, lookup, signal),
        model: (req) => executeAgentTurn(userId, rows, req),
        // a computer row's use_computer runs its inner loop on the calling
        // agent's own model; modelKey stays the only key path
        tool: async (isMemory, entryId, toolName, input, model) =>
            toolName === USE_COMPUTER && rows.some((r) => r.id === entryId && r.kind === "computer")
                ? runComputerTask(userId, entryId, toolArgs(input), await modelKey(userId, model), signal)
                : executeTool(userId, isMemory, entryId, toolName, input),
        // the `agent` node's session port: a chat chip's prior turns in, this
        // run's exchange back out. Same store the chat reads, so a persisted
        // agent conversation is readable — and answerable — in the app.
        history: (sessionId) => history(userId, sessionId),
        record: (sessionId, prompt, reply) => recordExchange(userId, sessionId, prompt, reply),
    };

    // capped log capture — lines past the cap are counted, not stored; the last
    // error is tracked incrementally so truncation cannot lose it
    const log: ConsoleLine[] = [];
    let dropped = 0;
    let lastError = "";
    const onLine = (line: ConsoleLine) => {
        // An image line is a data:image/… URL the designer console renders as
        // an <img>, so it goes out whole: the char cap would corrupt the base64.
        // A print node renders any value starting with data:image/, so what
        // bounds it is every value source's own cap: MAX_IMAGE_DATA_URL on a
        // model's image, the interpreter's MAX_VALUE_CHARS on a concat chain,
        // the response caps on http and MCP results.
        const isImage = line.kind === "image";
        const text = isImage ? line.text : line.text.slice(0, MAX_LOG_LINE_CHARS);
        // `trigger` rides along on all three run events so the designer can tell
        // its own test run from a cron or event run that happens to be streaming
        // on the same channel. Filtering on `runId` alone cannot: `test_run`
        // returns before the run row exists, so the id is unknown until the
        // first line arrives, and "first id wins" latches whichever run spoke
        // first — possibly the background one.
        emit(userId, "run-log", { runId, trigger, kind: line.kind, text });
        // never persist an image data URL — the char cap would corrupt the
        // base64 and bloat the stored log; keep a description instead
        const stored: ConsoleLine = isImage ? { kind: "info", text: describeImage(text) } : { kind: line.kind, text };
        if (stored.kind === "error") lastError = stored.text;
        if (log.length >= MAX_LOG_LINES) {
            dropped++;
            return;
        }
        log.push(stored);
    };

    let samples: [string, string, string][] = [];
    let crashed = false;
    try {
        samples = await runWorkflow(graph, entryNodeIds, eventPayloads, catalog, onLine, effects, signal);
    } catch (e) {
        // the Rust's panicked worker: a bug, not a node failure
        console.error(`[run] ${runId} crashed:`, e);
        crashed = true;
    }

    // Per-port samples for the designer's extract path-picker. Emitted after the
    // walk rather than streamed: the picker reads them only when it opens, which
    // is necessarily after the run, and the designer keeps them keyed
    // "nodeId:portId" — so last-writer-wins is the state it ends up in either
    // way. A Map keeps first-insertion order on overwrite, which is exactly that
    // dedup: one event per port, not per evaluation (up to MAX_STEPS of them).
    // Every `run-value` precedes `run-finished`.
    const byPort = new Map<string, [string, string, string]>();
    for (const s of samples) byPort.set(`${s[0]}:${s[1]}`, s);
    for (const [nodeId, portId, text] of byPort.values()) {
        emit(userId, "run-value", { runId, trigger, nodeId, portId, text: text.slice(0, MAX_SAMPLE_CHARS) });
    }
    if (dropped > 0) log.push({ kind: "info", text: `(${dropped} lines truncated)` });

    // the interpreter *returns* after emitting its abort error line, so the
    // presence of an error line (not just a crash) decides the status
    const failed = crashed || lastError !== "";
    const status = failed ? "error" : "success";
    const error = crashed ? "run failed" : lastError;
    await finishRun(userId, runId, status, error, log);
    emit(userId, "run-finished", { runId, trigger, status, error });
    if (!quiet) dataChanged(userId, trigger);
    return runId;
}

/**
 * The one app-wide "something changed behind your back, refetch" signal, to the
 * run's owner only. No payload and no per-table channels: the pages that care
 * already refetch everything they render, and a background run is the only
 * thing that mutates without an RPC caller standing by to refetch for itself.
 *
 * Manual runs are excluded on purpose — `test_run`'s caller is the designer,
 * which is already following the run over `run-log`/`run-finished`, and firing
 * this too would make every page refetch twice.
 */
function dataChanged(userId: string, trigger: RunTrigger): void {
    if (trigger !== "manual") busEmit(userId, "data-changed", null);
}

// --- the tick ----------------------------------------------------------------

export type ScheduledWorkflow = Workflow & { user_id: string };

/**
 * Every active workflow that holds a schedule node, across ALL users, newest
 * edit first. A legitimate cross-user scan: one scheduler serves every account,
 * and each row carries its owner so the run executes as them. The jsonb
 * containment drops graphs that could never fire on a schedule before their
 * (largest-in-the-database) graph column crosses the wire.
 */
export async function scheduledWorkflows(): Promise<ScheduledWorkflow[]> {
    // explicit columns: `webhook_secret` must never ride along into a Workflow
    const { rows } = await db.query<ScheduledWorkflow>(
        `select id, user_id, name, emoji, description, graph, active, last_run_at, created_at, updated_at
           from workflow
          where active and graph->'nodes' @> '[{"type":"schedule"}]'
          order by updated_at desc`,
    );
    return rows;
}

/** Workflow ids with a cron run in flight. In the Rust a tick joined its run
 *  threads before the next one started, so a workflow never overlapped its own
 *  scheduled run; ticks no longer wait (one user's slow run must not hold up
 *  everyone's schedule), so this keeps that guarantee. Keyed by the globally
 *  unique workflow id. */
const inFlight = new Set<string>();

/**
 * Runs every active workflow whose schedule node matches the UTC minute
 * containing `atMs`, each as its owner and concurrently — one slow HTTP node
 * must not stall its siblings or another user's runs. Resolves when they have
 * all finished, to [due, ran]: ran is lower when the claim guard rejects a
 * workflow that already ran inside the guard window, or its previous scheduled
 * run is still going.
 *
 * `candidates` defaults to the cross-user scan; tests pass their own users'
 * rows, because other suites share the database and their workflows must not
 * be run by this one.
 */
export async function runDueWorkflows(
    atMs: number,
    candidates?: ScheduledWorkflow[],
): Promise<[due: number, ran: number]> {
    const workflows = candidates ?? (await scheduledWorkflows().catch(() => []));
    // match once and carry the node ids through — a workflow may hold several
    // schedule nodes with different crons, and only the matching ones fire
    const matched: [ScheduledWorkflow, string[]][] = [];
    for (const w of workflows) {
        if (!w.active || !isWorkflowGraph(w.graph)) continue;
        const ids = (w.graph as WorkflowGraph).nodes
            .filter((n) => n.type === "schedule" && cronMatches((n.config.cron ?? "").trim(), atMs))
            .map((n) => n.id);
        if (ids.length > 0) matched.push([w, ids]);
    }

    // MAX_RUNS_PER_TICK was a per-install cap, i.e. per user — applied per owner
    // so one account's many workflows cannot starve everyone else's.
    // ponytail: there is no global concurrency cap — N users can start N×25
    // runs in one minute. A process-wide semaphore around `executeRun` here
    // (queueing, not dropping, past a limit) is what would add one.
    const perUser = new Map<string, number>();
    const runs: Promise<void>[] = [];
    for (const [wf, entryNodeIds] of matched) {
        const n = perUser.get(wf.user_id) ?? 0;
        if (n >= MAX_RUNS_PER_TICK) continue;
        perUser.set(wf.user_id, n + 1);
        if (inFlight.has(wf.id)) continue;
        // one conditional UPDATE is the atomic claim, so two ticks (a catch-up
        // replay, a stray second process) cannot both run this minute
        if (!(await claimWorkflow(wf.user_id, wf.id, CLAIM_GUARD_S).catch(() => false))) continue;
        inFlight.add(wf.id);
        runs.push(
            executeRun(wf.user_id, wf, "cron", entryNodeIds, null, null)
                .then(
                    () => {},
                    (e) => console.error(`[scheduler] run of ${wf.id} failed:`, errMsg(e)),
                )
                .finally(() => inFlight.delete(wf.id)),
        );
    }
    await Promise.all(runs);
    return [matched.length, runs.length];
}

const g = globalThis as typeof globalThis & { __saturnScheduler?: boolean };

/**
 * Self-arming per-minute tick, aligned just past :00. A tick only dispatches —
 * it does not wait for its runs — so the next one is armed at once and ticks
 * never overlap. A stalled event loop or a suspended host skips minutes; the
 * last processed minute is tracked and each missed one is replayed (capped) so
 * a sparse cron like "0 9 * * *" recovers. Tight crons collapse: the claim guard
 * turns the retro burst into one run.
 *
 * Idempotent per process (a globalThis flag, so dev HMR re-evaluating this
 * module does not start a second timer), and the timer is unref'd so it never
 * holds the process open on its own.
 */
export function startScheduler(): void {
    if (g.__saturnScheduler) return;
    g.__saturnScheduler = true;
    // the boot minute counts as handled — nothing before this process ran
    let lastMinute = Date.now() - (Date.now() % MINUTE_MS);
    const arm = () => {
        // +250ms past :00 absorbs timer drift either side of the boundary
        setTimeout(tick, MINUTE_MS - (Date.now() % MINUTE_MS) + 250).unref();
    };
    const tick = () => {
        const nowMinute = Date.now() - (Date.now() % MINUTE_MS);
        const from = Math.max(lastMinute + MINUTE_MS, nowMinute - MAX_CATCHUP_MINUTES * MINUTE_MS);
        for (let minute = from; minute <= nowMinute; minute += MINUTE_MS) {
            void runDueWorkflows(minute)
                .then(([due, ran]) => {
                    if (due > 0) console.log(`[scheduler] minute ${minute} due=${due} ran=${ran}`);
                })
                .catch((e) => console.error("[scheduler] tick failed:", errMsg(e)));
            lastMinute = minute;
        }
        arm();
    };
    arm();
}
