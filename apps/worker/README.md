# Worker workspace

The Worker authenticates Access JWTs, serves UI assets, handles MCP tool calls and
forwards authenticated WebSocket upgrades to one SQLite Durable Object. Root
commands build assets before tests and typechecking. The deployment entrypoint is
`src/worker.ts`; `test/entry.ts` injects local JWT verification only for tests/dev.

The runtime starts empty. Neutral samples require explicit local `--sample`.
Host audiences and human capability allowlists are required configuration;
see [setup](../../docs/setup.md) and [the MCP contract](../../docs/mcp-contract.md).

## Attachment lifecycle authority (issue #31, slice 2)

Attachments remain unreachable through HTTP and MCP. The existing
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
  object key, generation, created time, grace expiry and cleanup deadline remain
  unchanged. The caller must verify size/checksum and reuse an existing object,
  or PUT to that same key if absent. `replay:true` never permits competing PUTs.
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
- `alarm()` invokes `attachmentAlarmStep()`, which resolves stale published
  reservations and claims eligible unlinked generations as `deleting` in bounded
  batches. It never claims within-grace or uncertain reservations. Uncertainty
  reschedules after a fixed one-minute backoff. Deleting generations are terminal
  for this slice and never drive scheduling. The step reports claim/write counts
  and the scheduled `nextAlarmAt` for internal diagnostics.

Publication/link/unlink never modify any record row. A changed transaction bumps
only the store version once, with one attachment audit entry per changed task
link, using its unchanged revision and a note containing only operation/file ID.
Replays and no-op links/unlinks add no audit/version; alarms add neither.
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
and after commit. They do not prove content survival or real downloads. Slice 3 must integrate MCP/R2 validation, PUT and
three-outcome reconciliation, lost-response injection and authenticated
HTTP download/hash assertions, plus the section-4 transport regressions. Slice 4
must implement actual deletion, retry/late-write reconciliation, failed-delete
and crash recovery, and the integrated section-8 content invariants. No R2
binding, executor, routes or tools are added here. Generation replacement is not
implemented in slice 2: slice 3 decides replacement when verification proves the
old key unusable, and slice 4 collects the abandoned old key after its fixed grace.
The current reservation replay/takeover is therefore not complete recovery.
Listing, dashboard/preview safety, OAuth/live limits, deployment and coherent
restore remain later gates.
