// The server pushing without being asked — what Tauri's `app.emit` was. Every
// `emit(userId, …)` reaches that user's open `/api/events` streams and nobody
// else's; a user with no tab open simply drops the event, exactly as an emit
// with no window listening did. In-process only: one long-lived Node server is
// the architecture (contract §1), so there is no broker.
//
// Lives on globalThis because a second copy of this module (dev HMR
// re-evaluating it, or Next bundling instrumentation.ts apart from the route
// handlers) would otherwise hold its own empty map, and emits from the
// background loops would never reach the event stream.

type Listener = (name: string, payload: unknown) => void;

const g = globalThis as typeof globalThis & { __saturnBus?: Map<string, Set<Listener>> };
const subs = (g.__saturnBus ??= new Map<string, Set<Listener>>());

export function emit(userId: string, name: string, payload: unknown): void {
    for (const fn of subs.get(userId) ?? []) {
        // one dead stream must not throw into a run or a background loop that
        // happened to emit, nor starve the user's other tabs
        try {
            fn(name, payload);
        } catch (e) {
            console.error("bus: subscriber failed", e);
        }
    }
}

/** Returns the unsubscribe; calling it twice is harmless. */
export function subscribe(userId: string, fn: Listener): () => void {
    let set = subs.get(userId);
    if (!set) subs.set(userId, (set = new Set()));
    set.add(fn);
    return () => {
        set.delete(fn);
        // drop the empty bucket, unless a newer subscribe already replaced it
        if (set.size === 0 && subs.get(userId) === set) subs.delete(userId);
    };
}
