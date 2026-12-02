"use client";

import Link from "next/link";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { call, onEvent } from "@/lib/ipc";

// what `computer_status` answers; a failed call reads as offline
export type ComputerStatus = { online: boolean; sessions: { name: string; running: boolean; busy: boolean }[] };
export const OFFLINE: ComputerStatus = { online: false, sessions: [] };
export const statusOf = (id: string): Promise<ComputerStatus> =>
    call<ComputerStatus>("computer_status", { id }).catch(() => OFFLINE);

export const computerHref = (id: string) => `/dashboard/computers/computer?id=${id}`;

export const buttonClass = `rounded-full border border-foreground px-4 py-1.5 font-mono text-sm transition-colors
    duration-200 hover:bg-foreground hover:text-background disabled:opacity-40`;

/// Calls `fn` every `ms` while mounted and the tab is visible. Chained timeouts,
/// not an interval, so a slow call never overlaps the next; a hidden tab skips
/// its ticks, so a backgrounded page stops asking the computer for anything. A
/// failed tick keeps the last value. Pass a stable `fn`.
export function usePoll<T>(fn: () => Promise<T>, ms: number): T | undefined {
    const [value, setValue] = useState<T>();
    useEffect(() => {
        let dead = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const tick = async () => {
            if (document.visibilityState === "visible") {
                try {
                    const next = await fn();
                    if (!dead) setValue(next);
                } catch {}
            }
            if (!dead) timer = setTimeout(tick, ms);
        };
        void tick();
        return () => {
            dead = true;
            clearTimeout(timer);
        };
    }, [fn, ms]);
    return value;
}

export function OnlineDot({ status }: { status?: ComputerStatus }) {
    const word = status ? (status.online ? "Online" : "Offline") : "Checking";
    return (
        <span
            role={"img"}
            aria-label={word}
            title={word}
            className={`inline-block h-2 w-2 shrink-0 rounded-full ${
                !status ? "bg-gray-400 motion-safe:animate-pulse" : status.online ? "bg-green-500" : "bg-red-500"
            }`}
        />
    );
}

// backdrop + dialog panel, the modalShell look; Escape or a backdrop click closes
export function Overlay({ label, onClose, children }: { label: string; onClose: () => void; children: ReactNode }) {
    useEffect(() => {
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === "Escape") onClose();
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [onClose]);
    return (
        <div
            className={"fixed inset-0 z-50 flex items-center justify-center bg-background/70 p-4 backdrop-blur-sm"}
            onClick={onClose}
        >
            <div
                role={"dialog"}
                aria-modal
                aria-label={label}
                className={`flex max-h-[85vh] w-full max-w-2xl flex-col gap-4 overflow-y-auto overscroll-contain rounded-2xl
                    border border-foreground/10 bg-background p-6 shadow-[0_24px_60px_-20px_rgba(0,0,0,0.5)]`}
                onClick={(e) => e.stopPropagation()}
            >
                {children}
            </div>
        </div>
    );
}

// what the server streams on `computer-setup` for one setup_computer run
type SetupEvent = { runId: string; line?: string; done?: true; ok?: boolean; error?: string; computerId?: string };
type Done = { ok: boolean; error?: string; computerId?: string };
export type SetupRun = { title: string; lines: string[]; done?: Done };

/// One setup_computer run at a time. `start` subscribes to `computer-setup`
/// BEFORE calling, so nothing emitted before the runId is known is lost —
/// those events wait in `early` and only the run's own are kept. The password
/// lives in `args` for the length of that one call and nowhere else: no state,
/// no ref. Closing the console does not stop the run; the server finishes it.
export function useSetup() {
    const [run, setRun] = useState<SetupRun | null>(null);
    const stop = useRef<(() => void) | undefined>(undefined);
    const alive = useRef(true);
    useEffect(() => {
        alive.current = true;
        return () => {
            alive.current = false;
            stop.current?.();
        };
    }, []);

    const start = async (title: string, args: Record<string, unknown>) => {
        stop.current?.();
        setRun({ title, lines: [] });
        let id: string | null = null;
        const early: SetupEvent[] = [];
        const apply = (e: SetupEvent) => {
            if (e.done) {
                stop.current?.();
                setRun((r) => r && { ...r, done: { ok: !!e.ok, error: e.error, computerId: e.computerId } });
            } else if (typeof e.line === "string") {
                const line = e.line;
                setRun((r) => r && { ...r, lines: [...r.lines, line] });
            }
        };
        const un = await onEvent<SetupEvent>("computer-setup", (e) => {
            if (id === null) early.push(e);
            else if (e.runId === id) apply(e);
        });
        if (!alive.current) return un();
        stop.current = un;
        try {
            id = (await call<{ runId: string }>("setup_computer", args)).runId;
            for (const e of early) if (e.runId === id) apply(e);
        } catch (err) {
            un();
            setRun((r) => r && { ...r, done: { ok: false, error: err instanceof Error ? err.message : String(err) } });
        }
    };

    const close = () => {
        stop.current?.();
        stop.current = undefined;
        setRun(null);
    };
    return { run, start, close };
}

/// The setup console: streamed lines in a polite live log, then the outcome.
export function SetupConsole({ run, onClose }: { run: SetupRun; onClose: () => void }) {
    // stick to the bottom unless the user scrolled up to read
    const logRef = useRef<HTMLDivElement>(null);
    const stick = useRef(true);
    useEffect(() => {
        if (stick.current && logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
    }, [run.lines]);

    return (
        <Overlay label={run.title} onClose={onClose}>
            <h2 className={"font-mono text-xl"}>{run.title}</h2>
            <div
                ref={logRef}
                role={"log"}
                aria-live={"polite"}
                aria-label={"Setup output"}
                tabIndex={0}
                onScroll={(e) => {
                    const el = e.currentTarget;
                    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
                }}
                className={`h-72 overflow-y-auto rounded-lg border border-foreground/15 bg-foreground/[0.03] p-3
                    font-mono text-xs leading-relaxed break-all whitespace-pre-wrap`}
            >
                {run.lines.length === 0 && <span className={"text-gray-400"}>Waiting for output…</span>}
                {run.lines.map((l, i) => {
                    // Tailscale SSH's "check" mode waits on this page; the line
                    // comes from the remote machine, so only this exact host links
                    const m = /^(.*?)(https:\/\/login\.tailscale\.com\/a\/[A-Za-z0-9]+)$/.exec(l);
                    return (
                        <div key={i}>
                            {m ? (
                                <>
                                    {m[1]}
                                    <a href={m[2]} target={"_blank"} rel={"noopener noreferrer"} className={"underline"}>
                                        {m[2]}
                                    </a>
                                </>
                            ) : (
                                l
                            )}
                        </div>
                    );
                })}
            </div>

            {!run.done && <p className={"font-mono text-xs text-gray-400 motion-safe:animate-pulse"}>Running…</p>}
            {run.done?.ok && (
                <div className={"flex items-center gap-3 font-mono text-sm"}>
                    <span className={"text-green-600 dark:text-green-400"} role={"status"}>
                        ● Ready
                    </span>
                    {run.done.computerId && (
                        <Link href={computerHref(run.done.computerId)} onClick={onClose} className={buttonClass}>
                            Open computer →
                        </Link>
                    )}
                </div>
            )}
            {run.done && !run.done.ok && (
                <p role={"alert"} className={"font-mono text-sm text-red-500"}>
                    {run.done.error || "Setup failed"}
                </p>
            )}

            <button
                type={"button"}
                onClick={onClose}
                className={"self-end font-mono text-sm text-gray-400 hover:text-foreground"}
            >
                Close
            </button>
        </Overlay>
    );
}
