# MCP runtime contract

Cloudflare Access owns OAuth. The Worker verifies signed RS256 Access assertions
against the configured team JWKS and exact hostname/audience map. Application
capabilities are enforced independently of JWT scope claims. Every UI/API/WS path
uses the same authentication boundary. The production entrypoint never reads test
JWKS or accepts local synthetic assertions.

The streamable HTTP endpoint is `/mcp`. Tools are `list_records`, `get_record`,
`upsert_record`, `check_record` and `get_audit`. There is no delete tool. Writes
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
otherwise the existing `agent || project` display group, otherwise `null`.
This fallback runs only on reads: no migration, backfill or record rewrite occurs.
`get_record` and `list_records` return stored data unchanged, including missing
or null category values; neither injects a derived category into `data`.

`list_records` accepts an optional `category` string with the same validation
and trimming rules (no null). It matches `effectiveCategory` exactly, including
legacy fallback groups. The optional literal ID `prefix` and category filters
are combined before applying `limit`; results remain ordered by ID.

The dashboard filters and searches by effective category while keeping agent
metadata. Distinct category tags accompany agent tags in rows and details.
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
