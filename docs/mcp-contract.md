# MCP runtime contract

Cloudflare Access owns OAuth. The Worker verifies signed RS256 Access assertions
against the configured team JWKS and exact hostname/audience map. Application
capabilities are enforced independently of JWT scope claims. Every UI/API/WS path
uses the same authentication boundary. The production entrypoint never reads test
JWKS or accepts local synthetic assertions.

The streamable HTTP endpoint is `/mcp`. Tools are `list_records`, `get_record`,
`upsert_record`, `delete_record`, `check_record`, `get_audit`, `list_task_relationships`,
`add_task_relationship`, `remove_task_relationship`, `list_supervision_items`,
`list_sources`, `record_source_check` and `find_handled_request`. Writes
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
and trimming rules (no null). Explicit categories match exactly. Fallback records
match when their folded key equals the folded filter. The optional literal ID
`prefix` and category filters are combined before applying `limit`; results remain
ordered by ID.

The dashboard tabs, counts, category tags and category filter use the group label.
Search matches that label and the raw agent metadata. Distinct category tags
accompany agent tags in rows and details.
Selection uses only the `category` URL parameter.
Reloads and live updates preserve selection while the category exists; when
it disappears, selection resets to All.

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

## Source registry

The store keeps one central list of the sources a check scans. A source row is
generic: a `type` (lowercase, for example `slack`, `email` or `jira`; 1–32
characters matching `[a-z][a-z0-9_-]*`) and a display `name` (1–120
characters, no control characters). Each Slack workspace, email account and
Jira instance is its own row with a server-generated UUID `id`. Rows carry no
integration-specific fields, tokens or credentials.

`list_sources` (`supervisor:read`, read-only) accepts optional
`includeDisabled` and returns `{"sources": [...]}` ordered by type, name and
ID. Without `includeDisabled` it lists enabled sources only, so a check that
reads the default list skips disabled sources. Each source is:

```json
{"id":"00000000-0000-4000-8000-000000000001","type":"slack","name":"Sample workspace","enabled":true,"createdAt":"2026-12-01T08:00:00.000Z","updatedAt":"2026-12-01T08:00:00.000Z","lastAttempt":{"at":"2026-12-01T08:20:00.000Z","result":"incomplete","reason":"rate_limit","note":"Stopped after 3 of 5 channels"},"lastCompleteSuccessAt":"2026-12-01T08:10:00.000Z","checkpoint":"1764576000.000100"}
```

`record_source_check` (`supervisor:write`) records one attempt of the existing
check with strict input `sourceId`, `result` (`success`, `incomplete` or
`failed`), optional `reason`, `note` and `checkpoint`. The server sets the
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

Every source change and attempt appends an audit row with `recordId`
`source:<id>` and tool `create_source`, `enable_source`, `disable_source`,
`delete_source` or `record_source_check`; the note holds `type:name` or the
result and reason. Each committed change bumps the store version and broadcasts
`{type: "changed", version, ids: []}`.

### Dashboard source settings

Sources are added, disabled, re-enabled and deleted in the dashboard, not
through MCP. These authenticated JSON routes require `supervisor:write`, a JSON
`Content-Type`, and reject a cross-site `Sec-Fetch-Site` or foreign `Origin`:

| Route | Body | Success |
| --- | --- | --- |
| `POST /api/sources` | `{"type":"slack","name":"Sample workspace"}` | `201 {"source": {...}}` |
| `PATCH /api/sources/{id}` | `{"enabled":false}` | `200 {"source": {...}}`; history, `lastCompleteSuccessAt` and checkpoint stay intact |
| `DELETE /api/sources/{id}` | `{"confirm":true}` | `200 {"deleted":true,"id":"..."}` |

Errors are `400 invalid_arguments`, `403 insufficient_scope`, `404
source_not_found`, `410 source_deleted`, `405` for other methods and `415` for a
non-JSON body. Delete removes the source row and its dashboard check history.
The audit trail, existing tasks and their links remain.

`/api/data.json` lists every source, including disabled ones, in
`sourceCoverage` with its latest attempts (`attempts`, newest first, at most
15). The dashboard hides disabled sources by default and shows them on request.

### Task links

A task links to a source with `upsert_record.patch.sourceId`, a registry UUID;
`null` clears it. A new or changed link must name an existing source
(`source_not_found` or `source_deleted` otherwise); resending an unchanged link
to a deleted source is accepted. The stored `sourceId` is never rewritten.
`/api/data.json` projects `sourceLink: {id, type, name, state}` with `state`
`enabled`, `disabled` or `deleted`; a deleted source keeps its last known name.
Records without a resolvable link omit `sourceLink`.

## Task origins and handled requests

A task's origin is the request that created it. Agents supply references
through MCP; Supervisor never reads mailboxes, Slack or meeting notes and never
writes to external systems. Both fields below are ordinary task fields written
with `upsert_record`, so they are revision-checked, shallow-merged and audited
(`data.origin`, `data.handledRequests`) like every other field; `null` clears
either one. They are validated by the store; the advertised `upsert_record`
schema is unchanged. Invalid values return `invalid_arguments` without
mutation. Existing records without these fields need no migration.

`patch.origin` is one strict object:

| Field | Rule |
| --- | --- |
| `type` | Required source type, as in the registry (`slack`, `email`, `jira`, ...). `meeting` marks meeting notes. |
| `name` | Required display name of the source, 1–120 characters, no control characters. |
| `account` | Workspace or account that scopes every ID. Required with `item`. |
| `item` | Verified ID of the exact item (message, email or meeting note) within `account`. |
| `action` | The specific action when several come from one thread or meeting note. Requires `item`. |
| `thread` | Thread or meeting ID shared by several requests. |
| `url` | Direct HTTPS link to the exact item, without credentials. Requires `item`. |
| `context` | Available context, up to 2000 characters, shown in the task detail. |
| `links` | Up to 20 supporting `{label, url}` HTTPS links, for example the whole meeting note. |

IDs (`account`, `item`, `action`, `thread`) are 1–500 printable ASCII
characters without spaces. An origin is **verified** when it has `account` and
`item`, and for `type: "meeting"` also `action`. Anything less, or no origin,
is unresolved: the dashboard shows “Add source” (CS “Zdroj k doplnění”) in the
task list, which opens the task's source section with the available context and
links. `/api/data.json` projects a valid origin as `origin` with an added
`status` of `verified` or `unresolved`, and valid handled references as
`handledRequests`; both are omitted when absent or malformed.

```json
{"tool":"upsert_record","arguments":{"id":"sample:reply","expectedRev":0,"patch":{"name":"Send the summary","state":"running","origin":{"type":"slack","name":"Sample workspace","account":"example:workspace","item":"example:message-1","thread":"example:thread-1","url":"https://chat.example.invalid/archives/example/p1"}}}}
```

`patch.handledRequests` lists up to 100 further verified references handled by
the task, for example a reminder or an explicit reopening in the same thread:
strict `{type, account, item, action?, thread?}` objects; a `meeting` reference
requires `action`. The verified origin counts as a handled request too.

A verified reference belongs to one task. A write that adds a reference already
held by another task, open or completed, returns `request_already_handled`
without mutation. References the task already held are not rechecked.

`find_handled_request` (`supervisor:read`, read-only) is the lookup before
creating a task from a scanned request. Strict input: `type`, `account`, and
`item` and/or `thread`, with optional `action` (requires `item`). It searches
open and completed tasks and returns, ordered by task ID with at most 50 each:

```json
{"matches":[{"id":"sample:reply","rev":3,"name":"Send the summary","state":"done","completed":true,"via":"origin"}],"candidates":[{"id":"sample:other","rev":1,"name":"Review the draft","state":"running","completed":false,"reason":"same_thread"}]}
```

| Result | Meaning |
| --- | --- |
| `matches` | The same `type`, `account`, `item` and `action` (both absent, or equal) on a verified origin (`via: "origin"`) or in `handledRequests` (`via: "handledRequests"`). A meeting query without `action` never matches. |
| `candidates` | Context only, for review: the same `item` with a different or missing action (`same_item`), or the same `thread` (`same_thread`), including unresolved origins. Never treat a candidate as a match. |

A match on a completed task means the request was already handled; a repeat
scan or reminder keeps it closed. A genuinely new request in the same thread
gets its own task with its own reference. An explicit request to reopen the
original work reopens the matched task (`upsert_record` with its current
revision) and records the reopening message in `handledRequests`.

## Dedicated OAuth uploader

For the public-client login, local token cache, upload receipts and local-only logout,
see [OAuth uploader CLI](uploader.md). Live OAuth qualification remains pending S6;
attachments remain disabled by default.
