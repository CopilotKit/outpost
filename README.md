# Outpost

Outpost is the support platform CopilotKit uses to run its own community support.

People ask for help in a lot of places: Discord, Slack, Teams, GitHub issues and discussions, email, the web. Outpost turns each of those conversations into a ticket with one history. An AI agent drafts a reply from the real docs and source code. If it can't back the answer up, a person takes it instead.

> **Status: pre-1.0.** The platform is built and tested, and channels are moving into production one at a time. Progress is tracked under the [`roadmap: now`](https://github.com/CopilotKit/outpost/labels/roadmap%3A%20now) label. If something isn't there yet, treat it as working in the repo but not yet running in production.

## Why it's built this way

Most support bots have the same problem. When they don't know the answer, they answer anyway. The reply sounds confident, it's wrong, and it lands before anyone on the team has read the question.

We'd rather send a short "a person will pick this up" than a confident wrong answer. So the agent has to show its work:

- It looks things up before it writes. It searches the docs and code, reads source at a pinned commit, and checks release notes for the version the person is on.
- Every API name in the draft has to appear in something it actually read. If the draft mentions one it made up, the reply is held back and the ticket goes to a person.
- A second model checks the draft and scores how confident we should be. Low confidence goes to a person too.
- A rule set catches the usual bad habits, like flattering openers, mixing up versions, or naming packages that no longer exist. Right now it records what it finds. It can be switched on to send those drafts to review.

## What's in the repo

| Path                      | What it does                                                     |
| ------------------------- | ---------------------------------------------------------------- |
| `apps/web`                | Next.js dashboard and API, plus inbound email                    |
| `apps/worker`             | Runs background jobs: AI replies, SLA checks, syncs, digests     |
| `apps/discord-bot`        | Discord ingest, slash commands, thread management                |
| `apps/slack-bot`          | Slack ingest over Socket Mode                                    |
| `apps/teams-bot`          | Microsoft Teams ingest                                           |
| `apps/github-app`         | GitHub issue and discussion webhooks                             |
| `apps/linear-sync`        | Two-way sync between tickets and Linear                          |
| `apps/release-bot`        | Posts new releases and videos to our Discord channels            |
| `apps/discord-mcp`        | Read-only Discord MCP server for the weekly community report     |
| `apps/docs`               | Static documentation site                                        |
| `packages/outpost/ai`     | The support agent, classifier, sentiment and groundedness checks |
| `packages/outpost/queue`  | Postgres job queue                                               |
| `packages/outpost/db`     | Prisma schema and client                                         |
| `packages/outpost/shared` | Shared types and platform adapters                               |

A few things worth knowing:

- There's no Redis. The job queue runs on Postgres, with `FOR UPDATE SKIP LOCKED` so more than one worker can pull jobs safely. It handles retries, timeouts, dead-lettering and scheduled jobs.
- The support agent runs on OpenAI (`gpt-5.6-luna` by default). Anthropic is still there as a rollback. [`docs/support-agent.md`](./docs/support-agent.md) explains how it works and how to configure it.
- Staging runs in shadow mode. The agent does all its work but saves the reply on the ticket instead of posting it, so we can check its answers without anyone seeing them. [`docs/deployment.md`](./docs/deployment.md#shadow-mode-staging-safety) covers which services read the flag.
- Company data comes in from HubSpot, and tickets sync both ways with Linear.

## Running it locally

You'll need Node 24+, pnpm 9+, and Docker for Postgres.

```bash
git clone git@github.com:CopilotKit/outpost.git
cd outpost
pnpm install

docker compose up -d     # Postgres 16
cp .env.example .env     # then fill it in

pnpm db:generate
pnpm db:push
pnpm db:seed
pnpm dev
```

`.env.example` lists every variable and which service reads it. For AI replies you need `OPENAI_API_KEY`. `ANTHROPIC_API_KEY` is only for the Anthropic rollback.

| Command          |                              |
| ---------------- | ---------------------------- |
| `pnpm dev`       | Run everything in watch mode |
| `pnpm build`     | Build all apps and packages  |
| `pnpm test`      | Run the tests                |
| `pnpm typecheck` | Type-check every package     |
| `pnpm lint`      | Lint every package           |
| `pnpm format`    | Format with Prettier         |

The docs site has no build step. To preview it, run `npx serve apps/docs -l 4000` and open http://localhost:4000.

Deploying, including which variables each service needs and how staging and production differ, is covered in [`docs/deployment.md`](./docs/deployment.md).

## Roadmap

The roadmap lives in the issues, under [`roadmap: now`](https://github.com/CopilotKit/outpost/labels/roadmap%3A%20now), [`roadmap: next`](https://github.com/CopilotKit/outpost/labels/roadmap%3A%20next) and [`roadmap: later`](https://github.com/CopilotKit/outpost/labels/roadmap%3A%20later).

Right now the focus is getting each channel into production, with a shadow-mode run before each one goes live. After that, it's better answers and proving it: wider source coverage, confidence scores we can trust, and real numbers on how the agent is doing.

## Contributing

Issues and pull requests are welcome. Before opening a PR, run:

```bash
pnpm test && pnpm typecheck && pnpm lint
```

Some things that make review go faster:

- Tell us how you checked the change, not just what changed. A failing case you reproduced or a number you measured saves a round of questions.
- Write tests that would fail if the code were wrong.
- Run `next build` if you touched `apps/web`. Some mistakes pass the tests and only fail the build, like an App Router route exporting something other than an HTTP handler.
- If this is your first PR here, a maintainer has to approve your CI run. If you see no checks yet, it's waiting on us, not you.

The [contributing guide](./apps/docs/contributing/index.html) has more detail.

## License

[Elastic License 2.0](./LICENSE). You can read, change and self-host Outpost. You can't offer it to others as a hosted service. The LICENSE file has the exact terms.
