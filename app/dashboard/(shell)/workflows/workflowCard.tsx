"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import ActionButton from "@/app/dashboard/actionButton";
import ConfirmButton from "@/app/dashboard/confirmButton";
import EmojiGrid from "@/app/dashboard/emojiGrid";
import Field from "@/app/dashboard/field";
import { call, ErrorNote } from "@/lib/ipc";
import ActiveToggle from "./activeToggle";
import { closeDesigner } from "./designer/openStore";
import LinkSpinner from "./linkSpinner";

// exactly what `list_workflows` returns — the LEFT JOIN LATERAL for the
// newest run happens on the server (lib/server/store.ts listWorkflowCards), so the card no longer assembles a `lastRun`
export type CardRow = {
    id: string;
    name: string;
    emoji: string;
    description: string;
    active: boolean;
    last_run_status: "running" | "success" | "error" | null;
    last_run_started_at: number | null;
};

// "3m ago" style; every timestamp crossing the RPC seam is epoch ms, not a Date
// (also used by the runs page and the memory store page)
export function relativeTime(from: number, to = Date.now()): string {
    const seconds = Math.max(0, Math.floor((to - from) / 1000));
    if (seconds < 60) return "just now";
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    return `${Math.floor(hours / 24)}d ago`;
}

const STATUS_DOT: Record<NonNullable<CardRow["last_run_status"]>, string> = {
    success: "bg-green-500",
    error: "bg-red-500",
    running: "bg-gray-400 animate-pulse motion-reduce:animate-none",
};

function Status({ workflow }: { workflow: CardRow }) {
    if (!workflow.last_run_status || !workflow.last_run_started_at) return "Never run";
    return (
        <>
            <span aria-hidden className={`h-1.5 w-1.5 shrink-0 rounded-full ${STATUS_DOT[workflow.last_run_status]}`} />
            {workflow.last_run_status === "running" ? "Running" : relativeTime(workflow.last_run_started_at)}
        </>
    );
}

// one workflow's pod on the list's stage (app/dashboard/podStage.tsx). Closed it
// holds no control at all — the stage drags it from anywhere and a tap opens it;
// open it carries the designer link, the runs chip, the toggle, delete and the
// metadata form.
export default function WorkflowPod({
    workflow,
    open,
    onChanged,
    onClose,
}: {
    workflow: CardRow;
    open: boolean;
    // the list owns the data — an edit, a toggle or a delete has to tell it to refetch
    onChanged: () => void;
    onClose: () => void;
}) {
    const head = (
        <div className={"flex min-w-0 items-center gap-2.5"}>
            <span aria-hidden className={"text-2xl"}>
                {workflow.emoji}
            </span>
            <div className={"min-w-0"}>
                <div className={"truncate font-mono text-sm font-medium"}>{workflow.name}</div>
                {!open && (
                    <div className={"flex items-center gap-1.5 font-mono text-xs whitespace-nowrap text-gray-400"}>
                        <Status workflow={workflow} />
                        {!workflow.active && <span>· Off</span>}
                    </div>
                )}
            </div>
        </div>
    );
    if (!open) return head;

    return (
        <div className={"flex flex-col gap-3"}>
            {head}
            <Link
                href={`/dashboard/workflows/designer?id=${workflow.id}`}
                className={`inline-flex items-center justify-center gap-2 rounded-full border border-foreground
                    px-4 py-2 font-mono text-sm transition-colors duration-200
                    hover:bg-foreground hover:text-background`}
            >
                Open designer →
                <LinkSpinner />
            </Link>
            <div className={"flex items-center gap-2"}>
                <Link
                    href={`/dashboard/workflows/runs?id=${workflow.id}`}
                    className={`inline-flex items-center gap-1.5 rounded-full border border-foreground/15 px-3 py-1
                        font-mono text-xs text-gray-400 transition-colors duration-200
                        hover:border-foreground/40 hover:text-foreground`}
                >
                    <Status workflow={workflow} />
                </Link>
                <ActiveToggle id={workflow.id} active={workflow.active} onChange={onChanged} />
                <span className={"ml-auto"}>
                    {/* delete_workflow is idempotent and a failure leaves nothing
                        the user could act on, so either way the list refetches.
                        closeDesigner because the designer may be holding THIS
                        workflow, hidden behind this very page — left mounted it
                        would retry its autosave against a row that no longer
                        exists, forever. No-ops for any other id. */}
                    <ConfirmButton
                        onConfirm={() =>
                            call("delete_workflow", { id: workflow.id })
                                .catch(() => {})
                                .then(() => {
                                    closeDesigner(workflow.id);
                                    onClose();
                                    onChanged();
                                })
                        }
                    />
                </span>
            </div>
            <WorkflowForm
                workflow={workflow}
                onSaved={() => {
                    onClose();
                    onChanged();
                }}
                onCancel={onClose}
            />
        </div>
    );
}

// create (inside the "+" pod) or edit (inside an open workflow pod) one
// workflow's metadata; the graph is edited in the designer
export function WorkflowForm({
    workflow,
    onSaved,
    onCancel,
}: {
    workflow?: CardRow;
    onSaved: () => void;
    onCancel: () => void;
}) {
    const router = useRouter();
    // controlled — React resets uncontrolled fields after a form action, which
    // would wipe the user's input when the save fails
    const [name, setName] = useState(workflow?.name ?? "");
    const [description, setDescription] = useState(workflow?.description ?? "");
    const [error, setError] = useState<string | null>(null);

    // name/emoji/description are validated on the server; blank emoji becomes ⚙️ there
    const save = async (formData: FormData) => {
        setError(null);
        const fields = {
            name: String(formData.get("name") ?? "").trim(),
            emoji: String(formData.get("emoji") ?? "").trim(),
            description: String(formData.get("description") ?? "").trim(),
        };
        try {
            if (workflow) {
                await call("update_workflow", { id: workflow.id, ...fields });
            } else {
                // the command hands back the row and the form navigates itself
                const created = await call<{ id: string }>("create_workflow", fields);
                router.push(`/dashboard/workflows/designer?id=${created.id}`);
                return;
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : "Something went wrong");
            return;
        }
        onSaved();
    };

    return (
        <form action={save} className={"flex flex-col gap-3"}>
            <Field
                label={"Name"}
                name={"name"}
                required
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
            />
            <div className={"flex flex-col gap-1"}>
                <span className={"font-mono text-xs text-gray-400"}>Emoji</span>
                <EmojiGrid initial={workflow?.emoji || undefined} />
            </div>
            <Field
                label={"Description"}
                name={"description"}
                rows={2}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
            />
            {error && <ErrorNote error={error} />}
            <div className={"flex items-center gap-3"}>
                <ActionButton
                    className={`rounded-full border border-foreground px-4 py-1.5 font-mono text-sm
                        transition-colors duration-200 hover:bg-foreground hover:text-background`}
                >
                    {workflow ? "Save →" : "Create →"}
                </ActionButton>
                <button
                    type={"button"}
                    onClick={onCancel}
                    className={"font-mono text-sm text-gray-400 hover:text-foreground"}
                >
                    Cancel
                </button>
            </div>
        </form>
    );
}
