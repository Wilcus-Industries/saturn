// Inbound-event dispatch: the subscription feed every real-time transport
// reads, and the validate → claim → execute funnel every delivery goes through.
// Port of src-tauri/src/events.rs.
//
// PARTIAL — wave 1 ports ONLY the change signal below, because store.ts calls
// it after every workflow mutation and that must keep working today. The rest
// of events.rs (the subscription feed and its cache, `fp`, `ingestEvent`,
// `samplePayload`, the module header's transport interface) is ported into
// THIS file in a later wave. That port must also make `subscriptionsChanged()`
// drop the cached feed first, as the Rust did (`*CACHE.lock() = None`).
//
// - **Every workflow and variable mutation must call `subscriptionsChanged()`**
//   — it drops the cached feed and wakes every transport. Without it a saved bot
//   token is invisible for up to 60s and a deleted event node keeps delivering.
//   The calls live on the store/registry functions, not on the commands, so no
//   future RPC command or agent tool can forget it.

const listeners = new Set<() => void>();

/**
 * Wakes on every `subscriptionsChanged()`. Register it **before** the first
 * subscription read and keep it for the life of the transport — a listener
 * added after a mutation has already published will not see it. Returns the
 * unsubscribe.
 *
 * The Rust used a tokio `watch` so a burst of designer autosaves collapsed into
 * one wake-up; here every call invokes every listener, so a transport debounces
 * (~2s) on its side, which it already did.
 */
export function onSubscriptionsChanged(fn: () => void): () => void {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

/**
 * Wakes every transport. Fire-and-forget, and a no-op when nothing is listening.
 * **Every workflow and variable mutation must call this** — the cached feed and
 * the live connections are both stale until it does.
 */
export function subscriptionsChanged(): void {
    for (const fn of listeners) {
        // a listener that throws must not turn the caller's committed write into
        // an error — the Rust `send_modify` could not fail either
        try {
            fn();
        } catch (e) {
            console.error("[events] subscriptions-changed listener:", e);
        }
    }
}
