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
