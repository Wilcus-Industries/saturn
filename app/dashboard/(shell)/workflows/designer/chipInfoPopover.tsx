"use client";

import type { CatalogEntry } from "@/lib/workflow";
import EntryIcon from "./entryIcon";
import PopoverShell from "./popoverShell";

// fixed-position read-only info popover anchored under a loose grant chip (mcp
// included): icon + name + description + a one-line docking hint. Uses the
// shared PopoverShell (measure-and-clamp positioning + backdrop that freezes
// canvas events and closes on click). Purely informational — a chip's settings
// (an mcp chip's tool checklist) live in the agent pod once it is docked.
export default function ChipInfoPopover({
    anchor,
    entry,
    onClose,
}: {
    anchor: { x: number; y: number };
    entry: CatalogEntry; // the chip's catalog entry — label/emoji/description
    onClose: () => void;
}) {
    return (
        <PopoverShell
            anchor={anchor}
            label={entry.label}
            onClose={onClose}
            className={
                "flex w-64 flex-col gap-2 border border-foreground/15 bg-background p-3 font-mono text-xs shadow-lg"
            }
        >
            <div className={"flex items-center gap-2"}>
                <EntryIcon entry={entry} />
                <span className={"min-w-0 truncate font-semibold"}>{entry.label}</span>
            </div>
            {entry.description ? (
                <p className={"whitespace-pre-wrap break-words text-[11px] text-gray-400"}>{entry.description}</p>
            ) : (
                <p className={"text-[11px] text-gray-500"}>No description</p>
            )}
            <p className={"text-[10px] text-gray-500"}>Drop onto an agent to grant it.</p>
        </PopoverShell>
    );
}
