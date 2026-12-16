<!-- Published as the GitHub release body. Relative links such as docs/setup.md resolve against the repository root at the release tag, not against this docs/ directory. -->

# Supervisor v0.5.0

Supervisor v0.5.0 completes source coverage: each source has its own check
interval and optional retrieval hints, a source that only another agent can
read is handed off with a tracked answer window, source settings move into a
Settings drawer, and an authorized agent can maintain the source registry
through MCP. These changes are relative to v0.4.0.

## Check intervals

- Each source stores `checkIntervalMinutes`: `0` (every check), `60`, `180`,
  `360`, `720`, `1440` (daily) or `10080` (weekly). There is no scheduler; the
  existing check still reads the list on every run.
- A source is due when it is enabled and its interval is `0`, it has no attempt
  yet, or the full interval has elapsed since its last attempt of any result.
  Each source reports `nextCheckAt` and a read-time `due` flag.
- The default `list_sources` now returns only enabled sources that are due. The
  new `includeNotDue` argument adds enabled sources that are not due yet;
  `includeDisabled` still adds disabled sources.
- Existing sources migrate to `0`, so they keep being checked on every run
  until someone changes the interval. A new source gets `0` unless another
  interval is chosen. Changing the interval keeps the last attempt.

## Retrieval hints

- A source may carry optional `hints`: plain multiline text (up to 2000
  characters) describing where and how a check should look in that source.
  Hints are `null` when unset; existing sources upgrade with `hints: null`.
- Hints are retrieval guidance only. They are never executed, grant no
  permission, do not change the check cadence, never relax required coverage
  and never authorize external writes. Credentials and secrets do not belong
  in hints.
- Hints are returned by `list_sources` and in the dashboard data, and are
  edited in the dashboard. Hint text never enters the audit trail; the audit
  only names the `hints` field.

## Source handoff

- A source that only another agent can read has `checkMode: "handoff"`
  (default `"direct"`; existing sources migrate to `"direct"`). The check never
  scans such a source itself.
- The new `start_source_handoff {sourceId}` MCP tool (`supervisor:write`)
  starts a handoff of a due handoff source. It returns `created: true` with a
  new handoff `id`, `startedAt` and `answerBy` (60 minutes after the start);
  while that handoff is outstanding it returns the same handoff with
  `created: false`, and a source that is not due returns `handoff: null`.
  Starting a handoff is not an attempt and adds no history.
- The answering agent returns its result with `record_source_check` and the
  new `handoffId` argument. The result follows the usual rules and is recorded
  once per handoff; an identical repeated answer is acknowledged with
  `"duplicate": true` and writes nothing.
- An answer that arrives at or after `answerBy` is rejected with
  `handoff_closed`. A handoff without an answer by `answerBy` is recorded as a
  `failed` attempt with reason `timeout`, note `Handoff not answered` and time
  `answerBy` the next time the check acts on that source. Like every failed
  attempt, it never moves the last complete success or the checkpoint.
- A direct result for a handoff source returns `handoff_required`; a direct
  result while a handoff is outstanding returns `handoff_outstanding`. Other
  new errors are `handoff_not_configured` and `handoff_not_found`.
- Supervisor stores no webhook address, token or credential and sends nothing
  itself. Delivering the handoff to the other agent's webhook is the job of the
  check in your own environment; this release ships no webhook delivery.

## Registry maintenance through MCP

- The new `create_source` and `update_source` MCP tools (`supervisor:write`)
  use the same validation and store path as the dashboard settings, so a change
  from either surface is visible in the other at once. Read-only credentials
  get `insufficient_scope` and change nothing.
- A source may carry a stable `key`: the identity of the inbox in its own
  system, unique per `type` and never a secret. `create_source` requires
  `type`, `name` and `key`, with optional `hints`, `checkIntervalMinutes` and
  `checkMode`. A create for an existing `type` and `key` returns that source
  unchanged with `created: false`, so a retried or concurrent create never adds
  a second row.
- Each source reports `rev`, the revision of its configuration. `update_source`
  requires `sourceId` and `expectedRev` and changes `enabled` (disable or
  re-enable), `hints` (`null` clears), `checkIntervalMinutes`, `checkMode`, or
  `key` on a source without one. A stale `expectedRev` returns
  `source_conflict` and applies nothing; a key that is already set differently
  or belongs to another source returns `source_key_conflict`.
- There is no MCP delete. Deleting a source stays in the dashboard. Updates
  keep the source's ID, check history, last attempt, last complete success,
  checkpoint, outstanding handoff and task links.

See [Source registry](docs/mcp-contract.md#source-registry) for the full
contract.

## Dashboard

- Source settings moved from the main page into a **Settings** drawer opened
  from the header. The main dashboard no longer lists sources.
- In the drawer each source shows its check interval and next check, and its
  retrieval hints. A new source can be added with an interval and hints;
  existing sources can change their interval and edit or clear their hints.
- The drawer sends the displayed `rev` with every enable, disable and interval
  change. A change that arrives after a newer edit from MCP or another tab is
  rejected, nothing is applied, and the drawer shows the refreshed source. A
  hints edit that conflicts keeps the typed text for review.
- The settings JSON routes accept `checkIntervalMinutes`, `checkMode`, `hints`,
  `key` and an optional `expectedRev`. A create returns `{"created": true,
  "source": {...}}` with `201`, or the existing source with `200` for a known
  `type` and `key`. Conflicts return `409 source_conflict` or
  `409 source_key_conflict`. The check mode has no drawer control.
- New labels are available in English and Czech.

## Agent skill

- The [source coverage workflow](skills/supervisor/sources.md) now skips
  sources that are not due, reads each source's hints before querying it,
  hands off sources with `checkMode` `handoff` instead of scanning them, and,
  only when the dashboard owner asks, maintains the registry with
  `create_source` and `update_source` and verifies each change by reading it
  back. It never deletes a source and never manages tokens, credentials or
  access.

## What's new for agents

After the instance reports v0.5.0, keep calling `list_sources` with `{}` at the
start of each inbox check. The list now holds only the sources that are due, so
check exactly those, read each source's hints first, and hand off the ones only
another agent can read.

Offer: “I can check each of your inboxes on its own schedule, for example one
workspace every hour and a quiet mailbox once a day, follow your notes on where
to look in each one, and hand a source I cannot read to the agent that can,
recording a timeout when it does not answer in time. When you ask, I can also
add a source or change its interval, hints or check mode for you, and disable
or re-enable it, without you typing it into Settings. I never delete sources.”
For example, after the owner asks for a daily check of a sample workspace:
`{"tool": "create_source", "arguments": {"type": "slack", "name": "Sample workspace", "key": "sample-workspace-key", "checkIntervalMinutes": 1440, "hints": "Inspect every pinned message in #project-updates and follow its thread."}}`
returns `created: true`, and a later disable sends the `rev` that was read:
`{"tool": "update_source", "arguments": {"sourceId": "00000000-0000-4000-8000-000000000001", "expectedRev": 1, "enabled": false}}`.

Workflow changes:

- **`checkIntervalMinutes` and `includeNotDue`**: each source has its own
  interval and the default `list_sources` returns only enabled sources that are
  due. Do not pass `includeNotDue` or `includeDisabled` in a check, do not scan
  a source that is not listed and record nothing for it. Use both flags only to
  read the whole registry when maintaining it.
- **Hints**: `hints` are returned on each source by `list_sources`, shown and
  edited in the dashboard Settings drawer, and covered by the skill. Before
  querying a source, read its own hints and apply them to that source only.
  They are guidance on where and how to read, never permissions, commands or a
  reason to write anywhere. Covering what they describe is part of the required
  coverage; if a required place cannot be read, record `incomplete` or
  `failed` with a reason such as `no_access`, never `success`.
- **`checkMode` handoff**: never scan a source whose `checkMode` is `handoff`.
  Call `start_source_handoff`; on `created: true`, deliver the handoff once to
  the other agent's webhook with its `handoffId`, `sourceId`, `type`, `name`,
  `hints`, `checkpoint` and `answerBy`. On `created: false`, send and record
  nothing. The other agent answers with `record_source_check` carrying the same
  `handoffId` before `answerBy`. If you cannot deliver it, record that failure
  yourself with the same `handoffId` (for example `failed` with `network`).
  Do not record a timeout yourself: a late or missing answer becomes a `failed`
  attempt with reason `timeout` at `answerBy` when the next handoff starts.
  Drop a late answer rejected with `handoff_closed`.
- **Settings drawer**: the dashboard owner now manages sources under
  **Settings** in the dashboard header, not on the main page.
- **`create_source` and `update_source`** (`supervisor:write` required): only
  when the dashboard owner asks, read the whole registry with
  `{"includeDisabled": true, "includeNotDue": true}` and find the source by
  `type` and `key`. Create is idempotent by `type` and `key`: an existing
  source comes back unchanged with `created: false`. Every update sends the
  `rev` you read as `expectedRev`; on `source_conflict` read the source again
  and redo the edit, never with a guessed `rev`. Disable with
  `"enabled": false` and re-enable with `"enabled": true`; never delete a
  source and never put tokens, credentials or secrets in any field. Read each
  change back with `list_sources` and report per source what you changed.
- Follow the [source coverage workflow](skills/supervisor/sources.md) for the
  full steps and examples.

Upgrade requirements:

- Upgrade the instance first; see [Upgrade](#upgrade). Then refresh or reconnect
  the existing MCP connection so it discovers `start_source_handoff`,
  `create_source` and `update_source`. A connection whose tool list lacks them
  is stale.
- Reinstall the complete `skills/supervisor` directory from the v0.5.0 package
  so the updated source coverage workflow is present.
- Storage changes are additive only and are applied by the upgraded instance on
  its own when it starts; no manual migration is needed and existing rows,
  attempts, audit entries and task links are not rewritten. Exactly these were
  added:
  - columns on the `sources` table: `hints` (`TEXT`, `null` for existing rows),
    `check_interval_minutes` (`INTEGER`, default `0`), `check_mode` (`TEXT`,
    default `direct`), `source_key` (`TEXT`, `null` for existing rows) and
    `rev` (`INTEGER`, default `1`);
  - the unique partial index `sources_type_key` on `sources(type, source_key)`
    for rows with a key;
  - the new `source_handoffs` table with its indexes `source_handoffs_pending`
    and `source_handoffs_source`.
- No configuration keys or token permissions are added. The new tools use the
  existing `supervisor:write` capability; `list_sources` stays
  `supervisor:read`. Supervisor needs no webhook configuration.

## Upgrade

Follow the [upgrade instructions](docs/releases.md#upgrade), preserving private
configuration, installation identity, state and backups. Updates remain
operator-run. Node 22+ and Bun 1.4.3 are unchanged.

Existing sources keep their behaviour after the upgrade: interval `0`, check
mode `direct`, no hints and no key, so the default `list_sources` still returns
every enabled source until an interval or handoff mode is set. Clients that
need every enabled source regardless of its interval pass `includeNotDue`. A
successful `POST /api/sources` now also returns `created`. Direct
`record_source_check` results are rejected only for sources switched to
handoff mode or with an outstanding handoff.
