// `call(cmd, args)` from lib/ipc.tsx lands here — what Tauri's `invoke` was.
// One route for every command, so authentication, the origin check and the
// error mapping exist exactly once.
//
//   401 — no session (the client sends the browser to /login)
//   403 — a cross-origin POST: the session cookie rides along, so a foreign
//         page must not be able to drive commands with it (contract §5)
//   404 — no such command
//   400 { error } — the handler threw: a user-facing message, as `Err(String)`
//   500 { error } — something threw a non-Error; logged here, not sent
import { commands } from "@/lib/server/commands";
import { env } from "@/lib/server/env";
import { requireUser, Unauthorized } from "@/lib/server/session";

export async function POST(req: Request, ctx: { params: Promise<{ cmd: string }> }) {
    // browsers always send Origin on a POST; a request without one is not a
    // browser riding the user's cookie
    const origin = req.headers.get("origin");
    if (origin !== null && origin !== new URL(env.baseUrl).origin) {
        return Response.json({ error: "Forbidden" }, { status: 403 });
    }

    try {
        const userId = await requireUser();

        const { cmd } = await ctx.params;
        if (!Object.hasOwn(commands, cmd)) return Response.json({ error: "Unknown command" }, { status: 404 });

        const args: unknown = await req.json().catch(() => null);
        if (typeof args !== "object" || args === null || Array.isArray(args)) {
            return Response.json({ error: "Invalid arguments" }, { status: 400 });
        }

        const result = await commands[cmd](userId, args as Record<string, unknown>);
        return Response.json(result ?? null);
    } catch (e) {
        if (e instanceof Unauthorized) return Response.json({ error: "Unauthorized" }, { status: 401 });
        if (e instanceof Error) return Response.json({ error: e.message }, { status: 400 });
        console.error("rpc: non-Error thrown", e);
        return Response.json({ error: "Internal error" }, { status: 500 });
    }
}
