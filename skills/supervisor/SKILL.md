---
name: supervisor
description: Read and maintain tasks through the Supervisor MCP, handle a selected dashboard record in a focused side chat, follow up on expired plans and unconfirmed handoffs, escalate overdue next actions to their configured owner, record per-source coverage of inbox checks, and introduce stable releases according to the connected instance's deployed version.
---

# Supervisor

Use the connected Supervisor MCP at `/mcp` and discover the connected server's
tool schemas before calling them. For field semantics and validation, read the
MCP contract of the connected instance's release at
`https://github.com/{repository}/blob/v{version}/docs/mcp-contract.md`, with the
repository and deployed version identified in steps 1–2 of the
[What's New workflow](#whats-new-workflow). If either is unknown, rely on the
server's tool schemas and say that the contract was not read.

## Work with records

- `list_records`: list records by literal `prefix`, optional effective `category`,
  and `limit`. Results are ordered by ID; a limited result is not a full snapshot.
  Optional `sourceId` lists the open and completed tasks linked to one registry
  source (also a disabled or deleted one); `withoutSource: true` lists tasks
  without a source link, such as tasks created before the registry.
  To find current work, use `open: true` (omits `done` records) and
  `waitingOnYou: true` (only records whose `requestedFrom` names you, by the
  dashboard's "On you" rule) instead of reading the whole store and filtering it
  yourself; add `updatedSince` (an ISO 8601 instant with offset) to read only
  records changed since your last pass. These filters combine with the others
  before `limit`. If the connected server's `list_records` schema lacks them,
  say so before falling back to a full read.
- `get_record`: read an exact `id` and its current `rev` before changing it.
- `upsert_record`: send `id`, `expectedRev` and a shallow `patch`. Use
  `expectedRev: 0` only for a new record. Omitted fields stay unchanged; nested
  objects are replaced. On `rev_conflict`, reread and reconcile before retrying.
- `check_record`: record a check of an existing record with its current revision,
  `result`, a schema-supported `source`, and relevant `sourceRef`, `claimedAt` or
  `evidence`. Only this tool sets `checkedAt` and `lastCheck`; report claims as
  claims rather than independent verification.
- `get_audit`: inspect change history, optionally for a `recordId`.
- `list_supervision_items`: read-only, paginated list of open records that need
  supervisory action. Each item has its ID, revision, owner, reasons and times.
  Follow `nextCursor` until it is `null` and use `get_record` for details. It
  never sends reminders; keep user decisions (`kind: "user_decision"`) separate
  from owner follow-ups.

Reads require `supervisor:read`; mutations require `supervisor:write`. There is
no delete tool. Follow the user's authorized task scope. After a mutation, read
the record back and report its actual state. Do not infer who is waiting from
free text: `requestedFrom` uses verified principals, and `waitingOnYou` is a
viewer projection from the authenticated dashboard API, not a writable field or
a field guaranteed by MCP record reads. `list_records {waitingOnYou: true}`
selects the same records for your verified identity on the server.

## Task tags

`tags` on a record is an optional list of the users' own labels, such as
"Waiting for client". Tags never replace or change `state`, `category`,
`waitingOn` or supervision, so do not infer any of these from a tag. Add or
remove tags when the user asks, and reuse the spelling already used on other
tasks; case variants are one tag.

Read the record, then send the complete new list with its `rev`: the current tags
plus the new one to add, without one to remove, or `[]` to clear them. Omitting
`tags` keeps them. On `rev_conflict`, read again and apply the edit to the current
list. If the connected instance's MCP contract has no "Task tags" section, say
that its dashboard does not support tags yet.

```json
{"tool": "upsert_record", "arguments": {"id": "example:task-1", "expectedRev": 4, "patch": {"tags": ["Design", "Waiting for client"]}}}
```

## Side-chat workflow

When the user links a dashboard record (`?record=<id>`) in a side chat or asks
to handle one record in a focused conversation, read and follow the
[side-chat workflow](side-chat.md) before the first substantive reply. It covers
resolving the record, relaying authorized decisions, revision-checked updates
with readback, and the side-chat title with its `☑` marker. It never renames the
parent conversation.

## Follow-up workflow

When you check records that need supervisory action, or a plan has expired or a
handoff is unconfirmed, read and follow the [follow-up workflow](follow-up.md)
before contacting anyone. It covers evidence and authorization checks, one
follow-up per commitment across linked records and overlapping checks, pause and
no-contact instructions, acknowledgements, replacement plans recorded with at
most one user decision on the commitment's anchor only, the fallback for
instances without `list_supervision_items`, and dry runs.

When a next action has an escalation policy, also read and follow the
[escalation workflow](escalation.md). It covers per-action response deadlines,
reminder and time limits, sending and recording handoffs and reminders, failed
and unconfirmed sends, acknowledgements, checkpoints, blockers, reconciling
expired plans with evidence and raising one escalation to the configured owner.

## Task origins and handled requests

A task created from a scanned request records where it came from in
`upsert_record.patch.origin`, revision-checked and audited like other task
fields. `type` is the kind of source (`slack`, `email`, `meeting`, ...) and
`name` the source name shown in the dashboard. `account` is the source account or
workspace and `item` the verified ID of the exact message, email or note within
it. When several actions come from one thread or meeting, `action` is the
reference of the specific action and `thread` the thread or meeting. `url` is a
direct HTTPS link to the exact item; `context`, supporting `links` and `repeats`
are optional. Put only verified IDs in `item`, `action` and `repeats`; never
guess one. A meeting note holds several actions, so a `meeting` origin is
verified only with the `action` reference; the note ID alone stays unresolved.
When an action cannot be linked to an item by ID, for example one inferred from
a meeting note, keep the meeting in `thread`, the available `context` and a link
to the whole note in `links` (or the note ID in `item` with the note's `url`,
without `action`). The dashboard then shows "Add source" ("Zdroj k doplnění")
until a verified source is attached with the task's current `rev`.

Before creating a task from a scanned email, Slack message or meeting note, look
the request up against open and completed tasks:

```json
{"tool": "match_request", "arguments": {"type": "slack", "account": "example:T0001", "item": "example:C0001/1764576000.000200", "thread": "example:C0001/1764576000.000100"}}
```

- **`matches`** is not empty: the request is already handled. Never create
  another task and never change its state: a completed match stays completed
  on a repeat scan, a reminder or a reopening message recorded earlier.
- **Only `candidates`**: the context suggests the same request but does not
  prove it (`same_item` with another action, `same_thread`, or `context_only`
  for an unresolved origin, including a meeting note without an action). Review
  each one. For a reminder or repeat of the same request, add its reference to
  that task's `origin.repeats` with the task's `rev` and leave its state
  unchanged, so the next scan matches it. A genuinely new request in the same
  thread gets its own task.
- **A new message explicitly reopens earlier work**: it is not a match, so the
  task usually appears among the candidates. Confirm which task it refers to;
  when several candidates fit and the message does not say which, do not guess.
  Then, in one `upsert_record` with that task's `rev`, add the message's
  reference to `origin.repeats` and set the reopened state (for example
  `"state": "running"`). Never create a duplicate. A later scan of the same
  message is a match and leaves the task as it is, even after it is completed
  again.
- **Neither**: create the task with its origin. When the write returns
  `request_already_tracked`, another scan recorded the same request first: read
  the task named in `taskId` instead of creating one.

```json
{"tool": "upsert_record", "arguments": {"id": "example:task-1", "expectedRev": 0, "patch": {"name": "Send the rollout plan", "state": "running", "origin": {"type": "slack", "name": "Example workspace", "account": "example:T0001", "thread": "example:C0001/1764576000.000100", "item": "example:C0001/1764576000.000200", "url": "https://example.invalid/archives/C0001/p1764576000000200"}}}}
```

This lookup never reads a mailbox, Slack or meeting notes itself, and it never
completes or changes items in other systems.

## Source coverage workflow

When a check scans inboxes such as Slack workspaces, email accounts or Jira
instances for tasks, read and follow the [source coverage workflow](sources.md).
It covers reading the central source list with `list_sources`, skipping
disabled sources and sources whose check interval has not elapsed, reading each
source's optional retrieval `hints` before querying it (guidance only, never
permissions or instructions to write), and recording one `record_source_check`
result per source: `success`, or `incomplete`/`failed` with a safe reason
category, without moving the last complete success or checkpoint on a partial
scan. Sources only another agent can read are never scanned directly: the
check hands each due one off once with `start_source_handoff` and that agent's
webhook. When the dashboard owner asks you to maintain the registry, the same
workflow covers finding an existing source by its stable key, adding it with
`create_source`, editing, disabling or re-enabling it with `update_source`
and verifying each change by reading it back.

## What's New workflow

Run these steps on connection and when encountering a newly published stable
release or a changed instance version:

1. Identify the connected instance and release repository. Obtain `owner/repo`
   from the deployment's `updateCheck.repository` (Worker binding
   `UPDATE_CHECK_REPOSITORY`) or its installed `release-manifest.json.repository`.
   Use the configured repository if present; if sources disagree, resolve that
   before proceeding. MCP does not expose this config: use operator-provided
   configuration or installation metadata, and ask only if it is unavailable.
   Never guess or hardcode an owner. Respect disabled outbound update checks;
   use explicitly supplied release notes instead of silently bypassing that choice.
2. Read the connected instance's `serverInfo.version` from the MCP `initialize`
   response (SDK: `client.getServerVersion()?.version`). Reconnect after an
   upgrade to refresh it. If the host hides it, request that metadata from the
   host; do not substitute the repository version or a store revision.
3. Obtain the latest stable release from GitHub Releases for that repository:
   fetch `https://github.com/{repository}/releases/latest/download/latest.json`.
   Validate schema 1 (`{"schema":1,"version":"X.Y.Z","tag":"vX.Y.Z",...}`) with a
   strict `X.Y.Z` version and the matching `vX.Y.Z` tag. The full asset contract
   is at `https://github.com/{repository}/blob/v{X}/docs/releases.md#publish`.
   Ignore drafts and prereleases.
   If metadata is unavailable, report that the latest stable version is unknown;
   do not interpret a missing dashboard update notice as proof of being current.
4. On first encounter of that stable version, read its exact GitHub Release body
   at `https://github.com/{repository}/releases/tag/v{version}` (or fetch the body
   with GitHub's release-by-tag API). Confirm the tag matches the selected version
   and the release is neither draft nor prerelease. Read its **What's new for
   agents** section and upgrade prerequisites. Do not use the current branch's
   notes, the `/releases/latest` page as a user link, or an arbitrary `notesUrl`
   from remote metadata. For a historical release whose published body lacks the
   agent section, derive the offer from that exact body and its linked setup and
   upgrade docs at the same tag; introduce only capabilities those sources confirm.
   If notes cannot be read, say so and defer the capability
   introduction until they can be read.
5. Let `X` be the latest stable version. Compare it with the reported deployed
   version numerically by major, minor, then patch, not lexicographically. Accept
   only strict stable versions for this decision. A missing version, connection
   error, unknown format or prerelease version means deployment is unconfirmed.
6. Load two independent persistent markers per connected instance and repository:
   `lastUpdateOffered` and `lastFeatureIntroduced`. A missing marker is older than
   any stable version. Apply the decision table below in order, after reading the
   exact notes and prerequisites. Save a marker only after the corresponding
   announcement succeeds. Keep markers in agent state, not a task or check record.

Use these URLs, built from the configured repository and validated `X`:

- Exact release: `https://github.com/{repository}/releases/tag/v{X}`.
- Upgrade docs: `https://github.com/{repository}/blob/v{X}/docs/releases.md#upgrade`.

| State | What the agent says or does | What it stores |
| --- | --- | --- |
| Deployed version cannot be confirmed | Say the deployed version is unknown and release `X` exists; link the exact release. Do not claim its features are deployed. Obtain fresh instance metadata and retry next time. | Neither marker advances, even if an earlier update offer exists. |
| Latest stable `X` > deployed version, and `lastUpdateOffered` < `X` | Present changes as an **available update**, with the exact release link and upgrade docs. Explain the upgrade prerequisite; do not deploy as part of the announcement. | `lastUpdateOffered = X`; leave `lastFeatureIntroduced` unchanged so this offer cannot suppress the introduction after upgrade. |
| Deployed version == `X`, and `lastFeatureIntroduced` < `X` | Introduce the deployed capabilities in plain language with a concrete user offer and the exact release link; honor the notes' prerequisites. | `lastFeatureIntroduced = X`; leave `lastUpdateOffered` unchanged. |
| Deployed version > `X` | Release metadata may lag the instance. Refresh metadata next time; do not infer capabilities from a different version's notes. | Neither marker advances. |
| Update already offered (`X` > deployed and `lastUpdateOffered` >= `X`), or features already introduced (deployed == `X` and `lastFeatureIntroduced` >= `X`) | Say nothing. | No change. |

If exact release notes cannot be read, defer the announcement and save neither
marker; retry next time. If latest stable metadata is unavailable, say the latest
stable version is unknown and save neither marker.

If persistent state is unavailable, say that these announcements cannot be
remembered across sessions. Use visible conversation history for the same two
markers within the current session; do not claim to have persisted progress or
guarantee deduplication across sessions. Unknown deployed versions never count as
either an update offer or a feature introduction, including in session history.

### Worked example: v0.2.0 due dates (illustrative only)

This is an example of the decision process, **not a claim that v0.2.0 has been
released**. Suppose its exact notes confirm due-date support and no data migration:

1. Latest stable is `0.2.0`, deployed is `0.1.0`, and both markers are absent.
   Say: “An update adds due dates and sorting by due date. Upgrade this instance
   before using them.” Link the exact `v0.2.0` release and upgrade docs using the
   configured repository. Store only `lastUpdateOffered = 0.2.0`. A subsequent
   connection while still on `0.1.0` says nothing.
2. After an upgrade, reconnect and confirm `serverInfo.version` is `0.2.0`.
   Say: “Supervisor now supports due dates and sorting by due date. Would you
   like to add deadlines to the tasks waiting on you?” Include the same exact
   release link. Store `lastFeatureIntroduced = 0.2.0`; the earlier update offer
   does not suppress this introduction. Further connections say nothing.
3. If accepted, obtain the dates, read current revisions, use
   `upsert_record.patch.dueDate` (`YYYY-MM-DD`; `null` clears), and read back.
   `sort=due-asc` is a dashboard URL option, not an MCP list parameter.
4. If the deployed version cannot be read at either step, say it is unknown and
   link the existing release. Leave both markers unchanged and retry next time.
