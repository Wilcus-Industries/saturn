"use client";

// The one seam between the React app and the server. Pages stay client
// components and reach the backend only through here.
//
// Two shapes, because the backend speaks in exactly two:
//
//   `call()`   — request/response: POST /api/rpc/<cmd> with the args as JSON
//                (app/api/rpc/[cmd]/route.ts → lib/server/commands.ts).
//   `onEvent()`— the server pushing without being asked: one EventSource on
//                /api/events per page, shared by every listener and
//                multiplexed by event name (lib/server/bus.ts feeds it).
//
// On `revalidatePath`: there is deliberately no equivalent. A mutation the user
// just made is awaited by the caller, so the caller refetches — no invalidation
// bus needed. The only changes nobody asked for are the ones the *background*
// makes (a cron firing, a Discord message landing), and those arrive as
// `data-changed`, which `useAsync` already listens for. 23 revalidatePath calls
// collapse to one event and an await.
import { useCallback, useEffect, useRef, useState } from "react";

/// A command returns its JSON result or fails with `{ error }`; either way the
/// caller sees a value or a thrown Error carrying the server's message. A 401
/// means the session is gone, so the browser goes to sign in again.
export async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
    const res = await fetch(`/api/rpc/${encodeURIComponent(cmd)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(args ?? {}),
    });
    if (res.status === 401) {
        window.location.assign("/login");
        throw new Error("Signed out");
    }
    // a proxy's HTML error page is not JSON; fall back to the status line
    const body: unknown = await res.json().catch(() => null);
    if (!res.ok) {
        const error = (body as { error?: unknown } | null)?.error;
        throw new Error(typeof error === "string" ? error : `${res.status} ${res.statusText}`);
    }
    return body as T;
}

/// Fire-and-forget for the paths that genuinely cannot await (unmount and
/// page-hide flushes). `keepalive` is what lets the request outlive a closing
/// tab; browsers refuse a keepalive body over 64 KiB outright, so a bigger one
/// goes as a plain fetch. No 401 redirect here: nobody is waiting on the answer.
// ponytail: a body over ~60 KB (a big graph) is lost on a tab close — fine for
// an in-app unmount; chunk it or save on visibilitychange if big graphs lose edits.
export const callVoid = (cmd: string, args?: Record<string, unknown>) => {
    const body = JSON.stringify(args ?? {});
    void fetch(`/api/rpc/${encodeURIComponent(cmd)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        keepalive: new TextEncoder().encode(body).length < 60_000,
    }).catch(() => {});
};

/// Client-only pseudo-event, fired by `openEvents` when the stream comes back
/// after a drop — the server never sends it.
export const RECONNECTED = "events-reconnected";

const listeners = new Map<string, Set<(payload: unknown) => void>>();
let source: EventSource | undefined;
let connectedBefore = false;

function openEvents() {
    const es = new EventSource("/api/events");
    source = es;
    // Events sent while the stream was down are gone; a reconnect tells every
    // page to refetch, which is all a missed `data-changed` would have done, and
    // fires `RECONNECTED` for state a refetch cannot recover (a test run whose
    // `run-finished` may be among the lost).
    es.onopen = () => {
        if (connectedBefore) {
            for (const name of [DATA_CHANGED, RECONNECTED]) listeners.get(name)?.forEach((fn) => fn(null));
        }
        connectedBefore = true;
    };
    es.onmessage = (e: MessageEvent<string>) => {
        const { name, payload } = JSON.parse(e.data) as { name: string; payload: unknown };
        listeners.get(name)?.forEach((fn) => fn(payload));
    };
    // EventSource retries a dropped connection itself, but gives up for good on
    // a non-200 answer (a 401, a proxy's 502 mid-restart) — so retry that here.
    // ponytail: a signed-out tab polls every 5s until its next call() redirects
    // it; add backoff if idle tabs ever matter.
    es.onerror = () => {
        if (es.readyState !== EventSource.CLOSED) return;
        source = undefined;
        setTimeout(() => source ?? openEvents(), 5000);
    };
}

/// Resolves to the unlisten once the stream is open — the server subscribes
/// before it answers, so a caller that awaits this and then starts something
/// (the designer's test run) cannot miss its first events. A stream that fails
/// to open resolves it too: the caller's next call() surfaces the cause. The
/// stream opens on the first listener and stays open.
export const onEvent = <T,>(name: string, fn: (payload: T) => void): Promise<() => void> => {
    const handler = (payload: unknown) => fn(payload as T);
    let set = listeners.get(name);
    if (!set) listeners.set(name, (set = new Set()));
    set.add(handler);
    if (!source) openEvents();
    const es = source!;
    const unlisten = () => void set.delete(handler);
    if (es.readyState === EventSource.OPEN) return Promise.resolve(unlisten);
    return new Promise((resolve) => {
        const done = () => {
            es.removeEventListener("open", done);
            es.removeEventListener("error", done);
            resolve(unlisten);
        };
        es.addEventListener("open", done);
        es.addEventListener("error", done);
    });
};

/// Payload of the `run-log` event the server pushes while a run executes, and the
/// shape stored in `workflow_run.log`. Lives here because this is the seam it
/// crosses. kind "image": text is a data:image/… URL — the designer console
/// renders it inline; a stored run log keeps a placeholder instead.
export type ConsoleLine = { kind: "print" | "info" | "warn" | "error" | "image"; text: string };

/// Emitted by the server after any background mutation — a scheduled run finishing, an
/// event delivering. NOT emitted for RPC mutations: the caller of those already
/// knows, and echoing them back would make every save refetch twice.
const DATA_CHANGED = "data-changed";

export type Async<T> = {
    data: T | undefined;
    error: string | undefined;
    /// True only until the FIRST load resolves. A background refetch keeps the
    /// stale rows on screen rather than flashing the skeleton again — the whole
    /// reason this isn't just `data === undefined`.
    loading: boolean;
    reload: () => void;
};

/// The client-fetch replacement for a server component's `await db.query(...)`.
/// Pass a stable `load` (wrap it in useCallback) — it is the dependency.
export function useAsync<T>(load: () => Promise<T>, opts?: { live?: boolean }): Async<T> {
    // Omit<Async<T>, "reload"> rather than an inline optional-field shape: with
    // `data?: T` the spread below produces a type whose `data` key is optional,
    // which does not satisfy `Async<T>`'s required-but-undefined `data`.
    const [state, setState] = useState<Omit<Async<T>, "reload">>({
        data: undefined,
        error: undefined,
        loading: true,
    });
    // guards against a slow first request resolving after a fast second one and
    // overwriting it — the classic client-fetch race a server component can't have
    const seq = useRef(0);
    const live = opts?.live ?? true;

    const run = useCallback(() => {
        const mine = ++seq.current;
        load().then(
            (data) => {
                if (seq.current === mine) setState({ data, error: undefined, loading: false });
            },
            (err: unknown) => {
                // keep the last good `data` on a failed refetch — a transient
                // error should not blank a page that was rendering fine
                if (seq.current === mine) {
                    setState((prev) => ({
                        ...prev,
                        error: err instanceof Error ? err.message : String(err),
                        loading: false,
                    }));
                }
            },
        );
    }, [load]);

    useEffect(run, [run]);

    useEffect(() => {
        if (!live) return;
        // listen() resolves to the unlisten fn asynchronously; if the effect is
        // torn down first, unlisten as soon as it arrives
        let stop: (() => void) | undefined;
        let dead = false;
        void onEvent(DATA_CHANGED, () => run()).then((un) => {
            if (dead) un();
            else stop = un;
        });
        return () => {
            dead = true;
            stop?.();
        };
    }, [live, run]);

    return { ...state, reload: run };
}

/// Shared placeholder for the gap server components didn't have. Deliberately
/// plain text rather than shimmering boxes: every page here is monospace rows on
/// a dark ground, and a skeleton that doesn't match its content reads worse than
/// one line that admits what it's doing.
export function Loading({ what = "loading" }: { what?: string }) {
    return (
        <p
            className={`font-mono text-sm text-gray-400 motion-safe:animate-pulse`}
            aria-live={"polite"}
        >
            {what}…
        </p>
    );
}

export function ErrorNote({ error, retry }: { error: string; retry?: () => void }) {
    return (
        <p className={"font-mono text-sm text-red-500"} role={"alert"}>
            {error}
            {retry && (
                <button
                    type={"button"}
                    onClick={retry}
                    className={"ml-3 underline underline-offset-4 hover:text-foreground"}
                >
                    retry
                </button>
            )}
        </p>
    );
}
