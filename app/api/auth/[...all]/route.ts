import { toNextJsHandler } from "better-auth/next-js";
import { auth } from "@/lib/auth";
import { readCapped } from "@/lib/server/http";

// Nothing in front of better-auth limits a body, and these routes need no
// session — so a cap here is what keeps a stranger from making the one shared
// process buffer an arbitrary upload. A sign-in or sign-up body is under 1 KB.
const MAX_AUTH_BODY = 65_536;

const handler = toNextJsHandler(auth);

export const { GET } = handler;

export async function POST(req: Request): Promise<Response> {
    const { bytes, truncated } = await readCapped(new Response(req.body), MAX_AUTH_BODY);
    if (truncated) return Response.json({ message: "Request too large" }, { status: 413 });
    // Not `new Request(req, …)`: Next hands us a NextRequest, and undici's
    // Request constructor reads private state a subclass instance doesn't carry.
    return handler.POST(
        new Request(req.url, { method: req.method, headers: req.headers, body: new Uint8Array(bytes) }),
    );
}
