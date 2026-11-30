// Where an MCP server's authorization server sends the browser back to
// (registered as the redirect URI by inbound.beginMcpConnect). The state is
// bound to the signed-in user who started the flow; inbound.finishMcpConnect
// checks that, exchanges the code, stores the tokens and re-runs discovery.
// The result goes back to settings as `?connected=<entryId>` or
// `?connect_error=<message>` — never a token or a code in a URL or a log.
import { env } from "@/lib/server/env";
import { finishMcpConnect } from "@/lib/server/inbound";
import { requireUser, Unauthorized } from "@/lib/server/session";
import { errMsg } from "@/lib/server/util";

/** Bounds a server-influenced message (e.g. "MCP error: …") in the URL. */
const MAX_ERROR = 200;

export async function GET(req: Request) {
    let userId: string;
    try {
        userId = await requireUser();
    } catch (e) {
        if (e instanceof Unauthorized) return Response.redirect(`${env.baseUrl}/login`, 303);
        throw e;
    }

    const settings = (key: string, value: string) =>
        Response.redirect(`${env.baseUrl}/dashboard/settings?${new URLSearchParams({ [key]: value })}`, 303);

    const params = new URL(req.url).searchParams;
    const error = params.get("error");
    // the authorization server wrote this; cap it so it cannot shape the
    // connect card (the Rust's 80-char cap)
    if (error !== null) return settings("connect_error", `Authorization was refused (${error.slice(0, 80)})`);
    const code = params.get("code");
    if (!code) return settings("connect_error", "Authorization returned no code");

    try {
        const entryId = await finishMcpConnect(userId, params.get("state") ?? "", code);
        return settings("connected", entryId);
    } catch (e) {
        return settings("connect_error", errMsg(e).slice(0, MAX_ERROR));
    }
}
