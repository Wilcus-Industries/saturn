// `onEvent(name, fn)` from lib/ipc.tsx listens here — what Tauri's event
// channel was. One Server-Sent Events stream per tab carries every bus event
// for the signed-in user, each as one `data:` message holding `{ name, payload }`.
// The client multiplexes by name; EventSource reconnects on its own.
import { auth } from "@/lib/auth";
import { subscribe } from "@/lib/server/bus";
import { requireUser, Unauthorized } from "@/lib/server/session";

export const dynamic = "force-dynamic";

// under the ~60s idle timeout common to reverse proxies and load balancers
const HEARTBEAT_MS = 25_000;

export async function GET(req: Request) {
    let userId: string;
    try {
        userId = await requireUser();
    } catch (e) {
        if (e instanceof Unauthorized) return new Response(null, { status: 401 });
        throw e;
    }

    const enc = new TextEncoder();
    let stop = () => {};
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            const send = (chunk: string) => controller.enqueue(enc.encode(chunk));
            const unsubscribe = subscribe(userId, (name, payload) =>
                send(`data: ${JSON.stringify({ name, payload })}\n\n`),
            );
            const end = () => {
                stop();
                try {
                    controller.close();
                } catch {
                    // already closed by a cancel
                }
            };
            // The session is checked again on every beat, not only at open: a
            // signed-out, expired or revoked session must stop receiving this
            // user's chats and run output. Closing makes EventSource reconnect,
            // get a 401, and the client goes to /login. A failed check closes
            // too — the reconnect re-checks. No refresh: this response can no
            // longer set the cookie a refresh would rewrite.
            const beat = setInterval(() => {
                send(": ping\n\n");
                auth.api.getSession({ headers: req.headers, query: { disableRefresh: true } }).then(
                    (s) => s?.user.id !== userId && end(),
                    end,
                );
            }, HEARTBEAT_MS);
            stop = () => {
                clearInterval(beat);
                unsubscribe();
            };
            req.signal.addEventListener("abort", end, { once: true });
            // a first byte so proxies commit to streaming right away
            send(": open\n\n");
        },
        cancel() {
            stop();
        },
    });

    return new Response(stream, {
        headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            // no-transform is what keeps Next's gzip (compress: true) from
            // buffering the stream; X-Accel-Buffering does the same for nginx
            "Cache-Control": "no-cache, no-transform",
            "X-Accel-Buffering": "no",
        },
    });
}
