// The four background loops, started once per server process from
// instrumentation.ts — what main.rs's `setup` did after `app.manage(store)`.
// They serve ALL users: the scheduler scans every user's active workflows, and
// each transport holds one connection per distinct bot token / watch across
// every user's subscriptions.
//
// No supervisor: a loop that dies dies alone — which is already the isolation a
// supervisor would buy — and each loop retries internally. Nothing here is tied
// to a browser tab: closing every tab must not stop the scheduler or drop a
// Gateway socket; these belong to the server process and outlive any request.
import { start as startGateway } from "@/lib/server/gateway";
import { start as startGithub } from "@/lib/server/github";
import { startScheduler } from "@/lib/server/runner";
import { start as startTelegram } from "@/lib/server/telegram";

/** Safe to call twice (dev HMR, a second bundle): each loop guards itself with a
 *  globalThis flag. */
export function startBackground(): void {
    startScheduler();
    startGateway();
    startTelegram();
    startGithub();
}
