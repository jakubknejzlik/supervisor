<!-- Published as the GitHub release body. Relative links such as docs/setup.md resolve against the repository root at the release tag, not against this docs/ directory. -->

# Supervisor v0.4.0

Supervisor v0.4.0 adds source coverage evidence: a central registry of the
inboxes a check scans, one recorded result per source and check, and dashboard
settings to manage those sources. A failed or partial scan is now visible
instead of looking like a scan that found nothing new. These changes are
relative to v0.3.0.

## Source registry

- The store keeps one central list of sources. Each Slack workspace, email
  account and Jira instance is its own row with a server-generated ID, a
  lowercase `type` (for example `slack`, `email` or `jira`) and a display
  `name`. Rows are generic: they hold no integration-specific fields, tokens or
  credentials.
- The new read-only `list_sources {includeDisabled?}` MCP tool
  (`supervisor:read`) returns the sources ordered by type, name and ID. By
  default it lists enabled sources only, so a check that reads the default list
  skips disabled sources. Each source reports its last attempt, its last
  complete success (`lastCompleteSuccessAt`) and its `checkpoint`.
- The new `record_source_check` MCP tool (`supervisor:write`) records one
  attempt of an existing check for one source: `success`, or `incomplete` or
  `failed` with a required reason category (`auth`, `permission`, `rate_limit`,
  `network`, `no_access`, `timeout` or `other`) and an optional short `note`.
  The server sets the attempt time.
- **Only a complete success moves the position.** A success sets
  `lastCompleteSuccessAt` and may replace the checkpoint. An incomplete or
  failed attempt keeps both unchanged and rejects a checkpoint, so a partial
  scan never skips unprocessed data.
- **Safe notes.** Notes are at most 200 characters, without line breaks, links
  or addresses. Raw logs, API error bodies, secrets and message content never
  belong in the registry.
- An attempt never changes tasks or the source configuration. An attempt for a
  disabled source is still recorded. A deleted source returns `source_deleted`
  and is never recreated; an unknown ID returns `source_not_found`. Invalid
  combinations return `invalid_arguments` without any change.
- Every source change and attempt appends an audit row with record ID
  `source:<id>`. Each source keeps its latest 15 attempts for the dashboard.
- Tasks can link to a source with `upsert_record.patch.sourceId`; `null` clears
  the link. A new or changed link must name an existing source. The stored
  link is never rewritten, and a task linked to a deleted source keeps that
  source's last known name.

See [Source registry](docs/mcp-contract.md#source-registry) for the full
contract.

## Dashboard

- A new **Sources** settings section lists each source with its last attempt
  and, separately, its last complete success. Sources are added, disabled,
  re-enabled and deleted here, not through MCP. Disabling a source keeps its
  history, last complete success and checkpoint.
- Disabled sources are hidden by default and shown on request. Each source
  opens a check history with at most its last 15 attempts.
- Deleting a source asks for confirmation and removes the source row and its
  dashboard check history. The audit trail, existing tasks and their links
  remain; linked tasks show it as a deleted source.
- Task details show the linked source, marked when it is disabled or deleted.
- These settings use authenticated same-origin JSON routes that require
  `supervisor:write`. Labels are available in English and Czech.

## Agent skill

- The [Supervisor skill](skills/supervisor/SKILL.md) now ships a
  [source coverage workflow](skills/supervisor/sources.md) in
  `skills/supervisor`: read the central list once per check, scan exactly the
  listed sources, record one result per source and set `sourceId` on tasks the
  check creates. The workflow never adds, disables, deletes or renames a
  source, and never manages tokens, credentials or access.

## What's new for agents

After the instance reports v0.4.0, call `list_sources` with `{}` at the start
of each inbox check and record one `record_source_check` result for every
listed source.

Offer: “I can show which of your inboxes each check actually covered, record
when a scan failed or stopped early and why, and resume the next scan from the
last complete one. I won't add, disable or delete sources; you manage them in
the dashboard.” For example, a source of type `slack` named “Sample workspace”
whose scan stopped at a rate limit is recorded as
`{"sourceId": "00000000-0000-4000-8000-000000000001", "result": "incomplete", "reason": "rate_limit", "note": "Stopped after 3 of 5 channels"}`.
Its last complete success and checkpoint stay unchanged, so the next check
scans again from the previous checkpoint.

Workflow changes:

- **`list_sources`**: read the registry once per check with the default
  arguments, check exactly the listed sources and skip disabled ones. Do not
  pass `includeDisabled` in a check. Scan from a source's `checkpoint` when it
  is set.
- **`record_source_check`**: after scanning each source, record exactly one
  result. Send `success` with the new `checkpoint` only when every item up to
  that position was processed. Send `incomplete` or `failed` with a reason and
  no checkpoint otherwise, and deduplicate against existing tasks when the same
  items are read again. Keep notes short and free of logs, error bodies,
  secrets, addresses and message content.
- A failed attempt is only the result of that attempt: do not change tasks,
  task states or the source configuration because of it, and continue with the
  next source. On `source_deleted` or `source_not_found`, drop that result; do
  not retry it or create a replacement source.
- **Source settings in the dashboard**: the dashboard owner adds, disables,
  re-enables and deletes sources there, adding each Slack workspace, email
  account or Jira instance separately. Agents never add, disable, delete or
  rename a source.
- When the check creates a task from a source, set
  `upsert_record.patch.sourceId` to that source's registry ID.
- Report per source what was recorded: result, reason and whether the last
  complete success moved.
- Follow the [source coverage workflow](skills/supervisor/sources.md) for the
  full steps and examples.

Upgrade requirements:

- Upgrade the instance first; see [Upgrade](#upgrade). Then refresh or reconnect
  the existing MCP connection so it discovers `list_sources` and
  `record_source_check`. A connection whose tool list lacks them is stale.
- Reinstall the complete `skills/supervisor` directory from the v0.4.0 package so
  the source coverage workflow is present.
- The store adds new source registry tables on its own when the upgraded
  instance starts. These additions are additive only: existing records, tables
  and data are not changed, and no manual data migration is needed.
- No configuration keys or token permissions are added; the new tool and
  dashboard settings use the existing `supervisor:read` and `supervisor:write`
  capabilities.

## Upgrade

Follow the [upgrade instructions](docs/releases.md#upgrade), preserving private
configuration, installation identity, state and backups. Updates remain
operator-run. Node 22+ and Bun 1.4.3 are unchanged.

Existing records without `sourceId` keep their current shape. `upsert_record`
now validates `patch.sourceId`: clients that previously wrote their own
`sourceId` values must send the ID of an existing registry source or `null`.
Other strings are rejected with `invalid_arguments`, and an ID that is not in
the registry with `source_not_found`. Stored records are not rewritten.
