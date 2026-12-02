"use client";

import { useCallback, useMemo, useState } from "react";
import { Brain, Cubes, type IconType, Plug, Robot } from "@/app/dashboard/icons";
import { CUSTOM_MODEL_PREFIX } from "@/lib/agent";
import {
    CATALOG,
    CATALOG_BY_KEY,
    CATEGORY_STYLES,
    type CatalogEntry,
    entryStyles,
    MODEL_PRESET,
    type NodeCategory,
    STAR_EVENT_KEY,
} from "@/lib/workflow";
import type { Model, ProviderModels } from "./designer";
import EntryIcon from "./entryIcon";
import ModelLogo from "./modelLogo";
import type { VariableRow } from "./variableModal";

// the 9 catalog categories collapse into 4 selectable toolbox groups, each a
// tab icon at the top; only the active group renders below. `blocks`/`agents`
// map to CATEGORY_HEADING sections; `apps`/`models` render specially.
const GROUPS: { id: string; label: string; Icon: IconType }[] = [
    { id: "blocks", label: "Blocks", Icon: Cubes },
    { id: "apps", label: "Apps", Icon: Plug },
    { id: "agents", label: "Agents", Icon: Robot },
    { id: "models", label: "Models", Icon: Brain },
];

// section heading per catalog category for the standard (blocks/agents) render.
// saturn is headingless — the "agent" chip already sits under the "Agents"
// group tab, so an "agents" heading is pure redundancy.
const CATEGORY_HEADING: Partial<Record<NodeCategory, string>> = {
    events: "Events",
    logic: "Logic",
    data: "Data",
    saturn: "",
    mcp: "Tools",
    skill: "Skills",
    memory: "Memory",
    session: "Chats",
    computer: "Computers",
};
const BLOCKS_CATEGORIES: NodeCategory[] = ["events", "logic", "data"];
const AGENTS_CATEGORIES: NodeCategory[] = [
    "saturn",
    "mcp",
    "skill",
    "memory",
    "session",
    "computer",
];

// where a section's entries come from when it has none — chats are made by
// talking to Saturn, everything else is a settings row
const EMPTY_HINT: Partial<Record<NodeCategory, string>> = {
    session: "None yet — start a chat with Saturn Agent",
    computer: "None yet — add one in Computers",
};

type CategorySection = { category: NodeCategory; heading: string; entries: CatalogEntry[] };

// preset: chip-supplied initial node config + ghost label (per-model
// chips spawn a "model" node with config.model prefilled; preset: "1" marks
// the spawned node's name read-only)
type SpawnPreset = { config: Record<string, string>; label?: string };
type SpawnStart = (key: string, clientX: number, clientY: number, preset?: SpawnPreset) => void;

// the two reasons a chip greys out, doubling as its hover title
const ONE_EVENT = "One event per workflow — remove the existing one first";
// github-star is the only event that cannot poll unauthenticated: page 1 of
// /stargazers carries no ETag, so it spends ~120 requests/hour of a 60/hour
// anonymous budget and the 403 stalls every other GitHub watch. The poller
// skips it too (lib/server/github.ts, `pollable`).
const STAR_NEEDS_PAT = "Needs a GitHub token — add one in settings";

// what to do about a provider missing from list_models' array — it isn't
// connected, so it contributes no section at all (see ProviderModels)
const PROVIDER_HINT: Record<string, string> = {
    openrouter: "Add an OpenRouter key in settings to list models",
    anthropic: "Add an Anthropic API key in settings to list models",
};

// grid cell for one model: 48px logo circle over a truncated name
function ModelChip({
    model,
    onSpawnStart,
}: {
    model: Model;
    onSpawnStart: SpawnStart;
}) {
    // openrouter display names lead with the company ("OpenAI: GPT-4o") —
    // the logo already says it, so show only the model part in the cell.
    // Colon AND space: a bare colon is part of an id ("llama3:8b")
    const shortName = model.name.slice(model.name.indexOf(": ") + 1).trim();
    return (
        <div
            title={model.name}
            className={
                "flex touch-none cursor-grab flex-col items-center gap-1 py-1 transition-colors duration-200 hover:bg-foreground/5"
            }
            onPointerDown={(e) => {
                if (e.button !== 0) return;
                e.preventDefault();
                e.currentTarget.setPointerCapture(e.pointerId);
                onSpawnStart("model", e.clientX, e.clientY, {
                    config: { model: model.id, preset: MODEL_PRESET },
                    label: model.name,
                });
            }}
        >
            <span
                className={`flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-full border border-foreground/15 ${CATEGORY_STYLES.model.headerBg}`}
            >
                <ModelLogo slug={model.id} name={model.name} size={48} />
            </span>
            <span className={"line-clamp-2 w-full break-words text-center text-[10px] leading-tight"}>
                {shortName}
            </span>
        </div>
    );
}

// A custom provider whose model list could not be fetched: the user types the
// model id, and a chip for it appears to drag out like any listed model.
// `provider` is the section's id, `custom:<entry uuid>`, which is also the
// prefix of every slug on it.
function TypedModel({ provider, onSpawnStart }: { provider: string; onSpawnStart: SpawnStart }) {
    const [id, setId] = useState("");
    const typed = id.trim();
    return (
        <>
            <input
                value={id}
                onChange={(e) => setId(e.target.value)}
                placeholder={"Type a model id"}
                aria-label={"Model id"}
                spellCheck={false}
                autoComplete={"off"}
                className={
                    "border border-foreground/15 bg-transparent px-2 py-1 text-[10px] outline-none " +
                    "placeholder:text-gray-400 focus:border-foreground/40"
                }
            />
            {/* the server's MODEL_ID charset; anything else could never run */}
            {/^[\w.:/-]+$/.test(typed) && (
                <div className={"grid grid-cols-3 gap-1"}>
                    <ModelChip
                        model={{ id: `${provider}:${typed}`, name: typed, outputModalities: ["text"], supportsReasoning: false }}
                        onSpawnStart={onSpawnStart}
                    />
                </div>
            )}
        </>
    );
}

function Chip({
    entry,
    disabled,
    borderL,
    onSpawnStart,
    preset,
}: {
    entry: CatalogEntry;
    // why this chip can't be dragged out, or undefined when it can — the hover
    // title explains the grey-out in place of a section hint line
    disabled?: string;
    borderL: string;
    onSpawnStart: SpawnStart;
    preset?: SpawnPreset;
}) {
    const enabled = disabled === undefined;
    return (
        <div
            title={disabled}
            className={`flex touch-none items-center gap-2 border border-foreground/15 border-l-2 px-2 py-1.5 transition-colors duration-200 ${borderL} ${
                enabled
                    ? "cursor-grab hover:bg-foreground/5"
                    : "cursor-not-allowed opacity-40"
            }`}
            // drag-spawn: capture the pointer here so nothing else reacts
            // mid-drag; the designer tracks the ghost chip via window
            // listeners and drops the node on pointerup over the canvas
            onPointerDown={
                enabled
                    ? (e) => {
                          if (e.button !== 0) return;
                          e.preventDefault();
                          e.currentTarget.setPointerCapture(e.pointerId);
                          onSpawnStart(entry.key, e.clientX, e.clientY, preset);
                      }
                    : undefined
            }
        >
            <EntryIcon entry={entry} />
            <span className={"truncate"}>{entry.label}</span>
        </div>
    );
}

// standard section render, shared by the blocks and agents groups: an optional
// heading, an empty/no-match line, and the chips (wiring guidance lives on the
// placed node's info popover, not here)
function Section({
    section,
    hasEvent,
    onSpawnStart,
    q,
}: {
    section: CategorySection;
    hasEvent: boolean;
    onSpawnStart: SpawnStart;
    q: string;
}) {
    const { category, heading, entries } = section;
    const styles = CATEGORY_STYLES[category];
    return (
        <section className={"flex flex-col gap-1.5"}>
            {heading && (
                <h2 className={"text-[10px] uppercase tracking-wider text-gray-400"}>{heading}</h2>
            )}
            {entries.length === 0 && (
                <p className={"text-[10px] text-gray-400"}>
                    {q ? "No matches" : (EMPTY_HINT[category] ?? "None yet — add in settings")}
                </p>
            )}
            {entries.map((entry) => (
                <Chip
                    key={entry.key}
                    entry={entry}
                    // only one event node allowed per graph
                    disabled={category === "events" && hasEvent ? ONE_EVENT : undefined}
                    borderL={styles.borderL}
                    onSpawnStart={onSpawnStart}
                />
            ))}
        </section>
    );
}

export default function Toolbox({
    userCatalog,
    variables,
    models: providers,
    githubLinked,
    onSpawnStart,
    onEditVariable,
    hasEvent,
}: {
    userCatalog: CatalogEntry[];
    // secret variables (kind 'variable' registry rows) — listed in the pinned
    // bottom split, managed via VariableModal; hasValue mirrors has_token
    variables: VariableRow[];
    // one entry per connected provider; absent = not connected, [] = fetch failed
    models: ProviderModels[];
    // a GitHub PAT is stored. The other four watches poll fine without one, so
    // this picks the rate-limit hint under the github app heading and disables
    // the one chip that can't run unauthenticated (github-star)
    githubLinked: boolean;
    onSpawnStart: SpawnStart;
    // open the secret-variable modal — "new" (the +add row) or an existing row
    // to edit. The modal itself is hosted by the designer (a variable node on
    // the canvas opens it too), so the toolbox only signals intent.
    onEditVariable: (target: VariableRow | "new") => void;
    // a workflow may hold only one event node — event chips disable once the
    // graph already has one
    hasEvent: boolean;
}) {
    const [group, setGroup] = useState("blocks");
    const active = GROUPS.find((g) => g.id === group) ?? GROUPS[0];

    // registered servers can carry dozens of tools each — search matches a
    // node's label, key, app/group name, description, config-field labels, or a
    // server's tool names (find the server that has search_code). The match runs
    // across every group so a query hidden in another tab is still discoverable
    // via the count badges + switch hint below.
    const [query, setQuery] = useState("");
    const q = query.trim().toLowerCase();
    const matches = useCallback(
        (entry: CatalogEntry) =>
            !q ||
            entry.label.toLowerCase().includes(q) ||
            entry.key.toLowerCase().includes(q) ||
            (entry.group ?? "").toLowerCase().includes(q) ||
            (entry.description ?? "").toLowerCase().includes(q) ||
            (entry.config ?? []).some((f) => f.label.toLowerCase().includes(q)) ||
            (entry.tools ?? []).some((t) => t.name.toLowerCase().includes(q)),
        [q],
    );

    // per-group visible-entry lists, built out of the JSX so match counts (for
    // the tab badges + cross-group switch hint) fall out of the same pass.
    const buildSections = useCallback(
        (categories: NodeCategory[]): CategorySection[] =>
            categories.map((category) => ({
                category,
                heading: CATEGORY_HEADING[category] ?? "",
                entries: [
                    // extension events carry an app `group` and live in the Apps
                    // tab, not here — keep the Blocks events section to ungrouped
                    // nodes (the schedule node)
                    ...CATALOG.filter(
                        (entry) => entry.category === category && !entry.legacy && !entry.group,
                    ),
                    // user registry entries follow the static ones
                    ...userCatalog.filter((entry) => entry.category === category),
                ].filter(matches),
            })),
        [userCatalog, matches],
    );
    const blocksSections = useMemo(() => buildSections(BLOCKS_CATEGORIES), [buildSections]);
    const agentsSections = useMemo(() => buildSections(AGENTS_CATEGORIES), [buildSections]);

    // apps: one headed section per app (entry.group), in CATALOG order; a
    // platform's outbound actions (integration) and inbound events (category
    // "events" carrying an app group) live together under the app header.
    const appsSections = useMemo(() => {
        const apps = new Map<string, CatalogEntry[]>();
        for (const entry of CATALOG) {
            const isApp =
                entry.category === "integration" ||
                (entry.category === "events" && entry.group !== undefined);
            if (!isApp || entry.legacy || !matches(entry)) continue;
            const app = entry.group ?? entry.label;
            const list = apps.get(app);
            if (list) list.push(entry);
            else apps.set(app, [entry]);
        }
        return [...apps];
    }, [matches]);

    // models: the static blank chip (editable custom slug), then one headed
    // section per connected provider — the same [heading, entries] shape
    // appsSections uses. The lists can run to hundreds of entries, so this
    // filter is memoized on [providers, q] and the counts are plain `.length`
    // reads — never fed through per-group match loops.
    const blankModel = CATALOG_BY_KEY.model;
    const blankMatches = matches(blankModel);
    const modelSections = useMemo(
        () =>
            providers.map(
                (p) =>
                    [
                        p.label,
                        p.models.filter(
                            (m) =>
                                !q ||
                                m.name.toLowerCase().includes(q) ||
                                m.id.toLowerCase().includes(q),
                        ),
                        p,
                    ] as const,
            ),
        [providers, q],
    );
    // providers with no credential at all — each names its own fix below
    const missing = Object.keys(PROVIDER_HINT).filter((id) => !providers.some((p) => p.provider === id));

    // match count per group — only surfaced while a query is active
    const groupCounts: Record<string, number> = {
        blocks: blocksSections.reduce((n, s) => n + s.entries.length, 0),
        apps: appsSections.reduce((n, [, entries]) => n + entries.length, 0),
        agents: agentsSections.reduce((n, s) => n + s.entries.length, 0),
        models: modelSections.reduce((n, [, ms]) => n + ms.length, 0) + (blankMatches ? 1 : 0),
    };
    // when the active group has no matches but another one does, point there
    const otherMatches =
        q && (groupCounts[active.id] ?? 0) === 0
            ? GROUPS.filter((g) => g.id !== active.id && (groupCounts[g.id] ?? 0) > 0)
            : [];

    const varQ = variables.filter((v) => !q || v.name.toLowerCase().includes(q));
    const variableByKey = new Map(
        userCatalog.filter((e) => e.category === "variable").map((e) => [e.key, e]),
    );

    return (
        <aside
            className={
                "flex w-56 shrink-0 flex-col border-r border-foreground/15 bg-background font-mono text-xs"
            }
        >
            {/* tabbed sections scroll on their own; the variables split below
                stays pinned to the toolbox bottom across every group tab */}
            <div className={"flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-3"}>
            {/* group tabs: faint circular Saturn-ringed backing per icon, with a
                match-count badge while a query is active */}
            <div className={"flex justify-between gap-1"}>
                {GROUPS.map(({ id, label, Icon }) => {
                    const on = id === active.id;
                    const count = groupCounts[id] ?? 0;
                    return (
                        <button
                            key={id}
                            type={"button"}
                            title={label}
                            aria-label={label}
                            aria-pressed={on}
                            onClick={() => setGroup(id)}
                            className={
                                "flex flex-1 flex-col items-center gap-1 transition-opacity duration-200"
                            }
                        >
                            <span
                                className={`relative flex h-10 w-10 items-center justify-center rounded-full ring-1 transition-colors duration-200 ${
                                    on
                                        ? "bg-foreground/10 ring-foreground/40"
                                        : "bg-foreground/5 ring-foreground/10 hover:bg-foreground/10"
                                }`}
                            >
                                <Icon
                                    className={`h-4 w-4 transition-opacity duration-200 ${on ? "opacity-100" : "opacity-50"}`}
                                />
                                {q && count > 0 && (
                                    <span
                                        className={
                                            "absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-foreground px-1 text-[8px] leading-none text-background"
                                        }
                                    >
                                        {count}
                                    </span>
                                )}
                            </span>
                            <span className={`text-[9px] ${on ? "text-foreground" : "text-gray-400"}`}>
                                {label}
                            </span>
                        </button>
                    );
                })}
            </div>
            <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={"Search nodes…"}
                aria-label={"Search nodes"}
                className={
                    "border border-foreground/15 bg-background px-2 py-1.5 font-mono text-xs"
                }
            />
            {/* cross-group hint: the active tab is empty but the query hits
                elsewhere — click to jump to that group */}
            {otherMatches.length > 0 && (
                <div className={"flex flex-col gap-1"}>
                    {otherMatches.map((g) => (
                        <button
                            key={g.id}
                            type={"button"}
                            onClick={() => setGroup(g.id)}
                            className={
                                "text-left text-[10px] text-gray-400 transition-colors duration-200 hover:text-foreground"
                            }
                        >
                            {groupCounts[g.id]} {groupCounts[g.id] === 1 ? "match" : "matches"} in{" "}
                            {g.label} →
                        </button>
                    ))}
                </div>
            )}

            {active.id === "blocks" &&
                blocksSections.map((section) => (
                    <Section
                        key={section.category}
                        section={section}
                        hasEvent={hasEvent}
                        onSpawnStart={onSpawnStart}
                        q={q}
                    />
                ))}

            {active.id === "agents" &&
                agentsSections.map((section) => (
                    <Section
                        key={section.category}
                        section={section}
                        hasEvent={hasEvent}
                        onSpawnStart={onSpawnStart}
                        q={q}
                    />
                ))}

            {active.id === "apps" && (
                <>
                    {appsSections.length === 0 && (
                        <p className={"text-[10px] text-gray-400"}>{q ? "No matches" : "None yet"}</p>
                    )}
                    {appsSections.map(([app, entries]) => (
                        <section key={app} className={"flex flex-col gap-1.5"}>
                            <h2 className={"text-[10px] uppercase tracking-wider text-gray-400"}>
                                {app}
                            </h2>
                            {app === "github" && !githubLinked && (
                                <p className={"text-[10px] text-gray-400"}>
                                    Add a GitHub token in settings — without one you get 60
                                    requests/hour, shared across every watch, and stars can&apos;t
                                    be watched at all.
                                </p>
                            )}
                            {entries.map((entry) => (
                                <Chip
                                    key={entry.key}
                                    entry={entry}
                                    // event chips obey the one-event rule, and
                                    // github-star additionally needs a PAT;
                                    // action chips are always spawnable
                                    disabled={
                                        entry.category === "events" && hasEvent
                                            ? ONE_EVENT
                                            : entry.key === STAR_EVENT_KEY && !githubLinked
                                              ? STAR_NEEDS_PAT
                                              : undefined
                                    }
                                    // section color, not the integration category's
                                    // — mirrors Blocks (events chips paint amber)
                                    borderL={entryStyles(entry).borderL}
                                    onSpawnStart={onSpawnStart}
                                />
                            ))}
                        </section>
                    ))}
                </>
            )}

            {active.id === "models" && (
                <>
                    <section className={"flex flex-col gap-1.5"}>
                        <h2 className={"text-[10px] uppercase tracking-wider text-gray-400"}>
                            Models
                        </h2>
                        {blankMatches && (
                            <Chip
                                entry={blankModel}
                                borderL={CATEGORY_STYLES.model.borderL}
                                onSpawnStart={onSpawnStart}
                            />
                        )}
                        {/* a provider absent from list_models isn't connected —
                            name the fix that would add its section */}
                        {missing.map((id) => (
                            <p key={id} className={"text-[10px] text-gray-400"}>
                                {PROVIDER_HINT[id]}
                            </p>
                        ))}
                    </section>
                    {/* keyed by provider id: two custom providers may share a name */}
                    {modelSections.map(([label, entries, p]) => (
                        <section key={p.provider} className={"flex flex-col gap-1.5"}>
                            <h2 className={"text-[10px] uppercase tracking-wider text-gray-400"}>
                                {label}
                            </h2>
                            {entries.length === 0 && (
                                <p className={"text-[10px] text-gray-400"}>
                                    {q ? "No matches" : "Couldn't load models"}
                                </p>
                            )}
                            {p.models.length === 0 && p.provider.startsWith(CUSTOM_MODEL_PREFIX) && (
                                <TypedModel provider={p.provider} onSpawnStart={onSpawnStart} />
                            )}
                            <div className={"grid grid-cols-3 gap-1"}>
                                {entries.map((m) => (
                                    <ModelChip key={m.id} model={m} onSpawnStart={onSpawnStart} />
                                ))}
                            </div>
                        </section>
                    ))}
                </>
            )}
            </div>

            {/* variables split: pinned below the tabbed sections, outside the
                group filter — secrets and regular variables managed here
                (VariableModal), each row drag-spawning its variable:<uuid> box */}
            <div
                className={
                    "flex max-h-[45%] shrink-0 flex-col gap-1.5 overflow-y-auto border-t border-foreground/15 p-3"
                }
            >
                <div className={"flex items-center justify-between"}>
                    <h2 className={"text-[10px] uppercase tracking-wider text-gray-400"}>
                        Variables
                    </h2>
                    {/* +add stays visible even when the query filters every row
                        out, so a variable is always addable */}
                    <button
                        type={"button"}
                        onClick={() => onEditVariable("new")}
                        className={
                            "text-[10px] text-gray-400 transition-colors duration-200 hover:text-foreground"
                        }
                    >
                        + Add
                    </button>
                </div>
                {varQ.length === 0 && (
                    <p className={"text-[10px] text-gray-400"}>
                        {q && variables.length > 0
                            ? `No variables match “${q}”`
                            : "None yet — secrets and reusable values live here"}
                    </p>
                )}
                {varQ.map((v) => {
                    const entry = variableByKey.get(`variable:${v.id}`);
                    if (!entry) return null;
                    return (
                        <div key={v.id} className={"flex items-center gap-1"}>
                            <div className={"min-w-0 flex-1"}>
                                <Chip
                                    entry={entry}
                                    borderL={entryStyles(entry).borderL}
                                    onSpawnStart={onSpawnStart}
                                />
                            </div>
                            <button
                                type={"button"}
                                title={"Edit variable"}
                                aria-label={`Edit variable ${v.name}`}
                                onClick={() => onEditVariable(v)}
                                className={
                                    "shrink-0 px-1 text-gray-400 transition-colors duration-200 hover:text-foreground"
                                }
                            >
                                ✎
                            </button>
                        </div>
                    );
                })}
            </div>
        </aside>
    );
}
