import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { fixture, issuer, actor } from './fixture.mjs';
import { runtime } from './runtime.mjs';

const audiences = { dashboard: ['gc-dashboard'], mcp: ['gc-mcp'] };
const identity = { issuer, sub: 'test-subject', email: actor, clientId: null, capabilities: ['supervisor:read', 'supervisor:write'] };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const bytes = Buffer.from('Synthetic generation content');
let keys, mcp, dashboard, persist, mf, stub, db, bucket, now;
beforeAll(async () => {
  keys = await fixture();
  mcp = await keys.token({ aud: audiences.mcp }); dashboard = await keys.token({ aud: audiences.dashboard });
});
async function start({ initializeClock = true } = {}) {
  await mf?.dispose();
  mf = await runtime(keys.jwks, { entry: './attachment-entry.ts', persist,
    audiences: { '127.0.0.1': audiences }, extraBindings: { ATTACHMENTS_ENABLED: 'true', TEST_ATTACHMENT_NOW: String(now) },
    outboundService: () => { throw new Error('Unexpected outbound request'); } });
  const ns = await mf.getDurableObjectNamespace('STORE'); stub = ns.get(ns.idFromName('supervisor-store-v1'));
  db = await mf.unsafeGetDurableObjectStorage('', 'SupervisorStore', { name: 'supervisor-store-v1' });
  bucket = await mf.getR2Bucket('ATTACHMENTS'); if (initializeClock) await stub.setAttachmentNow(now);
}
beforeEach(async () => {
  // Keep automatic wall-clock delivery out of deterministic tests; no sleeps.
  now = Date.now() + 365 * 86400000; persist = await mkdtemp(join(tmpdir(), 'attachment-gc-'));
  await start(); await call('upsert_record', { id: 'gc:task', expectedRev: 0, patch: { name: 'Synthetic task' } });
});
afterEach(async () => { await mf?.dispose(); mf = undefined; await rm(persist, { recursive: true, force: true }); });
const rows = table => db.exec(`SELECT * FROM ${table}`);
async function call(name, args, fault) {
  const response = await mf.dispatchFetch('http://127.0.0.1/mcp', {
    method: 'POST', headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json',
      'Cf-Access-Jwt-Assertion': mcp, ...(fault ? { 'x-test-transfer-fault': fault } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  expect(response.status).toBe(200);
  const result = (await response.json()).result;
  return { failed: !!result.isError, ...JSON.parse(result.content[0].text) };
}
function args() { return { taskId: 'gc:task', name: 'sample.txt', contentType: 'text/plain', size: bytes.length, sha256: sha(bytes), idempotencyKey: randomUUID(), dataBase64: bytes.toString('base64') }; }
async function upload() { const result = await call('upload_file', args()); expect(result.failed).toBe(false); return result.file.id; }
const unlink = fileId => call('unlink_file', { fileId, taskId: 'gc:task', idempotencyKey: randomUUID() });
const attach = fileId => call('attach_file', { fileId, taskIds: ['gc:task'], idempotencyKey: randomUUID() });
const file = async () => (await rows('files'))[0];
const tombstone = async () => (await rows('object_tombstones'))[0];
async function clock(at) { now = at; await stub.setAttachmentNow(now); }
async function retention() { await clock((await file()).retention_deadline + 1); }
async function nextSweep() { await clock((await tombstone()).next_sweep_at); }
async function download(fileId, status = 200) {
  const response = await mf.dispatchFetch(`http://127.0.0.1/api/tasks/gc%3Atask/files/${fileId}/download`, { headers: { 'Cf-Access-Jwt-Assertion': dashboard } });
  expect(response.status).toBe(status);
  if (status === 200) { expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes); expect(response.headers.get('x-content-sha256')).toBe(sha(bytes)); }
}
async function invariants() { return { state: await rows('store_state'), audit: await rows('audit'), records: await rows('records') }; }
async function deleted(key) {
  expect(await bucket.head(key)).toBeNull();
  expect(await tombstone()).toMatchObject({ object_key: key, status: 'swept', state: 'deleted', generation: 1, deleted_at: now, last_swept_at: now });
  expect(await rows('object_tombstones')).toHaveLength(1);
}
async function orphan() { const id = await upload(); const key = (await file()).object_key; await unlink(id); await retention(); return { id, key }; }

it('retains unlinked content until retention, then atomically finalizes the durable deletion claim', async () => {
  const id = await upload(), key = (await file()).object_key;
  await unlink(id); await download(id, 404);
  const before = await invariants();
  await stub.runGCAlarm(); expect(await bucket.head(key)).not.toBeNull(); expect((await file()).state).toBe('tombstoned');
  await retention();
  expect((await stub.attachmentAlarmStep()).claimed).toBe(1);
  expect((await file()).state).toBe('deleting');
  expect(await tombstone()).toMatchObject({ status: 'claimed', state: 'deleting', claimed_at: now, deleted_at: null, next_sweep_at: now });
  expect(await bucket.head(key)).not.toBeNull();
  await stub.runGCAlarm(); await deleted(key);
  expect((await file()).state).toBe('deleted'); expect((await rows('pending_uploads'))[0].state).toBe('deleted');
  expect(await invariants()).toEqual(before); await download(id, 404);
});

it.each(['before-claim', 'after-claim', 'within-retention'])('serializes attach, last unlink and alarm (%s)', async ordering => {
  const id = await upload(), key = (await file()).object_key;
  await unlink(id);
  if (ordering !== 'within-retention') await retention();
  if (ordering === 'after-claim') {
    await stub.attachmentAlarmStep();
    expect(await attach(id)).toMatchObject({ failed: true, error: 'file_deleting' });
    expect(await rows('task_files')).toEqual([]);
    await stub.runGCAlarm(); await deleted(key); await download(id, 404);
  } else {
    expect((await attach(id)).failed).toBe(false); await stub.runGCAlarm();
    expect((await file()).state).toBe('ready'); expect(await bucket.head(key)).not.toBeNull();
    expect(await rows('object_tombstones')).toEqual([]); await download(id);
  }
});

it.each(['before_io', 'delete', 'timeout', 'after_io'])('resumes a durable claim with a new runtime after %s', async fault => {
  const { id, key } = await orphan(); const before = await invariants();
  await stub.setGCFault(fault); await stub.runGCAlarm();
  expect((await file()).state).toBe('deleting'); expect(await tombstone()).toMatchObject({ status: 'claimed', deleted_at: null, state: 'deleting' });
  expect((await bucket.head(key)) === null).toBe(fault === 'after_io');
  expect(await stub.readAttachmentAlarm()).toBe(now + 60000);
  await download(id, 404); expect(await attach(id)).toMatchObject({ failed: true, error: 'file_deleting' });
  expect(await invariants()).toEqual(before);
  await nextSweep(); await start(); await stub.runGCAlarm();
  await deleted(key); expect((await file()).state).toBe('deleted'); expect(await invariants()).toEqual(before);
  expect(await stub.gcObservations()).toEqual([{ action: 'delete', key }]);
});

it.each([1, 2])('keeps tombstones after %i absent HEADs, then removes a delayed conditional PUT', async absences => {
  const { id, key } = await orphan(); await stub.runGCAlarm(); await deleted(key);
  for (let i = 0; i < absences; i++) { await nextSweep(); await stub.runGCAlarm(); expect(await bucket.head(key)).toBeNull(); }
  const t = await tombstone(); expect(t.status).toBe('swept'); expect(t.resurrections).toBe(0);
  expect(await bucket.put(key, bytes, { sha256: sha(bytes), onlyIf: { etagDoesNotMatch: '*' } })).not.toBeNull();
  await download(id, 404); await nextSweep(); await start(); await stub.runGCAlarm();
  expect(await bucket.head(key)).toBeNull(); expect(await tombstone()).toMatchObject({ status: 'swept', resurrections: 1, next_sweep_at: now + 60000 });
  await download(id, 404); await start(); expect(await rows('object_tombstones')).toHaveLength(1);
});

async function replacement(fault) {
  const input = args();
  await call('upload_file', input, fault ?? 'put_before');
  const p = (await rows('pending_uploads'))[0];
  if (!fault) await bucket.put(p.object_key, Buffer.from('partial mismatching generation'));
  await clock(p.lease_expires_at + 1);
  const result = await call('upload_file', input);
  expect(result.failed).toBe(false);
  return { p, result, input };
}
it.each(['normal', 'after_io'])('finalizes superseded g1 from its claim after redirect and restart (%s), preserving linked g2 across late writes', async fault => {
  const { p, result } = await replacement(); const g2 = await file(), pendingG2 = await rows('pending_uploads');
  expect(g2).toMatchObject({ generation: 2, object_key: `files/v1/${p.file_id}/2`, state: 'ready' });
  expect(await tombstone()).toMatchObject({ generation: 1, state: 'deleting', status: 'claimed' });
  const before = await invariants(); await download(result.file.id);
  expect((await stub.transferObservations()).filter(o => o.action === 'delete')).toEqual([]);
  await start();
  if (fault === 'after_io') {
    await stub.setGCFault('after_io'); await stub.runGCAlarm();
    expect(await bucket.head(p.object_key)).toBeNull(); expect((await tombstone()).status).toBe('claimed');
    await nextSweep(); await start();
  }
  await stub.runGCAlarm(); await deleted(p.object_key);
  expect(await file()).toEqual(g2); expect(await rows('pending_uploads')).toEqual(pendingG2); await download(result.file.id);
  await bucket.put(p.object_key, bytes, { sha256: sha(bytes), onlyIf: { etagDoesNotMatch: '*' } });
  await nextSweep(); await stub.runGCAlarm();
  expect(await bucket.head(p.object_key)).toBeNull(); expect((await tombstone()).resurrections).toBe(1);
  expect((await stub.gcObservations()).every(o => o.key === p.object_key)).toBe(true);
  expect(await file()).toEqual(g2); expect(await rows('pending_uploads')).toEqual(pendingG2);
  await download(result.file.id); expect(await invariants()).toEqual(before);
});

it('replaces a late mismatching PUT winner only on the next expired-lease takeover', async () => {
  const { p, result } = await replacement('late_mismatch');
  expect(result.file.id).toBe(p.file_id); expect((await file()).generation).toBe(2);
  expect((await stub.transferObservations()).filter(o => o.action === 'delete')).toEqual([]);
  await stub.runGCAlarm(); expect(await bucket.head(p.object_key)).toBeNull(); await download(result.file.id);
});
it('reuses a matching object on takeover with one PUT total', async () => {
  const input = args(); await call('upload_file', input, 'put_after');
  const p = (await rows('pending_uploads'))[0]; await clock(p.lease_expires_at + 1);
  const result = await call('upload_file', input); expect(result.failed).toBe(false);
  expect((await file()).generation).toBe(1); expect(await rows('object_tombstones')).toEqual([]);
  expect((await stub.transferObservations()).filter(o => o.action === 'put')).toHaveLength(1); await download(result.file.id);
});

it('never deletes current linked content despite stale pending and tombstone inventory', async () => {
  const id = await upload(), f = await file();
  await db.exec("UPDATE pending_uploads SET state='pending',next_due_at=?", now - 1);
  await db.exec("INSERT INTO object_tombstones (object_key,file_id,generation,status,state,claimed_at,next_sweep_at) VALUES (?,?,?,'claimed','deleting',?,?)", f.object_key, id, f.generation, now, now);
  const before = await invariants(); await stub.runGCAlarm();
  expect((await file()).state).toBe('ready'); expect((await rows('pending_uploads'))[0].state).toBe('resolved');
  expect(await bucket.head(f.object_key)).not.toBeNull(); expect(await stub.gcObservations()).toEqual([]);
  expect((await tombstone()).status).toBe('claimed'); expect(await invariants()).toEqual(before);
  // A corrupt tombstone still outranks serving authority, but cannot authorize
  // destruction of linked current content.
  await download(id, 404);
});

it('never postpones an overdue alarm during unrelated reservations', async () => {
  const { dataBase64, ...input } = args(); const r = await stub.reserveUpload(input, identity);
  const due = r.reservation.expiresAt;
  await clock(due + 1);
  let first;
  for (const offset of [1, 15001, 30001, 45001]) {
    await clock(due + offset); await stub.reserveUpload({ ...input, idempotencyKey: randomUUID() }, identity);
    const alarm = await stub.readAttachmentAlarm(); first ??= alarm; expect(alarm).toBeLessThanOrEqual(first); expect(alarm).toBeLessThanOrEqual(now);
  }
});

it.each(['step', 'unknown'])('durably rearms on every %s outcome and eventually completes without runtime retries', async fault => {
  const { key } = await orphan(); await stub.setGCFault(fault);
  for (let i = 0; i < 8; i++) {
    await stub.runGCAlarm(); expect(await stub.readAttachmentAlarm()).toBe(now + 60000); await clock(now + 60000);
  }
  await stub.setGCFault(); await stub.runGCAlarm(); await deleted(key);
  expect(await stub.readAttachmentAlarm()).toBe((await tombstone()).next_sweep_at);
});

it('bounds >100 due work items and their R2 calls, scheduling the earliest remaining claim or re-sweep', async () => {
  const { dataBase64, ...input } = args();
  for (let i = 0; i < 105; i++) {
    const r = await stub.reserveUpload({ ...input, idempotencyKey: randomUUID() }, identity);
    await bucket.put(r.reservation.objectKey, bytes, { sha256: sha(bytes) });
  }
  await clock(now + 86400001); const before = await invariants();
  await stub.runGCAlarm();
  expect(await rows('object_tombstones')).toHaveLength(100);
  expect((await stub.gcObservations()).filter(o => o.action === 'delete')).toHaveLength(100);
  expect((await bucket.list()).objects).toHaveLength(5); expect(await stub.readAttachmentAlarm()).toBe(now);
  await stub.runGCAlarm(); expect(await rows('object_tombstones')).toHaveLength(105); expect((await bucket.list()).objects).toHaveLength(0);
  expect(await stub.readAttachmentAlarm()).toBe(now + 60000);
  await nextSweep(); await stub.runGCAlarm();
  expect((await stub.gcObservations()).filter(o => o.action === 'head')).toHaveLength(100);
  expect(await stub.readAttachmentAlarm()).toBe(now); // five re-sweeps still due
  await stub.runGCAlarm(); expect((await stub.gcObservations()).filter(o => o.action === 'head')).toHaveLength(105);
  expect(await stub.readAttachmentAlarm()).toBe(now + 120000); expect(await invariants()).toEqual(before);
});

it('upgrades populated v1 reservations, claims and immutable constraints without data loss', async () => {
  const id = await upload(), key = (await file()).object_key;
  await unlink(id); await retention(); await stub.attachmentAlarmStep();
  const before = { files: await rows('files'), pending: await rows('pending_uploads'), operations: await rows('file_operations'), ...await invariants() };
  await restoreV1Shape();
  await start();
  expect({ files: await rows('files'), pending: await rows('pending_uploads'), operations: await rows('file_operations'), ...await invariants() }).toEqual(before);
  expect(await tombstone()).toMatchObject({ object_key: key, status: 'claimed', state: 'deleting' });
  await expect(db.exec('UPDATE pending_uploads SET generation=2')).rejects.toThrow();
  await expect(db.exec('UPDATE files SET generation=2')).rejects.toThrow();
  await expect(db.exec('UPDATE file_operations SET generation=2')).rejects.toThrow();
  await stub.runGCAlarm(); expect((await file()).state).toBe('deleted'); expect(await bucket.head(key)).toBeNull();
});

it('rolls back replacement claim and redirect together on SQL failure, preserving original bytes', async () => {
  const input = args(); await call('upload_file', input, 'put_before');
  const p = (await rows('pending_uploads'))[0]; await bucket.put(p.object_key, Buffer.from('partial'));
  await clock(p.lease_expires_at + 1);
  await db.exec("CREATE TRIGGER synthetic_replacement_failure BEFORE UPDATE OF generation ON file_operations BEGIN SELECT RAISE(ABORT,'synthetic rollback'); END");
  expect((await call('upload_file', input)).error).toBe('internal_error');
  expect(await rows('object_tombstones')).toEqual([]); expect(await rows('files')).toEqual([]);
  expect((await rows('pending_uploads'))[0]).toMatchObject({ object_key: p.object_key, generation: 1, state: 'prepared' });
  expect(Buffer.from(await (await bucket.get(p.object_key)).arrayBuffer())).toEqual(Buffer.from('partial'));
  await db.exec('DROP TRIGGER synthetic_replacement_failure');
  await clock((await rows('pending_uploads'))[0].lease_expires_at + 1);
  expect((await call('upload_file', input)).failed).toBe(false); expect((await file()).generation).toBe(2);
});

it('emits no WebSocket changed event for failed deletion, retry or re-sweep', async () => {
  const { key } = await orphan(); const before = await invariants();
  const response = await mf.dispatchFetch('http://127.0.0.1/api/ws', { headers: { Upgrade: 'websocket', 'Cf-Access-Jwt-Assertion': dashboard } });
  const socket = response.webSocket, events = [];
  socket.addEventListener('message', event => events.push(event.data === 'pong' ? 'pong' : JSON.parse(event.data)));
  socket.accept();
  const ping = async () => {
    const delivered = new Promise(resolve => {
      const listener = event => { if (event.data === 'pong') { socket.removeEventListener('message', listener); resolve(); } };
      socket.addEventListener('message', listener);
    });
    socket.send('ping'); await delivered;
  };
  try {
    await ping(); events.length = 0;
    await stub.setGCFault('delete'); await stub.runGCAlarm();
    await nextSweep(); await stub.setGCFault(); await stub.runGCAlarm();
    await bucket.put(key, bytes, { sha256: sha(bytes), onlyIf: { etagDoesNotMatch: '*' } });
    await nextSweep(); await stub.runGCAlarm(); await ping();
    expect(events).toEqual(['pong']); expect(await invariants()).toEqual(before);
  } finally { socket.close(); }
});

// Poll real runtime RPCs without sleeping; wall-clock delivery itself is tested.
async function until(accept) {
  for (let i = 0; i < 2000; i++) if (await accept()) return;
  throw new Error('Real alarm/barrier did not complete');
}

it('consumes a real alarm on an empty DO, then stays idle over a simulated interval', async () => {
  expect(await rows('pending_uploads')).toEqual([]);
  expect(await rows('files')).toEqual([]);
  expect(await rows('object_tombstones')).toEqual([]);
  await stub.armRealGCAlarm();
  await until(async () => await stub.gcAlarmTicks() === 1);
  expect(await stub.readAttachmentAlarm()).toBeNull();
  expect(await stub.simulateGCInterval(now + 10 * 60000)).toBe(1);
  expect(await stub.readAttachmentAlarm()).toBeNull();
  // A mutation after deleteAlarm must independently schedule new work.
  const { dataBase64, ...input } = args();
  const r = await stub.reserveUpload(input, identity);
  expect(await stub.readAttachmentAlarm()).toBe(r.reservation.expiresAt);
});

it('clears the last deadline after a mutation restores the only unlinked file, without tombstones', async () => {
  const id = await upload(); await unlink(id);
  expect(await stub.readAttachmentAlarm()).not.toBeNull();
  expect((await attach(id)).failed).toBe(false);
  await stub.armRealGCAlarm();
  await until(async () => await stub.gcAlarmTicks() === 1);
  expect(await rows('object_tombstones')).toEqual([]);
  expect(await stub.readAttachmentAlarm()).toBeNull();
  await download(id);
});

it.each(['reservation', 'unlink'])('sees concurrent %s work while R2 delete is blocked, preserving its earlier deadline', async mutation => {
  const firstId = await upload(); await unlink(firstId);
  const firstDue = (await file()).retention_deadline;
  const secondId = mutation === 'unlink' ? await upload() : undefined;
  await clock(firstDue + 1);
  const { dataBase64, ...input } = args();
  await stub.blockGCDelete();
  const running = stub.runGCAlarm();
  try {
    await until(() => stub.isGCDeleteBlocked());
    // Simulate a request that arrived at an earlier injected time, so its due
    // work precedes the handler's re-sweep. The handler must see that new row.
    await clock(now - (mutation === 'reservation' ? 86400000 : 30 * 86400000) + 10000);
    let due, key;
    if (mutation === 'reservation') {
      const r = await stub.reserveUpload(input, identity);
      due = r.reservation.expiresAt; key = r.reservation.objectKey;
      await bucket.put(key, bytes, { sha256: sha(bytes) });
    } else {
      await unlink(secondId);
      const f = (await rows('files')).find(f => f.id === secondId);
      due = f.retention_deadline; key = f.object_key;
    }
    expect(await stub.readAttachmentAlarm()).toBeLessThanOrEqual(due);
    await clock(firstDue + 1);
    await stub.releaseGCDelete(); await running;
    expect(await stub.readAttachmentAlarm()).toBeLessThanOrEqual(due);
    await clock(due); await stub.runGCAlarm();
    expect(await bucket.head(key)).toBeNull();
    const t = (await rows('object_tombstones')).find(t => t.object_key === key);
    expect(t.status).toBe('swept');
    expect(await stub.readAttachmentAlarm()).toBe(Math.min(...(await rows('object_tombstones')).map(t => t.next_sweep_at)));
  } finally { await stub.releaseGCDelete(); await running; }
});

it('re-sweeps at most 100 present keys with at most 200 R2 calls per run', async () => {
  const { dataBase64, ...input } = args();
  for (let i = 0; i < 101; i++) await stub.reserveUpload({ ...input, idempotencyKey: randomUUID() }, identity);
  await clock(now + 86400001); await stub.runGCAlarm(); await stub.runGCAlarm();
  for (const t of await rows('object_tombstones')) await bucket.put(t.object_key, bytes, { sha256: sha(bytes) });
  const before = (await stub.gcObservations()).length;
  await nextSweep(); await stub.runGCAlarm();
  const calls = (await stub.gcObservations()).slice(before);
  expect(calls.filter(c => c.action === 'head')).toHaveLength(100);
  expect(calls.filter(c => c.action === 'delete')).toHaveLength(100);
  expect((await bucket.list()).objects).toHaveLength(1);
  expect(await stub.readAttachmentAlarm()).toBe(now);
});

async function restoreV1Shape() {
  // Recreate the prior pending schema and operation trigger, retaining real rows.
  const schema = (await db.exec("SELECT sql FROM sqlite_master WHERE name='pending_uploads'")).at(0).sql;
  const deps = await db.exec("SELECT sql FROM sqlite_master WHERE tbl_name='pending_uploads' AND type IN ('index','trigger') AND sql IS NOT NULL");
  await db.exec(schema.replace(/CREATE TABLE \"?pending_uploads\"?/, 'CREATE TABLE pending_v1').replace("'deleting','deleted'", "'deleting'"));
  await db.exec('INSERT INTO pending_v1 SELECT * FROM pending_uploads');
  await db.exec('DROP TABLE pending_uploads'); await db.exec('ALTER TABLE pending_v1 RENAME TO pending_uploads');
  for (const dep of deps) await db.exec(dep.sql);
  await db.exec('DROP TABLE object_tombstones'); await db.exec('DROP TRIGGER operation_generation_replacement');
  await db.exec('DROP TRIGGER operation_immutable_identity');
  await db.exec("CREATE TRIGGER operation_immutable_identity BEFORE UPDATE OF id,file_id,generation,actor_issuer,actor_subject,operation,idempotency_key,fingerprint ON file_operations BEGIN SELECT RAISE(ABORT,'immutable operation'); END");
}

it('arms migration backfill on a read-only dashboard request and lets the real alarm sweep it', async () => {
  const { key } = await orphan();
  await stub.attachmentAlarmStep();
  await stub.clearGCAlarm();
  await restoreV1Shape();
  expect(await stub.readAttachmentAlarm()).toBeNull();
  await start({ initializeClock: false });
  // This is the first application request after reopening persisted v1 SQLite.
  const response = await mf.dispatchFetch('http://127.0.0.1/api/data.json', {
    headers: { 'Cf-Access-Jwt-Assertion': dashboard },
  });
  expect(response.status).toBe(200); await response.text();
  const t = await tombstone();
  expect(t).toMatchObject({ object_key: key, status: 'claimed', state: 'deleting' });
  const alarm = await stub.readAttachmentAlarm();
  expect(alarm).not.toBeNull(); expect(alarm).toBeLessThanOrEqual(t.next_sweep_at);
  expect(await bucket.head(key)).not.toBeNull();
  // Deliver the scheduled timer immediately under the injected clock.
  await stub.armRealGCAlarm();
  await until(async () => await stub.gcAlarmTicks() === 1);
  expect(await bucket.head(key)).toBeNull();
  expect((await tombstone()).status).toBe('swept');
  expect((await file()).state).toBe('deleted');
  expect(await stub.readAttachmentAlarm()).toBe((await tombstone()).next_sweep_at);
});
