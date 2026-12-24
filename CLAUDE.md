# CLAUDE.md

Outpost — AI-powered customer support operations platform. See [README](./README.md) for the product overview.

## This repository is public

`CopilotKit/outpost` is public as of 2026-09-15. Everything written into it — PR titles and bodies,
issue text, review comments, commit messages — is world-readable and indexed.

Before writing any of those, check what belongs there:

- Security findings carry **what and verification**, not a reproduction. Name the surface and the
  fix; leave working payloads and bypass sequences out.
- An **unfixed** hole gets a minimal tracking issue, with the detail in Linear rather than in the
  issue body. If it warrants disclosure handling, use a private security advisory.
- No customer names, revenue, headcount, roadmap dates, incident specifics, staging URLs, env var
  values, or internal service topology.
- Write for a stranger: no internal ticket shorthand, no "as discussed", no references to private
  threads.

Note this also changes contributor expectations — outside PRs now arrive from forks, so their CI
runs need maintainer approval before anything goes green.

## Code review before push

Before pushing any non-trivial code change or opening a PR, run `copilotkit-internal:cr-loop` (the CopilotKit-internal 7-agent review-fix loop) on the diff first. This is a standing rule, not case-by-case. If the `pr-review-toolkit` plugin it depends on isn't installed, ask before falling back to a lighter review — don't silently skip it. Exception: mechanical-only diffs (lockfile regen, whitespace) don't need it, per the skill's own scope rules.

## Community Signals workflow

The weekly cross-source (Discord + GitHub) community report runs from Claude Code in this repo. Its skill suite is staff-only and lives in CopilotKit's internal skills plugin, in the `outpost` module (`outpost-weekly-report` and the skills it delegates to). Install those skills, then say "go" or "run the weekly report" from a checkout of this repo. Engineering is porting the report into Outpost as native TS per [#66](https://github.com/CopilotKit/outpost/issues/66).

**Human-readable reference:** the **Community Signal — Playbook & Reference** Notion page (child of the Outpost page): https://app.notion.com/p/3913aa3818528149930feaf69de83b2b. Add a dated Changelog row there whenever the workflow changes.

### Prerequisites

The skills expect, in this checkout:

- The Discord MCP server in [`apps/discord-mcp`](./apps/discord-mcp/README.md), registered in [`.mcp.json`](./.mcp.json), with its token in `apps/discord-mcp/.env`.
- `gh` CLI authenticated with read access to `CopilotKit/CopilotKit` and `ag-ui-protocol/ag-ui`.
- The Notion MCP server authenticated against the CopilotKit workspace.
- The keys the skills name in the repo-root `.env` and `.claude/settings.local.json`, both gitignored.

See [`docs/community-signal/README.md`](./docs/community-signal/README.md) for the migration map (manual → native) and open decisions.
