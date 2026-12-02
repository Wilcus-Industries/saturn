"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import ConfirmButton from "@/app/dashboard/confirmButton";
import { call } from "@/lib/ipc";
import type { ValidationIssue } from "@/lib/workflow";
import { closeDesigner } from "./openStore";
import PopoverShell from "./popoverShell";

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export default function Topbar({
    workflowId,
    emoji,
    name,
    dirty,
    saving,
    error,
    issues,
    onSelectIssue,
    events,
    selectedEventId,
    onSelectEvent,
    onRun,
    onStop,
    running,
}: {
    workflowId: string;
    emoji: string;
    name: string;
    dirty: boolean;
    saving: boolean;
    error: string | null;
    // live validation findings (already suppressed on an empty graph by the
    // designer); the badge summarizes them, the panel lists them
    issues: ValidationIssue[];
    // select the node an issue concerns (issues with a nodeId only)
    onSelectIssue: (nodeId: string) => void;
    // event nodes in the graph — the test runner fires the selected one
    events: { id: string; label: string }[];
    selectedEventId: string;
    onSelectEvent: (id: string) => void;
    onRun: () => void;
    onStop: () => void;
    running: boolean;
}) {
    const router = useRouter();
    const [frame, setFrame] = useState(0);
    // the issues panel's anchor (null = closed); set to the badge's bottom-left
    // corner on click so PopoverShell measures-and-clamps from there
    const [panelAnchor, setPanelAnchor] = useState<{ x: number; y: number } | null>(null);

    useEffect(() => {
        if (!saving) return;
        const id = setInterval(() => setFrame((f) => (f + 1) % FRAMES.length), 80);
        return () => clearInterval(id);
    }, [saving]);

    const errorCount = issues.reduce((n, i) => n + (i.level === "error" ? 1 : 0), 0);
    const warningCount = issues.length - errorCount;

    // if every issue clears while the panel is open, close it during render —
    // the badge that anchored it is gone, so a stale anchor must not linger or
    // reopen on the next issue. Adjust-state-during-render, not an effect (it
    // converges: the next pass sees panelAnchor null and the branch is dead).
    if (panelAnchor && issues.length === 0) setPanelAnchor(null);

    return (
        <header
            className={
                "flex h-12 shrink-0 items-center gap-3 border-b border-foreground/15 px-3 font-mono text-sm"
            }
        >
            <Link
                href={"/dashboard/workflows"}
                className={
                    "rounded-full px-3 py-1 text-gray-400 transition-colors duration-200 hover:bg-foreground hover:text-background"
                }
            >
                ← Workflows
            </Link>

            <span className={"min-w-0 truncate"}>
                {emoji} {name}
            </span>

            {/* run history lives on a shell page, not in the designer. Visible
                at every width — a compact glyph below sm, the full label from
                sm up (accessible name comes from aria-label either way). */}
            <Link
                href={`/dashboard/workflows/runs?id=${workflowId}`}
                aria-label={"Runs"}
                title={"Run history"}
                className={`inline-flex shrink-0 items-center rounded-full border border-foreground/15
                    px-2 py-0.5 text-xs text-gray-400 transition-colors duration-200
                    hover:border-foreground/40 hover:text-foreground sm:px-3`}
            >
                <span aria-hidden className={"sm:hidden"}>
                    ↻
                </span>
                <span aria-hidden className={"hidden sm:inline"}>
                    Runs
                </span>
            </Link>

            <span className={"ml-auto flex items-center gap-2 text-xs"}>
                {/* test event runner — a workflow holds one event node, so its
                    label renders as static text next to the run button (a
                    select only appears for legacy multi-event graphs). The run
                    button turns into a stop button while running (an in-flight
                    MCP call finishes, then the run halts). */}
                {events.length === 1 && (
                    <span
                        title={"Event fired by a test run"}
                        className={"max-w-40 truncate text-gray-400"}
                    >
                        <span aria-hidden className={"text-amber-500"}>
                            ●{" "}
                        </span>
                        {events[0].label}
                    </span>
                )}
                {events.length > 1 && (
                    <select
                        value={selectedEventId}
                        onChange={(e) => onSelectEvent(e.target.value)}
                        disabled={running}
                        aria-label={"Event to test"}
                        className={
                            "max-w-40 shrink-0 truncate rounded-full border border-foreground/15 bg-background px-2 py-0.5 text-gray-400 disabled:opacity-50"
                        }
                    >
                        {events.map((ev) => (
                            <option key={ev.id} value={ev.id}>
                                {ev.label}
                            </option>
                        ))}
                    </select>
                )}
                {running ? (
                    <button
                        type={"button"}
                        onClick={onStop}
                        className={`shrink-0 rounded-full border border-red-500 px-3 py-0.5 text-red-600
                            transition-colors duration-200 hover:bg-red-600 hover:text-white
                            dark:text-red-400`}
                    >
                        <span aria-hidden>■ </span>Stop
                    </button>
                ) : (
                    <button
                        type={"button"}
                        onClick={onRun}
                        disabled={events.length === 0}
                        title={events.length === 0 ? "Add an event node to run" : "Test this event"}
                        className={`shrink-0 rounded-full border border-green-500 px-3 py-0.5 text-green-600
                            transition-colors duration-200 hover:bg-green-600 hover:text-white
                            disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent
                            disabled:hover:text-green-600 dark:text-green-400`}
                    >
                        <span aria-hidden>▶ </span>Run
                    </button>
                )}
                {/* the workflow this page is editing no longer exists — leave,
                    whether or not the (idempotent) delete reported success.
                    closeDesigner as well as navigating: leaving is now a hide,
                    so without it this editor stays mounted and keeps retrying
                    an autosave against the deleted row */}
                <ConfirmButton
                    sizeClass={"text-xs"}
                    onConfirm={() =>
                        call("delete_workflow", { id: workflowId })
                            .catch(() => {})
                            .then(() => {
                                closeDesigner(workflowId);
                                router.push("/dashboard/workflows");
                            })
                    }
                />
            </span>

            {/* validation summary badge — red errors win, else amber warnings,
                nothing when the graph is clean or empty. Opens the issues panel. */}
            {issues.length > 0 && (
                <button
                    type={"button"}
                    onClick={(e) => {
                        const r = e.currentTarget.getBoundingClientRect();
                        setPanelAnchor((cur) => (cur ? null : { x: r.left, y: r.bottom + 4 }));
                    }}
                    title={"Validation issues"}
                    aria-label={errorCount > 0 ? `${errorCount} validation errors` : `${warningCount} validation warnings`}
                    className={`shrink-0 rounded-full border px-2 py-0.5 text-xs transition-colors duration-200 ${
                        errorCount > 0
                            ? "border-red-500/60 text-red-600 hover:bg-red-500/10 dark:text-red-400"
                            : "border-amber-500/60 text-amber-600 hover:bg-amber-500/10 dark:text-amber-400"
                    }`}
                >
                    {errorCount > 0 ? `✕ ${errorCount}` : `⚠ ${warningCount}`}
                </button>
            )}

            {/* autosave status — one slot, always rendered, so the layout doesn't shift */}
            <span className={"text-xs"} aria-live={"polite"} aria-busy={saving}>
                {saving ? (
                    <>
                        <span aria-hidden className={"text-gray-400"}>
                            {FRAMES[frame]}
                        </span>
                        <span className={"sr-only"}>Saving…</span>
                    </>
                ) : error ? (
                    <span className={"text-red-500"}>Save failed — retrying</span>
                ) : dirty ? (
                    <span className={"text-gray-400"} title={"Unsaved changes"}>
                        <span aria-hidden>●</span>
                        <span className={"sr-only"}>Unsaved changes</span>
                    </span>
                ) : (
                    <span className={"text-gray-400"}>Saved</span>
                )}
            </span>

            {panelAnchor && issues.length > 0 && (
                <PopoverShell
                    anchor={panelAnchor}
                    label={"Validation issues"}
                    onClose={() => setPanelAnchor(null)}
                    className={
                        "flex max-h-80 w-96 max-w-[calc(100vw-16px)] flex-col overflow-y-auto border border-foreground/15 bg-background py-1 font-mono text-xs shadow-lg"
                    }
                >
                    {issues.map((issue, i) => {
                        const clickable = !!issue.nodeId;
                        return (
                            <button
                                key={i}
                                type={"button"}
                                disabled={!clickable}
                                onClick={() => {
                                    if (!issue.nodeId) return;
                                    onSelectIssue(issue.nodeId);
                                    setPanelAnchor(null);
                                }}
                                className={`flex items-start gap-2 px-3 py-1.5 text-left ${
                                    clickable
                                        ? "cursor-pointer hover:bg-foreground/5"
                                        : "cursor-default"
                                }`}
                            >
                                <span
                                    aria-hidden
                                    className={`mt-px shrink-0 ${
                                        issue.level === "error"
                                            ? "text-red-600 dark:text-red-400"
                                            : "text-amber-600 dark:text-amber-400"
                                    }`}
                                >
                                    {issue.level === "error" ? "✕" : "⚠"}
                                </span>
                                <span className={"min-w-0 flex-1 break-words text-gray-500 dark:text-gray-400"}>
                                    {issue.message}
                                </span>
                            </button>
                        );
                    })}
                </PopoverShell>
            )}
        </header>
    );
}
