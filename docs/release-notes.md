<!-- Published as the GitHub release body. Relative links such as docs/setup.md resolve against the repository root at the release tag, not against this docs/ directory. -->

# Supervisor v0.6.0

Supervisor v0.6.0 extends source coverage to the tasks themselves: a task
records the request it came from, a scanned request that is already handled
is recognized instead of creating a duplicate task, and the tasks of each
source can be listed through MCP and in the dashboard. These changes are
relative to v0.5.1.

## Task origins and handled requests

- **Task origin.** `upsert_record.patch.origin` records where a task came from:
  `type` (`slack`, `email`, `meeting`, ...), `name`, `account`, `thread`,
  `item`, `action`, `url`, `context`, supporting `links` and `repeats`. It is
  written only with the current `expectedRev`, audited as `data.origin`,
  cleared with `null` and kept when omitted. The store validates it on write and
  returns `invalid_arguments` for an invalid value; the advertised
  `upsert_record` input schema is unchanged. An origin is **verified** when it
  has `account` and `item` and, for `type: "meeting"`, also `action`.
- **One task per verified request.** A write that adds a verified reference
  (the origin's own or one in `repeats`) already held by another task's origin
  is rejected with `{"error":"request_already_tracked","taskId":"<that task>"}`,
  without mutation or audit. References a task already held before the write
  stay valid, and distinct actions of one thread or meeting stay independent.
- **New read-only tool `match_request`** (`supervisor:read`). Its strict input
  is `type`, `account`, and `item`, `thread` or both, with optional `action`
  (requires `item`); missing both `item` and `thread` returns
  `invalid_arguments`. It compares the request with the origin of every open
  and completed task and returns `{matches, candidates}`, each entry
  `{id, name, state, rev, completed, origin}` in record ID order. `matches`
  (`via: "origin"` or `"repeat"`) mean the request is already handled.
  `candidates` (`same_item`, `same_thread` or `context_only`) only suggest the
  same request and are never matches. A match via the main origin and every
  candidate require the main origin's `type` and `account`. A verified entry
  in `origin.repeats` is compared in its own `type` and `account`, so it
  matches via `repeat` even when they differ from the main origin's, the same
  way `request_already_tracked` checks it. The lookup writes nothing: no audit,
  store version or broadcast.
- Records without `origin` keep working unchanged; there is no migration.

See [Task origins and handled requests](docs/mcp-contract.md#task-origins-and-handled-requests).

## Tasks per source

- **Stable links.** Disabling or deleting a source, or the source item
  disappearing (for example a removed pin or an archived message), never
  rewrites, clears or reassigns a task's `sourceId` or `origin` and does not
  change the task's revision. Only an explicit `upsert_record` changes either.
- **`list_records` source filters.** Optional `sourceId` lists the tasks linked
  to one registry source, also a disabled or deleted one; `withoutSource: true`
  lists tasks without a link, meaning a stored `sourceId` that is missing,
  `null` or not a string, such as tasks created before the registry. Both
  filters return open and completed tasks, compare the stored value only,
  combine with `prefix` and `category` before `limit` and keep ID order.
  Sending `sourceId` together with `withoutSource: true` returns
  `invalid_arguments`.
- **Items that disappeared.** `record_source_check` never changes tasks: a
  source item that disappeared since an earlier check does not complete, close
  or change the state of its task.
- `/api/data.json` lists deleted sources in `deletedSources` as
  `{id, type, name}` with the last known name only, and omits the field while
  no source was deleted.

See [Task links](docs/mcp-contract.md#task-links).

## Dashboard

- **Origin display.** The task list shows a verified origin as the source name,
  linked to its `url` in a new tab when one is set. The task detail has a
  source section with the account, thread, item, action, context, supporting
  links and handled repeats.
- **“Add source”.** A task without a verified origin, including an older task
  with only record links and a meeting-note task without an action-level
  reference, shows “Add source” (“Zdroj k doplnění” in Czech). It opens the
  task detail at its source section (`#record-origin`), where the available
  context stays visible until a verified source is attached through MCP. The
  dashboard itself never writes an origin.
- **Tasks per source.** Each source in Settings shows its number of linked
  tasks and a “Show tasks” button that opens the task list filtered to that
  source, with open and completed tasks. Disabled sources keep this, and every
  deleted source stays listed under “Deleted sources” with the same view and
  its count, possibly zero.
- **Without source link.** The task list filters show the number of tasks
  without a source link under the current filters and can filter to them. The
  selected source filter is kept in the `source` URL parameter: the source ID,
  or `none` for tasks without a link.

## Agent skill

The [Supervisor skill](skills/supervisor/SKILL.md) gains
[Task origins and handled requests](skills/supervisor/SKILL.md#task-origins-and-handled-requests),
and the [source coverage workflow](skills/supervisor/sources.md) gains
complete pin listings, the lookup before creating a task, and the rule that a
disappeared source item is not completion.

## What's new for agents

After the instance reports v0.6.0, look every scanned request up with
`match_request` before creating a task, and record the new task's `origin`.

Offer: “When I check your inboxes, I will not create a second task for a
message, email or meeting action that is already tracked, even when it was
completed, and a reminder is recorded on the task it belongs to. Each task
shows where it came from, and I can list the tasks of any source for you,
including a disabled or deleted one, or the tasks that have no source yet.”

Workflow changes:

- **New tool `match_request`** (`supervisor:read`): before creating a task from
  a scanned email, Slack message or meeting note, send its `type`, `account`
  and the verified `item` (with `action` for one action of a thread or
  meeting), the `thread`, or both:
  `{"tool": "match_request", "arguments": {"type": "slack", "account": "example:T0001", "item": "example:C0001/1764576000.000200", "thread": "example:C0001/1764576000.000100"}}`
  - **`matches`** is not empty: the request is already handled. Never create
    another task and never change its state, even when it is completed.
  - **Only `candidates`**: review each one. For a reminder of the same request,
    add its reference to that task's `origin.repeats` with the task's `rev` and
    leave its state unchanged. A genuinely new request in the same thread gets
    its own task.
  - **A new message explicitly reopens earlier work**: confirm which candidate
    it refers to (do not guess when several fit), then in one `upsert_record`
    with that task's `rev` add the reference to `origin.repeats` and set the
    reopened state. Never create a duplicate.
  - **Neither**: create the task with its origin. On `request_already_tracked`,
    read the task named in `taskId` instead.
- **Origin fields on records**: `upsert_record.patch.origin` with `type`,
  `name`, `account`, `thread`, `item`, `action`, `url`, `context`, `links` and
  `repeats`, revision-checked and audited like other task fields. Put only
  verified IDs in `item`, `action` and `repeats`; never guess one. A meeting
  note holds several actions, so a `meeting` origin is verified only with
  `action`. An action that cannot be linked by ID keeps the meeting in
  `thread`, the available `context` and a link to the whole note in `links`:
  `{"type": "meeting", "name": "Weekly sync notes", "account": "example:workspace", "thread": "example:meeting-2026-12-01", "context": "Alex will send the rollout plan.", "links": [{"label": "Meeting note", "url": "https://example.invalid/notes/2026-12-01"}]}`
- **`list_records` filters**: `sourceId` lists the open and completed tasks of
  one source, also a disabled or deleted one; `withoutSource: true` lists tasks
  without a source link. Do not send both.
  `{"tool": "list_records", "arguments": {"sourceId": "00000000-0000-4000-8000-000000000001", "limit": 100}}`
- **A disappeared source item is not completion**: a removed pin or an
  archived message never completes, closes or changes its task, and never
  clears its `sourceId` or origin. Mention it in the `record_source_check`
  `note` at most and change a task only by an explicit `upsert_record` when its
  work is actually finished or the owner asks. Disabling or deleting a source
  never changes its tasks; never link, close or change tasks in bulk, and link
  a task created before the registry only when you know its source.
- **Pinned items are listed completely**: read the platform's complete pin
  list for every configured channel, regardless of the checkpoint. A pin found
  through search or a listing that cannot be confirmed complete is
  `incomplete` (never `success` or `failed`), with no checkpoint; a confirmed
  empty list is `success`.
- **Dashboard**: tasks without a verified origin show “Add source”, which
  opens the task's source section; the owner sees the linked-task count and a
  “Show tasks” view per source in Settings and a “Without source link” filter
  in the task list. Attach a verified origin through MCP when you find it.
- Follow [Task origins and handled requests](skills/supervisor/SKILL.md#task-origins-and-handled-requests)
  and the [source coverage workflow](skills/supervisor/sources.md) for the
  full steps and examples.

Upgrade requirements:

- Upgrade the instance first; see [Upgrade](#upgrade). Then refresh or
  reconnect the existing MCP connection so it discovers `match_request` and the
  new `list_records` arguments. A connection whose tool list lacks
  `match_request` is stale.
- Reinstall the complete `skills/supervisor` directory from the v0.6.0 package
  so the updated skill and source coverage workflow are present.
- Storage: none. No tables, columns or indexes are added or changed, and no
  migration runs. `origin` is stored in the existing record data; existing
  records, task links, audit entries and sources are not rewritten, and tasks
  without `origin` or `sourceId` keep working unchanged.
- Configuration: none. No configuration keys, token permissions or
  capabilities are added or changed; `match_request` uses the existing
  `supervisor:read` capability.

## Upgrade

Follow the [upgrade instructions](docs/releases.md#upgrade), preserving private
configuration, installation identity, state and backups. Updates remain
operator-run. Node 22+ and Bun 1.4.3 are unchanged.
