---
name: verify
description: How to run and verify Saturn changes end-to-end (the web app, its Postgres databases, a signed-in session, driving the dashboard with Playwright)
---

# Verifying Saturn

Saturn is a Next.js server with a Postgres database. `npm run dev` is `next dev`
on :3000; `instrumentation.ts` starts all four background loops (cron scheduler,
Discord Gateway, Telegram poller, GitHub poller) in it, so scheduled and
event-driven workflows are live in dev.

## Checks

- `npm test` (`vitest run`) — the only test suite: 27 files, 322 tests, including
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
  `has_*` booleans). That is the point; check `has_openrouter_key` / `has_anthropic_key` /
  `list_registry`'s `has_token` instead.
- `.env.local` holds the dev env; process env overrides it. Sign-in needs
  `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` there — without both, `/login`
  shows a notice instead of a button and nobody can sign in.

## Launch

- `npm run dev` from the repo root. Server logs (the transports' `[telegram <fp>]`,
  `[gateway]`, `[scheduler]` lines, RPC errors) go to that terminal.
- **One `next dev` per checkout** — a second is refused ("Another next dev server
  is already running"). A second one has to run from a copy of the tree on
  another port (`npx next dev -p 3457`).
- Production check: `npm run build && npx next start -p 3591` with
  `BETTER_AUTH_URL=http://localhost:3591` — the RPC route refuses any `Origin`
  that is not `BETTER_AUTH_URL`'s, so it must match the port you browse.

## A signed-in session

Every check that touches data needs a signed-in user, and **sign-in is Google
only** (`lib/auth.ts`): there is no email + password, so a script cannot create
a throwaway account the way it once did. Sign in once with a real Google account
in a headed browser, save that context with Playwright's
`context.storageState({ path })`, and start scripted runs from it
(`browser.newContext({ storageState })`). The session belongs to a real account,
so create throwaway *data* under it and delete what you made.

Deleting a `"user"` row cascades everything it owned (workflows, runs, registry,
chats, memory, secrets). Never touch rows of a user you did not create.

## Driving the UI

Playwright is pre-installed globally (`require("playwright")` resolves; browsers
are in `/opt/pw-browsers`). Write the script in your scratchpad and run it with
`node`:

```js
const { chromium } = require("playwright");
const B = "http://localhost:3000";
(async () => {
  const browser = await chromium.launch();
  // state.json: a Google sign-in saved earlier (see "A signed-in session")
  const context = await browser.newContext({ storageState: "state.json", viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));

  await page.goto(B + "/dashboard/agent");
  await page.waitForURL(/\/dashboard\/agent/);

  // any command, as the signed-in user (same origin, so the RPC origin check passes)
  const rpc = (cmd, args) => page.evaluate(async ([c, a]) => {
    const r = await fetch(`/api/rpc/${c}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(a ?? {}) });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, [cmd, args]);
  console.log(await rpc("provider_status"));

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
- `/dashboard/settings` — the OpenRouter and Anthropic provider tiles, MCP servers, Saturn
  Agent's builtin tools (17).
- Two-step delete buttons auto-disarm after 3s; card grids reflow after a delete,
  so a second click at the old coordinates lands on the next card.

Other surfaces from the shell:

- **Webhooks:** call `webhook_url { workflowId }` through `rpc`, then
  `curl -X POST -H 'content-type: application/json' -d '{"a":1}' <url>` → 202 and
  an `event` run in `/dashboard/workflows/runs?id=`. A wrong secret is 404.
- **What every account is refused:** `provider_status` lists only the hosted OpenRouter and Anthropic rows (no local provider),
  there is no shell tool or working directory, and an http-request node aimed at
  `http://127.0.0.1` fails the egress guard.
- **Tenancy:** a second throwaway user asking for the first user's workflow id
  gets "Not found", exactly like an unknown id.
