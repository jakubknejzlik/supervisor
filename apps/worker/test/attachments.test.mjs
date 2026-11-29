import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { fixture, issuer, actor } from './fixture.mjs';
import { runtime } from './runtime.mjs';

const GRACE = 24 * 60 * 60 * 1000, RETENTION = 30 * GRACE, LEASE = 5 * 60 * 1000;
const identity = { issuer, sub: 'test-subject', email: actor, clientId: null, capabilities: ['supervisor:write', 'supervisor:read'] };
let keys, mf, stub, sql;
const storage = instance => instance.unsafeGetDurableObjectStorage('', 'SupervisorStore', { name: 'supervisor-store-v1' });
async function store(instance) {
  const ns = await instance.getDurableObjectNamespace('STORE');
  return ns.get(ns.idFromName('supervisor-store-v1'));
}
beforeAll(async () => { keys = await fixture(); });
beforeEach(async () => { mf = await runtime(keys.jwks); stub = await store(mf); await stub.dashboard(); sql = await storage(mf); });
afterEach(async () => { await mf?.dispose(); });
const rows = (table, where = '') => sql.exec(`SELECT * FROM ${table} ${where}`);
const version = async () => (await rows('store_state'))[0].version;
const audits = () => sql.exec(`SELECT * FROM audit WHERE changedFields='["attachments"]' ORDER BY seq`);
const call = async (tool, args, target = stub) => JSON.parse(await target.call(tool, args, identity));
const task = async (id, target = stub) => call('upsert_record', { id, expectedRev: 0, patch: { name: 'Synthetic task', preserved: true } }, target);
const args = (taskId, extra = {}) => ({ taskId, name: 'sample.txt', size: 7, contentType: 'text/plain', sha256: 'a'.repeat(64), idempotencyKey: randomUUID(), ...extra });
const proof = reservation => ({ reservation, verified: { size: 7, sha256: 'a'.repeat(64), contentType: 'text/plain', classification: 'download' } });
const reserve = async (taskId, extra) => { const input = args(taskId, extra); const result = await stub.reserveUpload(input, identity); expect(result.outcome).toBe('reserved'); return { input, reservation: result.reservation }; };
const publish = reservation => stub.publishUpload(proof(reservation), identity);
const link = (fileId, taskIds, idempotencyKey = randomUUID()) => stub.linkFile({ fileId, taskIds, idempotencyKey }, identity);
const unlink = (fileId, taskId, idempotencyKey = randomUUID()) => stub.unlinkFile({ fileId, taskId, idempotencyKey }, identity);
const status = r => stub.statusByObjectKey({ objectKey: r.objectKey, operationId: r.operationId, generation: r.generation }, identity);
async function expiredPending(r) {
  // Deterministic barrier: backdate the fixed reservation clock, never sleep or
  // run a second implementation of the state machine. Restore its SQL fence.
  const triggers = await sql.exec("SELECT name,sql FROM sqlite_master WHERE name IN ('pending_immutable_generation','pending_lease_takeover')");
  for (const trigger of triggers) await sql.exec(`DROP TRIGGER ${trigger.name}`);
  try { await sql.exec('UPDATE pending_uploads SET created_at=?,lease_expires_at=?,expires_at=?,next_due_at=? WHERE operation_id=?', Date.now() - 2 * GRACE, Date.now() - GRACE - 1, Date.now() - GRACE, Date.now() - GRACE, r.operationId); }
  finally { for (const trigger of triggers) await sql.exec(trigger.sql); }
  return (await status(r)).reservation;
}
async function dueTombstone(fileId) { await sql.exec("UPDATE files SET retention_deadline=? WHERE id=? AND state='tombstoned'", Date.now() - 1000, fileId); }

it('migrates a fresh and populated legacy singleton transactionally, idempotently and with SQL constraints', async () => {
  const persist = mkdtempSync(join(tmpdir(), 'attachments-migration-'));
  let instance;
  try {
    instance = await runtime(keys.jwks, { persist });
    let target = await store(instance);
    await task('migration:task', target);
    await call('check_record', { id: 'migration:task', expectedRev: 1, source: 'manual', result: 'Synthetic check' }, target);
    let db = await storage(instance);
    const before = { records: await db.exec('SELECT * FROM records'), audit: await db.exec('SELECT * FROM audit'), state: await db.exec('SELECT * FROM store_state') };
    for (const table of ['task_files', 'pending_uploads', 'file_operations', 'files', 'schema_migrations']) await db.exec(`DROP TABLE ${table}`);
    await instance.dispose(); instance = await runtime(keys.jwks, { persist }); target = await store(instance);
    await target.dashboard(); db = await storage(instance);
    expect(await db.exec('SELECT * FROM records')).toEqual(before.records);
    expect(await db.exec('SELECT * FROM audit')).toEqual(before.audit);
    expect(await db.exec('SELECT * FROM store_state')).toEqual(before.state);
    expect(await db.exec('SELECT * FROM schema_migrations')).toHaveLength(1);
    const schema = await db.exec("SELECT name,sql FROM sqlite_master WHERE name IN ('files','task_files','file_operations','pending_uploads','schema_migrations') ORDER BY name");
    expect(schema).toHaveLength(5);
    expect(schema.find(r => r.name === 'task_files').sql).toContain('REFERENCES records(id)');
    await instance.dispose(); instance = await runtime(keys.jwks, { persist }); target = await store(instance); await target.dashboard(); db = await storage(instance);
    expect(await db.exec("SELECT name,sql FROM sqlite_master WHERE name IN ('files','task_files','file_operations','pending_uploads','schema_migrations') ORDER BY name")).toEqual(schema);
    expect(await db.exec('SELECT * FROM schema_migrations')).toHaveLength(1);
  } finally { await instance?.dispose(); rmSync(persist, { recursive: true, force: true }); }
});

it('validates actor/task/fingerprint and commits the original reservation before any content IO', async () => {
  await task('reservation:task');
  const before = await version(), count = (await audits()).length;
  expect(await stub.reserveUpload(args('missing:task'), identity)).toEqual({ outcome: 'rejected', error: 'record_not_found', objectDisposition: 'retain' });
  expect(await stub.reserveUpload(args('reservation:task'), { ...identity, sub: '' })).toEqual({ outcome: 'rejected', error: 'invalid_arguments', objectDisposition: 'retain' });
  expect(await stub.reserveUpload(args('reservation:task'), { ...identity, capabilities: [] })).toEqual({ outcome: 'rejected', error: 'insufficient_scope', objectDisposition: 'retain' });
  const { input, reservation } = await reserve('reservation:task');
  expect(reservation.objectKey).toBe(`files/v1/${reservation.fileId}/${reservation.generation}`);
  expect(reservation.expiresAt - (await rows('pending_uploads', `WHERE operation_id='${reservation.operationId}'`))[0].created_at).toBe(GRACE);
  expect(await stub.reserveUpload(Object.fromEntries(Object.entries(input).reverse()), { ...identity, email: 'changed@example.invalid' }, { fence: reservation.fence })).toEqual({ outcome: 'reserved', replay: true, reservation, leaseState: 'in_progress', verifyExistingObject: false });
  expect(await stub.reserveUpload({ ...input, name: 'different.txt' }, identity)).toEqual({ outcome: 'rejected', error: 'idempotency_conflict', objectDisposition: 'retain' });
  const other = await stub.reserveUpload(input, { ...identity, sub: 'other-subject' });
  expect(other.reservation.fileId).not.toBe(reservation.fileId);
  const otherIssuer = await stub.reserveUpload(input, { ...identity, issuer: 'https://other.example.invalid' });
  expect(otherIssuer.reservation.fileId).not.toBe(reservation.fileId);
  expect((await status(reservation))).toMatchObject({ outcome: 'known', fileState: null, taskIds: [], operationStatus: 'reserved' });
  expect(await version()).toBe(before); expect(await audits()).toHaveLength(count);
  expect((await stub.attachmentAlarmStep()).nextAlarmAt).toBe(reservation.expiresAt);
  await expect(sql.exec('UPDATE pending_uploads SET object_key=? WHERE operation_id=?', 'files/v1/changed/1', reservation.operationId)).rejects.toThrow();
});

it('recovers the same pre-PUT reservation by idempotent key after a real runtime restart', async () => {
  const persist = mkdtempSync(join(tmpdir(), 'attachments-restart-'));
  let instance;
  try {
    instance = await runtime(keys.jwks, { persist }); let target = await store(instance);
    await task('restart:task', target);
    const input = args('restart:task');
    const first = JSON.parse(JSON.stringify(await target.reserveUpload(input, identity)));
    const db = await storage(instance);
    expect(await db.exec('SELECT * FROM pending_uploads')).toHaveLength(1);
    expect(await db.exec('SELECT * FROM files')).toEqual([]);
    await instance.dispose(); instance = await runtime(keys.jwks, { persist }); target = await store(instance);
    expect(await target.reserveUpload(input, identity, { fence: first.reservation.fence })).toEqual({ ...first, replay: true, leaseState: 'in_progress' });
    expect((await target.publishUpload(proof(first.reservation), identity)).outcome).toBe('committed');
    const receipt = JSON.parse(JSON.stringify(await target.publishUpload(proof(first.reservation), identity)));
    await instance.dispose(); instance = await runtime(keys.jwks, { persist }); target = await store(instance);
    expect(await target.publishUpload(proof(first.reservation), identity)).toEqual(receipt);
    expect(await target.reserveUpload(input, identity)).toEqual({ outcome: 'committed', receipt: receipt.receipt });
  } finally { await instance?.dispose(); rmSync(persist, { recursive: true, force: true }); }
});

it('confirmed rejection fences later publication and leaves published rows, records, audit and version identical', async () => {
  await task('rejected:task');
  const { reservation } = await reserve('rejected:task');
  const before = { files: await rows('files'), links: await rows('task_files'), records: await rows('records'), audit: await rows('audit'), version: await version() };
  const bad = proof(reservation); bad.verified.sha256 = 'b'.repeat(64);
  expect(await stub.publishUpload(bad, identity)).toEqual({ outcome: 'rejected', error: 'content_mismatch', objectDisposition: 'delete_reserved', objectKey: reservation.objectKey, generation: reservation.generation, fence: reservation.fence });
  expect(await publish(reservation)).toEqual({ outcome: 'rejected', error: 'content_mismatch', objectDisposition: 'retain' });
  expect(await rows('files')).toEqual(before.files); expect(await rows('task_files')).toEqual(before.links);
  expect(await rows('records')).toEqual(before.records); expect(await rows('audit')).toEqual(before.audit); expect(await version()).toBe(before.version);
  expect(await status(reservation)).toMatchObject({ outcome: 'known', pendingState: 'rejected', operationStatus: 'rejected', receipt: null });
});

it('forced failure after audit and version writes rolls back the entire publish and returns internal_error, then retry commits once', async () => {
  await task('rollback:task'); const { reservation } = await reserve('rollback:task');
  const before = { files: await rows('files'), links: await rows('task_files'), records: await rows('records'), audit: await rows('audit'), version: await version() };
  await sql.exec(`CREATE TRIGGER attachment_force_rollback BEFORE UPDATE OF receipt ON file_operations WHEN NEW.id='${reservation.operationId}' BEGIN SELECT RAISE(ABORT,'synthetic transaction fault'); END`);
  try { expect(await publish(reservation)).toEqual({ outcome: 'internal_error', error: 'internal_error', objectDisposition: 'retain' }); }
  finally { await sql.exec('DROP TRIGGER attachment_force_rollback'); }
  expect(await rows('files')).toEqual(before.files); expect(await rows('task_files')).toEqual(before.links);
  expect(await rows('records')).toEqual(before.records); expect(await rows('audit')).toEqual(before.audit); expect(await version()).toBe(before.version);
  expect(await status(reservation)).toMatchObject({ pendingState: 'prepared', operationStatus: 'reserved', receipt: null });
  expect((await publish(reservation)).outcome).toBe('committed');
  expect(await version()).toBe(before.version + 1); expect(await rows('audit')).toHaveLength(before.audit.length + 1);
});

it('concurrent same-key publication and lost-answer retry return original IDs/receipt with one audit and one bump', async () => {
  await task('concurrent:task'); const input = args('concurrent:task');
  const reservations = await Promise.all(Array.from({ length: 5 }, () => stub.reserveUpload(input, identity)));
  expect(reservations.filter(r => r.outcome === 'reserved')).toHaveLength(1);
  expect(reservations.filter(r => r.error === 'lease_held' && r.objectDisposition === 'retain')).toHaveLength(4);
  const r = reservations.find(r => r.outcome === 'reserved').reservation, before = await version(), count = (await audits()).length;
  const results = await Promise.all(Array.from({ length: 5 }, () => publish(r)));
  expect(results.filter(r => !r.replay)).toHaveLength(1);
  for (const result of results) expect(result.receipt).toEqual(results[0].receipt);
  expect(results[0].receipt.file.id).toBe(r.fileId); expect(results[0].receipt.operationId).toBe(r.operationId);
  expect(await publish(r)).toEqual({ outcome: 'committed', replay: true, receipt: results[0].receipt });
  expect(await stub.reserveUpload(input, identity)).toEqual({ outcome: 'committed', receipt: results[0].receipt });
  expect(await rows('files', `WHERE id='${r.fileId}'`)).toHaveLength(1); expect(await rows('task_files', `WHERE file_id='${r.fileId}'`)).toHaveLength(1);
  expect(await version()).toBe(before + 1); expect(await audits()).toHaveLength(count + 1);
  expect(await status(r)).toMatchObject({ pendingState: 'resolved', operationStatus: 'committed', fileState: 'ready', receipt: results[0].receipt });
});

it('preserves checked task rows/revisions and exact audit/version contracts across publish, multi-link, unlink and relink', async () => {
  const a = 'revision:a', b = 'revision:b', c = 'revision:c';
  for (const id of [a, b, c]) await task(id);
  await call('check_record', { id: a, expectedRev: 1, result: 'Synthetic check', source: 'manual' });
  const records = await rows('records'), initialVersion = await version(), initialAudit = (await audits()).length;
  const { reservation } = await reserve(a); const published = await publish(reservation); const id = reservation.fileId;
  let delta = 1;
  async function checkAudit(expectedTasks) {
    expect(await version()).toBe(initialVersion + delta);
    const entries = (await audits()).slice(initialAudit);
    expect(entries.map(e => e.recordId)).toEqual(expectedTasks);
    for (const e of entries) {
      expect(e.fromRev).toBe(e.recordId === a ? 2 : 1); expect(e.toRev).toBe(e.fromRev);
      expect(e.changedFields).toBe('["attachments"]'); expect(e.note).toBe(`${e.tool}:${id}`);
    }
    expect(await rows('records')).toEqual(records);
  }
  await checkAudit([a]);
  expect((await publish(reservation)).receipt).toEqual(published.receipt); await checkAudit([a]);
  const key = randomUUID(), linked = await link(id, [c, a, b], key); delta++;
  await checkAudit([a, b, c]);
  expect(await link(id, [b, c, a], key)).toEqual({ ...linked, replay: true }); await checkAudit([a, b, c]);
  expect((await link(id, [a, b, c])).receipt.version).toBe(initialVersion + delta); await checkAudit([a, b, c]);
  const ukey = randomUUID(), removed = await unlink(id, a, ukey); expect(removed.receipt.removed).toBe(true); delta++;
  await checkAudit([a, b, c, a]);
  expect(await unlink(id, a, ukey)).toEqual({ ...removed, replay: true });
  expect((await unlink(id, a)).receipt.removed).toBe(false); await checkAudit([a, b, c, a]);
  await link(id, [a]); delta++; await checkAudit([a, b, c, a, a]);
  expect((await call('upsert_record', { id: a, expectedRev: 3, patch: { next: true } })).error).toEqual({ error: 'rev_conflict', currentRev: 2 });
  expect(await rows('records')).toEqual(records);
  expect((await call('upsert_record', { id: a, expectedRev: 2, patch: { next: true } })).value.rev).toBe(3);
  expect(await version()).toBe(initialVersion + delta + 1);
});

it('one-of-two unlink schedules no content deletion; last unlink retains for 30 days; relink cancels tombstone', async () => {
  for (const id of ['shared:a', 'shared:b']) await task(id);
  const { reservation } = await reserve('shared:a'); await publish(reservation); const id = reservation.fileId;
  await link(id, ['shared:b']);
  await unlink(id, 'shared:a');
  expect((await rows('files', `WHERE id='${id}'`))[0]).toMatchObject({ state: 'ready', retention_deadline: null });
  expect((await stub.attachmentAlarmStep()).claimed).toBe(0);
  const before = Date.now(); await unlink(id, 'shared:b');
  const tombstone = (await rows('files', `WHERE id='${id}'`))[0];
  expect(tombstone.state).toBe('tombstoned'); expect(tombstone.retention_deadline).toBeGreaterThanOrEqual(before + RETENTION);
  expect(tombstone.retention_deadline).toBeLessThanOrEqual(Date.now() + RETENTION);
  // Even stale upload bookkeeping cannot bypass published-file retention.
  await expiredPending(reservation);
  await sql.exec("UPDATE pending_uploads SET state='pending',next_due_at=? WHERE operation_id=?", Date.now() - 1, reservation.operationId);
  expect((await stub.attachmentAlarmStep()).claimed).toBe(0);
  expect((await rows('files', `WHERE id='${id}'`))[0].state).toBe('tombstoned');
  await dueTombstone(id);
  // Barrier 1: link fully committed before deletion claim.
  expect((await link(id, ['shared:a'])).outcome).toBe('committed');
  expect((await stub.attachmentAlarmStep()).claimed).toBe(0);
  expect(await status(reservation)).toMatchObject({ fileState: 'ready', taskIds: ['shared:a'] });
});

it('deletion claim fences new links and unpublished generations, and repeated alarms write/claim nothing', async () => {
  await task('claim:task'); const { reservation } = await reserve('claim:task'); await publish(reservation);
  await unlink(reservation.fileId, 'claim:task'); await dueTombstone(reservation.fileId);
  const pending = await reserve('claim:task'); const expired = await expiredPending(pending.reservation);
  const before = await version(), count = (await audits()).length, recordRows = await rows('records');
  // Barrier 2: claim fully committed before link/publish.
  expect(await stub.attachmentAlarmStep()).toMatchObject({ outcome: 'processed', claimed: 2 });
  const files = await rows('files'), pendingRows = await rows('pending_uploads'), operations = await rows('file_operations');
  expect(await link(reservation.fileId, ['claim:task'])).toEqual({ outcome: 'rejected', error: 'file_deleting', objectDisposition: 'retain' });
  expect(await publish(expired)).toEqual({ outcome: 'rejected', error: 'file_deleting', objectDisposition: 'retain' });
  // Request rejections retain the alarm claim; repeated alarms must write
  // absolutely nothing, including to deleting rows.
  const afterPublishOperations = await rows('file_operations');
  expect(await stub.attachmentAlarmStep()).toMatchObject({ outcome: 'processed', claimed: 0, writes: 0 });
  expect(await rows('files')).toEqual(files); expect(await rows('pending_uploads')).toEqual(pendingRows);
  expect(await rows('file_operations')).toEqual(afterPublishOperations);
  expect(operations).toHaveLength(afterPublishOperations.length);
  expect(await version()).toBe(before); expect(await audits()).toHaveLength(count); expect(await rows('records')).toEqual(recordRows);
  const alarm = (await stub.attachmentAlarmStep()).nextAlarmAt; expect(alarm).toBeNull();
  expect((await status(expired))).toMatchObject({ pendingState: 'deleting', fileState: null });
});

it('alarms preserve within-grace and uncertain reservations, resolve stale linked inventory and distinguish unknown from absent', async () => {
  await task('alarm:task'); const pending = await reserve('alarm:task');
  const withinGrace = await reserve('alarm:task');
  await sql.exec("UPDATE pending_uploads SET state='pending' WHERE operation_id=?", withinGrace.reservation.operationId);
  const ready = await reserve('alarm:task'); await publish(ready.reservation);
  await task('alarm:other'); await link(ready.reservation.fileId, ['alarm:other']);
  await sql.exec("UPDATE pending_uploads SET state='pending',next_due_at=? WHERE operation_id=?", Date.now() - 1, ready.reservation.operationId);
  const uncertain = await reserve('alarm:task'); const expired = await expiredPending(uncertain.reservation);
  await sql.exec("UPDATE pending_uploads SET state='uncertain' WHERE operation_id=?", uncertain.reservation.operationId);
  const before = await version(), count = (await audits()).length;
  const resolved = await stub.attachmentAlarmStep(); expect(resolved.claimed).toBe(0); expect(resolved.writes).toBeGreaterThan(0);
  expect(await status(pending.reservation)).toMatchObject({ pendingState: 'prepared', fileState: null });
  expect(await status(withinGrace.reservation)).toMatchObject({ pendingState: 'pending', fileState: null });
  expect(await status(ready.reservation)).toMatchObject({ pendingState: 'resolved', taskIds: ['alarm:other', 'alarm:task'] });
  expect(await status(expired)).toMatchObject({ pendingState: 'uncertain' });
  expect(await stub.attachmentAlarmStep()).toMatchObject({ outcome: 'processed', claimed: 0, writes: 0 });
  const alarm = (await stub.attachmentAlarmStep()).nextAlarmAt; expect(alarm).toBeGreaterThan(Date.now()); expect(alarm).toBeLessThanOrEqual(Date.now() + 60_000);
  expect(await version()).toBe(before); expect(await audits()).toHaveLength(count);
  expect(await stub.statusByObjectKey({ objectKey: 'files/v1/absent/1', operationId: randomUUID(), generation: 1 }, identity)).toEqual({ outcome: 'absent' });
  expect(await stub.statusByObjectKey({ objectKey: pending.reservation.objectKey, operationId: randomUUID(), generation: 1 }, identity)).toEqual({ outcome: 'rejected', error: 'invalid_arguments', objectDisposition: 'retain' });
  // Authoritative SQL read failure, not an R2/cache-derived absence.
  await sql.exec('ALTER TABLE pending_uploads RENAME TO pending_uploads_unavailable');
  try { expect(await status(pending.reservation)).toEqual({ outcome: 'unknown', error: 'upload_pending', objectDisposition: 'retain' }); }
  finally { await sql.exec('ALTER TABLE pending_uploads_unavailable RENAME TO pending_uploads'); }
});

it('replays the original committed upload after unlink and deletion claim without restoring links or incrementing audit/version', async () => {
  await task('receipt:task'); const { input, reservation } = await reserve('receipt:task');
  const original = JSON.parse(JSON.stringify((await publish(reservation)).receipt));
  await unlink(reservation.fileId, 'receipt:task'); await dueTombstone(reservation.fileId);
  await stub.attachmentAlarmStep();
  const before = await version(), count = (await audits()).length;
  expect(await publish(reservation)).toEqual({ outcome: 'committed', receipt: original, replay: true });
  expect(await stub.reserveUpload(input, identity)).toEqual({ outcome: 'committed', receipt: original });
  expect(await status(reservation)).toMatchObject({ receipt: original, fileState: 'deleting', taskIds: [] });
  expect(await version()).toBe(before); expect(await audits()).toHaveLength(count);
});

it('rejects expired leases and malformed verification by fencing only the known actor-owned attempt', async () => {
  await task('fencing:task');
  const malformed = await reserve('fencing:task');
  expect(await stub.publishUpload({ reservation: malformed.reservation, verified: {} }, identity)).toEqual({ outcome: 'rejected', error: 'invalid_arguments', objectDisposition: 'delete_reserved', objectKey: malformed.reservation.objectKey, generation: malformed.reservation.generation, fence: malformed.reservation.fence });
  expect(await publish(malformed.reservation)).toEqual({ outcome: 'rejected', error: 'invalid_arguments', objectDisposition: 'retain' });
  const expired = await reserve('fencing:task'); const r = await expiredPending(expired.reservation);
  expect(await publish(r)).toEqual({ outcome: 'rejected', error: 'reservation_expired', objectDisposition: 'retain' });
  expect(await publish(r)).toEqual({ outcome: 'rejected', error: 'reservation_expired', objectDisposition: 'retain' });
  const other = await reserve('fencing:task');
  expect(await stub.publishUpload(proof(other.reservation), { ...identity, sub: 'other-subject' })).toEqual({ outcome: 'rejected', error: 'invalid_arguments', objectDisposition: 'retain' });
  expect((await publish(other.reservation)).outcome).toBe('committed');
});

it('validates every link target before mutation and rejects conflicting or duplicate link arguments without partial writes', async () => {
  for (const id of ['atomic:a', 'atomic:b']) await task(id);
  const { reservation } = await reserve('atomic:a'); await publish(reservation);
  const before = await version(), count = (await audits()).length;
  expect(await link(reservation.fileId, ['atomic:b', 'missing:task'])).toEqual({ outcome: 'rejected', error: 'record_not_found', objectDisposition: 'retain' });
  expect(await link(reservation.fileId, ['atomic:b', 'atomic:b'])).toEqual({ outcome: 'rejected', error: 'invalid_arguments', objectDisposition: 'retain' });
  expect(await version()).toBe(before); expect(await audits()).toHaveLength(count);
  expect((await status(reservation)).taskIds).toEqual(['atomic:a']);
  const key = randomUUID(); await link(reservation.fileId, ['atomic:b'], key);
  expect(await link(reservation.fileId, ['atomic:a'], key)).toEqual({ outcome: 'rejected', error: 'idempotency_conflict', objectDisposition: 'retain' });
  const ukey = randomUUID(); await unlink(reservation.fileId, 'atomic:b', ukey);
  expect(await unlink(reservation.fileId, 'atomic:a', ukey)).toEqual({ outcome: 'rejected', error: 'idempotency_conflict', objectDisposition: 'retain' });
  expect(await version()).toBe(before + 2); expect(await audits()).toHaveLength(count + 2);
});

// All tests use the real production methods and workerd SQLite, with only the
// clock overridden in the test entrypoint. No mocked SQL or real-time sleeps.
const snapshot = async () => ({
  files: await rows('files'), links: await rows('task_files'), records: await rows('records'),
  audit: await rows('audit'), version: await version(), operations: await rows('file_operations'), pending: await rows('pending_uploads'),
});

it('executes every new-table insert path through the real DO with readable reservation, links and operation receipts', async () => {
  for (const id of ['inserts:a', 'inserts:b']) await task(id);
  const { input, reservation: r } = await reserve('inserts:a');
  expect(await rows('schema_migrations')).toHaveLength(1);
  expect(await rows('pending_uploads')).toHaveLength(1);
  expect(await status(r)).toMatchObject({ outcome: 'known', reservation: r, operationStatus: 'reserved' });
  expect(await stub.reserveUpload(input, identity, { fence: r.fence })).toMatchObject({ outcome: 'reserved', reservation: r });
  const published = await publish(r);
  expect(published.outcome).toBe('committed');
  expect(await rows('files')).toHaveLength(1);
  expect(await rows('task_files')).toHaveLength(1);
  expect((await rows('file_operations'))[0].receipt).toBe(JSON.stringify(published.receipt));
  const linked = await link(r.fileId, ['inserts:b']);
  expect(linked.outcome).toBe('committed');
  expect(await rows('task_files')).toHaveLength(2);
  const removed = await unlink(r.fileId, 'inserts:b');
  expect(removed.outcome).toBe('committed');
  expect((await rows('file_operations')).map(op => [op.operation, op.status, JSON.parse(op.receipt).operationId]))
    .toEqual([['upload_file', 'committed', r.operationId], ['link_file', 'committed', linked.receipt.operationId], ['unlink_file', 'committed', removed.receipt.operationId]]);
});

it('rolls back reserve SQL/programming faults as internal_error rather than maybe-committed unknown', async () => {
  await task('reserve-fault:task');
  const input = args('reserve-fault:task'), before = await snapshot();
  await sql.exec("CREATE TRIGGER reserve_force_rollback BEFORE INSERT ON pending_uploads BEGIN SELECT RAISE(ABORT,'synthetic reservation fault'); END");
  try {
    expect(await stub.reserveUpload(input, identity)).toEqual({ outcome: 'internal_error', error: 'internal_error', objectDisposition: 'retain' });
    expect(await snapshot()).toEqual(before);
  } finally { await sql.exec('DROP TRIGGER reserve_force_rollback'); }
  const retry = await stub.reserveUpload(input, identity);
  expect(retry.outcome).toBe('reserved');
  expect(await status(retry.reservation)).toMatchObject({ operationStatus: 'reserved', pendingState: 'prepared' });
});

it('distinguishes active lease ownership from a second caller with typed lease_held and retryAfter', async () => {
  const now = Date.now(); await stub.setAttachmentNow(now);
  await task('active:task'); const { input, reservation: r } = await reserve('active:task');
  const before = await snapshot();
  expect(await stub.reserveUpload(input, identity)).toEqual({ outcome: 'rejected', error: 'lease_held', objectDisposition: 'retain', retryAfter: LEASE });
  expect(await stub.reserveUpload(input, identity, { fence: r.fence })).toEqual({ outcome: 'reserved', reservation: r, replay: true, leaseState: 'in_progress', verifyExistingObject: false });
  expect(await snapshot()).toEqual(before);
});

it('reproduces expired-lease publish then same-key takeover, fencing old publishers before and after the single commit', async () => {
  const now = Date.now(); await stub.setAttachmentNow(now);
  await task('takeover:task'); const { input, reservation: old } = await reserve('takeover:task');
  const before = await snapshot(), pending = (await rows('pending_uploads'))[0];
  await stub.setAttachmentNow(old.leaseExpiresAt); // equality is already expired
  expect(await publish(old)).toEqual({ outcome: 'rejected', error: 'lease_expired', objectDisposition: 'retain' });
  expect(await snapshot()).toEqual(before);
  const takeover = await stub.reserveUpload(input, identity);
  expect(takeover).toEqual({ outcome: 'reserved', reservation: { ...old, fence: old.fence + 1, leaseExpiresAt: old.leaseExpiresAt + LEASE }, replay: true, leaseState: 'takeover', verifyExistingObject: true });
  const r = takeover.reservation, renewed = (await rows('pending_uploads'))[0];
  expect(renewed).toEqual({ ...pending, fence: old.fence + 1, lease_expires_at: old.leaseExpiresAt + LEASE });
  expect(JSON.stringify(renewed.expires_at)).toBe(JSON.stringify(pending.expires_at));
  const afterTakeover = await snapshot();
  expect(await publish(old)).toEqual({ outcome: 'rejected', error: 'fenced', objectDisposition: 'retain' });
  // Even malformed verification from a stale holder cannot terminally reject
  // the shared key while the new holder may be in PUT.
  expect(await stub.publishUpload({ reservation: old, verified: {} }, identity)).toEqual({ outcome: 'rejected', error: 'fenced', objectDisposition: 'retain' });
  expect(await snapshot()).toEqual(afterTakeover);
  const committed = await publish(r);
  expect(committed).toMatchObject({ outcome: 'committed', replay: false, receipt: { operationId: old.operationId, file: { id: old.fileId } } });
  expect(await version()).toBe(before.version + 1); expect(await rows('audit')).toHaveLength(before.audit.length + 1);
  const afterCommit = await snapshot();
  expect(await publish(old)).toEqual({ outcome: 'rejected', error: 'fenced', objectDisposition: 'retain' });
  expect(await snapshot()).toEqual(afterCommit);
  expect(await status(old)).toMatchObject({ operationStatus: 'committed', fileState: 'ready', taskIds: ['takeover:task'], receipt: committed.receipt });
  expect(await publish(r)).toEqual({ ...committed, replay: true });
  expect(await stub.reserveUpload(input, identity)).toEqual({ outcome: 'committed', receipt: committed.receipt });
  expect(await snapshot()).toEqual(afterCommit);
});

it('keeps grace fixed across takeover and leaves true expiry to alarm-only cleanup', async () => {
  const now = Date.now(); await stub.setAttachmentNow(now);
  await task('grace:task'); const { input, reservation: original } = await reserve('grace:task');
  await stub.setAttachmentNow(original.expiresAt - 1);
  const takeover = await stub.reserveUpload(input, identity);
  expect(takeover).toMatchObject({ outcome: 'reserved', leaseState: 'takeover', verifyExistingObject: true, reservation: { ...original, fence: original.fence + 1, leaseExpiresAt: original.expiresAt } });
  const before = await snapshot();
  expect(before.pending[0]).toMatchObject({ created_at: now, expires_at: original.expiresAt, next_due_at: original.expiresAt });
  await stub.setAttachmentNow(original.expiresAt + 1);
  expect(await stub.reserveUpload(input, identity)).toEqual({ outcome: 'rejected', error: 'reservation_expired', objectDisposition: 'retain' });
  expect(await publish(takeover.reservation)).toEqual({ outcome: 'rejected', error: 'reservation_expired', objectDisposition: 'retain' });
  expect(await snapshot()).toEqual(before);
  expect(await stub.attachmentAlarmStep()).toMatchObject({ outcome: 'processed', claimed: 1 });
  expect(await status(original)).toMatchObject({ pendingState: 'deleting', operationStatus: 'rejected', fileState: null, taskIds: [] });
});

it('terminal rejection alone grants exact-key deletion and permanently blocks takeover, publish and linking', async () => {
  const now = Date.now(); await stub.setAttachmentNow(now);
  await task('terminal:task'); const { input, reservation: r } = await reserve('terminal:task');
  const before = await snapshot(), bad = proof(r); bad.verified.size++;
  expect(await stub.publishUpload(bad, identity)).toEqual({ outcome: 'rejected', error: 'content_mismatch', objectDisposition: 'delete_reserved', objectKey: r.objectKey, generation: r.generation, fence: r.fence });
  expect(await rows('files')).toEqual(before.files); expect(await rows('task_files')).toEqual(before.links);
  expect(await rows('records')).toEqual(before.records); expect(await rows('audit')).toEqual(before.audit); expect(await version()).toBe(before.version);
  const terminal = await snapshot();
  await stub.setAttachmentNow(r.leaseExpiresAt + 1);
  expect(await stub.reserveUpload(input, identity)).toEqual({ outcome: 'rejected', error: 'content_mismatch', objectDisposition: 'retain' });
  expect(await publish(r)).toEqual({ outcome: 'rejected', error: 'content_mismatch', objectDisposition: 'retain' });
  expect(await link(r.fileId, ['terminal:task'])).toEqual({ outcome: 'rejected', error: 'file_not_found', objectDisposition: 'retain' });
  expect(await snapshot()).toEqual(terminal);
  expect(await status(r)).toMatchObject({ pendingState: 'rejected', operationStatus: 'rejected', taskIds: [] });
});

it('persists takeover fence, original IDs and fixed grace through a new runtime over the same storage', async () => {
  const persist = mkdtempSync(join(tmpdir(), 'attachments-takeover-restart-'));
  let instance;
  try {
    instance = await runtime(keys.jwks, { persist }); let target = await store(instance);
    const now = Date.now(); await target.setAttachmentNow(now);
    await task('takeover-restart:task', target); const input = args('takeover-restart:task');
    const first = JSON.parse(JSON.stringify(await target.reserveUpload(input, identity)));
    await target.setAttachmentNow(first.reservation.leaseExpiresAt + 1);
    const takeover = JSON.parse(JSON.stringify(await target.reserveUpload(input, identity)));
    expect(takeover).toMatchObject({ outcome: 'reserved', leaseState: 'takeover', verifyExistingObject: true });
    const db = await storage(instance), before = await db.exec('SELECT * FROM pending_uploads');
    await instance.dispose(); instance = await runtime(keys.jwks, { persist }); target = await store(instance);
    await target.setAttachmentNow(first.reservation.leaseExpiresAt + 1);
    expect(await (await storage(instance)).exec('SELECT * FROM pending_uploads')).toEqual(before);
    expect(await target.statusByObjectKey({ objectKey: first.reservation.objectKey, operationId: first.reservation.operationId, generation: first.reservation.generation }, identity)).toMatchObject({ reservation: takeover.reservation, operationStatus: 'reserved' });
    expect(await target.reserveUpload(input, identity, { fence: takeover.reservation.fence })).toMatchObject({ outcome: 'reserved', reservation: takeover.reservation, leaseState: 'in_progress' });
    expect(await target.publishUpload(proof(first.reservation), identity)).toEqual({ outcome: 'rejected', error: 'fenced', objectDisposition: 'retain' });
    const committed = await target.publishUpload(proof(takeover.reservation), identity);
    expect(committed).toMatchObject({ outcome: 'committed', receipt: { operationId: first.reservation.operationId, file: { id: first.reservation.fileId } } });
    expect(await target.reserveUpload(input, identity)).toEqual({ outcome: 'committed', receipt: committed.receipt });
  } finally { await instance?.dispose(); rmSync(persist, { recursive: true, force: true }); }
});

it('serializes concurrent expired-lease takeovers to one renewed fence and never returns the old expired lease', async () => {
  const now = Date.now(); await stub.setAttachmentNow(now);
  await task('takeover-race:task'); const { input, reservation: old } = await reserve('takeover-race:task');
  await stub.setAttachmentNow(old.leaseExpiresAt + 1);
  const results = await Promise.all(Array.from({ length: 5 }, () => stub.reserveUpload(input, identity, { fence: old.fence })));
  const holders = results.filter(r => r.outcome === 'reserved');
  expect(holders).toHaveLength(1);
  expect(holders[0]).toMatchObject({ leaseState: 'takeover', verifyExistingObject: true, reservation: { objectKey: old.objectKey, generation: old.generation, fence: old.fence + 1, leaseExpiresAt: old.leaseExpiresAt + 1 + LEASE } });
  for (const result of results.filter(r => r.outcome !== 'reserved')) {
    expect(result).toEqual({ outcome: 'rejected', error: 'lease_held', objectDisposition: 'retain', retryAfter: LEASE });
  }
  expect(await rows('pending_uploads')).toHaveLength(1); expect(await rows('file_operations')).toHaveLength(1);
  expect((await publish(holders[0].reservation)).outcome).toBe('committed');
});

const deleteTask = (id, expectedRev = 1) => call('delete_record', { id, expectedRev });
const deleted = id => ({ value: { deleted: true, id, fromRev: 1 } });
const deleteError = error => ({ error: { error } });
async function watchChanges() {
  const response = await mf.dispatchFetch('http://127.0.0.1/api/ws', {
    headers: { 'Cf-Access-Jwt-Assertion': await keys.token(), Upgrade: 'websocket' },
  });
  expect(response.status).toBe(101);
  const socket = response.webSocket, events = [];
  socket.addEventListener('message', event => {
    const data = JSON.parse(event.data);
    if (data.type === 'changed') events.push(data);
  });
  socket.accept();
  await drainEvents();
  events.length = 0; // Ignore the initial socket resync before exercising delete.
  return { socket, events };
}
const drainEvents = () => new Promise(resolve => setTimeout(resolve, 25));

it.each(['prepared', 'pending', 'uncertain'])('guards delete before and after %s publication without any writes or broadcasts, then permits last unlink', async state => {
  const id = `delete:publish:${state}`;
  await stub.setAttachmentNow(Date.now());
  await task(id);
  const { reservation: r } = await reserve(id);
  await sql.exec('UPDATE pending_uploads SET state=? WHERE operation_id=?', state, r.operationId);
  const { socket, events } = await watchChanges();
  try {
    const before = await snapshot();
    // Revision errors precede reservation errors, including at the MCP boundary.
    expect(await deleteTask(id, 0)).toEqual({ error: { error: 'rev_conflict', currentRev: 1 } });
    expect(await deleteTask(id)).toEqual(deleteError('record_has_pending_uploads'));
    const mcp = async error => {
      const response = await mf.dispatchFetch('http://127.0.0.1/mcp', {
        method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': await keys.token(), 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'delete_record', arguments: { id, expectedRev: 1 } } }),
      });
      const body = await response.json();
      expect(body.result.isError).toBe(true);
      expect(JSON.parse(body.result.content[0].text)).toEqual({ error });
    };
    await mcp('record_has_pending_uploads');
    expect(await snapshot()).toEqual(before);
    await drainEvents(); expect(events).toEqual([]);
    expect((await publish(r)).outcome).toBe('committed');
    await drainEvents();
    expect(events).toEqual([{ type: 'changed', version: before.version + 1, ids: [id] }]);
    const published = await snapshot(), count = events.length;
    expect(await deleteTask(id)).toEqual(deleteError('record_has_attachments'));
    await mcp('record_has_attachments');
    expect(await snapshot()).toEqual(published);
    await drainEvents(); expect(events).toHaveLength(count);
    expect((await unlink(r.fileId, id)).outcome).toBe('committed');
    const unlinked = await snapshot();
    expect(unlinked.links).toEqual([]);
    expect(unlinked.pending[0].state).toBe('resolved');
    expect(await deleteTask(id)).toEqual(deleted(id));
    expect(await rows('task_files')).toEqual([]);
    expect(await rows('records')).toEqual([]);
    // A committed receipt replay after unlink/delete never restores a link.
    expect(await publish(r)).toMatchObject({ outcome: 'committed', replay: true });
    expect(await rows('task_files')).toEqual([]);
  } finally { socket.close(); }
});

it('serializes delete against publish for twelve interleaved live reservations without an orphan link', async () => {
  await stub.setAttachmentNow(Date.now());
  for (let i = 0; i < 12; i++) {
    const id = `delete:publish-race:${i}`;
    await task(id); const { reservation: r } = await reserve(id);
    const operations = i % 2 ? [() => publish(r), () => deleteTask(id)] : [() => deleteTask(id), () => publish(r)];
    const results = await Promise.all(operations.map(operation => operation()));
    const [removal, publication] = i % 2 ? results.reverse() : results;
    expect(publication.outcome).toBe('committed');
    expect(['record_has_pending_uploads', 'record_has_attachments']).toContain(removal.error?.error);
    expect(await rows('records', `WHERE id='${id}'`)).toHaveLength(1);
    expect(await rows('task_files', `WHERE task_id='${id}'`)).toHaveLength(1);
    expect(await sql.exec('SELECT l.task_id FROM task_files l LEFT JOIN records r ON r.id=l.task_id WHERE r.id IS NULL')).toEqual([]);
  }
});

it('serializes delete against reserve in both explicit orders and twelve interleaved races', async () => {
  await stub.setAttachmentNow(Date.now());
  const removed = 'delete:reserve-first-delete', reserved = 'delete:reserve-first-reserve';
  await task(removed); expect(await deleteTask(removed)).toEqual(deleted(removed));
  const before = await snapshot();
  expect(await stub.reserveUpload(args(removed), identity)).toEqual({ outcome: 'rejected', error: 'record_not_found', objectDisposition: 'retain' });
  expect(await snapshot()).toEqual(before);
  await task(reserved); await reserve(reserved);
  const live = await snapshot();
  expect(await deleteTask(reserved)).toEqual(deleteError('record_has_pending_uploads'));
  expect(await snapshot()).toEqual(live);
  for (let i = 0; i < 12; i++) {
    const id = `delete:reserve-race:${i}`;
    await task(id);
    const operations = i % 2 ? [() => stub.reserveUpload(args(id), identity), () => deleteTask(id)] : [() => deleteTask(id), () => stub.reserveUpload(args(id), identity)];
    const results = await Promise.all(operations.map(operation => operation()));
    const [removal, reservation] = i % 2 ? results.reverse() : results;
    expect(Boolean(removal.value?.deleted) && reservation.outcome === 'reserved').toBe(false);
    if (removal.value?.deleted) {
      expect(reservation).toEqual({ outcome: 'rejected', error: 'record_not_found', objectDisposition: 'retain' });
      expect(await rows('records', `WHERE id='${id}'`)).toEqual([]);
    } else {
      expect(reservation.outcome).toBe('reserved');
      expect(removal).toEqual(deleteError('record_has_pending_uploads'));
      expect(await rows('records', `WHERE id='${id}'`)).toHaveLength(1);
    }
  }
});

it.each(['prepared', 'pending', 'uncertain'].flatMap(state => [0, 1].map(offset => [state, offset])))('allows delete of %s reservation expired by %i ms and rejects late publication without mutation', async (state, offset) => {
  await stub.setAttachmentNow(Date.now());
  const id = `delete:expired:${state}:${offset}`;
  await task(id); const { reservation: r } = await reserve(id);
  await sql.exec('UPDATE pending_uploads SET state=? WHERE operation_id=?', state, r.operationId);
  await stub.setAttachmentNow(r.expiresAt + offset);
  expect(await deleteTask(id)).toEqual(deleted(id));
  const before = await snapshot();
  expect(await publish(r)).toEqual({ outcome: 'rejected', error: 'reservation_expired', objectDisposition: 'retain' });
  expect(await snapshot()).toEqual(before);
  expect(await rows('task_files')).toEqual([]);
  expect(await rows('files')).toEqual([]);
});

it('prioritizes relationships over linked files over live reservations and permits terminally rejected reservations', async () => {
  await stub.setAttachmentNow(Date.now());
  const id = 'delete:precedence', other = 'delete:precedence:other';
  await task(id); await task(other);
  const { reservation: r } = await reserve(id); await publish(r);
  await reserve(id);
  const edge = { type: 'blocks', fromTaskId: other, toTaskId: id };
  await call('add_task_relationship', edge);
  expect(await deleteTask(id)).toEqual(deleteError('record_has_relationships'));
  await call('remove_task_relationship', edge);
  expect(await deleteTask(id)).toEqual(deleteError('record_has_attachments'));
  await unlink(r.fileId, id);
  expect(await deleteTask(id)).toEqual(deleteError('record_has_pending_uploads'));
  const terminal = 'delete:rejected'; await task(terminal);
  const { reservation } = await reserve(terminal), bad = proof(reservation); bad.verified.size++;
  expect(await stub.publishUpload(bad, identity)).toMatchObject({ outcome: 'rejected', error: 'content_mismatch' });
  expect(await deleteTask(terminal)).toEqual(deleted(terminal));
  const before = await snapshot();
  expect(await publish(reservation)).toMatchObject({ outcome: 'rejected', error: 'content_mismatch' });
  expect(await snapshot()).toEqual(before);
});
