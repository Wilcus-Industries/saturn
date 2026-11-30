<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/art/logo-landscape-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="public/art/logo-landscape-light.png" />
    <img src="public/art/logo-landscape-light.png" alt="Saturn" width="700" />
  </picture>
</p>

<p align="center">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=fff&style=flat" />
  <img alt="Next.js" src="https://img.shields.io/badge/Next.js-000?logo=nextdotjs&logoColor=fff&style=flat" />
  <img alt="PostgreSQL" src="https://img.shields.io/badge/PostgreSQL-4169E1?logo=postgresql&logoColor=fff&style=flat" />
  <img alt="Model Context Protocol" src="https://img.shields.io/badge/Model%20Context%20Protocol-000?logo=modelcontextprotocol&logoColor=fff&style=flat" />
  <img alt="Claude" src="https://img.shields.io/badge/Claude-D97757?logo=claude&logoColor=fff&style=flat" />
  <img src="https://img.shields.io/badge/Linux-FCC624?logo=linux&logoColor=000&style=flat" alt="Linux Badge">
  <img src="https://img.shields.io/badge/OpenRouter-94A3B8?logo=openrouter&logoColor=fff&style=flat" alt="OpenRouter Badge">
</p>

## Saturn

Saturn is Wilcus Industries' latest innovation in personal agent technology: an
agent you talk to, and the event-driven workflows it builds and runs for you. It
is a web app — sign in, bring your own model key, and everything you make is
yours alone.

> [!IMPORTANT]
> Saturn does not have a first release yet.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/demo/agent_dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="public/demo/agent_light.png" />
    <img src="public/demo/agent_dark.png" alt="Saturn" width="700" />
  </picture>
</p>

### Agent
- Saturn Agent: a streaming chat that reads, builds, validates and runs your workflows, and calls your MCP servers directly.
- Persistent memory with full-text search — no embedding call, no extra key.
- 300+ models via OpenRouter, with your own key. Self-hosted, also Claude Code through a local server.

### Automations
- No-code, event-driven workflows on a visual canvas: schedules, Discord mentions, Telegram messages, GitHub pushes/issues/PRs/releases/stars, and inbound webhooks.
- Agent nodes with MCP tools, skills and memory; Discord, Telegram and HTTP actions.

## Running it locally

You need Node 22.18 or later (the catalog check runs TypeScript natively) and
Postgres 16.

```sh
npm install
cp .env.example .env.local          # then fill it in — see below
createdb saturn                     # or point DATABASE_URL at any Postgres database
npm run db:migrate                  # applies db/schema.sql (idempotent)
npm run dev                         # http://localhost:3000
```

In `.env.local`, set `SATURN_SECRET_KEY` and `BETTER_AUTH_SECRET` to fresh
values (`openssl rand -base64 32` each) and keep
`BETTER_AUTH_URL=http://localhost:3000`. Open the app, create an account, and add
an OpenRouter key in Settings → Models.

`npm test` runs the test suite against a separate `saturn_test` database (it
migrates it itself); `npm run lint` and `npx tsc --noEmit -p .` are the static
checks.

## Deploying

Saturn is **one long-lived Node process**. The event stream, the cron scheduler
and the Discord / Telegram / GitHub listeners all live inside it, so it cannot run
on a serverless platform, and you must run **exactly one instance** — a second
would double-poll every bot and miss events sent to the other's streams.

```sh
npm ci
npm run build
npm run db:migrate                  # with DATABASE_URL set
npm start                           # next start; PORT picks the port (default 3000)
```

Environment (every variable, with comments, is in [`.env.example`](.env.example)):

| variable | |
|---|---|
| `DATABASE_URL` | the Postgres connection string |
| `SATURN_SECRET_KEY` | 32 bytes, hex or base64. Encrypts every stored secret — back it up; changing or losing it makes them unreadable |
| `BETTER_AUTH_SECRET` | signs sessions |
| `BETTER_AUTH_URL` | **the public origin** users reach, e.g. `https://saturn.example.com`, no trailing slash. Cross-origin RPC calls are refused against it, and OAuth redirects and webhook URLs are built from it |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | optional social sign-in; callback `<BETTER_AUTH_URL>/api/auth/callback/<google\|github>` |
| `SATURN_SELF_HOSTED` | leave unset on a server strangers can sign up to — see below |

Put it behind a TLS-terminating reverse proxy and serve it over https only (the
app sends HSTS). The event stream is Server-Sent Events on `/api/events`:
the proxy must not buffer it (the app sends `X-Accel-Buffering: no` for nginx) and
its idle timeout must exceed the 25s heartbeat. `/api/hooks/*` must be publicly
reachable for workflow webhooks to work.

## Self-hosted, single-owner mode

`SATURN_SELF_HOSTED=1` declares that you trust every account with the machine
Saturn runs on. It turns on what a shared server must not offer:

- the `run_command` shell tool and a per-chat working directory — commands run as
  the server's OS user, with **no sandbox** (the tool ships off; you grant it in
  Settings);
- Claude Code as a model provider, through a local
  [claude-code-openai-server](https://github.com/schmarta/claude-code-openai-server)
  on `127.0.0.1:8787`;
- workflow and MCP requests to private-network and loopback addresses (Ollama, a
  NAS, a local MCP CLI).

And it **closes sign-up once the first account exists**: that account owns the
instance. Run it on a machine you would hand that account a shell on.

## License

[MIT](LICENSE.md)
