"use client";

import { useEffect, useState } from "react";
import { call } from "@/lib/ipc";
import PopoverShell from "./popoverShell";

// fixed-position popover anchored under an event:webhook node: the workflow's
// public URL (app/api/hooks/[workflowId]/[secret]) with copy + regenerate.
// Touches no graph state — the secret lives on the workflow row, not in node
// config — so there is no undo coalescing here. `webhook_url` mints the secret
// on the first open; every later open shows the same URL until a regenerate.
export default function WebhookPopover({
    anchor,
    workflowId,
    onClose,
}: {
    anchor: { x: number; y: number };
    workflowId: string;
    onClose: () => void;
}) {
    const [url, setUrl] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [pending, setPending] = useState(false);
    const [copied, setCopied] = useState(false);

    useEffect(() => {
        let alive = true;
        call<string>("webhook_url", { workflowId }).then(
            (u) => alive && setUrl(u),
            (e: unknown) => alive && setError(e instanceof Error ? e.message : String(e)),
        );
        return () => {
            alive = false;
        };
    }, [workflowId]);

    const copy = () => {
        if (!url) return;
        navigator.clipboard.writeText(url).then(
            () => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
            },
            () => setError("Could not copy — select the URL and copy it by hand"),
        );
    };

    // two-step, like ConfirmButton: regenerating kills the URL callers hold
    const [armed, setArmed] = useState(false);
    const regenerate = async () => {
        if (!armed) return setArmed(true);
        setArmed(false);
        setError(null);
        setPending(true);
        try {
            setUrl(await call<string>("rotate_webhook_secret", { workflowId }));
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        }
        setPending(false);
    };

    const button =
        "border border-foreground/20 px-2 py-1 text-[11px] transition-colors duration-200 hover:bg-foreground/10 disabled:opacity-50";

    return (
        <PopoverShell
            anchor={anchor}
            label={"Webhook URL"}
            onClose={onClose}
            className={
                "flex w-80 flex-col gap-2 border border-foreground/15 bg-background p-3 font-mono text-xs shadow-lg"
            }
        >
            <span className={"text-[11px] text-gray-400"}>Webhook URL</span>
            {/* always rendered, so the shell's one-time clamp measures the final height */}
            <div
                translate={"no"}
                className={
                    "min-h-12 select-all break-all border border-foreground/15 bg-foreground/5 p-2 text-[11px]"
                }
            >
                {url ?? <span className={"text-gray-400"}>{error ? "No URL" : "Creating URL…"}</span>}
            </div>
            <div className={"flex items-center gap-2"}>
                <button type={"button"} onClick={copy} disabled={!url} className={button}>
                    <span aria-live={"polite"}>{copied ? "Copied" : "Copy"}</span>
                </button>
                <button
                    type={"button"}
                    onClick={() => void regenerate()}
                    disabled={!url || pending}
                    title={"The old URL stops working"}
                    className={`${button} ${armed ? "border-red-500 text-red-500" : ""}`}
                >
                    {pending ? "Regenerating…" : armed ? "Confirm?" : "Regenerate"}
                </button>
            </div>
            {error && (
                <p role={"alert"} className={"text-[10px] text-red-500"}>
                    {error}
                </p>
            )}
            <p className={"text-[10px] text-gray-500"}>
                POST to this URL to trigger the workflow; the body arrives on the payload port.
            </p>
            <p className={"text-[10px] text-amber-600 dark:text-amber-400"}>
                Anyone with the URL can trigger this workflow — regenerate it if it leaks.
            </p>
        </PopoverShell>
    );
}
