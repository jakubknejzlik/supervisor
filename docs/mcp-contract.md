# MCP runtime contract

Cloudflare Access owns OAuth. The Worker verifies signed RS256 Access assertions
against the configured team JWKS and exact hostname/audience map. Application
capabilities are enforced independently of JWT scope claims. Every UI/API/WS path
uses the same authentication boundary. The production entrypoint never reads test
JWKS or accepts local synthetic assertions.

The streamable HTTP endpoint is `/mcp`. Tools are `list_records`, `get_record`,
`upsert_record`, `delete_record`, `check_record`, `get_audit`, `list_task_relationships`,
`add_task_relationship`, `remove_task_relationship`, `list_supervision_items`,
`list_sources`, `record_source_check`, `start_source_handoff`, `create_source`,
`update_source` and `match_request`. Writes
require `supervisor:write`; reads require `supervisor:read`.

The MCP `initialize` response reports the connected instance's application build
version in `serverInfo.version` (the SDK client exposes `getServerVersion()?.version`).
This is `build.version` from the root package version at build time, not the store
revision or the latest available release. No extra tool is needed. If a host hides
initialization metadata, obtain it from the host before claiming a capability is
deployed; an unknown or nonstable version cannot establish stable availability.
The [public Supervisor skill](../skills/supervisor/SKILL.md) defines the agent
workflow for comparing this version with GitHub Releases.

A new record requires `expectedRev: 0`; subsequent writes require the current
revision. A conflict returns `rev_conflict` and `currentRev` without mutation or
audit. `upsert_record` shallow-merges the patch and cannot set `checkedAt` or
`lastCheck`. Only `check_record` records a source, result, server timestamp and
verified actor. Audit rows retain from/to revision, source and changed fields.
Client-supplied client IDs never substitute for a verified claim.

Committed mutations increment the store version and send `{type: "changed",
version, ids}` over `/api/ws`. Failed writes send nothing. Clients refetch a full
authenticated snapshot; initial subscription/reconnect invalidation closes the
snapshot/subscription race. Ping/pong uses DO WebSocket auto-response. Reconnect
backoff and stale-version handling are covered by client tests.

Records accept optional `requestedFrom`, an array of `{issuer, sub, email?}` or
`{email}` principals. Subject entries require exact issuer and case-sensitive sub;
their email never overrides a subject mismatch. Email-only entries use validated,
case-normalized email from the verified JWT. Missing/invalid lists never match.
`done`, `paused`, `deferred` and `backlog` suppress current requests.

`/api/data.json` computes `waitingOnYou` for the authenticated viewer and uses
`Cache-Control: private, no-store`. It never stores this projection. The client
uses it for every attention highlight, badge, count, ordering and filter; free
text, headers, URL parameters and local storage cannot select the viewer. Writes
cannot set `waitingOnYou`; read/write capabilities remain independent.

## Open records and records waiting on you

These are changes on main, not yet in a stable release.

`list_records` accepts three optional filters so an agent never has to read the
whole store to find current work:

- `open: true` omits records whose `state` is `done`, the same rule
  `list_supervision_items` uses. Records without a `state`, and any other state
  (including legacy values such as `complete`), count as open.
- `waitingOnYou: true` returns only records for which the `/api/data.json`
  projection marks the authenticated caller as requested: `requestedFrom`
  matched against the verified identity with the rules above, and `done`,
  `paused`, `deferred` and `backlog` suppress requests. Both use the same shared
  function, so the result equals the dashboard's "On you" set for the same
  viewer. Free text such as `waitingOn` or `nextAction.who` is never used.
- `updatedSince`, an ISO 8601 instant with `Z` or a UTC offset (for example
  `2026-03-10T13:00:00+01:00`), returns only records whose `updatedAt` is at or
  after that instant. A date without a time, a time without an offset or an
  impossible date returns `invalid_arguments`.

`false` or omission applies no filter. The filters combine with each other and
with `prefix`, `category`, `sourceId` and `withoutSource`, are applied before
`limit`, and keep ID order; calls without them return the same results as
before. They only read: no record, audit row or store version is written.

Use `open` and `waitingOnYou` instead of listing every record and filtering it
client-side, and `updatedSince` with the time of the previous pass to read only
the changes since then:

```json
{"tool": "list_records", "arguments": {"open": true, "waitingOnYou": true, "limit": 100}}
```

The store starts empty, accepts arbitrary record IDs and uses the stable singleton
key `supervisor-store-v1` in a new namespace. There is no legacy import endpoint,
service-token importer, automatic migration or private register dependency.

## Delete record

`delete_record` permanently removes an existing record and requires
`supervisor:write`. Its strict input accepts only `id` (1–200 characters) and
`expectedRev` (a nonnegative safe integer below `Number.MAX_SAFE_INTEGER`),
using the same validators as `upsert_record`. MCP annotations are
`destructiveHint: true`, `idempotentHint: false`, `readOnlyHint: false`.

Example request and response:

```json
{"id":"sample:delete","expectedRev":2}
```

```json
{"deleted":true,"id":"sample:delete","fromRev":2}
```

Checks run in order inside the same synchronous transaction as deletion:

| Condition | Error example |
| --- | --- |
| Record missing, including a repeated delete | `{"error":"record_not_found"}` |
| Revision differs from `expectedRev` | `{"error":"rev_conflict","currentRev":2}` |
| Any relationship uses the record as either endpoint | `{"error":"record_has_relationships"}` |
| Any `task_files` association exists for the record | `{"error":"record_has_attachments"}` |
| An upload for the record is `prepared`, `pending` or `uncertain` with `expires_at > now` | `{"error":"record_has_pending_uploads"}` |

There is no cascade: call `remove_task_relationship` for every relationship
and `unlink_file` for every attachment before deleting. Live reservations are
`pending_uploads` rows in `prepared`, `pending` or `uncertain` state with
`expires_at > attachmentNow()` (milliseconds) and `arguments.taskId` equal to
the record ID. Expired reservations do not block deletion; publication rejects
them at `expires_at <= attachmentNow()`, and also checks that the task exists.
Resolved reservations only replay committed receipts; rejected, deleting and
deleted reservations cannot publish new links. Reservations for a missing task
receive `record_not_found`. Both new errors use the existing `StoreError.code`
RPC/MCP error mapping. A read-only identity receives `{"error":"insufficient_scope"}`.
Extra fields or invalid values are rejected by MCP input validation
(`invalid_arguments` at the store RPC boundary). These failures change no
record, audit row or store version and send no invalidation.

Success removes the row from `get_record`, `list_records` and dashboard snapshots.
It keeps all previous audit rows and appends exactly one row with
`tool: "delete_record"`, the record ID, `fromRev` equal to the removed revision,
`toRev: 0`, `changedFields: ["deleted"]`, the verified identity's actor/clientId,
and null source/note. `get_audit {recordId}` still returns this history after
deletion. The transaction increments the store version once; after commit the
existing WebSocket event is `{type: "changed", version, ids: [id]}`.
Other records, including their revisions and timestamps, are untouched.

A later `upsert_record` with the same ID and `expectedRev: 0` creates a fresh
record at rev 1, while retaining the old audit history, delete row and new
upsert row. For example:

```json
{"id":"sample:delete","expectedRev":0,"patch":{"name":"Fresh sample"}}
```

## Task category

`category` is an optional task classification independent of `agent`, `project`
and `owner`. The generic name avoids collisions with UI grouping and Access
groups. These three existing fields remain separate, extensible and unchanged
by category writes; `group` has no category semantics.

`upsert_record.patch.category` accepts a string trimmed to 1–64 characters.
Control characters U+0000–U+001F and U+007F are rejected, including before/after
surrounding whitespace is trimmed. Empty/whitespace-only strings, overlong
strings and non-string values are rejected. `null` clears the explicit category:
the shallow merge stores `category: null`, consistent with other patch keys.
Omitting the key preserves its current value. No other patch semantics change.

The shared pure `effectiveCategory(record)` returns a valid trimmed category,
otherwise the first usable `agent`, then `project`, otherwise `null`.
`fallbackCategoryKey(value)` folds fallback values with Unicode NFKC, lowercase,
then keeps only Unicode letters and digits (`\p{L}\p{N}`). An empty folded key
(for example `...`) is unusable, so resolution continues to project or null.
Explicit categories always win and remain exact trimmed values, never folded.

The shared `groupCategories(records)` groups fallback values by that key. If an
explicit category in the result set has the same folded key, its exact label is
used. Otherwise the most frequent original fallback variant supplies the label;
ties use the lexicographically first variant. Explicit categories remain separate;
if several share a folded key, fallbacks use the lexicographically first explicit
label.
This fallback runs only on reads: no migration, backfill or record rewrite occurs.
`get_record` and `list_records` return stored data unchanged, including missing
or null category values; neither injects a derived category into `data`.

`list_records` accepts an optional `category` string with the same validation
and trimming rules (no null); the source link filters are described under
[Task links](#task-links), and `open`, `waitingOnYou` and `updatedSince` under
[Open records and records waiting on you](#open-records-and-records-waiting-on-you).
Explicit categories match exactly. Fallback records
match when their folded key equals the folded filter. The optional literal ID
`prefix` and category filters are combined before applying `limit`; results remain
ordered by ID.

The dashboard tabs, counts, category tags and category filter use the group label.
Search matches that label and the raw agent metadata. Distinct category tags
accompany agent tags in rows and details.
Selection uses only the `category` URL parameter.
Reloads and live updates preserve selection while the category exists; when
it disappears, selection resets to All.

## Task tags

These are changes on main, not yet in a stable release.

`tags` is an optional list of shared free-text labels such as "Waiting for
client" or "Design". Tags are user text only: they never affect `state`,
`category`, waiting signals, checks or supervision, and there is no tag
registry. A tag exists while at least one task has it.

`upsert_record.patch.tags` accepts an array of strings. There is no limit on the
number of tags; only the existing record and request size limits apply. Each tag
is trimmed, must contain a visible character, has at most 64 characters and cannot
contain control characters. Spelling, inner spaces, punctuation and Unicode are
preserved. Case variants such as "Design" and "design" are one tag: a task stores
it once, with the first spelling sent. Accents distinguish tags. An invalid list
returns `invalid_arguments` and changes nothing. The advertised `upsert_record`
input schema is unchanged; the store validates `tags` on write.

A write replaces the whole list, so read the record first and send its `rev` as
`expectedRev`. Omitting `tags` preserves them. For a task at `rev` 4 with the
tags `["Design"]`:

| Edit | `patch.tags` |
| --- | --- |
| Add a tag | The current list plus the new tag |
| Remove a tag | The current list without it; other tasks keep the tag |
| Clear all tags | `[]` (or `null`) |

```json
{"tool": "upsert_record", "arguments": {"id": "example:task-1", "expectedRev": 4, "patch": {"tags": ["Design", "Waiting for client"]}}}
{"tool": "upsert_record", "arguments": {"id": "example:task-1", "expectedRev": 5, "patch": {"tags": ["Waiting for client"]}}}
{"tool": "upsert_record", "arguments": {"id": "example:task-1", "expectedRev": 6, "patch": {"tags": []}}}
```

A stale edit returns `rev_conflict` and changes nothing: read the record again,
apply the edit to its current list and retry. Changes are audited as `data.tags`
and broadcast like other record writes. `get_record` and `list_records` return
the stored list. Records without `tags`, or with an unusable stored value, count
as untagged; there is no migration.

### Tags on the dashboard

The task list and the task detail show tags as plain text. Users with
`supervisor:write` add and remove them in the detail, with suggestions of
existing tags; a new tag needs no setup. The authenticated JSON route
`PATCH /api/tasks/{id}/tags` takes `{"expectedRev": 4, "tags": ["Design"]}`, where
`expectedRev` is the displayed `rev`, and returns `200 {id, rev, updatedAt, tags}`.
It is an `upsert_record` of `tags` only, with the same validation, audit and live
update, and never creates a record. It rejects a cross-site `Sec-Fetch-Site` or a
foreign `Origin`. Errors are `400 invalid_arguments`, `403 insufficient_scope`,
`404 record_not_found`, `409 rev_conflict`, `405` for other methods and `415` for
a non-JSON body. `/api/data.json` contains `readOnly: true` only for viewers
without `supervisor:write`; the dashboard offers them no tag editing.

When tasks spell a tag differently, the dashboard shows the most frequent
spelling, ties the lexicographically first, and adding the tag reuses it. Stored
spellings are not rewritten.

Clicking a tag adds it to the tag filter. The filter matches tasks with any
selected tag; "Untagged" ("Bez tagu") adds tasks without tags, and an empty
selection includes all tasks. It combines with search and the other filters, and
the category tabs count its results. The URL keeps one `tag` parameter per
selected tag and `untagged=1`. The selection survives reloads and live updates,
also when no task has the tag anymore, until it is removed or filters are cleared.

## Task due date

These are changes on main, not yet in a stable release.

`upsert_record.patch.dueDate` accepts an optional real calendar date in strict
`YYYY-MM-DD` format. Impossible dates, datetimes and other formats are rejected.
`null` clears the deadline by storing `dueDate: null`, like `category: null`;
omitting the key preserves its current value. Existing undated records need no migration.

The dashboard shows Due date separately from Last checked, in English and Czech.
Deadline indicators use the deployment display timezone (`displayTimezone` /
`DISPLAY_TIMEZONE`, default UTC): Due soon means today or the next two calendar
days; Overdue starts the following day. Completed records and missing/invalid
stored dates show no indicator. Date-only display never shifts with the timezone.

`sort=due-asc` keeps records waiting on the viewer first, then orders each group
by earliest valid due date, with missing/invalid dates last. Ties use priority
and then task name. Other sort options retain their existing behavior.

## Named link groups and next-action evidence

`upsert_record.patch.links` is an optional map from agent-provided group names to
arrays of `{label, url}` items. Names are 1–64 characters; link labels are 1–200
characters. Both must contain non-whitespace text and reject U+0000–U+001F and
U+007F, using the category character rule. Existing longer stored link labels
remain readable.
Names are preserved verbatim. URLs must be absolute HTTPS without credentials;
invalid writes are rejected. Extra item fields (such as `revisionVerified`) are
preserved. Omitting `links` preserves the stored map; supplying it replaces the
map under the existing shallow-merge semantics. Empty arrays explicitly record
missing evidence. No instance setup or data migration is required.

Existing groups retain their localized titles: `slack` (Slack threads), `changes`
(PR / MR), `preview` (Preview / test), and `issues` / `other` (Other sources).
Custom names are displayed as escaped text. The table shows only groups with
usable HTTPS links: up to three compact first-link shortcuts, plus an overflow
count opening the detail. Detail shows every supplied group, including empty
ones marked Not recorded. Read normalization filters unsafe legacy URLs without
rewriting stored data or adding absent groups.

`nextAction.links` is a separate evidence map. Only entries explicitly supplied
by the agent are rendered; record-level links never create next-action evidence.
Records without `nextAction` have no next-action evidence block. Entry names are
displayed verbatim except the legacy keys `issue`, `change`, `preview`, which
retain their localized labels. A `linked` entry renders its usable `items`;
`missing` explicitly shows Not recorded; `not_relevant` shows Not relevant.
Other stored states remain visible as text. A linked entry without usable items
shows Not recorded. Legacy preview items retain the revision-unverified note
when `revisionVerified` is false or absent. All names and states are text, never
HTML. Existing custom entries such as `Slack` continue to work.

Example patch with an existing group and custom groups/evidence:

```json
{
  "links": {
    "slack": [{"label": "Discussion", "url": "https://example.com/thread"}],
    "Test reports": [{"label": "Results", "url": "https://example.com/report"}],
    "Deployment logs": []
  },
  "nextAction": {
    "label": "Review results",
    "links": {
      "Slack": {"state": "linked", "items": [{"label": "Discussion", "url": "https://example.com/thread"}]},
      "Test report": {"state": "missing"},
      "preview": {"state": "not_relevant"}
    }
  }
}
```

## Next-action handoff and follow-up timing

Added in v0.3.0.

`nextAction` also records who must act and the follow-up timing for that
action. `label` is the concrete action. The optional keys below are validated on
`upsert_record`; `label`, `links` and any other keys remain extensible:

| Key | Meaning |
| --- | --- |
| `responsible` | Responsible party as text (1–200 characters, non-whitespace, no U+0000–U+001F or U+007F) |
| `handoff` | `{sentAt, evidence?}`: the action was sent to the responsible party |
| `acceptance` | `{confirmedAt, evidence}`: acceptance was confirmed; `evidence` needs 1–50 items |
| `lastReminderAt` | Time of the most recent reminder |
| `nextCheckAt` | When the agent should check this action again |
| `escalation` | Escalation policy and state of this action; see [Escalation policy](#escalation-policy) |

Timestamps are ISO 8601 date-times with `Z` or an offset. Evidence items use the
`{label, url}` link-item rules above: HTTPS only, no credentials, and extra item
fields are preserved. `handoff` and `acceptance` reject unknown keys, so a
handoff cannot carry an acceptance flag. `null` or a missing key means not
recorded. When a `handoff` is recorded, `acceptance` must also include at least
one evidence URL that is not among the handoff evidence URLs (compared after URL
normalization, labels ignored), so the sent message alone never proves
acceptance. `confirmedAt` must not be an earlier instant than `sentAt`;
instants are compared, not strings, so offsets are honored. Invalid values
return `invalid_arguments` before any record, audit, version or WebSocket
change. To keep the published tool input schema unchanged,
the store write boundary checks these keys instead of `upsert_record.patch`.
Non-object `nextAction` values and objects without these keys keep their
previous behavior.

These values are separate from the task `dueDate` and from `checkedAt` and
`lastCheck`, which only `check_record` writes. Follow-up writes never change them.
Missing evidence means unknown. Only an `acceptance` with evidence confirms
acceptance; a sent handoff never implies it. Stored records that predate these
checks are read with the same rules: acceptance evidence that only repeats the
handoff URL, a `confirmedAt` before `sentAt`, or a present but unreadable
`handoff` leaves acceptance `unknown`. When `label` or `responsible` is absent or
unusable, the legacy `text` or `who` text is reported as the action or the
responsible party. Other legacy keys such as `isViewer` are never used to infer
identity, authorization or acceptance. `followUpStatus(data)` in
`@supervisor/core/next-action` returns this read-time interpretation without
rewriting stored data. Each value is reported as either `sent` or `confirmed`,
or as `unknown`. It returns `null` when there is no object `nextAction` or when
`state` is `done`. Raw MCP reads return the stored data unchanged.

The dashboard data adds this interpretation as `followUp` on records where it is
not `null`. It always replaces any stored `followUp` key. Rows and details show
the next-step owner, whether the handoff was sent or accepted, the last reminder
and the next check in the display time zone. A next check in the past is shown as
overdue owner work. This is separate from the "On you" marker, which still comes
only from `requestedFrom`. Open records with no next action, `nextStep` or
`waitingOn` are marked as missing a next step. Paused, deferred and backlog records
show neither warning, and completed records show no follow-up at all.

Under the existing shallow merge, each write replaces the whole `nextAction`.
Every transition is a revision-checked `upsert_record`, and you should read the
record back after each one:

- Handoff sent: add `handoff` and, usually, `nextCheckAt`.
- Reminder or reschedule: resend the current `nextAction` with a new
  `lastReminderAt` and/or `nextCheckAt`. Existing handoff and acceptance
  evidence is kept only if you resend it.
- Acceptance confirmed: add `acceptance` with its evidence.
- Replace the action: send the new `label` and `responsible` without the old
  `handoff`, `acceptance` or reminder fields.
- Completion: send `{"state":"done","nextAction":null}`. This prevents stale
  reminders from carrying forward.

A retried write with an already used `expectedRev` returns `rev_conflict` with
`currentRev` and changes nothing. Reread the record; if the event is already
recorded, do not send it again.

```json
{
  "nextAction": {
    "label": "Review results",
    "responsible": "Sample reviewer",
    "handoff": {"sentAt": "2026-03-10T09:00:00Z", "evidence": [{"label": "Message", "url": "https://example.com/message"}]},
    "acceptance": {"confirmedAt": "2026-03-10T11:00:00Z", "evidence": [{"label": "Reply", "url": "https://example.com/reply"}]},
    "lastReminderAt": "2026-03-10T10:00:00Z",
    "nextCheckAt": "2026-03-11T09:00:00Z"
  }
}
```

### Escalation policy

Added in v0.3.0.

`nextAction.escalation` is validated on `upsert_record` with the same write
boundary. It and each nested object reject unknown keys. `null` or a missing key
means no policy: nothing is sent or escalated for that action, and agents report
the missing policy.

| Key | Value |
| --- | --- |
| `policy` | `{party, channel, owner, responseMinutes, reminderLimit?, timeLimitMinutes?}`. `party` is `human` or `agent`, `channel` a label, `owner` is `{label, principal}` with a `requestedFrom` principal. `responseMinutes` and `timeLimitMinutes` are integers 1–527040. `reminderLimit` is 0–20. At least one of `reminderLimit` and `timeLimitMinutes` is required. |
| `commitment` | Label shared by records that track the same commitment |
| `planExpiresAt` | Timestamp at which an approved plan expires |
| `checkpoint` | `{kind, dueAt}`, where `kind` is `progress` or `result` |
| `reminders` | Up to 50 confirmed sends `{kind, sentAt, evidence}`. `kind` is `reminder`, `replan` or `checkpoint`; `evidence` needs 1–50 items |
| `attempt` | `{kind, startedAt, outcome, recovery}`: a send that is `pending` (unconfirmed) or `failed`, with a recovery step of 1–1000 characters |
| `blocker` | `{reportedAt, reason, evidence, nextStep?, decision?}` reported by the responsible party; `evidence` needs 1–50 items |
| `escalated` | `{key, at, why, decision, requested, waitingOn, priorWaitingOn}`: the escalation raised for the action, with `why` one of `reminder_limit`, `time_limit` or `blocker`. `requested` is the principal it added to `requestedFrom` (`null` if already there), `waitingOn` the text it wrote and `priorWaitingOn` the text before it (or `null`) |

Every duration comes from the policy; there is no default per party or channel.
These values are separate from the task `dueDate`. The server stores them and
never sends, schedules, escalates, reassigns or approves anything because of
them. `escalationStep` in `@supervisor/core/escalation` is the read-only
decision that agents follow, and `escalationKey` is the correlation key: the
`commitment` (or record ID), `label`, `responsible` and `planExpiresAt`. A
replaced action or renewed plan therefore has a new key, and earlier escalations
never match it.
`commitmentGroups` groups records by `commitment`; its anchor is the binary-first
open record of all records passed in, so passes that also read unselected
records of the commitment agree on it. A replacement plan, and its user decision
if any, is written on the anchor only and keeps `commitment`, so the anchor stays
in its group while other records still hold the original plan.
`escalationRequest` returns the `requestedFrom`, `waitingOn` and `escalated`
fields for an escalation or such a decision, keeping other requests; the
decision's fields are stored in `nextAction.request` and read with `decisionOf`.
`retireEscalation` removes only those again once the action is completed or
replaced.

## Records needing supervisory action

Added in v0.3.0.

`list_supervision_items {limit?, cursor?}` requires `supervisor:read` and is
read-only. It never writes a record, audit row or store version, sends no
WebSocket event and never sends, schedules or records a reminder. Repeated reads
at the same instant return the same result. `limit` is 1–100 (default 50).

Records are examined in binary ID order, at most 500 per call. The response is
`{asOf, items, nextCursor}`. A page can therefore contain fewer than `limit`
items, or none, while `nextCursor` is not null; keep reading until `nextCursor`
is `null`. The opaque cursor stores the position and the first page's `asOf`, so
every following page is evaluated at that same instant. A malformed cursor
returns `invalid_arguments`. Records written during paging are included only if
their ID sorts after the cursor position.

Records with `state: "done"` are never selected. Every other record is selected
when at least one reason applies at `asOf`. Follow-up values are read with the
`followUpStatus` rules above, so unreadable legacy values count as not recorded:

| Reason `code` | Applies when | Times returned |
| --- | --- | --- |
| `check_overdue` | `nextAction.nextCheckAt` is at or before `asOf` | `nextCheckAt`, `lastReminderAt` |
| `handoff_unacknowledged` | A handoff was sent, acceptance is not confirmed, and `nextCheckAt` is missing or at or before `asOf` | `sentAt`, `nextCheckAt`, `lastReminderAt` |
| `commitment_missed` | The deadline is Overdue: the calendar day after `dueDate` has started in the deployment display timezone | `dueDate` |
| `next_step_missing` | There is no nonblank action: no `nextAction.label` or legacy `text`, string `nextAction` or `nextStep` | none |

Instants are compared, so offsets are honored, and equality counts as due. A
`nextCheckAt` after `asOf` is a scheduled wait, for example a retry scheduled
after a reminder. That record is not selected for these timing reasons until
that time.

Each item is compact. Fetch details on demand with `get_record`:

```json
{"id":"sample:review","rev":4,"updatedAt":"2026-03-10T09:00:00.000Z","checkedAt":null,
 "owner":"Sample operator","responsible":"Sample reviewer","kind":"owner_follow_up","waitingOnYou":false,
 "reasons":[{"code":"handoff_unacknowledged","sentAt":"2026-03-09T09:00:00Z","nextCheckAt":null,"lastReminderAt":null}]}
```

`kind` is `user_decision` when a valid, non-empty `requestedFrom` currently
requests a decision from verified principals. Requests are inactive in `paused`,
`deferred` and `backlog`. In every other case `kind` is `owner_follow_up`.
`waitingOnYou` uses the same rule as the dashboard for the authenticated caller.
Free text such as `waitingOn` and legacy keys such as `isViewer` are never used.
`owner` and `responsible` are usable labels or `null`. Times are returned as
stored.

## Typed task relationships

These backend tools are additive changes on main, not yet in a stable release.
All inputs are strict objects: unknown keys, empty/overlong IDs and invalid types
are rejected. IDs use the same 1–200 character rule as record tools.

- `list_task_relationships {taskId}` requires `supervisor:read` and returns all
  relationships of an existing task without pagination.
- `add_task_relationship {type, fromTaskId, toTaskId}` requires `supervisor:write`
  and returns `{created, relationship: {type, fromTaskId, toTaskId}}`.
- `remove_task_relationship {type, fromTaskId, toTaskId}` requires
  `supervisor:write` and returns `{removed}`.

`type` is `relates_to` (symmetric) or `blocks` (directed). Symmetric endpoints
are stored and returned in SQLite BINARY order (UTF-8 byte order); either input
order addresses the same edge. `blocks` from A to B and from B to A are distinct.
Both endpoints must exist; a missing endpoint returns `record_not_found` and a
self-link returns `self_relationship`. Invalid input returns an MCP validation
error (`invalid_arguments` at the store RPC boundary). Validation and mutation
run in one synchronous transaction. Failures leave storage, audit, version and
WebSocket messages unchanged.

Example add (both `sample:a` and `sample:b` already exist):

```json
{"type":"blocks","fromTaskId":"sample:a","toTaskId":"sample:b"}
```

```json
{"created":true,"relationship":{"type":"blocks","fromTaskId":"sample:a","toTaskId":"sample:b"}}
```

Listing `{"taskId":"sample:a"}` returns the same view used in each snapshot
task's `relationships` array:

```json
[{"type":"blocks","perspective":"blocks","otherTask":{"id":"sample:b","name":"Sample B","state":"running"}}]
```

Listing `{"taskId":"sample:b"}` returns:

```json
[{"type":"blocks","perspective":"is_blocked_by","otherTask":{"id":"sample:a","name":"Sample A","state":"review"}}]
```

Symmetric edges have perspective `relates_to` from either endpoint. Names and
states are read from the current other record. Both task detail and `otherTask`
use non-empty strings, falling back to the record ID for name and `verification`
for state when missing, null, empty or non-string. These are display projections
only: stored data and raw MCP get/list responses stay unchanged. Names and states
are never copied into the relationship table. Lists are ordered
by type and stored endpoint IDs. Tasks with no edges have `relationships: []`.
Snapshot schema version remains 1. `relationships` is a reserved projection:
`upsert_record.patch` cannot set it, and legacy stored values cannot override it.
`relatedRecords` keeps its existing meaning and is never rewritten.

Remove using the same input as add:

```json
{"type":"blocks","fromTaskId":"sample:a","toTaskId":"sample:b"}
```

```json
{"removed":true}
```

Retrying add returns `created: false` with the same natural-key relationship;
retrying remove returns `removed: false`. These no-ops write no audit, increment
no version and send no invalidation. Each real change increments the store
version once and broadcasts `{type: "changed", version, ids: [A, B]}` after commit.
It appends one existing-table audit row per endpoint with the tool name,
`fromRev = toRev = current task rev`, `changedFields: ["relationships"]`, and
`note: "<type>:<other task id>"`. No relationship operation changes task data,
revision, updatedAt, checkedAt or check fields. An unrelated `upsert_record` with
that task's `expectedRev` therefore remains valid.

## Task origins and handled requests

A task records the request that created it in `upsert_record.patch.origin`.
Like other task fields it is written only with the current `expectedRev`
(`rev_conflict` otherwise, without mutation or audit), and a change appends
`data.origin` to the audit row's changed fields. `null` clears it; omitting it
keeps it. Records without `origin` keep working unchanged: there is no
migration, and the dashboard shows them as unresolved. The advertised
`upsert_record` input schema is unchanged; the store validates `origin` on
write and returns `invalid_arguments` for an invalid value.

Each verified request is tracked by one task. In the same transaction as the
revision check, a write that adds a verified reference (the origin's own or one
in `repeats`) already held by another task's origin is rejected with
`{"error":"request_already_tracked","taskId":"<that task>"}`, without mutation or
audit. So two scanners that both found no match cannot both record the same
request; the second reads that task instead. Distinct actions of one thread or
meeting are distinct requests and stay independent. References a task already
held before the write stay valid, so existing records keep working unchanged.

`origin` is a strict object:

| Field | Meaning |
| --- | --- |
| `type` | Required. Kind of source, the registry type rule (`slack`, `email`, `meeting`, ...). |
| `name` | Source name shown in the task list (1–120 characters). Without it the dashboard uses the linked registry source's name, then `type`. |
| `account` | Source account or workspace that scopes the IDs below. |
| `thread` | Thread, conversation or meeting the request belongs to. |
| `item` | Verified ID of the exact item (message, email, note) within `account`. Requires `account`. |
| `action` | Reference of the specific action when several come from one thread or meeting. Requires `item`; a `meeting` reference is verified only with it. |
| `url` | Direct absolute HTTPS link to the exact item, without credentials. Requires `item`. For a meeting note without `action` it is the link to the whole note. |
| `context` | Available context as text, up to 4000 characters. |
| `links` | Supporting `{label, url}` HTTPS links (at most 20), for example the whole meeting note. |
| `repeats` | Further verified references `{type?, account, item, action?}` of the same request, such as reminders (at most 100; `type` defaults to the origin's). Requires `item`. |

References (`account`, `thread`, `item`, `action`) are 1–500 characters without
control characters or surrounding whitespace and are compared exactly. An origin
is **verified** when it has `account` and `item` and, for `type: "meeting"`, also
`action`: a meeting note holds several actions, so the note ID alone does not
identify one request. Otherwise it is unresolved and keeps only its context; a
note-only meeting origin keeps the note ID and its `url` as context. The same
rule applies to each reference in `repeats`. An origin may sit next to a registry link (`sourceId`);
neither changes the other, and registry fields are not changed.

Example of an action from a meeting note that cannot be linked to an item by ID:

```json
{"type": "meeting", "name": "Weekly sync notes", "account": "example:workspace", "thread": "example:meeting-2026-12-01", "context": "Alex will send the rollout plan.", "links": [{"label": "Meeting note", "url": "https://example.invalid/notes/2026-12-01"}]}
```

### Dashboard

`/api/data.json` returns the stored `origin` unchanged. The task list shows a
verified origin as the source name, linked to `url` (opened in a new tab) when
one is set. A task without a verified origin, including an older task with only
record links and a meeting-note task without an action-level reference (with or
without the note ID), shows "Add source" ("Zdroj k doplnění" in Czech). It opens
the task detail at its source section (`#record-origin`), where the available
context, the thread, the note ID and its link, supporting links and handled
repeats stay visible until a verified source is attached through MCP. The dashboard itself never writes an origin.

### Look up a request

`match_request` (`supervisor:read`, read-only) is the step before creating a
task from a scanned email, Slack message or meeting note. Its strict input is
`type`, `account`, and `item`, `thread` or both, with optional `action`
(requires `item`). Missing both `item` and `thread` returns `invalid_arguments`.
It compares the request with the origin of every open and completed task and
returns `{matches, candidates}`, each entry
`{id, name, state, rev, completed, origin}` in record ID order:

- **`matches`** (`via: "origin"` or `"repeat"`): a verified request equals a
  verified origin or one of its verified `repeats` in `type`, `account`, `item`
  and `action` (an absent action equals only an absent action). A repeat is
  compared in its own `type` and `account`, even when they differ from the
  origin's, the same way `request_already_tracked` checks it. The request is
  already handled: no new task, and the task's state is left as it is. This
  includes a reopening message recorded earlier, so a repeat scan of it after
  the task is completed again leaves the task completed. A `meeting` request
  without `action` is never a match.
- **`candidates`** suggest the same request without proving it:
  `same_item` (same item, another action), `same_thread` (the request's thread or
  item is a verified origin's thread or item) and `context_only` (an unresolved
  origin, including a note-only meeting origin, sharing the item, thread or
  meeting). They are returned for review and are never matches. A reminder of
  the same request is recorded in that task's `origin.repeats`; a genuinely new
  request in the same thread gets its own task.

A new message that explicitly reopens earlier work is not yet handled, so it is
not a match; the task it refers to typically appears among the candidates.
Confirm which task it refers to (when several candidates fit and the message
does not identify one, do not guess). Then, in one `upsert_record` with that
task's current `rev`, add the message's reference to `origin.repeats` and set the
reopened state, instead of creating a duplicate. A later scan of the same message
matches via `repeat` and changes nothing.

Origins of another `type` or `account` never match or appear as candidates.
The lookup writes nothing: no audit, store version or broadcast. Supervisor never
reads mailboxes, Slack or meeting notes and never writes to external systems;
agents supply the references.

```json
{"type": "slack", "account": "example:T0001", "item": "example:C0001/1764576000.000200", "thread": "example:C0001/1764576000.000100"}
```

```json
{"matches": [{"id": "example:task-1", "name": "Send the rollout plan", "state": "done", "rev": 3, "completed": true, "origin": {"type": "slack", "account": "example:T0001", "item": "example:C0001/1764576000.000200"}, "via": "origin"}], "candidates": []}
```

## Source registry

The store keeps one central list of the sources a check scans. A source row is
generic: a `type` (lowercase, for example `slack`, `email` or `jira`; 1–32
characters matching `[a-z][a-z0-9_-]*`) and a display `name` (1–120
characters, no control characters). Each Slack workspace, email account and
Jira instance is its own row with a server-generated UUID `id`. Rows carry no
integration-specific fields, tokens or credentials.

A source may also carry a stable `key`: the identity of the inbox in its own
system, for example a Slack team ID, a Jira site host or a mailbox address
(1–200 printable ASCII characters without spaces, compared exactly). A key is
unique per `type`; display names may repeat, so distinct sources with the same
name are separate rows. A key is never a token or secret. Sources added without
one, including every source created before keys existed, have `key: null`.
`rev` is the revision of the source's configuration (`enabled`, `hints`,
`checkIntervalMinutes`, `checkMode`, `key`): `1` for a new or migrated source,
incremented by every configuration change. Check attempts and handoffs never
change it.

A source may carry optional `hints`: plain multiline text (1–2000 characters
after trimming; line breaks and tabs allowed, other control characters
rejected) in which the operator describes where and how a check should look in
that source. Hints are stored on the source row, separate from attempt notes,
and are `null` when unset; sources created before hints existed upgrade in place
with `hints: null`. Hints are retrieval guidance only: they are never executed,
grant no permission, do not change the check cadence, never relax required
coverage and never authorize external writes. Credentials and secrets do not
belong in hints.

`list_sources` (`supervisor:read`, read-only) accepts optional
`includeDisabled` and `includeNotDue` and returns `{"sources": [...]}` ordered
by type, name and ID. The default list holds only enabled sources that are due,
so a check that reads it scans exactly those and skips disabled sources and
sources whose interval has not elapsed. Listing records nothing.
`includeNotDue` adds enabled sources that are not due yet; `includeDisabled`
adds disabled sources. Each source is:

```json
{"id":"00000000-0000-4000-8000-000000000001","type":"slack","name":"Sample workspace","key":"sample-workspace-key","rev":3,"enabled":true,"hints":"Inspect every pinned message in #project-updates and follow its thread,\nincluding replies to older roots.","createdAt":"2026-12-01T08:00:00.000Z","updatedAt":"2026-12-01T08:00:00.000Z","lastAttempt":{"at":"2026-12-01T08:20:00.000Z","result":"incomplete","reason":"rate_limit","note":"Stopped after 3 of 5 channels"},"lastCompleteSuccessAt":"2026-12-01T08:10:00.000Z","checkpoint":"1764576000.000100","checkIntervalMinutes":1440,"nextCheckAt":"2026-12-02T08:20:00.000Z","due":false,"checkMode":"direct","handoff":null}
```

### Check interval

Each source stores `checkIntervalMinutes`: `0` (every check), `60`, `180`,
`360`, `720`, `1440` (daily) or `10080` (weekly). There is no scheduler; the
existing check reads the default list on every run. A source is due when it is
enabled and either its interval is `0`, it has no attempt yet, or the full
interval has elapsed since its stored last attempt of any result
(`now >= lastAttempt.at + interval`). `nextCheckAt` is the stored last attempt
time plus the interval, or `null` when the source is due on every check or has
no attempt. A source is never selected before `nextCheckAt`. `due` is computed
at read time and is always `false`
for a disabled source. With an hourly check, a daily source is attempted once
per 24 runs and an hourly source on every run.

Sources created before intervals existed migrate to `0`, so they keep being
checked on every run until someone changes the interval. A new source stores an
explicit interval: the value chosen when it is added, otherwise `0`. Changing
the interval keeps the last attempt, so the next due time follows the new value
from that attempt.

`record_source_check` (`supervisor:write`) records one attempt of the existing
check with strict input `sourceId`, `result` (`success`, `incomplete` or
`failed`), optional `reason`, `note`, `checkpoint` and `handoffId` (see
[Webhook handoff](#webhook-handoff)). The server sets the
attempt time. Rules:

| Input | Rule |
| --- | --- |
| `result: "success"` | No `reason` or `note`. Sets `lastCompleteSuccessAt` to the attempt time; a supplied `checkpoint` (1–200 printable ASCII characters without spaces) replaces the stored one. |
| `result: "incomplete"` or `"failed"` | `reason` is required: `auth`, `permission`, `rate_limit`, `network`, `no_access`, `timeout` or `other`. `checkpoint` is rejected. `lastCompleteSuccessAt` and the checkpoint stay unchanged. |
| `note` | Optional, at most 200 characters after trimming, without control characters, `@` or `://`. Never raw logs, API error bodies, secrets, addresses or message content. |
| Disabled source | The attempt is still recorded. |
| Deleted source | `{"error":"source_deleted"}`; nothing is written and the source is not recreated. An unknown ID returns `{"error":"source_not_found"}`. |

Invalid combinations return `invalid_arguments` without mutation. The response
is `{"source": {...}, "attempt": {"at", "result", "reason", "note"}}`. The last
attempt and `lastCompleteSuccessAt` are stored on the source row, not derived
from attempt history. The store keeps the latest 15 attempts per source for the
dashboard source detail; older attempts are not shown. An attempt never changes
tasks or the source configuration (`enabled`, `updatedAt`).

### Webhook handoff

Some sources can only be read by another agent, not by the agent running the
check. Such a source has `checkMode: "handoff"` (default `"direct"`; sources
created before check modes existed migrate to `"direct"`). The check never scans
a handoff source itself. When it is due, the check calls
`start_source_handoff` (`supervisor:write`, strict input `{sourceId}`) and
delivers the returned handoff once to that agent's webhook; the agent answers
with `record_source_check` carrying the `handoffId`. Supervisor stores no
webhook address, token or credential and sends nothing itself; delivery is the
check's job.

`start_source_handoff` returns `{"created": true|false, "handoff": {"id", "startedAt", "answerBy"} | null, "source": {...}}`:

| State | Response |
| --- | --- |
| Due, no outstanding handoff | `created: true` with a new server-generated handoff ID; `answerBy` is 60 minutes after `startedAt`. Deliver it. |
| Handoff outstanding (before `answerBy`) | `created: false` with that same handoff. Send nothing again; nothing is written. |
| Not due or disabled | `created: false`, `handoff: null`; nothing is written. |
| `checkMode` is `direct` | `{"error":"handoff_not_configured"}`. |

Starting a handoff is not an attempt: it adds no history and does not change
the last attempt. While a handoff is outstanding the source is not due, so the
default `list_sources` leaves it out and no overlapping check scans it or hands
it off again. `handoff` on the source shows the outstanding handoff (otherwise
`null`). For scheduling, an outstanding handoff counts as an attempt that ends
unanswered at `answerBy` at the latest: `nextCheckAt` is `answerBy` plus the
interval (`answerBy` for interval `0`).

The answer is `record_source_check` with `handoffId` and the usual result
rules. It is recorded in the same attempt history, last attempt,
`lastCompleteSuccessAt` and checkpoint as a direct result, and closes the
handoff. An answer arriving at or after `answerBy` is rejected with `handoff_closed` and the attempt is recorded as `failed` with reason `timeout` at `answerBy`.
When the check cannot deliver the handoff, it records that failure
itself with the same `handoffId` (for example `failed` with reason `network`).
Repeated or retried deliveries carry the same `handoffId`, so each handoff
yields at most one attempt:

| Result for a handoff | Outcome |
| --- | --- |
| Open handoff | Recorded once; the handoff closes. |
| Same `result`, `reason`, `note` and `checkpoint` again | Acknowledged with the original attempt and `"duplicate": true`; no new attempt, audit, version or broadcast. |
| A different result for a closed handoff, or any result for an unanswered one | `{"error":"handoff_closed"}`; nothing is written. |
| Unknown ID, or a handoff of another source | `{"error":"handoff_not_found"}`. |
| Deleted source | `{"error":"source_deleted"}`; deleting a source drops its handoffs. |

A handoff not answered by `answerBy` is recorded as the result of that attempt
the next time the check acts on the source (there is no scheduler):
`start_source_handoff`, or a direct `record_source_check` after the mode changed
back to `direct`, first stores a `failed` attempt with reason `timeout`, note
`Handoff not answered` and time `answerBy`. Like every failed attempt it never
moves `lastCompleteSuccessAt` or the checkpoint. The same call then starts the
next handoff when the source is due again.

A direct result (without `handoffId`) for a handoff source returns
`{"error":"handoff_required"}`. A direct result for any source with an
outstanding handoff before its `answerBy` returns
`{"error":"handoff_outstanding"}`. Changing `checkMode` keeps an outstanding
handoff open; its answer is still recorded, also for a source disabled
meanwhile. Closed handoffs are kept for the latest 15 per source to recognise
repeated answers.

Every source change and attempt appends an audit row with `recordId`
`source:<id>` and tool `create_source`, `enable_source`, `disable_source`,
`update_source_hints`, `set_source_interval`, `set_source_check_mode`,
`set_source_key`, `delete_source`, `start_source_handoff`, `handoff_unanswered` or
`record_source_check`; the note holds `type:name`, the old and new interval
(`0->1440`) or check mode (`direct->handoff`), `handoff:<id>` or the result and
reason; `changedFields` includes `handoff` for attempts recorded through a
handoff. Hint text never enters the audit trail;
`changedFields` only names `hints`. Each committed change bumps the store version and broadcasts
`{type: "changed", version, ids: []}`.

### Registry maintenance through MCP

An authorized agent maintains the registry with two `supervisor:write` tools.
They run the same validation and the same store path as the dashboard settings
routes below, so a change from either surface is visible from the other at
once: in `list_sources`, in `/api/data.json` and in the Settings drawer.
Read-only credentials get `insufficient_scope` and change nothing. There is no
MCP delete; deleting stays in the dashboard.

`create_source` takes strict input `type`, `name`, `key` (required) and optional
`hints`, `checkIntervalMinutes` and `checkMode`, with the rules above. It
returns `{"created": true, "source": {...}}`. When a source with the same `type`
and `key` already exists, it returns `{"created": false, "source": {...}}` with
that source unchanged, even when the other fields differ; nothing is written,
audited or broadcast. A retried or concurrent create therefore never adds a
second row (a unique index on `type` and `key` enforces this). A deleted
source frees its key.

`update_source` takes strict input `sourceId`, `expectedRev` (the `rev` the
edit is based on) and at least one of `enabled`, `hints` (`null` clears),
`checkIntervalMinutes`, `checkMode` and `key`:

| Situation | Response |
| --- | --- |
| `expectedRev` is the stored `rev` | `{"source": {...}}` with the change applied and `rev` incremented; one audit row per changed field. Unchanged values are a no-op without a new `rev`, audit or broadcast. |
| The source changed since (`expectedRev` is stale) | `{"error":"source_conflict"}`; nothing from the call is applied, so a newer edit is never overwritten. Read the source again and redo the edit. |
| `key` on a source without one | Sets it (`set_source_key`), for example to adopt a source added in Settings. |
| `key` differs from a key already set, or another source of the type has it | `{"error":"source_key_conflict"}`; nothing is applied. |
| Unknown or deleted source | `{"error":"source_not_found"}` or `{"error":"source_deleted"}`; nothing is recreated. |

Like the dashboard, an update keeps the source's `id`, attempt history, last
attempt, `lastCompleteSuccessAt`, checkpoint, outstanding handoff and task
links. A disabled source stays out of the default `list_sources`, so the
normal check keeps skipping it. Verify every change by reading the source back
with `list_sources` (`includeDisabled` and `includeNotDue`).

### Dashboard source settings

Sources are also added, disabled, re-enabled, given a check interval and deleted in the dashboard.
In the dashboard they are managed under **Settings** in the header, which opens a
side drawer with the Sources section; the main dashboard does not list them. The check mode is set through the same routes. These authenticated JSON routes require `supervisor:write`, a JSON
`Content-Type`, and reject a cross-site `Sec-Fetch-Site` or foreign `Origin`:

| Route | Body | Success |
| --- | --- | --- |
| `POST /api/sources` | `{"type":"slack","name":"Sample workspace","checkIntervalMinutes":0,"checkMode":"direct","hints":"..."}` (`hints` optional; interval optional, default `0`; `checkMode` optional, default `direct`; `key` optional) | `201 {"created": true, "source": {...}}`; an existing `type` and `key` returns `200 {"created": false, "source": {...}}` unchanged |
| `PATCH /api/sources/{id}` | `{"enabled":false}`, `{"checkIntervalMinutes":1440}`, `{"checkMode":"handoff"}`, `{"hints":"...","expectedHints":null}`, `{"key":"..."}` or any combination, optionally with `expectedRev` | `200 {"source": {...}}`; identity, task links, history, last attempt, `lastCompleteSuccessAt` and checkpoint stay intact; a stale `expectedHints` or `expectedRev` returns `409` and applies nothing from the patch |
| `DELETE /api/sources/{id}` | `{"confirm":true}` | `200 {"deleted":true,"id":"..."}` |

A `PATCH` without `hints` keeps the stored hints; `"hints": null` clears them.
Every hints edit must send `expectedHints`, the hints it was based on (`null`
for none), or `expectedRev`. When either no longer matches the stored value the
edit is stale and returns `409 {"error":"source_conflict"}` without mutation. Toggling `enabled`
keeps the hints. A hints edit changes `updatedAt` only; it never changes
attempts, `lastCompleteSuccessAt` or the checkpoint. An unchanged value is a
no-op without a version bump.

`expectedRev` stays optional on these routes, so existing callers keep working
unchanged. The Settings drawer sends it with every enable, disable and interval
change: the `rev` of the source as it was displayed. A Settings edit that
arrives after a newer change from MCP or another tab therefore returns `409`
and applies nothing; Settings reports the conflict, shows the refreshed source
and keeps the newer value. Its hints editor sends `expectedHints` as above.

Errors are `400 invalid_arguments`, `403 insufficient_scope`, `404
source_not_found`, `409 source_conflict`, `409 source_key_conflict`, `410 source_deleted`, `405` for other
methods and `415` for a non-JSON body. Delete removes the source row and its dashboard check history.
The audit trail, existing tasks and their links remain.

`/api/data.json` lists every source, including disabled ones, in
`sourceCoverage` with the same fields as `list_sources` (including `hints`) and
its latest attempts (`attempts`, newest first, at most
15). The dashboard hides disabled sources by default and shows them on request.

### Task links

A task links to a source with `upsert_record.patch.sourceId`, a registry UUID;
`null` clears it. A new or changed link must name an existing source
(`source_not_found` or `source_deleted` otherwise); resending an unchanged link
to a deleted source is accepted. The stored `sourceId` is never rewritten.
`/api/data.json` projects `sourceLink: {id, type, name, state}` with `state`
`enabled`, `disabled` or `deleted`; a deleted source keeps its last known name.
Records without a resolvable link omit `sourceLink`.

A link is stable. Disabling a source, deleting it, or the source item
disappearing (for example a removed pin or an archived message) never rewrites,
clears or reassigns a task's `sourceId` or its `origin`; neither changes the
task's revision. Only an explicit `upsert_record` changes either field.

`list_records` lists the tasks of one source with the optional `sourceId` filter
(a registry UUID, also for a disabled or deleted source), or the tasks without a
link with `withoutSource: true`. A task has no link when its stored `sourceId`
is missing, `null` or not a string. Both filters return open and completed
tasks, compare the stored value only, combine with `prefix`, `category`,
`open`, `waitingOnYou` and `updatedSince` before `limit`, and keep ID order. Sending `sourceId` together with
`withoutSource: true` returns `invalid_arguments`.

```json
{"tool": "list_records", "arguments": {"sourceId": "00000000-0000-4000-8000-000000000001", "limit": 100}}
```

Tasks created before the registry have no `sourceId`. They load and render
unchanged without a migration, count as "without source link" and can be
linked later with `upsert_record.patch.sourceId`. Nothing links, closes or
changes a task automatically.

The dashboard source detail in Settings shows the number of linked tasks and
opens the task list filtered to that source (open and completed tasks); a
disabled source keeps its detail and every deleted source, also one that no task
links to anymore, stays listed under deleted sources with the same view and its
count (possibly zero). `/api/data.json` lists deleted sources in
`deletedSources` as `{id, type, name}` with the last known name only, and omits
the field while no source was deleted. The task list shows the
number of tasks without a source link under the current filters and filters to
them. The selected filter is kept in the `source` URL parameter: the source ID,
or `none` for tasks without a link.

### Items that disappeared

A source item that disappeared since an earlier check, for example a removed
pin or an archived message, does not complete, close or change the state of its
task. `record_source_check` never changes tasks: the check may mention the
disappearance in the result `note` at most, and any task change stays an
explicit `upsert_record`.

## Dedicated OAuth uploader

For the public-client login, local token cache, upload receipts and local-only logout,
see [OAuth uploader CLI](uploader.md). Live OAuth qualification remains pending S6;
attachments remain disabled by default.
