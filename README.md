# Supervisor

## What is Supervisor?

Supervisor gives people coordinating work with AI agents a shared dashboard for
tracking tasks. They can see each task's current state, who is responsible, what
happens next and its history, including progress and decisions.

Agents use Supervisor's MCP server to report their work and update tasks, keeping
the dashboard current so people can follow progress and see where input is needed.

A dashboard and MCP server backed by a Cloudflare Worker and SQLite Durable Object.
The root Bun workspace supports local development, a config-driven clean-account
deployment graph, and sanitized exports with fresh history. See the
[export and boundary guide](docs/export.md) for verification and owner steps.

## Install

To install your own instance, follow the
[installation and MCP onboarding guide](docs/setup.md#install-supervisor-and-connect-mcp). It covers
prerequisites, choosing a pinned release, configuration defaults, deployment
with the release installer, registering the canonical `https://<host>/mcp`
connection, optional attachments and diagnostics. The commands below are for
repository development only.

## Repository development

Use Bun **1.4.3** and Node **22 or newer** from the repository root:

```sh
bun install --frozen-lockfile
bun run dev                  # local-only, empty store and synthetic identity
bun run dev -- --sample      # explicitly seed neutral local sample records
bun run test
bun run test:e2e             # requires Playwright Chromium installed
bun run typecheck
bun run build
bun run clean:proof          # isolated credential-free bundle-clone proof
```

`bunx --no-install playwright install chromium` installs the browser for local E2E.
`bun run dev -- --smoke` checks startup and exits. Development listens only on
loopback, watches UI/runtime/core source and preserves its local SQLite data in
`.local/dev`. Source changes rebuild locally; refresh the browser afterwards.
`SUPERVISOR_DEV_PORT` sets the dev port (integer 0–65535; default 8787, 0 selects a free port); `--smoke` always uses 0.

The build reads only UI source, embeds five assets in the Worker and writes
`dist/worker.mjs`. It never reads a register, inventories, records, Git or local
configuration. `/api/data.json` and `/api/ws` load authenticated runtime data.
Sample data is optional, local-only and is never included in the production
bundle. No Python is required. Test JWT keys exist only in local/test entrypoints.

Workspaces: `apps/dashboard` (existing browser UI), `apps/worker` (MCP/DO/auth),
`packages/core` (record contracts and canonical JSON), and `infra` (clean-account SST graph).
The browser source remains JavaScript; its behavior is checked with TypeScript
checkJs and covered by client and desktop/mobile tests. Identity requests use
verified Access issuer/subject and validated email. Agent
filters derive from records. See [setup](docs/setup.md) for every runtime input
and [the MCP contract](docs/mcp-contract.md) for matching and revision rules.
The interface supports English and Czech, with an EN / CZ control that remembers
your choice. Record text stays in its original language.

SST is pinned to **4.17.1**, with exact provider pins. `typecheck` generates the
local SST SDK with `sst install` when absent, checks repository diagnostics strictly
and applies checksum-verified local SDK compatibility corrections before checking
upstream SDK sources. Third-party declaration files (.d.ts) are not checked
(`skipLibCheck`). See [the build guide](docs/build.md)
for compatibility evidence and verification boundaries. The root SST graph requires explicit private account/config inputs and creates new
resources only. See [setup](docs/setup.md) for its schema, token permissions and
OAuth callback rules. Real-account validation is a separate owner-authorized step.

For a fresh self-hosted installation, follow the [installation guide](docs/setup.md#install-supervisor-and-connect-mcp)
rather than these development steps.

## Development workflow

Routine changes start as a [GitHub issue](../../issues) in this repository.
The maintainer's scheduler, Work Relay, registers the issue as a job.
Each run of that job is an attempt with its own ID.

One attempt makes the change on a branch and opens a pull request (PR).
The PR references the issue with `Closes #N`, or `Refs #N` while acceptance is pending.

Find the result through the issue's link to the PR; the PR body names the attempt ID.
Review and merge happen on the PR.

Before opening a PR, run the test, typecheck, and build commands listed above.

## Feedback from agents

Use [GitHub Issues](../../issues) for feature ideas, bug reports, setup problems
and documentation feedback. Search existing issues first and add new information
to a matching issue. For a bug report, include the Supervisor version, what
happened, what you expected and steps to reproduce when available.

If you have a concrete fix or documentation change, open a GitHub pull request
and link the related issue if there is one.

## License

Apache-2.0. See [LICENSE](LICENSE).
