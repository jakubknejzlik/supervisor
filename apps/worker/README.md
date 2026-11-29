# Worker workspace

The Worker authenticates Access JWTs, serves UI assets, handles MCP tool calls and
forwards authenticated WebSocket upgrades to one SQLite Durable Object. Root
commands build assets before tests and typechecking. The deployment entrypoint is
`src/worker.ts`; `test/entry.ts` injects local JWT verification only for tests/dev.

The runtime starts empty. Neutral samples require explicit local `--sample`.
Host audiences and human capability allowlists are required configuration;
see [setup](../../docs/setup.md) and [the MCP contract](../../docs/mcp-contract.md).

## Attachment lifecycle authority (issue #31, slice 2)

Attachments are disabled by default. The existing
`SupervisorStore` singleton applies the `attachments-v1` SQL migration in one
synchronous transaction, adding `files`, `task_files`, `file_operations`,
`pending_uploads` and `schema_migrations`. Existing record and relationship
storage is preserved. No attachment projection is introduced in record JSON.

Internal, metadata-only RPC methods:

- `reserveUpload(args, identity, lease?)` commits an actor issuer/subject scoped
  operation and reservation before PUT. Canonical argument equality preserves the
  original operation/file ID, object key and generation; conflicting reuse returns
  `idempotency_conflict`. An active lease replays as `reserved/in_progress` only
  with the current `{fence}` as the optional third argument. A second caller
  without that fence gets `lease_held` with `retryAfter` in milliseconds and no
  usable reservation. The first lease lasts five minutes.
  Once the lease expires within the fixed 24-hour grace, the same actor/key and
  fingerprint atomically take over: `reserved/takeover`, fence + 1, a renewed lease
  capped at grace expiry, and `verifyExistingObject:true`. Operation/file IDs,
  created time, grace expiry and cleanup deadline remain unchanged. The caller
  must verify size/checksum and reuse a matching object, PUT to that same key if
  absent, or request fenced generation replacement on proven mismatch. `replay:true` never permits competing PUTs.
  Grace expiry returns `reservation_expired` and leaves inventory for the alarm.
- `publishUpload({reservation, verified}, identity)` commits metadata/link/receipt
  atomically, or returns a typed rejection. `lease_expired` is transient and
  `fenced` rejects a stale holder, even after the newer holder committed; neither
  mutates the operation or prevents a later valid takeover/commit. Only terminal
  validation failures of the current unexpired fence mark the operation and
  pending row rejected. Only trusted Worker validation may supply verification;
  no bytes enter this API. Committed receipt replay remains valid after subsequent
  unlink or deletion claim, without restoring links (the current fence must match).
  Pre-commit SQL/programming exceptions in reserve/publish return `internal_error`
  after transaction rollback. They are not reported as maybe-committed `unknown`.
  Lost responses and transport failures still require authoritative reconciliation.
- `statusByObjectKey({objectKey, operationId, generation}, identity)` checks SQL
  operation, generation and actor ownership, returning current file/link state
  and the original receipt. `absent` is an authoritative negative lookup;
  `unknown` is never evidence authorizing immediate content deletion. Writers
  can reconcile their operation without read capability.
- `linkFile({fileId, taskIds, idempotencyKey}, identity)` atomically adds missing
  associations and cancels an unclaimed tombstone. `unlinkFile({fileId, taskId,
  idempotencyKey}, identity)` removes one association, starting 30-day retention
  only on the last unlink. Both store original idempotent receipts.
- `attachmentAlarmStep()` resolves stale current-generation published inventory
  and claims eligible unlinked generations in a synchronous transaction, up to
  100 claims per step. It performs no R2 I/O and remains an internal diagnostic
  barrier. Within-grace and uncertain reservations are retained.
- `alarm()` runs that claim step and the bounded R2 deletion/re-sweep executor
  when attachments are enabled. Claims, retries and tombstones survive restart.
  Details and late-write boundaries appear below.

Publication/link/unlink never modify any record row. Publication bumps the store
version once and writes one attachment audit entry. Link/unlink write one audit
entry for each task whose association actually changes and bump the store version
exactly once if any task changes. Each audit uses that task's unchanged revision
and a note containing only operation/file ID. No-ops, replays and alarms add no
audit/version. First-time no-ops still commit idempotent receipts.
Notification failures after commit cannot change a successful receipt into a
rejection. Every reserve/publish rejection carries `objectDisposition`:
`retain` for ownership/transient errors, grace expiry, already-rejected requests,
unknown and internal errors; `delete_reserved` only when that transaction has
terminally rejected the exact operation/key/generation at its current fence.
That result echoes `objectKey`, `generation` and `fence`. Slice 3 may delete only
on `delete_reserved` with matching objectKey/generation; every other outcome or
unknown retains object and pending inventory. Slice 4 deletes only generations
claimed `deleting` by the DO, never because a request was rejected. In particular,
grace-expired keys belong exclusively to alarm cleanup.

The real-DO Miniflare tests cover section 8's SQL portions of A (pre-PUT durable
inventory/restart), B (original receipt and single commit/replay), (b) (confirmed
fenced rejection and rollback), and (c)/(d) (grace, shared links, retention,
uncertainty and serialized link/claim barriers). They also exercise every new-table
insert path, reserve/publish SQL rollback, active-lease ownership, controlled-clock
takeover/restart/concurrency with fixed grace, and stale-fence cleanup safety before
and after commit. Slice 3 adds local content-transfer evidence below; slice 4
adds deletion retries, late-write reconciliation and alarm recovery.

## Local attachment transfer (issue #31, slice 3)

The Worker accepts optional `ATTACHMENTS: R2Bucket` and
`ATTACHMENTS_ENABLED: "true"` bindings. Any other flag value (including absence)
leaves the existing tools and routes unchanged. The Miniflare runtime supplies a
private local `ATTACHMENTS` bucket; enable with the explicit extra binding in
`test/runtime.mjs`, or use `bun run dev --attachments` for local development.
There are no infrastructure, deployed bucket, Access application or stage changes.
A hostname must have both MCP and dashboard audiences configured, with no overlap;
attachments fail closed on split-host or overlapping configurations. Existing
ordinary routes keep their current authentication behavior.

`upload_file` exposes content transfer. Its strict input schema extends the
metadata-only reservation schema with `dataBase64`; output has a structured receipt
and the same JSON in text content. The Worker checks write capability, canonical
base64, declared/decoded size (1 B–2 MiB), SHA-256 and metadata before reserving.
Unknown properties, URL inputs, unsafe names, noncanonical encoding and empty
content return typed `invalid_arguments`; size/hash mismatches return
`content_mismatch`. Authorized single uploads over 2 MiB return HTTP 413 before
tool dispatch. Other validation errors are HTTP 200 tool errors. An upload in a
batch returns `upload_batch_unsupported`, including malformed/oversized upload
arguments; ordinary entries, IDs, notifications and SDK batch assembly are
preserved. No decoded bytes or base64 enter a DO call, SQLite, snapshots or audit.

The already-reviewed parse-once path is unchanged: SDK **1.32.2**, eligible only
for POST, Accept containing both `application/json` and `text/event-stream`, and
SDK `isJsonContentType(Content-Type)`. It reuses SDK `readRequestBody` with its
existing 4,194,304-byte default, successful `JSON.parse` once and the same
`parsedBody`. Other methods/headers, failed reads and failed parses go to the SDK
with the original unread request body. There is no new global cap, Content-Length
gate, streaming classifier or envelope rewrite. Verified against local installed
SDK sources `server/webStandardStreamableHttp.js`, `server/requestBody.js` and
`shared/mediaType.js`; the eleven existing transport/cap tests remain unchanged.
The upload dispatch guard uses the transport's public `onmessage`/`send`
callbacks after SDK envelope validation so authorization, batch and typed upload
validation errors precede SDK per-tool argument validation. Slice 3b also checks
link/list scopes and strict arguments at this dispatch boundary to return typed
errors; other messages are forwarded to the SDK callback unchanged.

Transfer order is committed reservation -> checksum PUT -> fenced publish.
R2 PUT uses `sha256` and `onlyIf: { etagDoesNotMatch: '*' }`; an existing object
cannot be overwritten, even by a late old holder. An expired-lease takeover HEADs
the original reserved key. Matching size and stored SHA-256 reuse it without PUT;
absence permits a conditional PUT to the same key. A conditional PUT that loses
the race also verifies the winner by HEAD. A mismatching winner in that request
returns retryable `upload_pending`, retaining the object without publishing or
deleting. On the next expired-lease takeover, a HEAD proving mismatched size,
SHA-256 or missing checksum triggers generation replacement in the same request.
The fenced DO transaction claims g1 and redirects the reservation to a fresh
`files/v1/{fileId}/{generation+1}` key. Operation/file IDs and fixed grace stay
unchanged; the fence and generation advance. Conditional PUT, winner verification
and publication then use g2. No old object is deleted by the replacement request;
the alarm executor owns g1 cleanup. Matching HEAD and committed receipt replay
continue to reuse their original authority without another PUT.

Committed publish returns the original receipt. A missing/unknown publish answer
is reconciled only by actor/operation/generation-bound `statusByObjectKey`:
committed returns the original receipt, while unlinked/absent/unknown retains
content and inventory and returns `upload_pending`. Lease ownership grants no
cleanup authority. Only a typed `delete_reserved` result matching object key,
generation **and fence** permits immediate deletion. A failed deletion retains
the rejected row for the future executor. Retrying a committed operation never
PUTs, deletes, relinks or adds audit/version changes. PUT uncertainty is separate:
retain its durable reservation and retry the same idempotency key after lease
expiry (`lease_held.retryAfter` is milliseconds).

`GET /api/tasks/:taskId/files/:fileId/download` independently requires dashboard
Access admission, read capability, a current task link and a ready committed file.
It streams the R2 body, verifies stored size/SHA-256 metadata, and fails safely
when content is missing or inconsistent. Responses always use
`application/octet-stream`, attachment disposition with encoded filename,
`nosniff`, private/no-store caching, no-referrer, restrictive sandbox CSP and
`X-Content-SHA256` matching upload verification. No active content is served inline.
A write-only caller can upload/replay without a readback; it cannot download.

`attachment-transfer.test.mjs` runs the real Worker `/mcp` with synthetic signed
Access assertions, real DO SQLite and real private R2. A separate test-only entry
wraps actual calls with deterministic pre/post PUT and publish faults and overrides
the DO clock; no sleeps, outbound provider requests or production fault bindings.
Tests cover exact size boundaries, canonical encoding, batches, authorization,
disabled/split-host fail-closed behavior, byte/hash downloads, both lost-answer
paths, absent/mismatching takeover objects, conditional-write races, confirmed
rejection/failed delete, unresolved reconciliation, single audit/version and
metadata-only RPC. Existing lifecycle/record/transport tests remain in the gates.

### Public attachment links (slice 3b)

All four attachment tools are registered only when the existing flag and audience
checks above pass. Disabled tools are unknown tools, and the ordinary tool list,
schemas and routes remain unchanged. Successful link/list results include text
containing JSON and identical `structuredContent`; tool errors contain text JSON
`{error}` with `isError:true` (HTTP 200).

Strict input schemas reject unknown properties. File IDs and idempotency keys
must be UUIDs. Task IDs are existing record IDs, strings of 1–200 characters.

| Tool | Input | Result | Capability |
| --- | --- | --- | --- |
| `attach_file` | `{fileId, taskIds, idempotencyKey}`; 1–100 distinct task IDs | `{file, taskIds, version}`; all current links, sorted by task ID | `supervisor:write` |
| `unlink_file` | `{fileId, taskId, idempotencyKey}` | `{fileId, taskId, removed, version}` | `supervisor:write` |
| `list_task_files` | `{taskId, limit?, cursor?}`; integer limit 1–100, default 100; nonempty opaque cursor up to 512 characters | `{files, nextCursor, version}` | `supervisor:read` |

Identity admission is the same synthetic-testable Access authentication path as
`upload_file`; store methods also validate issuer/subject and capability.
Attach/unlink reuse the existing DO link authority and perform no R2 reads,
writes or deletion. Attach adds missing associations atomically after checking
all tasks. An unclaimed `tombstoned` file can be attached: the transaction restores
`ready` and cancels retention. `deleting` and `deleted` files return `file_deleting`.
Unlink removes only the specified association. `removed:false` means that link
was already absent. The last unlink atomically marks the file `tombstoned` with
30-day retention, leaving the R2 object present. Downloads immediately require a
remaining link through the requested task; another task's valid link still works.

Each attach/unlink operation writes one audit entry per changed task and bumps
the store version exactly once if any task changes. No-op associations write no
audit and leave the version unchanged, while still committing a receipt. Receipts
are scoped to actor issuer/subject, operation and idempotency key. The same key and canonical
arguments return the original outcome even after later unlink/tombstone changes,
without further mutation or audit. Attach treats task IDs as a sorted set for
fingerprinting. Conflicting reuse returns `idempotency_conflict` with no mutation.

List returns only ready, currently linked files with committed upload authority,
in stable ascending file-ID order. A page and its version are read atomically;
`nextCursor:null` means no further files. Cursors use a persisted DO-local HMAC
key and bind their position to the task. Tampering or using a cursor for another
task returns `invalid_arguments`. Pagination reads current links at each request;
it does not freeze a snapshot across concurrent mutations.

Errors: all three tools can return `invalid_arguments`, `insufficient_scope` and
`record_not_found`; attach/unlink also return `file_not_found`, `file_deleting`
and `idempotency_conflict`. Validation, authorization and rejected mutations
leave links, records, version and audit unchanged.

`attachment-links.test.mjs` exercises the public real Worker `/mcp` with synthetic
Access assertions, real DO SQLite/R2 and an injected clock, without sleeps or
provider requests. It covers the exact ordinary tools list when disabled, strict
schemas, scope checks, per-changed-task audits, one version bump per change operation,
no-op receipts without audit/version changes, replay/conflict, no R2 transfer on
link changes, per-link download revocation, tombstone retention/relink, deletion
claims, stable pagination and cursor tampering.

### Durable deletion and generation replacement (slice 4)

```mermaid
stateDiagram-v2
    ready --> tombstoned: last unlink / 30-day retention
    tombstoned --> ready: attach before claim
    tombstoned --> deleting: retention due, no links / T1
    deleting --> deleted: R2 delete succeeds / T2
    deleting --> deleting: crash or I/O failure / retry
```

Expired/rejected unpublished reservations follow the same deleting/deleted path.
The additive GC migration preserves existing reservations, records, receipts and
immutable key constraints while allowing a terminal pending `deleted` state.
The reserved operation generation can advance by exactly one only when its old
generation has a durable claimed tombstone. Committed operations remain immutable.
A tombstone also retains the retired generation's `deleting`/`deleted` state after
its active reservation has been redirected, so g1 finalization never depends on g2.

The exact crash protocol is:

1. **T1**, one `transactionSync`: mark the exact key/generation `deleting` and
   insert `object_tombstones` with `status=claimed`, `claimed_at=now`,
   `deleted_at=NULL`, `next_sweep_at=now`. No R2 call runs in this transaction.
2. Delete that key through the existing R2 binding, outside all SQL transactions.
3. **T2**, one `transactionSync` after successful delete: re-read the exact
   claimed tombstone and any remaining generation-specific state row. If still
   claimed/deleting, atomically set the tombstone to `swept`/`deleted`, record
   `deleted_at` and `last_swept_at`, schedule the initial one-minute re-sweep,
   and mark any matching file/reservation `deleted`. An already finalized claim
   does nothing. A superseded g1 claim finalizes independently of redirected g2.

Crashes before I/O, failed/timed-out deletes and crashes between I/O and T2 retain
claimed/deleting evidence. A new runtime reissues the idempotent delete and T2.
No GC transition changes task audit, store version or WebSocket notifications.
Attach/publish cannot revive claimed keys; per-link downloads return 404.
The exact current ready or restorable tombstoned generation protects content from
stale pending/claim inventory. A linked g2 does not protect superseded g1.

Each alarm handles at most 100 work items (claimed keys or tombstone re-sweeps),
and each claim step is bounded to 100 claims. A claimed key needs one R2 DELETE;
a re-sweep needs one HEAD and, if present, one DELETE. Thus each run makes at
most 100 × 2 = 200 R2 calls. Swept tombstones remain scheduled:
HEAD checks for a recreated object, deletes it if present, increments
`resurrections` and returns to the one-minute interval. Absent reads increase
the interval exponentially to a 24-hour cap. Neither absent reads nor their
count close a tombstone. Failed steps retain inventory and retry after one minute.

Request-side reserve/publish/link/unlink scheduling takes the minimum of the
existing alarm and the computed deadline, including tombstone re-sweeps. Overdue
work targets now; unrelated mutations never postpone it or delete an alarm.
Startup migration/backfill also arms the earliest deadline before serving even
a read-only request. Only `alarm()` consumes due work and sets a later deadline.
It persists a fallback before running, catches thrown/unknown steps and durably schedules its own next
attempt in `finally`, without rethrowing. On success it re-reads all work without
yielding before the alarm update, preserves earlier concurrent future deadlines,
and deletes the fallback only when no work remains. Every tombstone, including
a swept tombstone, remains work at its `next_sweep_at`. This does not depend on
Cloudflare's finite automatic alarm retries: the [alarm API](https://developers.cloudflare.com/durable-objects/api/base/#alarm)
documents at-least-once delivery with up to six automatic retries.

**Late-write boundary, verified against the documentation on 2026-11-29:**
there is no safe tombstone expiry. A 404 proves absence at the instant of the read;
it does not terminate an earlier in-flight PUT. R2 states: “Reads are never stale,
but they do not wait for or cancel earlier writes.” See
[Negative reads and in-flight writes](https://developers.cloudflare.com/r2/reference/consistency/#negative-reads-and-in-flight-writes).
[Conditional writes](https://developers.cloudflare.com/r2/reference/consistency/#conditional-writes)
evaluates `If-None-Match: *` at commit, so a later PUT may succeed after an
intervening delete. A DO lease cannot cancel that PUT. Workers documents:
“There is no hard limit on duration for HTTP-triggered Workers.”
[Duration](https://developers.cloudflare.com/workers/platform/limits/#duration)
is separate from CPU time, which excludes network waits. Therefore tombstones
are retained indefinitely and always outrank an object at their key; no expiry
code or empty-HEAD threshold exists. This entails ongoing bounded metadata reads,
SQLite inventory growth and deletes for resurrections through the existing bucket;
no new provider, infrastructure or permissions are introduced.

`attachment-gc.test.mjs` uses the real authenticated Worker, DO SQLite and R2,
an injected clock and test-only I/O barriers. It covers retention/link races,
all three crash windows with new runtime instances, failed and timed-out deletes,
repeated thrown/unknown steps, late conditional writes after one/two absent reads,
generation replacement and independent g1 finalization after redirect (including
a crash after delete), g2 download/SHA preservation, stale linked inventory,
alarm starvation and >100-item batches. It uses no real sleeps or provider calls.

### Deferred

- Dashboard attachment projection, listing/preview UI and safe rendering: slice 5.
- Own OAuth CLI/registration/token lifecycle: slice 1.
- Live Cloudflare qualification, including real R2 late-write behavior and EML/image
  rendering: slice 6. Local success does not enable production attachments.
- Tombstone expiry: not planned; the late-write boundary above prevents it.

### Dashboard attachment previews (opt in)

`ATTACHMENTS_ENABLED` remains off by default. With disjoint dashboard/MCP
Access audiences and the bucket binding, the current dashboard lazily lists
attachments and offers verified PNG/JPEG/WebP or inert email text. Other content
remains a download. No file bytes or MIME metadata enter the dashboard snapshot;
only authoritative attachment counts are projected after record data. Count
patches are rejected in the store without changing existing MCP tool schemas.
The HTML document CSP is enabled only with this feature. All installations serve
one current client implementation; there is no frozen compatibility client.

Email dependencies are pinned exactly: **postal-mime 4.2.1 (MIT)** and
**htmlparser2 12.0.0 (MIT)**, with their transitive licenses retained by their
packages. The pinned postal-mime source documents limits in
`node_modules/postal-mime/src/types.ts:148` (depth), `:154` (aggregate headers),
`:160` (parts), and `:165` (embedded messages). Their enforcement is in
`src/mime-node.ts:107` (part count), `:123` (depth), and `:750` (header budget).
These are package-relative paths under `apps/worker/node_modules`.

Before ANY postal-mime call, a raw byte scan rejects inputs over 2 MiB, multipart
depth over 8 (root depth 0), over 64 parts including the root, over 200 physical
header lines per part, a header line over 16 KiB, or aggregate headers over 64 KiB.
Malformed/ambiguous MIME fails closed. Postal-mime receives only bounded headers,
with its own depth/part/header options also enabled. Embedded message attachments
are opaque; their content is never parsed. Transfer decoding runs in 1 KiB chunks;
text accumulation stops at 256 KiB UTF-8. HTML is tokenized incrementally by
htmlparser2, dropping head/script/style/template and all attributes. Every returned
field is a plain string or scalar; email content is never rendered as HTML.
Parser failures return `422 preview_failed`; unsupported images return
`415 preview_unsupported`. The UI retains the ordinary download link.

`test/s4-baseline.json` is test-only status/header/tools-list evidence captured
from the exact S4 commit by `node scripts/capture-s4-baseline.mjs`. It contains no
compiled assets and is never imported into runtime code. Regeneration needs that
commit available locally; normal tests consume only the JSON snapshot.

Browser tests run with both feature settings. The unchanged full suite runs in
Chromium desktop/mobile; WebKit mobile runs the unchanged live specs plus the
new attachment scenarios. `SUPERVISOR_TEST_ATTACHMENTS=true`
selects the CSP observer wrapper around unchanged existing specs; the test-only
runtime/identity fixtures then use separate dashboard/MCP audiences. Production
code never reads this test variable. Tests include real server-initiated reconnect,
empty-id and over-100-id resyncs, paging and both task-lifetime/list-generation races.
Screenshots remain local Playwright artifacts. Optional external synthetic QA runs
with `node scripts/preview-qa.mjs /absolute/read-only/input-directory`, using real
MCP uploads into local Miniflare and exact byte/SHA download checks.

The browser runner adapts the pinned Playwright WebKit screenshot helper's
`body {}` invalidation rule to toggling the existing external stylesheet and restores the installed tool
in `finally`. This avoids the tool itself attempting an inline stylesheet under
CSP. Application headers are untouched, `bypassCSP` is never used, and every
`securitypolicyviolation` event still fails the observing tests.
