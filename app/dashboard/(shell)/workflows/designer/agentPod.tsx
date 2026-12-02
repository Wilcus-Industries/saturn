"use client";

import {
    type CSSProperties,
    type Dispatch,
    type PointerEvent as ReactPointerEvent,
    type ReactNode,
    useEffect,
    useRef,
    useState,
} from "react";
import { MAX_GRANTED_TOOLS, parseToolExclusions } from "@/lib/agent";
import {
    type CatalogEntry,
    MODEL_PRESET,
    type WorkflowGraph,
    type WorkflowNode,
} from "@/lib/workflow";
import { LIT } from "@/app/dashboard/podStage";
import ConfigControl from "./configControl";
import type { Docked } from "./dock";
import EntryIcon from "./entryIcon";
import type { GraphAction } from "./graphReducer";
import ModelLogo, { modelShortName } from "./modelLogo";

export const POD_W = 320;

// what a section calls one of its items, by agent port id (the rest read as-is)
const KIND: Record<string, string> = { tools: "tool", skills: "skill", session: "chat" };

const stop = (e: ReactPointerEvent) => e.stopPropagation();

// The floating pod of the open agent: everything docked in it (dock.ts) and its
// own settings, inline — a section for the model, then one per grant port
// (tools with their MCP tool checklist, skills, memory, chat), then the system
// prompt and the output + reasoning selects. Rendered by canvas.tsx in screen
// space, outside the zoomed world layer; it carries data-dock so a drop onto it
// docks into this agent, and data-pod so the canvas's wheel zoom leaves it to
// scroll. Its own pointer-downs and keys stop here: nothing in it starts a
// canvas pan, and no key but Cmd/Ctrl+S reaches the designer's window ladder
// (Delete would delete the agent from under a focused button).
//
// Undo: a select or checklist toggle is one committed assignConfig. Text
// (system prompt, a model slug) is transient setConfig per keystroke,
// snapshotted on focus and committed on blur — and on unmount, since the pod can
// close without a blur.
export default function AgentPod({
    agent,
    entry,
    graph,
    byKey,
    docked,
    outputOptions,
    reasoningOptions,
    dispatch,
    onUndock,
    onDragOut,
    onClose,
    style,
}: {
    agent: WorkflowNode;
    entry: CatalogEntry;
    graph: WorkflowGraph; // the full graph, docked nodes included
    byKey: Record<string, CatalogEntry>;
    docked: Docked[];
    // comma-joined select options from the resolved model ("" = unknown, locked)
    outputOptions: string;
    reasoningOptions: string;
    dispatch: Dispatch<GraphAction>;
    onUndock: (agentId: string, nodeId: string) => void;
    onDragOut: (agentId: string, nodeId: string, clientX: number, clientY: number) => void;
    onClose: () => void;
    style: CSSProperties;
}) {
    const beforeRef = useRef<WorkflowGraph | null>(null);
    const snapshot = () => {
        beforeRef.current = graph;
    };
    const commit = () => {
        const before = beforeRef.current;
        beforeRef.current = null;
        if (before) dispatch({ type: "commitConfig", before });
    };
    useEffect(
        () => () => {
            const before = beforeRef.current;
            if (before) dispatch({ type: "commitConfig", before });
        },
        [dispatch],
    );
    // the one MCP row whose tool checklist is unfolded
    const [unfolded, setUnfolded] = useState<string | null>(null);

    const dockedEdges = new Set(docked.map((d) => d.edgeId));
    // an edge into this port from something NOT docked (old graphs)
    const wiredFrom = (portId: string) => {
        const edge = graph.edges.find(
            (e) => e.to.nodeId === agent.id && e.to.portId === portId && !dockedEdges.has(e.id),
        );
        const src = edge && graph.nodes.find((n) => n.id === edge.from.nodeId);
        return src ? src.config.model || (byKey[src.type]?.label ?? src.type) : null;
    };
    const setText = (nodeId: string, field: string, value: string) =>
        dispatch({ type: "setConfig", nodeId, field, value });

    // one docked item: a drag handle (dragging it out moves or loosens it), its
    // icon and name, any extra controls, and ×
    const row = (d: Docked, icon: ReactNode, label: string, title: string, extra?: ReactNode, below?: ReactNode) => (
        <div key={d.edgeId} className={"flex flex-col gap-1"}>
            <div
                title={title}
                className={"flex cursor-grab touch-none items-center gap-2 py-0.5 hover:bg-foreground/5"}
                onPointerDown={(e) => {
                    if (e.button !== 0) return;
                    e.preventDefault();
                    e.currentTarget.setPointerCapture(e.pointerId);
                    onDragOut(agent.id, d.node.id, e.clientX, e.clientY);
                }}
            >
                {icon}
                <span className={"min-w-0 flex-1 truncate"}>{label}</span>
                {extra}
                <button
                    type={"button"}
                    aria-label={`Remove ${label}`}
                    onPointerDown={stop}
                    onClick={() => onUndock(agent.id, d.node.id)}
                    className={"shrink-0 px-1 text-gray-400 hover:text-foreground"}
                >
                    {"×"}
                </button>
            </div>
            {below}
        </div>
    );
    const empty = (text: string) => (
        <p className={"border border-dashed border-foreground/25 px-2 py-1.5 text-[10px] text-gray-400"}>
            {text}
        </p>
    );

    const modelSection = () => {
        const items = docked.filter((d) => d.portId === "model");
        const wired = wiredFrom("model");
        if (!items.length)
            return wired
                ? empty(`wired from ${wired}`)
                : agent.config.model
                  ? empty(`${agent.config.model} (set on the node)`)
                  : empty("drop a model here");
        return items.map((d) => {
            const slug = d.node.config.model ?? "";
            const editable = d.node.config.preset !== MODEL_PRESET;
            return row(
                d,
                <span className={"flex h-4 w-4 shrink-0 overflow-hidden rounded-full"}>
                    <ModelLogo slug={slug} name={slug || "model"} size={16} />
                </span>,
                slug ? modelShortName(slug) : "model",
                slug,
                undefined,
                editable && (
                    <input
                        value={slug}
                        placeholder={byKey[d.node.type]?.config?.[0]?.placeholder}
                        aria-label={"Model slug"}
                        spellCheck={false}
                        autoComplete={"off"}
                        onFocus={snapshot}
                        onBlur={commit}
                        onChange={(e) => setText(d.node.id, "model", e.target.value)}
                        className={"w-full border border-foreground/15 bg-background px-1 py-0.5 text-xs"}
                    />
                ),
            );
        });
    };

    // a tool checklist writing the MCP chip's config.exclude: checked = granted,
    // an unchecked tool's name joins the exclude-list (a JSON array string), so
    // tools discovered later are granted automatically unless pruned
    const checklist = (d: Docked, chip: CatalogEntry) => {
        const tools = chip.tools ?? [];
        // malformed stored value → none excluded, matching the runtime's
        // fail-open grant-all; stale names drop out here, so the next toggle
        // self-prunes them from the stored value
        const parsed = parseToolExclusions(d.node.config.exclude ?? "") ?? [];
        const excluded = new Set(parsed.filter((name) => tools.some((t) => t.name === name)));
        const toggle = (name: string) => {
            const next = new Set(excluded);
            if (next.has(name)) next.delete(name);
            else next.add(name);
            dispatch({
                type: "assignConfig",
                nodeId: d.node.id,
                field: "exclude",
                value: next.size ? JSON.stringify([...next]) : "",
            });
        };
        if (!tools.length)
            return <p className={"pl-6 text-[10px] text-gray-400"}>No enabled tools — enable them in Settings.</p>;
        return (
            <div className={"flex flex-col gap-1 pl-6"}>
                <p className={"text-[10px] text-gray-400"}>
                    All tools granted by default — new tools are included automatically.
                </p>
                {tools.map((tool) => (
                    <label
                        key={tool.name}
                        title={tool.description}
                        className={"flex cursor-pointer items-center gap-2 py-0.5 hover:bg-foreground/5"}
                    >
                        <input
                            type={"checkbox"}
                            checked={!excluded.has(tool.name)}
                            onChange={() => toggle(tool.name)}
                            className={"shrink-0 accent-purple-500"}
                        />
                        <span className={"truncate"}>{tool.name}</span>
                    </label>
                ))}
                <p className={"text-[10px] text-gray-400"}>
                    {tools.length - excluded.size} of {tools.length} granted
                    {tools.length > MAX_GRANTED_TOOLS && ` — runs cap at ${MAX_GRANTED_TOOLS} tools`}
                </p>
            </div>
        );
    };

    const chipSection = (portId: string) => {
        const items = docked.filter((d) => d.portId === portId);
        if (!items.length) return empty(`drop a ${KIND[portId] ?? portId} here`);
        return items.map((d) => {
            const chip = byKey[d.node.type];
            if (!chip) return null;
            const open = unfolded === d.node.id;
            const hasTools = portId === "tools" && typeof chip.toolName === "string";
            return row(
                d,
                <EntryIcon entry={chip} />,
                chip.label,
                chip.description ?? chip.label,
                // only an MCP chip has a tool list; a computer chip grants
                // exactly one tool, so there is nothing to unfold
                hasTools && (
                    <button
                        type={"button"}
                        aria-expanded={open}
                        onPointerDown={stop}
                        onClick={() => setUnfolded(open ? null : d.node.id)}
                        className={"shrink-0 px-1 text-[10px] text-gray-400 hover:text-foreground"}
                    >
                        <span aria-hidden>{open ? "▾ " : "▸ "}</span>tools
                    </button>
                ),
                hasTools && open && checklist(d, chip),
            );
        });
    };

    const systemWired = graph.edges.some((e) => e.to.nodeId === agent.id && e.to.portId === "system");
    const heading = (text: string) => (
        <h3 className={"text-[10px] uppercase tracking-wider text-gray-400"}>{text}</h3>
    );

    return (
        <div
            data-pod
            data-dock={agent.id}
            style={{ ...style, width: POD_W }}
            className={`pod-open absolute z-10 flex select-text flex-col gap-3 overflow-y-auto overscroll-contain rounded-xl border border-foreground/15 bg-background p-3 font-mono text-xs ${LIT}`}
            onPointerDown={stop}
            onKeyDown={(e) => {
                // Cmd/Ctrl+S still saves (and keeps the browser's save dialog away)
                if (!((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s")) e.stopPropagation();
                if (e.key !== "Escape") return;
                (document.activeElement as HTMLElement | null)?.blur();
                onClose();
            }}
        >
            <div className={"flex items-center gap-2"}>
                <EntryIcon entry={entry} />
                <span className={"flex-1 truncate"}>{entry.label}</span>
                <button
                    type={"button"}
                    aria-label={"Close"}
                    onClick={onClose}
                    className={"px-1 text-gray-400 hover:text-foreground"}
                >
                    {"×"}
                </button>
            </div>
            {entry.inputs.some((p) => p.id === "model") && (
                <section className={"flex flex-col gap-1"}>
                    {heading("model")}
                    {modelSection()}
                </section>
            )}
            {entry.inputs
                .filter((p) => p.accepts)
                .map((p) => (
                    <section key={p.id} className={"flex flex-col gap-1"}>
                        {heading(p.id === "session" ? "chat" : p.label)}
                        {chipSection(p.id)}
                    </section>
                ))}
            <section className={"flex flex-col gap-1"}>
                {heading("system prompt")}
                <textarea
                    value={agent.config.system ?? ""}
                    disabled={systemWired}
                    rows={4}
                    maxLength={4000}
                    placeholder={"Instructions that shape the agent’s behavior…"}
                    aria-label={"System prompt"}
                    onFocus={snapshot}
                    onBlur={commit}
                    onChange={(e) => setText(agent.id, "system", e.target.value)}
                    className={`w-full resize-y border border-foreground/15 bg-background px-2 py-1.5 text-xs outline-none placeholder:text-gray-500 focus:border-foreground/60 ${
                        systemWired ? "opacity-40" : ""
                    }`}
                />
                {systemWired && (
                    <p className={"text-[10px] text-gray-400"}>
                        wired from {wiredFrom("system")} — the edge overrides this
                    </p>
                )}
            </section>
            {(entry.config ?? [])
                .filter((f) => f.dynamicOptions)
                .map((f) => (
                    <label key={f.id} className={"flex items-center gap-2"}>
                        <span className={"w-20 shrink-0 text-[10px] text-gray-400"}>{f.label}</span>
                        <ConfigControl
                            field={f}
                            value={agent.config[f.id] ?? ""}
                            disabled={false}
                            dynStr={f.id === "reasoning" ? reasoningOptions : outputOptions}
                            fontClass={"text-xs"}
                            onChange={(value) =>
                                dispatch({ type: "assignConfig", nodeId: agent.id, field: f.id, value })
                            }
                            onFocus={() => {}}
                            onBlur={() => {}}
                        />
                    </label>
                ))}
        </div>
    );
}
