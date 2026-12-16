import { createHash, randomUUID } from 'node:crypto';
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { fixture, issuer, actor } from './fixture.mjs';
import { runtime } from './runtime.mjs';

const audiences = { dashboard: ['attachment-dashboard'], mcp: ['attachment-mcp'] };
const names = ['attach_file', 'unlink_file', 'list_task_files'];
const ordinaryNames = ['list_task_relationships', 'add_task_relationship', 'remove_task_relationship', 'list_records', 'get_record', 'upsert_record', 'delete_record', 'check_record', 'get_audit', 'list_supervision_items', 'list_sources', 'record_source_check', 'start_source_handoff', 'create_source', 'update_source', 'match_request'];
const a = 'synthetic:links-a', b = 'synthetic:links-b', c = 'synthetic:links-c';
const bytes = Buffer.from('Synthetic linked attachment bytes');
const sha = value => createHash('sha256').update(value).digest('hex');
let keys, mcp, dashboard, reader, mf, base, stub, db, bucket;
beforeAll(async () => {
  keys = await fixture();
  mcp = await keys.token({ aud: audiences.mcp });
  dashboard = await keys.token({ aud: audiences.dashboard });
  reader = await keys.token({ aud: audiences.mcp, email: 'reader@example.invalid' });
});
async function start(enabled = true) {
  await mf?.dispose();
  mf = await runtime(keys.jwks, {
    entry: './attachment-entry.ts', audiences: { '127.0.0.1': audiences },
    extraBindings: enabled ? { ATTACHMENTS_ENABLED: 'true' } : {},
    outboundService: () => { throw new Error('Unexpected outbound request'); },
  });
  base = await mf.ready;
  const ns = await mf.getDurableObjectNamespace('STORE');
  stub = ns.get(ns.idFromName('supervisor-store-v1'));
  await stub.setAttachmentNow(Date.now());
  db = await mf.unsafeGetDurableObjectStorage('', 'SupervisorStore', { name: 'supervisor-store-v1' });
  bucket = await mf.getR2Bucket('ATTACHMENTS');
}
beforeEach(() => start());
afterEach(async () => { await mf?.dispose(); mf = undefined; });
async function rpc(body, token = mcp) {
  const response = await fetch(new URL('/mcp', base), {
    method: 'POST', headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'Cf-Access-Jwt-Assertion': token },
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  return response.json();
}
const envelope = (name, args, id = 1) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
async function tool(name, args, token) {
  const { result } = await rpc(envelope(name, args), token);
  expect(result).toBeDefined();
  const value = JSON.parse(result.content[0].text);
  if (!result.isError && names.includes(name)) expect(result.structuredContent).toEqual(value);
  return { failed: !!result.isError, value };
}
async function ok(name, args, token) {
  const result = await tool(name, args, token);
  expect(result.failed).toBe(false);
  return result.value;
}
async function seed(...ids) {
  for (const id of ids) await ok('upsert_record', { id, expectedRev: 0, patch: { name: 'Synthetic task' } });
}
const uploadArgs = (taskId = a) => ({ taskId, name: 'sample.txt', contentType: 'text/plain', size: bytes.length, sha256: sha(bytes), idempotencyKey: randomUUID(), dataBase64: bytes.toString('base64') });
async function upload(taskId = a) {
  return ok('upload_file', uploadArgs(taskId));
}
const attach = (fileId, taskIds = [b], idempotencyKey = randomUUID()) => ({ fileId, taskIds, idempotencyKey });
const unlink = (fileId, taskId = a, idempotencyKey = randomUUID()) => ({ fileId, taskId, idempotencyKey });
const list = (taskId, extra = {}, token) => ok('list_task_files', { taskId, ...extra }, token);
async function snapshot() {
  const result = {};
  for (const table of ['files', 'task_files', 'file_operations', 'pending_uploads', 'records', 'audit', 'store_state']) result[table] = await db.exec(`SELECT * FROM ${table}`);
  return result;
}
const version = async () => (await db.exec('SELECT version FROM store_state'))[0].version;
const audits = () => db.exec(`SELECT * FROM audit WHERE changedFields='["attachments"]' ORDER BY seq`);
async function download(taskId, fileId) {
  return fetch(new URL(`/api/tasks/${encodeURIComponent(taskId)}/files/${fileId}/download`, base), { headers: { 'Cf-Access-Jwt-Assertion': dashboard } });
}
async function noContentIO(before) {
  expect(await stub.transferObservations()).toEqual(before);
  expect((await bucket.list()).objects).toHaveLength(1);
}

async function watchChanges() {
  const response = await mf.dispatchFetch(new URL('/api/ws', base), {
    headers: { Upgrade: 'websocket', 'Cf-Access-Jwt-Assertion': dashboard },
  });
  expect(response.status).toBe(101);
  const socket = response.webSocket, events = [];
  socket.addEventListener('message', event => events.push(JSON.parse(event.data)));
  socket.accept();
  await expect.poll(() => events, { timeout: 2000 }).toEqual([{ type: 'changed', version: await version(), ids: [] }]);
  events.length = 0;
  return {
    socket,
    async expectEvents(expected) {
      // Observe the last real mutation as a delivery fence, then keep a bounded
      // window open to catch extra notifications (including no-ops/replays).
      await expect.poll(() => events.at(-1), { timeout: 2000 }).toEqual(expected.at(-1));
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(events).toEqual(expected);
    },
  };
}
const changedEvent = (version, ids) => ({ type: 'changed', version, ids });

it('broadcasts only the unlinked task when another association remains', async () => {
  await seed(a, b); const { file } = await upload();
  await ok('attach_file', attach(file.id));
  const v = await version(), live = await watchChanges();
  try {
    expect(await ok('unlink_file', unlink(file.id))).toEqual({ fileId: file.id, taskId: a, removed: true, version: v + 1 });
    expect((await db.exec('SELECT task_id FROM task_files ORDER BY task_id')).map(row => row.task_id)).toEqual([b]);
    await live.expectEvents([changedEvent(v + 1, [a])]);
  } finally { live.socket.close(); }
});

it('broadcasts exactly the newly linked tasks in sorted order for a mixed batch', async () => {
  await seed(a, b, c); const { file } = await upload(), v = await version(), live = await watchChanges();
  try {
    const linked = await ok('attach_file', attach(file.id, [c, a, b]));
    expect(linked).toEqual({ file, taskIds: [a, b, c], version: v + 1 });
    await live.expectEvents([changedEvent(v + 1, [b, c])]);
  } finally { live.socket.close(); }
});

it('keeps no-op attach/unlink and their replays silent before a real mutation fence', async () => {
  await seed(a, b, c); const original = await upload(), v = await version(), live = await watchChanges();
  try {
    const linkArgs = attach(original.file.id, [a]), unlinkArgs = unlink(original.file.id, b);
    const linked = { file: original.file, taskIds: [a], version: v };
    expect(await ok('attach_file', linkArgs)).toEqual(linked);
    expect(await ok('attach_file', linkArgs)).toEqual(linked);
    const removed = { fileId: original.file.id, taskId: b, removed: false, version: v };
    expect(await ok('unlink_file', unlinkArgs)).toEqual(removed);
    expect(await ok('unlink_file', unlinkArgs)).toEqual(removed);
    expect(await version()).toBe(v);
    await ok('attach_file', attach(original.file.id, [c, b]));
    await live.expectEvents([changedEvent(v + 1, [b, c])]);
  } finally { live.socket.close(); }
});

it('keeps committed link/unlink replays silent after later mutations', async () => {
  await seed(a, b); const { file } = await upload(), linkArgs = attach(file.id), unlinkArgs = unlink(file.id);
  const linked = await ok('attach_file', linkArgs), removed = await ok('unlink_file', unlinkArgs);
  const v = await version(), live = await watchChanges();
  try {
    expect(await ok('attach_file', linkArgs)).toEqual(linked);
    expect(await ok('unlink_file', unlinkArgs)).toEqual(removed);
    expect(await version()).toBe(v);
    await ok('attach_file', attach(file.id, [a]));
    await live.expectEvents([changedEvent(v + 1, [a])]);
  } finally { live.socket.close(); }
});

it('broadcasts publishUpload once for its task and keeps publish/upload replays silent', async () => {
  await seed(a, b); const args = uploadArgs(), v = await version(), live = await watchChanges();
  try {
    const uploaded = await ok('upload_file', args);
    expect(uploaded.taskIds).toEqual([a]); expect(uploaded.version).toBe(v + 1);
    const publishes = (await stub.transferObservations()).filter(entry => entry.action === 'publish');
    expect(publishes).toHaveLength(1);
    // An HTTP upload replay stops at reserveUpload. Exercise publishUpload's
    // committed-receipt branch as well, while observing the real Worker socket.
    const replay = await stub.publishUpload(publishes[0].detail, { issuer, sub: 'test-subject', email: actor, clientId: null, capabilities: ['supervisor:write', 'supervisor:read'] });
    expect(replay).toMatchObject({ outcome: 'committed', replay: true, receipt: uploaded });
    expect(await ok('upload_file', args)).toEqual(uploaded);
    expect(await version()).toBe(v + 1);
    await ok('attach_file', attach(uploaded.file.id));
    await live.expectEvents([changedEvent(v + 1, [a]), changedEvent(v + 2, [b])]);
  } finally { live.socket.close(); }
});

it('preserves the exact ordinary tools list with the flag disabled and rejects all three names as unknown', async () => {
  const enabled = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  for (const name of names) {
    const schema = enabled.result.tools.find(t => t.name === name);
    expect(schema.inputSchema.additionalProperties).toBe(false);
    expect(schema.outputSchema).toBeDefined();
  }
  await start(false);
  const disabled = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  expect(disabled.result.tools.map(t => t.name)).toEqual(ordinaryNames);
  const ordinary = enabled.result.tools.filter(t => ![...names, 'upload_file'].includes(t.name));
  const patch = ordinary.find(t => t.name === 'upsert_record').inputSchema.properties.patch.properties;
  expect(patch.attachmentCount).toEqual({ not: {} });
  delete patch.attachmentCount; // Reservation belongs only to the enabled feature.
  expect(disabled.result.tools).toEqual(ordinary);
  for (const name of names) {
    const response = await rpc(envelope(name, {}));
    expect(response.result.isError).toBe(true);
    expect(response.result.content[0].text).toMatch(/not found|unknown tool/i);
  }
  expect(await version()).toBe(0);
});

it('links and lists without R2 IO, then revokes download only through the unlinked task', async () => {
  await seed(a, b); const original = await upload(), id = original.file.id;
  const before = await stub.transferObservations(), records = await db.exec('SELECT * FROM records');
  expect(before.filter(o => o.action === 'put')).toHaveLength(1);
  const linked = await ok('attach_file', attach(id));
  expect(linked).toEqual({ file: original.file, taskIds: [a, b], version: original.version + 1 });
  for (const taskId of [a, b]) expect(await list(taskId)).toEqual({ files: [original.file], nextCursor: null, version: linked.version });
  expect(await ok('unlink_file', unlink(id))).toEqual({ fileId: id, taskId: a, removed: true, version: linked.version + 1 });
  expect((await list(a)).files).toEqual([]); expect((await list(b)).files).toEqual([original.file]);
  await noContentIO(before);
  expect((await download(a, id)).status).toBe(404);
  const response = await download(b, id);
  expect(response.status).toBe(200);
  const body = Buffer.from(await response.arrayBuffer());
  expect(body).toEqual(bytes); expect(sha(body)).toBe(original.file.sha256);
  expect(response.headers.get('x-content-sha256')).toBe(sha(bytes));
  expect(await db.exec('SELECT * FROM records')).toEqual(records);
});

it('last unlink atomically tombstones and retains R2, and attach cancels the unclaimed tombstone', async () => {
  await seed(a, b); const { file } = await upload(), before = await stub.transferObservations();
  await ok('unlink_file', unlink(file.id));
  expect((await db.exec('SELECT state,retention_deadline FROM files'))[0]).toMatchObject({ state: 'tombstoned', retention_deadline: expect.any(Number) });
  expect((await list(a)).files).toEqual([]); expect((await download(a, file.id)).status).toBe(404);
  await noContentIO(before);
  const linked = await ok('attach_file', attach(file.id));
  expect(linked.file.state).toBe('ready'); expect(linked.taskIds).toEqual([b]);
  expect((await db.exec('SELECT retention_deadline FROM files'))[0].retention_deadline).toBeNull();
  expect((await list(b)).files).toEqual([file]);
  await noContentIO(before);
});

it('returns file_deleting after the DO claims a tombstone and leaves content intact', async () => {
  await seed(a, b); const { file } = await upload(); await ok('unlink_file', unlink(file.id));
  const [{ retention_deadline }] = await db.exec('SELECT retention_deadline FROM files');
  await stub.setAttachmentNow(retention_deadline + 1); await stub.attachmentAlarmStep();
  const before = await snapshot();
  expect(await tool('attach_file', attach(file.id))).toEqual({ failed: true, value: { error: 'file_deleting' } });
  expect(await snapshot()).toEqual(before); expect((await bucket.list()).objects).toHaveLength(1);
});

it('replays original attach/unlink outcomes after later mutations without audit/version changes and rejects conflicting keys', async () => {
  await seed(a, b, c); const { file } = await upload();
  const args = attach(file.id, [c, b]), initialVersion = await version(), initialAudit = (await audits()).length;
  const linked = await ok('attach_file', args);
  expect(await version()).toBe(initialVersion + 1); expect(await audits()).toHaveLength(initialAudit + 2);
  expect((await audits()).slice(initialAudit).map(entry => entry.recordId)).toEqual([b, c]);
  expect(await ok('attach_file', { ...args, taskIds: [b, c] })).toEqual(linked);
  expect(await version()).toBe(linked.version); expect(await audits()).toHaveLength(initialAudit + 2);
  const remove = unlink(file.id), removed = await ok('unlink_file', remove);
  await ok('unlink_file', unlink(file.id, b)); await ok('unlink_file', unlink(file.id, c));
  const before = await snapshot();
  expect(await ok('attach_file', args)).toEqual(linked);
  expect(await ok('unlink_file', remove)).toEqual(removed);
  for (const [name, changed] of [['attach_file', { ...args, taskIds: [a] }], ['unlink_file', { ...remove, taskId: b }]]) {
    expect(await tool(name, changed)).toEqual({ failed: true, value: { error: 'idempotency_conflict' } });
  }
  expect(await snapshot()).toEqual(before);
});

it('audits every newly attached task with one version bump and stores replayable no-op receipts without audit/version changes', async () => {
  await seed(a, b, c); const { file } = await upload(), v = await version(), n = (await audits()).length;
  const args = attach(file.id, [a, b, c]), linked = await ok('attach_file', args);
  expect(linked).toEqual({ file, taskIds: [a, b, c], version: v + 1 });
  expect(await version()).toBe(v + 1);
  expect((await audits()).slice(n).map(entry => ({ taskId: entry.recordId, tool: entry.tool }))).toEqual([
    { taskId: b, tool: 'linkFile' }, { taskId: c, tool: 'linkFile' },
  ]);
  const unchanged = await snapshot();
  expect(await ok('attach_file', args)).toEqual(linked); expect(await snapshot()).toEqual(unchanged);

  const noopArgs = attach(file.id, [a, b, c]), noop = await ok('attach_file', noopArgs);
  expect(noop).toEqual(linked);
  expect(await version()).toBe(v + 1); expect(await audits()).toHaveLength(n + 2);
  const afterNoop = await snapshot();
  // No association is created, but a first-time no-op still commits a receipt.
  expect(afterNoop).toEqual({ ...unchanged, file_operations: expect.any(Array) });
  expect(afterNoop.file_operations).toHaveLength(unchanged.file_operations.length + 1);
  const operation = afterNoop.file_operations.find(row => row.idempotency_key === noopArgs.idempotencyKey);
  expect(operation).toMatchObject({ operation: 'link_file', status: 'committed' });
  expect(JSON.parse(operation.receipt)).toMatchObject(noop);
  expect(await ok('attach_file', noopArgs)).toEqual(noop); expect(await snapshot()).toEqual(afterNoop);
});

it('stores and replays removed:false without audit/version changes for a non-linked task', async () => {
  await seed(a, b); const { file } = await upload(), before = await snapshot(), v = await version();
  const args = unlink(file.id, b), result = await ok('unlink_file', args);
  expect(result).toEqual({ fileId: file.id, taskId: b, removed: false, version: v });
  expect(await version()).toBe(v); expect(await audits()).toEqual(before.audit.filter(entry => entry.changedFields === '["attachments"]'));
  const after = await snapshot();
  expect(after).toEqual({ ...before, file_operations: expect.any(Array) });
  expect(after.file_operations).toHaveLength(before.file_operations.length + 1);
  const operation = after.file_operations.find(row => row.idempotency_key === args.idempotencyKey);
  expect(operation).toMatchObject({ operation: 'unlink_file', status: 'committed' });
  expect(JSON.parse(operation.receipt)).toMatchObject({ removed: false, version: v });
  expect(await ok('unlink_file', args)).toEqual(result); expect(await snapshot()).toEqual(after);
});

it('audits and bumps once for each of two separate single-task unlink calls', async () => {
  await seed(a, b, c); const { file } = await upload();
  await ok('attach_file', attach(file.id, [a, b, c]));
  const v = await version(), n = (await audits()).length;
  for (const [index, taskId] of [b, c].entries()) {
    const args = unlink(file.id, taskId), removed = await ok('unlink_file', args);
    expect(removed).toEqual({ fileId: file.id, taskId, removed: true, version: v + index + 1 });
    expect(await version()).toBe(v + index + 1);
    const entries = (await audits()).slice(n);
    expect(entries.map(entry => ({ taskId: entry.recordId, tool: entry.tool }))).toEqual(
      [b, c].slice(0, index + 1).map(id => ({ taskId: id, tool: 'unlinkFile' })),
    );
    const beforeReplay = await snapshot();
    expect(await ok('unlink_file', args)).toEqual(removed); expect(await snapshot()).toEqual(beforeReplay);
  }
  expect(await version()).toBe(v + 2); expect(await audits()).toHaveLength(n + 2);
  expect((await list(a)).files).toEqual([file]);
});

it.each([
  ['attach_file', id => ({ ...attach(id), unexpected: true })],
  ['unlink_file', id => ({ ...unlink(id), unexpected: true })],
  ['unlink_file', id => ({ fileId: id, taskIds: [b, c], idempotencyKey: randomUUID() })],
  ['list_task_files', () => ({ taskId: a, unexpected: true })],
  ['attach_file', () => attach('bad-uuid')],
  ['unlink_file', () => unlink('bad-uuid')],
  ['attach_file', id => attach(id, [b], 'bad-uuid')],
  ['unlink_file', id => unlink(id, a, 'bad-uuid')],
  ['attach_file', id => attach(id, [])],
  ['attach_file', id => attach(id, Array.from({ length: 101 }, (_, i) => `synthetic:task-${i}`))],
  ['attach_file', id => attach(id, [b, b])],
  ['list_task_files', () => ({ taskId: a, limit: 0 })],
  ['list_task_files', () => ({ taskId: a, limit: 101 })],
  ['list_task_files', () => ({ taskId: a, cursor: 'x'.repeat(513) })],
])('rejects malformed %s arguments without mutation (%#)', async (name, args) => {
  await seed(a, b); const { file } = await upload(), before = await snapshot();
  expect(await tool(name, args(file.id))).toEqual({ failed: true, value: { error: 'invalid_arguments' } });
  expect(await snapshot()).toEqual(before);
});

it('rejects missing tasks/files atomically, including a mixed existing/missing task batch', async () => {
  await seed(a, b); const { file } = await upload(), before = await snapshot();
  for (const [name, args, error] of [
    ['attach_file', attach(file.id, [b, 'synthetic:missing']), 'record_not_found'],
    ['unlink_file', unlink(file.id, 'synthetic:missing'), 'record_not_found'],
    ['list_task_files', { taskId: 'synthetic:missing' }, 'record_not_found'],
    ['attach_file', attach(randomUUID()), 'file_not_found'],
    ['unlink_file', unlink(randomUUID()), 'file_not_found'],
  ]) expect(await tool(name, args)).toEqual({ failed: true, value: { error } });
  expect(await snapshot()).toEqual(before);
});

it('allows a reader to list and rejects writes before validation without mutation', async () => {
  await seed(a, b); const { file } = await upload(), before = await snapshot();
  expect((await list(a, {}, reader)).files).toEqual([file]);
  for (const [name, args] of [['attach_file', attach(file.id)], ['unlink_file', unlink(file.id)], ['attach_file', {}], ['unlink_file', {}]]) {
    expect(await tool(name, args, reader)).toEqual({ failed: true, value: { error: 'insufficient_scope' } });
  }
  expect(await snapshot()).toEqual(before);
});

it('paginates in stable file-ID order with task-bound authenticated cursors and no mutation', async () => {
  await seed(a, b); const files = [];
  for (let i = 0; i < 3; i++) files.push((await upload()).file);
  files.sort((x, y) => x.id.localeCompare(y.id));
  const before = await snapshot(), v = await version();
  expect((await list(a)).files).toEqual(files);
  const first = await list(a, { limit: 2 });
  expect(first).toEqual({ files: files.slice(0, 2), nextCursor: expect.any(String), version: v });
  expect(first.nextCursor.length).toBeLessThanOrEqual(512);
  expect(await list(a, { limit: 2, cursor: first.nextCursor })).toEqual({ files: files.slice(2), nextCursor: null, version: v });
  const tampered = first.nextCursor.slice(0, -1) + (first.nextCursor.endsWith('0') ? '1' : '0');
  for (const args of [{ taskId: a, cursor: tampered }, { taskId: b, cursor: first.nextCursor }, { taskId: a, cursor: 'invalid' }]) {
    expect(await tool('list_task_files', args)).toEqual({ failed: true, value: { error: 'invalid_arguments' } });
  }
  expect(await snapshot()).toEqual(before);
});

it('supports link tools in SDK batches while ordinary entries stay unchanged', async () => {
  await seed(a, b); const { file } = await upload();
  const result = await rpc([envelope('attach_file', attach(file.id), 1), envelope('list_task_files', { taskId: a, unknown: true }, 2), { jsonrpc: '2.0', id: 3, method: 'tools/list' }]);
  expect(result.find(r => r.id === 1).result.structuredContent.file).toEqual(file);
  expect(JSON.parse(result.find(r => r.id === 2).result.content[0].text)).toEqual({ error: 'invalid_arguments' });
  expect(result.find(r => r.id === 3).result.tools.map(t => t.name)).toEqual([...ordinaryNames, 'upload_file', ...names]);
});
