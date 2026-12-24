# Deployment Guide

Outpost consists of seven services (web dashboard, Discord bot, GitHub app, Slack bot, Teams bot, Linear sync, worker) sharing a single PostgreSQL database with pgvector. Each deployment environment (staging, production) has its own separate database — see [Environments](#environments-staging--production).

## Prerequisites

- Node.js 24+
- PostgreSQL 16 with pgvector extension
- Docker (for containerized deployment)
- Railway account (recommended) or equivalent PaaS

## Quick Start with Railway

Railway auto-deploys from GitHub and natively supports Docker-based services.

1. Push the repo to GitHub
2. Create a new project on [Railway](https://railway.app)
3. Add a **PostgreSQL** service (Railway has native Postgres with pgvector support)
4. Enable pgvector: connect to the database and run `CREATE EXTENSION IF NOT EXISTS vector;`
5. Add seven services from the repo, each pointing to its Dockerfile. Leave Root Directory empty: the build context must be the repo root, because every Dockerfile runs `turbo prune` across the monorepo. Set each service's build and deploy settings in the service settings, as listed in [Railway service settings](#railway-service-settings) below:
    - **outpost-web** — `apps/web/Dockerfile` (web service, port 3000, health check `/api/health`)
    - **outpost-discord-bot** — `apps/discord-bot/Dockerfile` (background worker, no public URL needed — gateway connects outbound)
    - **outpost-github-app** — `apps/github-app/Dockerfile` (web service, port 3200, needs public URL for webhooks)
    - **outpost-slack-bot** — `apps/slack-bot/Dockerfile` (background worker, Socket Mode — no public URL needed)
    - **outpost-teams-bot** — `apps/teams-bot/Dockerfile` (web service, needs public URL for the Bot Framework messaging endpoint)
    - **outpost-linear-sync** — `apps/linear-sync/Dockerfile` (web service, needs public URL for Linear webhooks)
    - **outpost-worker** — `apps/worker/Dockerfile` (background job processor — Postgres queue + scheduler, no public URL needed)
6. Share `DATABASE_URL` across all services using Railway's variable references (`${{Postgres.DATABASE_URL}}`)
7. Fill in the remaining secret environment variables (`DISCORD_TOKEN`, `OPENAI_API_KEY`, etc. — see Environment Variables below)
8. Configure custom domains for the web dashboard, GitHub App webhook endpoint, Teams bot messaging endpoint, and Linear sync webhook endpoint

### Railway service settings

Railway deprecated config-as-code files (`railway.toml` / `railway.json`) and stops
reading them on 2026-12-01, so every build and deploy setting lives in the
service settings instead. Leave each service's Config file path empty.

| Service               | Dockerfile path               | Healthcheck path | Restart policy | Cron schedule | Watch paths            |
| --------------------- | ----------------------------- | ---------------- | -------------- | ------------- | ---------------------- |
| `outpost-web`         | `apps/web/Dockerfile`         | (none)           | (default)      | --            | --                     |
| `outpost-github-app`  | `apps/github-app/Dockerfile`  | `/health`        | `ALWAYS`       | --            | --                     |
| `outpost-worker`      | `apps/worker/Dockerfile`      | `/health`        | `ALWAYS`       | --            | --                     |
| `outpost-discord-bot` | `apps/discord-bot/Dockerfile` | (none)           | `ALWAYS`       | --            | --                     |
| `outpost-release-bot` | `apps/release-bot/Dockerfile` | (none)           | `NEVER`        | `0 * * * *`   | see release-bot README |
| `outpost-slack-bot`   | `apps/slack-bot/Dockerfile`   | (none)           | `ALWAYS`       | --            | --                     |
| `outpost-teams-bot`   | `apps/teams-bot/Dockerfile`   | `/health`        | `ALWAYS`       | --            | --                     |
| `outpost-linear-sync` | `apps/linear-sync/Dockerfile` | `/health`        | `ALWAYS`       | --            | --                     |

Set the builder to Dockerfile. While a service has no Config file path, Railway still reads a
`railway.toml` at the repo root of the deployed commit, and that file wins over the service
settings. A branch or fork that still has one builds whatever it names, so keep it out of
every branch a service deploys from.

### What gets deployed

| Service             | Type       | Port (default)            | Health Check    |
| ------------------- | ---------- | ------------------------- | --------------- |
| outpost-web         | Web        | 3000                      | GET /api/health |
| outpost-discord-bot | Worker     | 3001                      | GET /health     |
| outpost-github-app  | Web        | 3200                      | GET /health     |
| outpost-slack-bot   | Worker     | 3002                      | GET /health     |
| outpost-teams-bot   | Web        | 3978 (bot), 3003 (health) | GET /health     |
| outpost-linear-sync | Web        | 3004                      | GET /health     |
| outpost-worker      | Worker     | 3005 (image default)      | GET /health     |
| outpost-db          | PostgreSQL | --                        | --              |

Ports are the code's defaults (`process.env.PORT`/`HEALTH_PORT` fallback) — Railway may assign different values via its own `PORT` env var per service.

**Five** services read the same `HEALTH_PORT` variable, each with a different fallback:

| Service               | Fallback in code | Pinned by its Dockerfile |
| --------------------- | ---------------- | ------------------------ |
| `outpost-discord-bot` | 3001             | `ENV HEALTH_PORT=3001`   |
| `outpost-slack-bot`   | 3002             | `ENV HEALTH_PORT=3002`   |
| `outpost-teams-bot`   | 3003             | `ENV HEALTH_PORT=3003`   |
| `outpost-linear-sync` | 3004             | (not pinned)             |
| `outpost-worker`      | 3003             | `ENV HEALTH_PORT=3005`   |

What separates them in a deployed environment is each image pinning its own value — not the
variable itself. So a single `HEALTH_PORT` in a shared local `.env` collapses **all five**
onto that one port rather than separating anything: `.env.example`'s `HEALTH_PORT=3005` suits
running one service at a time, and running several together needs a per-process override.

One further asymmetry: the worker resolves `PORT ?? HEALTH_PORT ?? 3003`
(`apps/worker/src/index.ts`), so a platform-injected `PORT` **overrides** `HEALTH_PORT` — and
since its Dockerfile probes 3005 unconditionally, an injected `PORT` moves the listener while
the health check keeps checking 3005.

Several services use `PORT` and `HEALTH_PORT` for **different** listeners rather than as
alternatives — the Teams bot serves health on `HEALTH_PORT` (3003) and the Bot Framework
endpoint on `PORT` (3978), and Linear sync reads both as well. Only the worker treats them as
a fallback chain.

## Environment Variables

Copy `.env.example` and fill in all values. Key groups:

- **Database**: `DATABASE_URL`
- **Auth**: `NEXTAUTH_URL`, `NEXTAUTH_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`
- **AI**: `OPENAI_API_KEY` on the worker and web service, plus `PATHFINDER_URL`
- **Optional AI rollback**: `AI_RESPONSE_PROVIDER=anthropic` and `ANTHROPIC_API_KEY`; clear any explicit OpenAI model overrides
- **Discord**: `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, `GUILD_ID`, `MONITORED_CHANNEL_IDS`
- **GitHub App**: `GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY`, `GITHUB_INSTALLATION_ID`, `GITHUB_WEBHOOK_SECRET`, `GITHUB_TEAM_LOGINS` (optional)
- **Slack**: `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, `SLACK_SIGNING_SECRET`, `MONITORED_CHANNEL_IDS`, `TEAM_MEMBER_IDS` (optional)
- **Slack ticket mirror**: `SLACK_MIRROR_MODE` (`off` | `shadow` | `live`, default `off`), `SLACK_MIRROR_CHANNEL_ID` (channel ID, not name). **Set both on `outpost-worker` AND on every service that creates tickets** (`outpost-discord-bot`, `outpost-github-app`): the handler runs in the worker, but the producers gate on the same config via `readSlackMirrorConfig()` inside `InboundHandler`, so vars present only on the worker mean no job is ever enqueued and the mirror is silently dead. `live` also needs `SLACK_BOT_TOKEN` with `chat:write` **on the worker**. Without it the mirror does NOT simply log once and carry on: each mirror job dead-letters, one per ticket and one per reply, and that content is gone rather than retried once the token appears. Set the token before setting `live`, or leave the mode `off`. `shadow` needs no token. Any mode is inert while `SLACK_MIRROR_CHANNEL_ID` is unset. Invite the bot to the channel or posts fail `not_in_channel`, which the handler treats as permanent and does not retry. Which tickets get mirrored is decided by `isMirrorableSource()` in `packages/outpost/shared/src/platforms/slack-mirror-config.ts` (today: Discord + GitHub issues and discussions; Slack-sourced tickets are excluded because they already live in Slack). **Scope in v1: ticket-opens from Discord and GitHub, AI replies on both, and community follow-ups from Discord only.** A follow-up comment on a GitHub issue or discussion does NOT reach the mirror: `apps/github-app/src/webhooks/issue-comment.ts` appends its `Message` row directly rather than through `InboundHandler`, so it never enqueues a mirror job, and GitHub Discussions have no comment webhook at all. Nothing logs the omission, so a Slack thread that stops after the AI reply means "no Discord follow-ups", not "the reporter went quiet" — check the GitHub thread itself before concluding anything from the mirror. `SLACK_MIRROR_MODE` is intentionally independent of `SHADOW_MODE`: that flag protects community surfaces, while the mirror targets an internal channel — see the shadow-mode section for the documented exception. Keep `SLACK_MIRROR_CHANNEL_ID` out of the Slack bot's `MONITORED_CHANNEL_IDS`: the bot drops `bot_id` events today, so its own mirror posts do not become tickets, but monitoring the mirror channel would duplicate ticket context into the inbound path and leave the loop one filter change away.
- **Teams**: `TEAMS_APP_ID`, `TEAMS_APP_PASSWORD`, `TEAMS_TENANT_ID` (optional, blank for multi-tenant), `MONITORED_CHANNEL_IDS`
- **Linear sync**: `LINEAR_API_KEY`, `LINEAR_WEBHOOK_SECRET`, `LINEAR_TEAM_ID`
- **Monitoring**: `SENTRY_DSN` (optional), `LOG_LEVEL`
- **Behind Cloudflare** (web only, optional): `OUTPOST_CLOUDFLARE`, `OUTPOST_CLOUDFLARE_SECRET`. See [Origin lock (behind Cloudflare)](#origin-lock-behind-cloudflare)

All default AI stages use `gpt-5.6-luna`: support investigation, independent confidence verification, ticket classification, and sentiment analysis. Anthropic is needed only for the explicit rollback or direct legacy-generator use. See [Support reply agent](support-agent.md) for model overrides and verification behavior.

### Before the OpenAI default reaches an environment

`AI_RESPONSE_PROVIDER` defaults to `openai`. A deployment that was running on Anthropic has to be prepared **before** a release with this default deploys to it, in **both** Railway environments (staging and production):

1. Set `OPENAI_API_KEY` on `outpost-worker` and on `outpost-web`. These are the two services that make model calls. The other services only format and post replies.
2. Clear any `claude-*` value from `AI_RESPONSE_MODEL`, `AI_CONFIDENCE_MODEL`, `AI_CLASSIFIER_MODEL` and `AI_SENTIMENT_MODEL`. `validateConfig` rejects a Claude model under the OpenAI provider. `AI_LEGACY_RESPONSE_MODEL` only applies to the legacy generator and can stay.
3. Set `GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY` and `GITHUB_INSTALLATION_ID` on `outpost-web` too, if web QA evidence reads should be authenticated. The web QA route (`/api/qa`) runs the same support agent as the worker, and it reads these three variables from its own service. Without them, web QA evidence reads are anonymous and rate-limited, on the shared 60 requests/hour budget. Set all three or none: a partial set fails every web QA evidence read.

Missing step 1 or 2 does not fail at boot. `validateConfig` runs only when a pipeline is built, so every `AI_RESPONSE` job fails before its pending response row exists, then retries and dead-letters. The reporter gets no reply, and no human gets a handoff. Sentiment analysis meanwhile logs an error line, but nothing fails. Account scoring skips the sentiment update, so each account keeps its last sentiment. To stay on Anthropic instead, set `AI_RESPONSE_PROVIDER=anthropic` (the rollback above) before the release lands.

## GitHub App Setup

Outpost's GitHub integration (`apps/github-app`) responds to issues and discussions the same way the Discord bot responds in threads. Creating the App is a one-time setup per GitHub org/repo.

1. **Create the App.** GitHub → Settings → Developer settings → GitHub Apps → **New GitHub App**.
    - Webhook URL: `https://<your-github-app-deployment>/api/webhooks/github` — needs a public URL (the deployed `outpost-github-app` Railway service, or a tunnel like ngrok for local dev on port 3200).
    - Webhook secret: generate a random string and save it — this becomes `GITHUB_WEBHOOK_SECRET`.
    - Permissions: **Issues: Read & write**, **Discussions: Read & write**. (**Metadata: Read-only** is granted to every App automatically.)
    - Subscribe to events: **Issues**, **Issue comment**, **Discussions**.

    Do not grant **Contents**. The support agent's evidence reads (`read_source`, `read_release`) only target the public CopilotKit/CopilotKit and ag-ui-protocol/ag-ui repos, which need no Contents permission, so their installation token is narrowed to `metadata: read`. Contents on an org-wide install would apply to every repo in the org, private ones included.

    GitHub has no webhook event for comment reactions, so 👍/👎 feedback is picked up by a 24-hour poll job instead (`GITHUB_REACTION_POLL`) — no extra event subscription is needed for that.

2. **Generate credentials.** On the App's settings page, generate a private key (downloads a `.pem` file) — its full contents become `GITHUB_PRIVATE_KEY`. Note the **App ID** shown on the same page — that's `GITHUB_APP_ID`.

3. **Install the App.** App settings → Install App → pick the target repo (scope to one repo rather than the whole org for testing). After installing, the URL bar shows an `installation_id` — that's `GITHUB_INSTALLATION_ID`.

4. **Set environment variables.** `apps/github-app` (the webhook receiver) reads all four. The worker reads the first three to post replies (via `packages/outpost/shared`'s platform adapter registry), to poll reactions, and for the support agent's evidence reads. `outpost-web` reads the first three only for the support agent's evidence reads in web QA (see [Before the OpenAI default reaches an environment](#before-the-openai-default-reaches-an-environment)).

    ```
    GITHUB_APP_ID=<app id>
    GITHUB_PRIVATE_KEY=<full .pem contents>
    GITHUB_INSTALLATION_ID=<installation id>
    GITHUB_WEBHOOK_SECRET=<webhook secret>
    ```

    Optional: `GITHUB_TEAM_LOGINS` (comma-separated GitHub logins treated as internal team members, used by triage logic).

5. **Deploy.** `outpost-github-app` is already defined as a Railway service (see the Quick Start section above) — set it up as listed in [Railway service settings](#railway-service-settings), leave Root Directory empty, add the env vars, deploy. Health check hits `GET /health`.

6. **Verify.** Open an issue on the installed repo. The agent should reply with an AI-generated answer plus a "Was this helpful? 👍/👎" prompt. React to it, then either wait for the next 24h poll or trigger `GITHUB_REACTION_POLL` manually to confirm the reaction lands as `feedback` on the `Message` row.

    Note: discussion-comment reactions aren't polled today — `GitHubAdapter.postDiscussionComment` returns a GraphQL node ID, not the numeric REST comment ID the reactions endpoint needs. Issue feedback works end-to-end; discussion feedback is a known follow-up.

## Docker Builds

Each app has its own Dockerfile using the Turborepo pruning pattern for efficient builds:

```bash
# Build web app
docker build -f apps/web/Dockerfile -t outpost-web .

# Build Discord bot
docker build -f apps/discord-bot/Dockerfile -t outpost-discord-bot .

# Build GitHub app
docker build -f apps/github-app/Dockerfile -t outpost-github-app .

# Build Slack bot
docker build -f apps/slack-bot/Dockerfile -t outpost-slack-bot .

# Build Teams bot
docker build -f apps/teams-bot/Dockerfile -t outpost-teams-bot .

# Build Linear sync
docker build -f apps/linear-sync/Dockerfile -t outpost-linear-sync .

# Build worker
docker build -f apps/worker/Dockerfile -t outpost-worker .
```

All images:

- Use multi-stage builds (prune -> install -> run)
- Run as non-root user (`outpost`, uid 1001)
- Include Docker HEALTHCHECK instructions
- Base on `node:24-alpine` for minimal size

## CI/CD Pipeline

The GitHub Actions workflow (`.github/workflows/ci.yml`) runs on every PR and push to `main` and `staging` — so both the integration line and every production release are validated:

1. Install dependencies (`pnpm install --frozen-lockfile`)
2. Generate Prisma client
3. Verify the Prisma schema and that a migration directory exists
4. Build all packages
5. Type check
6. Run tests

**Lint does not run in CI**, despite the job being named "Lint, Typecheck & Test" and branch
protection requiring that check. ESLint 9 defaults to flat config while the repo still uses
`.eslintrc.cjs`, and the `ESLINT_USE_FLAT_CONFIG=false` opt-out does not survive turbo's
environment sanitization. Enabling it is tracked in
[#141](https://github.com/CopilotKit/outpost/issues/141); until that lands, treat a green
check as covering build, types and tests only.

`apps/web` is linted by `next lint` against its own `apps/web/.eslintrc.cjs`; every other
workspace uses the root `.eslintrc.cjs`.

## Environments (staging → production)

Railway hosts two environments in the `outpost` project, each with its **own** PostgreSQL instance (staging never touches production data):

`main` is the known-good release line: it is what production runs. Development work — features, fixes, chores — happens on branches, which merge into `staging` for integration testing. Nothing reaches `main` until it has soaked on staging.

|              | staging                              | production              |
| ------------ | ------------------------------------ | ----------------------- |
| Deploys from | `staging` branch (CI-gated)          | `main` (CI-gated)       |
| Web URL      | `outpost-web-staging.up.railway.app` | `outpost.copilotkit.ai` |
| Database     | own Postgres (isolated)              | own Postgres            |
| Role         | integration / soak                   | known good              |

Four services carry deploy triggers in both environments: `outpost-web`, `outpost-github-app`, `outpost-discord-bot`, `outpost-worker`. The remaining three (`outpost-slack-bot`, `outpost-teams-bot`, `outpost-linear-sync`) are optional integrations — deployed manually / left offline until their credentials are configured.

Railway's deploy triggers have "wait for CI" enabled, so a push only deploys after the CI check suite passes on that commit — for both branches.

### Shadow mode (staging safety)

Staging runs the agent with `SHADOW_MODE=true` on `outpost-worker`. The AI response
pipeline runs in full, but instead of posting to the source platform it persists the
response as a shadow `Message` row (`author: outpost-shadow`, `attachments.shadowMode: true`)
carrying the text it would have posted, plus confidence and latency. Inspect those rows
to verify agent behavior without replying to real users.

`SHADOW_MODE` is read by **more than one service**, and each one gates a different point
in the flow. Set it consistently across an environment rather than on a single service:

| Service               | What the flag changes                                                                                                                                                                                                                                                                                                                                     |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `outpost-discord-bot` | At ingest. `thread-create.ts` and `message-create.ts` call `isShadowMode()` and divert to `handleShadowThreadCreate` / `handleShadowMessage`, recording the new ticket or reply (and, for a new thread, queueing its AI response) instead of running the normal flow (`src/lib/shadow-mode.ts`). The shadow response row itself is written by the worker. |
| `outpost-worker`      | At post-back. The `AI_RESPONSE` handler checks the flag immediately before `adapter.postResponse` and persists the response as a shadow `Message` row instead of posting (`queue/src/handlers/ai-response.ts`). Also gates `ONBOARDING_DIGEST`, which posts a daily digest straight to Discord via `DISCORD_DIGEST_CHANNEL_ID` over raw REST.             |

The bot's gate does not stop the AI response: for a new thread the bot still queues the
`AI_RESPONSE` job, and a worker without the flag posts it. The worker's gate is the one that
covers **every** platform (GitHub, Slack, Teams) plus the digest job, because that is where
the adapter call lives — so a staging environment must have it set on `outpost-worker`, not
only on a bot.

When adding any new outbound post path, check `SHADOW_MODE` before posting — otherwise
staging will deliver to real users regardless of the flag.

**Documented exception — the Slack ticket mirror.** `SLACK_MIRROR_MODE` gates the mirror
instead of `SHADOW_MODE`, and the two are deliberately independent. The rule above exists to
protect community surfaces where real reporters are watching; the mirror posts to an internal
team channel, so a staging environment mirroring into it is intended rather than a leak. Any
future outbound path that is NOT a community surface may take the same exemption, but it needs
its own flag and a line in this section — the default remains `SHADOW_MODE`.

| Path                                     | Gated by                               |
| ---------------------------------------- | -------------------------------------- |
| Discord / GitHub replies (`AI_RESPONSE`) | `SHADOW_MODE`                          |
| Onboarding digest (`ONBOARDING_DIGEST`)  | `SHADOW_MODE`                          |
| Slack ticket mirror (`SLACK_MIRROR`)     | `SLACK_MIRROR_MODE` (internal channel) |

### Promotion workflow

```
feature branch → PR → staging → CI → auto-deploys to STAGING → verify
release:        merge staging → main → CI → auto-deploys to PRODUCTION
```

Open pull requests against `staging`. On merge, Railway auto-deploys the staging
environment via its GitHub integration, where the change soaks in shadow mode.

Releasing is a deliberate act: merge `staging` into `main` (a PR from `staging` to
`main` is the auditable way to do it), and Railway deploys production from `main`.
Because `main` only ever receives changes that have already run on staging, it stays
"known good" — and its history is the record of what has been in production. No deploy
hooks needed on either side.

To roll production back, revert the offending commit on `main`; the next deploy picks
it up.

## Monitoring

### Structured Logging

All services use `@copilotkit/outpost/shared`'s `createLogger()` for JSON-structured logs:

```
{"timestamp":"2026-04-15T...","level":"info","service":"web","message":"Request processed","requestId":"abc123"}
```

### Alerts

`AlertManager` from `@copilotkit/outpost/shared` detects SLA breaches and bot failures. The default handler logs alerts; swap in a Slack webhook or PagerDuty handler for production.

### Error Tracking

The web app includes a Sentry stub (`apps/web/src/lib/sentry.ts`). Set `SENTRY_DSN` to activate. Without it, errors log to stderr.

## Health Checks

All seven services expose health endpoints returning JSON:

```json
{ "status": "ok", "service": "web", "version": "0.1.0", "uptime": 3600 }
```

- Web: `GET /api/health` (port 3000)
- Discord bot: `GET /health` (port 3001)
- GitHub app: `GET /health` (port 3200)
- Slack bot: `GET /health` (port 3002)
- Teams bot: `GET /health` (port 3003)
- Linear sync: `GET /health` (port 3004)
- Worker: `GET /health` (port 3005 — set by `ENV HEALTH_PORT=3005` in its Dockerfile; a platform-injected `PORT` takes precedence over `HEALTH_PORT`)

## Origin lock (behind Cloudflare)

A host such as Railway answers anyone who connects to a service directly, so a web app behind Cloudflare can still be reached around it. `outpost-web` can refuse every request that did not come through Cloudflare. Cloudflare adds the header `X-Origin-Auth: <secret>` to each request it forwards (a request header transform rule), and the middleware compares it with `OUTPOST_CLOUDFLARE_SECRET` in constant time (`apps/web/src/lib/cloudflare.ts`).

| `OUTPOST_CLOUDFLARE` | What `outpost-web` does                                                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| unset, empty or `0`  | Nothing: exactly as without it. `CF-Connecting-IP` is never read                                                                                 |
| `1`                  | A request without the right `X-Origin-Auth` gets 403 `forbidden`                                                                                 |
| `log`                | Watch only: such a request is served as usual and logged as it would be refused (`would_block`). Use it to check the Cloudflare setup before `1` |

- `OUTPOST_CLOUDFLARE_SECRET` holds the secret. Generate it with `openssl rand -hex 32`. With `1` or `log` and no secret, or with any other value of the flag, the server refuses to start (`apps/web/src/instrumentation.ts`): it never runs unprotected by mistake.
- Only `/api/health` needs no header: the host health check does not pass through Cloudflare. Every other path is checked, static assets included.
- The Postmark inbound webhook (`/api/webhooks/postmark`) is **not** exempt. Postmark must reach it through Cloudflare, at the public hostname, like any other client. Point the Postmark inbound webhook URL at the Cloudflare hostname, never at the Railway domain.
- Each refused request is logged as `[ORIGIN_LOCK] would_block` with `mode`, `reason` (`no_header` or `wrong_header`), method, path, the client address from `X-Real-IP` and the user agent. The secret and the header sent are never logged.
- Client IP for the password-reset rate limits (`apps/web/src/lib/client-ip.ts`): behind Cloudflare, `X-Real-IP` is a Cloudflare address shared by many users, so they would share one limit. With the flag on, `CF-Connecting-IP` is the client address, but only on a request that carried the right `X-Origin-Auth` and only when it is an IP address. On any other request it is ignored (anyone can send it) and `X-Real-IP` is used, as before.

To turn it on: add the Cloudflare request header transform rule that sets `X-Origin-Auth` on every request to the web hostname, and set `OUTPOST_CLOUDFLARE_SECRET` to the same value on `outpost-web`. Set `OUTPOST_CLOUDFLARE=log` first and watch for `[ORIGIN_LOCK] would_block` lines: requests through Cloudflare must log none. Then set `OUTPOST_CLOUDFLARE=1`.

## Database Setup

After provisioning PostgreSQL (Railway supports pgvector via `CREATE EXTENSION`):

```sql
CREATE EXTENSION IF NOT EXISTS vector;
```

The schema is managed by **versioned Prisma migrations** (`packages/outpost/db/prisma/migrations/`).
Both `apps/web/start.sh` and `apps/worker/start.sh` run `prisma migrate deploy` on every
container start, so a deployed environment migrates itself — there is no manual step for
staging or production.

Because two services migrate, a deploy that restarts web and worker together has **two
concurrent migrators** against one database. Prisma takes an advisory lock, so the second
waits rather than corrupting state, but it can fail its startup if the first migration
outlasts the lock timeout — a restart clears it. Worth knowing before adding a third
migrating service, and worth consolidating onto a single migrate step (or a release-phase
job) if migrations grow long.

Both services then check that the database they ended up with really matches
`schema.prisma`, using the shared guard in `packages/outpost/db/schema-drift-guard.sh`.
`migrate deploy` only compares the migrations directory against the `_prisma_migrations`
bookkeeping table and never inspects the schema itself, so a migration recorded as applied
but never executed is invisible to it. Production ran in exactly that state for nine days in
August 2026 — every deploy failed with nothing but "1/1 replicas never became healthy".

Any difference is fatal, in **both** services: a guard only one of them applied would leave
the other serving traffic against a schema the guarded service refuses to run against.
`OUTPOST_ALLOW_SCHEMA_DRIFT=1` is the incident release valve — it starts the service
anyway, with warnings — and `OUTPOST_STARTUP_STEP_TIMEOUT` bounds the check so a
black-holing database cannot hang the boot without saying why. CI runs the same comparison
against a real database on every PR, and exercises every branch of the guard against a stub
CLI.

To apply migrations by hand (e.g. against a fresh local database):

```bash
pnpm db:generate
pnpm --filter @copilotkit/outpost exec prisma migrate deploy --schema db/prisma/schema.prisma
```

> **Do not run `pnpm db:push` against staging or production.** `prisma db push` syncs the
> schema without recording a migration, which puts the database out of step with the
> migration history and makes the next `migrate deploy` fail or clobber changes. It is for
> throwaway local databases and prototyping only.

To create a new migration during development, use
`prisma migrate dev --name <description>` and commit the generated directory.

### Backups

Railway's managed Postgres handles storage-level durability, but there is **no documented
application-level backup/restore procedure yet** — no scheduled `pg_dump`, and no rehearsed
restore. Treat that as an open gap before relying on this database for anything you cannot
reconstruct.
