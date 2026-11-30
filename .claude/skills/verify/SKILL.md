---
name: verify
description: How to run and verify Saturn changes end-to-end (the web app, its Postgres databases, throwaway users, driving the dashboard with Playwright)
---

# Verifying Saturn

Saturn is a Next.js server with a Postgres database. `npm run dev` is `next dev`
on :3000; `instrumentation.ts` starts all four background loops (cron scheduler,
Discord Gateway, Telegram poller, GitHub poller) in it, so scheduled and
event-driven workflows are live in dev.

## Checks

- `npm test` (`vitest run`) — the only test suite: 24 files, 324 tests, including
  the 49 golden interpreter fixtures and the 30 validator cases. It migrates and
  uses `saturn_test`, never the dev database. One file:
  `npx vitest run lib/server/<mod>.test.ts`. Tests make their own user with
  `testUser()` and touch only its rows, so files run in parallel safely.
- `npm run lint` — regenerates-and-compares `catalog.json`, then ESLint. Any edit
  to a descriptor in `lib/integrations.ts` needs `node scripts/gen-catalog.mjs`.
- `npx tsc --noEmit -p .` — the type check. `call()` is untyped: a renamed or
  removed command still compiles, so grep `lib/server/commands.ts` for every
  `call("…")` you touch.
- `npm run build` — catches what dev does not (route config, server/client
  boundary mistakes). Build output warnings about "dynamic filesystem access" are
  known.

## Data

- Postgres 16, local: `postgres://saturn:saturn@127.0.0.1:5432/saturn` (dev) and
  `…/saturn_test` (tests). If a connection is refused:
  `pg_ctlcluster 16 main start`. Inspect with
  `psql postgres://saturn:saturn@127.0.0.1:5432/saturn`.
- After pulling a schema change: `npm run db:migrate` (idempotent).
- Secrets are in the `secret` table, AES-256-GCM ciphertext under
  `SATURN_SECRET_KEY` — not readable from `psql`, and no RPC returns one (only
  `has_*` booleans). That is the point; check `has_openrouter_key` /
  `list_registry`'s `has_token` instead.
- `.env.local` holds the dev env and sets `SATURN_SELF_HOSTED=1`. Process env
  overrides it: `SATURN_SELF_HOSTED=0 npm run dev` runs hosted mode.

## Launch

- `npm run dev` from the repo root. Server logs (the transports' `[telegram <fp>]`,
  `[gateway]`, `[scheduler]` lines, RPC errors) go to that terminal.
- **One `next dev` per checkout** — a second is refused ("Another next dev server
  is already running"). Run both modes one after the other, or the second from a
  copy of the tree on another port (`npx next dev -p 3457`).
- Production check: `npm run build && npx next start -p 3591` with
  `BETTER_AUTH_URL=http://localhost:3591` — the RPC route refuses any `Origin`
  that is not `BETTER_AUTH_URL`'s, so it must match the port you browse.

## Throwaway users

Every check that touches data needs a signed-in user. Create throwaway ones with
an `@example.test` address and **delete them when you finish**:

```sh
psql postgres://saturn:saturn@127.0.0.1:5432/saturn \
  -c "delete from \"user\" where email like '%@example.test'"
```

Deleting the user cascades everything it owned (workflows, runs, registry,
chats, memory, secrets). This matters twice over in self-hosted mode: **sign-up
closes once one user exists**, so a leftover throwaway user locks the next agent
out of signing up. Never touch rows of a user you did not create.

## Driving the UI

Playwright is pre-installed globally (`require("playwright")` resolves; browsers
are in `/opt/pw-browsers`). Write the script in your scratchpad and run it with
`node`:

```js
const { chromium } = require("playwright");
const B = "http://localhost:3000";
(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));

  await page.goto(B + "/login");
  await page.getByRole("button", { name: /sign up|create/i }).first().click();
  await page.fill('input[name="name"]', "Verify");
  await page.fill('input[name="email"]', `verify-${Date.now()}@example.test`);
  await page.fill('input[name="password"]', "correct-horse-battery-9");
  await page.locator('form button[type="submit"]').click();
  await page.waitForURL(/\/dashboard\/agent/);

  // any command, as the signed-in user (same origin, so the RPC origin check passes)
  const rpc = (cmd, args) => page.evaluate(async ([c, a]) => {
    const r = await fetch(`/api/rpc/${c}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(a ?? {}) });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, [cmd, args]);
  console.log(await rpc("server_info"));

  await page.screenshot({ path: "agent.png" });
  console.log("errors:", errors);
  await browser.close();
})();
```

Look at the screenshots you take. Pages to know:

- `/dashboard/agent` — the chat. With no OpenRouter key a send streams back the
  "no connected provider" error over SSE, which still exercises the whole path.
- `/dashboard/workflows` — create throwaway workflows via the "+" card;
  `/dashboard/workflows/designer?id=` — ▶ test-runs the saved graph and streams
  `run-log` into the console.
- `/dashboard/settings` — provider tiles (OpenRouter only when hosted), MCP
  servers, Saturn Agent's builtin tools (17 hosted, 18 self-hosted).
- Two-step delete buttons auto-disarm after 3s; card grids reflow after a delete,
  so a second click at the old coordinates lands on the next card.

Other surfaces from the shell:

- **Webhooks:** call `webhook_url { workflowId }` through `rpc`, then
  `curl -X POST -H 'content-type: application/json' -d '{"a":1}' <url>` → 202 and
  an `event` run in `/dashboard/workflows/runs?id=`. A wrong secret is 404.
- **Hosted-mode refusals:** with `SATURN_SELF_HOSTED=0`, `saturn_set_cwd` fails,
  `saturn_cwd` returns `""`, `provider_status` lists only OpenRouter, and an
  http-request node aimed at `http://127.0.0.1` fails the egress guard.
- **Tenancy:** a second throwaway user asking for the first user's workflow id
  gets "Not found", exactly like an unknown id.
