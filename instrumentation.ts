// Next calls `register` once per server instance, before it serves a request —
// in `next dev` too, which keeps the desktop's behavior of running every loop
// in development. Next itself skips it during `next build`
// (NEXT_PHASE=phase-production-build), so a build never starts a loop or opens
// a database connection.
export async function register() {
    // the background loops need Node (pg, timers, sockets); the dynamic import
    // keeps them out of the edge bundle entirely
    if (process.env.NEXT_RUNTIME !== "nodejs") return;
    const { startBackground } = await import("./lib/server/background");
    startBackground();
}
