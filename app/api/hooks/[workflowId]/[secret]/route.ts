// Inbound webhook for a workflow's `event:webhook` node — a thin HTTP shell over
// inbound.deliverWebhook, which holds the verification and the reasoning. POST
// only (Next answers any other method 405 on its own). Unauthenticated by
// design: the secret path segment is the credential, so no session, no cookies
// and no CORS headers. Every verification failure is the same 404 bytes.
import { deliverWebhook } from "@/lib/server/inbound";

export async function POST(req: Request, ctx: { params: Promise<{ workflowId: string; secret: string }> }) {
    const { workflowId, secret } = await ctx.params;
    const status = await deliverWebhook(workflowId, secret, req);
    if (status === 202) return Response.json({ ok: true }, { status });
    if (status === 429) return new Response("Too Many Requests", { status });
    return new Response("Not Found", { status: 404 });
}
