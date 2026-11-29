import { createHash, randomUUID } from 'node:crypto';
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { fixture, issuer, actor } from './fixture.mjs';
import { runtime } from './runtime.mjs';

const max = 2_097_152;
const audiences = { dashboard: ['attachment-dashboard'], mcp: ['attachment-mcp'] };
const identity = { issuer, sub: 'test-subject', email: actor, clientId: null, capabilities: ['supervisor:read', 'supervisor:write'] };
let keys, mf, base, stub, db, bucket, mcp, dashboard, reader;
beforeAll(async () => {
  keys = await fixture();
  mcp = await keys.token({ aud: audiences.mcp });
  dashboard = await keys.token({ aud: audiences.dashboard });
  reader = await keys.token({ aud: audiences.mcp, email: 'reader@example.invalid' });
});
async function start(options = {}) {
  await mf?.dispose();
  mf = await runtime(keys.jwks, {
    entry: './attachment-entry.ts', audiences: { '127.0.0.1': audiences },
    outboundService: () => { throw new Error('Unexpected outbound request'); },
    extraBindings: { ATTACHMENTS_ENABLED: 'true' }, ...options,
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
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function input(bytes = Buffer.from('Synthetic private attachment content'), overrides = {}) {
  return { taskId: 'synthetic:transfer', name: 'sample.txt', contentType: 'text/plain', size: bytes.length, sha256: digest(bytes), idempotencyKey: randomUUID(), dataBase64: bytes.toString('base64'), ...overrides };
}
const call = (args, id = 11) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'upload_file', arguments: args } });
async function rpc(body, { token = mcp, fault, stream = false, headers = {} } = {}) {
  const serialized = JSON.stringify(body);
  const response = await fetch(new URL('/mcp', base), {
    method: 'POST', headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json',
      ...(token ? { 'Cf-Access-Jwt-Assertion': token } : {}), ...(fault ? { 'x-test-transfer-fault': fault } : {}), ...headers },
    body: stream ? new ReadableStream({ start(c) { c.enqueue(Buffer.from(serialized)); c.close(); } }) : serialized,
    ...(stream ? { duplex: 'half' } : {}),
  });
  return { status: response.status, body: await response.json() };
}
async function upload(args, options) {
  const { status, body } = await rpc(call(args), options);
  return { status, failed: !!body.result?.isError, value: body.result ? JSON.parse(body.result.content[0].text) : body };
}
async function seed(taskId = 'synthetic:transfer') {
  const result = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'upsert_record', arguments: { id: taskId, expectedRev: 0, patch: { name: 'Synthetic task' } } } });
  expect(result.body.result.isError).not.toBe(true);
}
const rows = table => db.exec(`SELECT * FROM ${table}`);
const observations = () => stub.transferObservations();
const actions = async action => (await observations()).filter(row => row.action === action);
const pending = async () => (await rows('pending_uploads'))[0];
const version = async () => (await rows('store_state'))[0].version;
const attachmentAudits = () => db.exec("SELECT * FROM audit WHERE tool='publishUpload'");
async function empty() {
  for (const table of ['files', 'task_files', 'file_operations', 'pending_uploads', 'records', 'audit']) expect(await rows(table)).toEqual([]);
  expect((await bucket.list()).objects).toEqual([]);
  expect(await version()).toBe(0);
  expect(await observations()).toEqual([]);
}
function downloadUrl(fileId, taskId = 'synthetic:transfer') { return new URL(`/api/tasks/${encodeURIComponent(taskId)}/files/${fileId}/download`, base); }
async function downloaded(receipt, bytes) {
  const response = await fetch(downloadUrl(receipt.file.id), { headers: { 'Cf-Access-Jwt-Assertion': dashboard } });
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('application/octet-stream');
  expect(response.headers.get('content-disposition')).toMatch(/^attachment; filename="attachment"; filename\*=UTF-8''/);
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  expect(response.headers.get('content-security-policy')).toContain("default-src 'none'; sandbox");
  const content = Buffer.from(await response.arrayBuffer());
  expect(content.equals(bytes)).toBe(true);
  expect(response.headers.get('x-content-sha256')).toBe(digest(content));
}
async function oneCommit(receipt, bytes) {
  const p = await pending();
  expect(receipt.file.id).toBe(p.file_id); expect(receipt.operationId).toBe(p.operation_id);
  expect(receipt.taskIds).toEqual(['synthetic:transfer']);
  expect((await bucket.list()).objects).toHaveLength(1);
  expect(await rows('files')).toHaveLength(1); expect(await rows('task_files')).toHaveLength(1);
  expect(await rows('file_operations')).toHaveLength(1); expect(await attachmentAudits()).toHaveLength(1);
  expect(await version()).toBe(2); expect(p.state).toBe('resolved');
  expect((await rows('records'))[0]).toMatchObject({ rev: 1, checkedAt: null });
  await downloaded(receipt, bytes);
}
async function advanceLease() { const p = await pending(); await stub.setAttachmentNow(p.lease_expires_at + 1); return p; }

it.each(['length', 'stream'])('accepts exactly 2 MiB with %s and downloads identical bytes/hash through dashboard auth', async mode => {
  await seed(); const bytes = Buffer.alloc(max, 0x61), args = input(bytes);
  const before = await rows('records');
  const result = await upload(args, { stream: mode === 'stream' });
  expect(result.status).toBe(200); expect(result.failed).toBe(false);
  await oneCommit(result.value, bytes);
  expect(await rows('records')).toEqual(before);
  const reserve = (await actions('reserve'))[0].detail;
  expect(Object.keys(reserve).sort()).toEqual(['contentType', 'idempotencyKey', 'name', 'sha256', 'size', 'taskId']);
  expect((await actions('publish'))[0].detail.verified).toEqual({ size: max, sha256: args.sha256, contentType: 'text/plain', classification: 'download' });
  const snapshot = await fetch(new URL('/api/data.json', base), { headers: { 'Cf-Access-Jwt-Assertion': dashboard } }).then(r => r.text());
  expect(snapshot).not.toContain(args.dataBase64); expect(snapshot).not.toContain((await pending()).object_key);
  const updated = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'upsert_record', arguments: { id: args.taskId, expectedRev: 1, patch: { name: 'Changed after attachment' } } } });
  expect(updated.body.result.isError).not.toBe(true);
});

it.each([
  ['decoded +1, string body', 'actual', false], ['decoded +1, stream', 'actual', true],
  ['declared +1, string body', 'declared', false], ['declared +1, stream', 'declared', true],
])('rejects %s with upload-only HTTP 413 and no mutations', async (_label, mode, stream) => {
  const bytes = Buffer.alloc(mode === 'actual' ? max + 1 : 1, 0x62);
  const args = input(bytes, { size: mode === 'actual' ? max : max + 1 });
  if (mode === 'actual') expect(args.dataBase64.length).toBe(Buffer.alloc(max).toString('base64').length);
  expect(await upload(args, { stream })).toMatchObject({ status: 413, failed: true, value: { error: 'invalid_arguments' } });
  await empty();
});

it.each([
  ['invalid alphabet', { dataBase64: '!bad' }], ['noncanonical pad bits', { dataBase64: 'Zh==', size: 1 }],
  ['whitespace', { dataBase64: 'YQ==\n', size: 1 }], ['missing padding', { dataBase64: 'YQ', size: 1 }],
  ['empty', { dataBase64: '', size: 0 }], ['unknown property', { url: 'https://example.invalid/content' }],
  ['unsafe filename', { name: '../sample.txt' }],
])('returns HTTP 200 typed invalid_arguments for %s without mutation', async (_label, extra) => {
  expect(await upload(input(undefined, extra))).toEqual({ status: 200, failed: true, value: { error: 'invalid_arguments' } });
  await empty();
});

it.each([{ size: 1 }, { sha256: '0'.repeat(64) }])('rejects content mismatch %j before reservation', async extra => {
  expect(await upload(input(undefined, extra))).toEqual({ status: 200, failed: true, value: { error: 'content_mismatch' } });
  await empty();
});

it('rejects an upload batch entry and preserves ordinary entries, IDs, notifications and tools results', async () => {
  const ordinary = { jsonrpc: '2.0', id: 2, method: 'tools/list' };
  const expected = (await rpc(ordinary)).body;
  const schema = expected.result.tools.find(t => t.name === 'upload_file');
  expect(schema.inputSchema.additionalProperties).toBe(false);
  expect(schema.inputSchema.properties.size.maximum).toBe(max);
  expect(schema.outputSchema.required).toEqual(expect.arrayContaining(['file', 'taskIds', 'version', 'operationId']));
  const response = await rpc([ordinary, call(input(), 3), call({}, 5), call(input(Buffer.alloc(max + 1)), 6), { jsonrpc: '2.0', method: 'notifications/initialized' }, { ...ordinary, id: 4 }]);
  expect(response.status).toBe(200);
  expect(response.body).toHaveLength(5);
  expect(response.body.find(r => r.id === 2)).toEqual(expected);
  expect(response.body.find(r => r.id === 4)).toEqual({ ...expected, id: 4 });
  for (const id of [3, 5, 6]) {
    const rejected = response.body.find(r => r.id === id);
    expect(rejected.result.isError).toBe(true);
    expect(JSON.parse(rejected.result.content[0].text)).toEqual({ error: 'upload_batch_unsupported' });
  }
  await empty();
});

it('rejects unauthorized uploads before content validation and any R2/DO call', async () => {
  expect(await upload(input(Buffer.alloc(max + 1)), { token: reader })).toEqual({ status: 200, failed: true, value: { error: 'insufficient_scope' } });
  for (const [token, status] of [[undefined, 401], [dashboard, 403], [await keys.token({ aud: audiences.mcp, common_name: 'synthetic-service' }), 403]]) {
    expect((await rpc(call(input()), { token: token ?? '', headers: { Authorization: 'Bearer synthetic' } })).status).toBe(status);
  }
  for (const path of ['/mcp/', '/mcp/x', '/upload']) {
    const response = await fetch(new URL(path, base), { method: 'POST', body: JSON.stringify(call(input())), headers: { 'Cf-Access-Jwt-Assertion': mcp } });
    expect(response.status).toBe(403);
  }
  await empty();
});

it.each(['disabled', 'overlapping', 'split-host', 'invalid-dashboard'])('leaves ordinary MCP unchanged and attachments unavailable with %s configuration', async mode => {
  await start(mode === 'disabled' ? { extraBindings: {} } : { audiences: { '127.0.0.1': mode === 'overlapping' ? { dashboard: audiences.mcp, mcp: audiences.mcp } : mode === 'invalid-dashboard' ? { dashboard: [null], mcp: audiences.mcp } : { mcp: audiences.mcp } } });
  const tools = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  expect(tools.status).toBe(200);
  expect(tools.body.result.tools.some(t => t.name === 'upload_file')).toBe(false);
  expect(tools.body.result.tools.some(t => t.name === 'list_records')).toBe(true);
  expect((await rpc(call(input()))).body.result.isError).toBe(true);
  await empty();
});

it('recovers a lost PUT acknowledgement by HEAD and reuse of the original key, with one PUT and publish', async () => {
  await seed(); const bytes = Buffer.from('Synthetic lost PUT acknowledgement'), args = input(bytes);
  const first = await upload(args, { fault: 'put_after' });
  expect(first.value).toMatchObject({ error: 'upload_pending', retryable: true });
  const original = await advanceLease();
  expect((await bucket.list()).objects).toHaveLength(1);
  expect(await rows('task_files')).toHaveLength(0);
  expect((await actions('publish'))).toHaveLength(0);
  const retry = await upload(args);
  expect(retry.failed).toBe(false); expect(retry.value.file.id).toBe(original.file_id);
  expect((await pending()).object_key).toBe(original.object_key);
  expect(await actions('put')).toHaveLength(1); expect(await actions('head')).toHaveLength(1); expect(await actions('publish')).toHaveLength(1);
  await oneCommit(retry.value, bytes);
});

it.each(['publish_after', 'publish_after_unknown'])('preserves committed content and original receipt after %s, then same-key replay', async fault => {
  await seed(); const bytes = Buffer.from('Synthetic missing publish answer'), args = input(bytes);
  const first = await upload(args, { fault });
  const op = (await rows('file_operations'))[0], receipt = JSON.parse(op.receipt);
  expect(op.status).toBe('committed'); expect(await actions('status')).toHaveLength(1);
  if (fault === 'publish_after') expect(first.value).toEqual(receipt);
  else expect(first.value.error).toBe('upload_pending');
  const before = { audits: await rows('audit'), records: await rows('records'), version: await version() };
  const retry = await upload(args);
  expect(retry).toEqual({ status: 200, failed: false, value: receipt });
  expect(await actions('put')).toHaveLength(1); expect(await actions('publish')).toHaveLength(1); expect(await actions('delete')).toHaveLength(0);
  expect({ audits: await rows('audit'), records: await rows('records'), version: await version() }).toEqual(before);
  await oneCommit(receipt, bytes);
});

it('takes over when PUT never happened and writes to the same reserved key', async () => {
  await seed(); const bytes = Buffer.from('Synthetic pre-PUT failure'), args = input(bytes);
  expect((await upload(args, { fault: 'put_before' })).value.error).toBe('upload_pending');
  const original = await advanceLease();
  expect((await bucket.list()).objects).toHaveLength(0);
  const result = await upload(args);
  expect(result.failed).toBe(false);
  expect((await actions('put')).map(o => o.detail)).toEqual([original.object_key, original.object_key]);
  expect(await actions('head')).toHaveLength(1);
  await oneCommit(result.value, bytes);
});

it.each(['hash', 'size', 'missing-checksum'])('replaces a mismatching existing object (%s) with generation 2', async mismatch => {
  await seed(); const args = input();
  const { dataBase64, ...metadata } = args;
  const reserved = await stub.reserveUpload(metadata, identity);
  const original = await advanceLease();
  const wrong = Buffer.alloc(mismatch === 'size' ? args.size + 1 : args.size, 0x7a);
  await bucket.put(original.object_key, wrong, mismatch === 'missing-checksum' ? {} : { sha256: digest(wrong) });
  const result = await upload(args);
  expect(result.failed).toBe(false);
  const key = `files/v1/${original.file_id}/2`;
  expect(await pending()).toMatchObject({ object_key: key, generation: 2, state: 'resolved' });
  expect((await rows('files'))[0]).toMatchObject({ object_key: key, generation: 2, state: 'ready' });
  expect(await actions('put')).toEqual([{ action: 'put', detail: key }]);
  expect(await actions('publish')).toHaveLength(1); expect(await actions('delete')).toHaveLength(0);
  expect(await rows('object_tombstones')).toMatchObject([{ object_key: original.object_key, generation: 1, state: 'deleting', status: 'claimed' }]);
  expect(Buffer.from(await (await bucket.get(original.object_key)).arrayBuffer())).toEqual(wrong);
  await downloaded(result.value, Buffer.from(dataBase64, 'base64'));
  await stub.runGCAlarm();
  expect(await bucket.head(original.object_key)).toBeNull();
  expect(await rows('object_tombstones')).toMatchObject([{ status: 'swept', state: 'deleted' }]);
  expect(reserved.reservation.generation).toBe(1);
});

it.each(['publish_before', 'publish_unknown', 'publish_typed_unknown'])('keeps object and row for unresolved %s without a blind delete', async fault => {
  await seed(); const args = input();
  const result = await upload(args, { fault });
  expect(result.value).toMatchObject({ error: 'upload_pending', retryable: true });
  const original = await pending();
  expect(original.state).toBe('prepared'); expect((await bucket.list()).objects).toHaveLength(1);
  expect(await rows('files')).toHaveLength(0); expect(await rows('task_files')).toHaveLength(0);
  expect(await attachmentAudits()).toHaveLength(0); expect(await version()).toBe(1);
  expect(await actions('delete')).toHaveLength(0); expect(await actions('status')).toHaveLength(1);
  await advanceLease();
  const recovered = await upload(args);
  expect(recovered.failed).toBe(false); expect(recovered.value.file.id).toBe(original.file_id);
  expect(await actions('put')).toHaveLength(1);
  await oneCommit(recovered.value, Buffer.from(args.dataBase64, 'base64'));
});

it.each(['reject', 'reject_delete_failed'])('deletes only a confirmed fenced rejection (%s), retaining cleanup inventory', async fault => {
  await seed(); const args = input();
  expect((await upload(args, { fault })).value.error).toBe('record_not_found');
  const p = await pending(); expect(p.state).toBe('rejected');
  expect((await rows('file_operations'))[0].status).toBe('rejected');
  expect(await actions('delete')).toEqual([{ action: 'delete', detail: p.object_key }]);
  expect((await bucket.list()).objects).toHaveLength(fault === 'reject' ? 0 : 1);
  expect(await rows('files')).toHaveLength(0); expect(await rows('task_files')).toHaveLength(0);
  expect(await attachmentAudits()).toHaveLength(0); expect(await version()).toBe(1);
  await advanceLease();
  expect((await upload(args)).value.error).toBe('record_not_found');
  expect(await actions('put')).toHaveLength(1); expect(await actions('delete')).toHaveLength(1);
});

it('serializes same-key callers and rejects conflicting fingerprints without another PUT', async () => {
  await seed(); const args = input();
  const results = await Promise.all([upload(args), upload(args)]);
  expect(results.some(r => !r.failed)).toBe(true);
  for (const r of results.filter(r => r.failed)) expect(r.value.error).toBe('lease_held');
  const receipt = (await upload(args)).value;
  expect((await upload({ ...args, name: 'different.txt' })).value.error).toBe('idempotency_conflict');
  expect(await actions('put')).toHaveLength(1); expect(await actions('delete')).toHaveLength(0);
  await oneCommit(receipt, Buffer.from(args.dataBase64, 'base64'));
});

it('uses real conditional R2 PUT: sequential and concurrent duplicates preserve exactly the winner and checksum', async () => {
  // Use the same real workerd binding/API shape as transferUpload, not a fake bucket.
  const values = [Buffer.from('synthetic winner A'), Buffer.from('synthetic contender B')];
  const put = (key, bytes) => bucket.put(key, bytes, { sha256: digest(bytes), onlyIf: { etagDoesNotMatch: '*' } });
  const first = await put('synthetic/sequential', values[0]);
  expect(first).not.toBeNull(); expect(await put('synthetic/sequential', values[1])).toBeNull();
  const result = await Promise.all(values.map(bytes => put('synthetic/race', bytes)));
  expect(result.filter(Boolean)).toHaveLength(1);
  const winner = values[result.findIndex(Boolean)];
  const head = await bucket.head('synthetic/race');
  expect(head.size).toBe(winner.length); expect(Buffer.from(head.checksums.sha256).toString('hex')).toBe(digest(winner));
  expect(Buffer.from(await (await bucket.get('synthetic/race')).arrayBuffer()).equals(winner)).toBe(true);
  expect(Buffer.from(await (await bucket.get('synthetic/sequential')).arrayBuffer()).equals(values[0])).toBe(true);
});

it('guards every raw download by dashboard audience, read scope, current link, committed state and content availability', async () => {
  await seed(); const bytes = Buffer.from('<script>synthetic active content</script>');
  const result = await upload(input(bytes, { name: 'synthetic "content".html', contentType: 'text/html' }));
  expect(result.failed).toBe(false); await downloaded(result.value, bytes);
  const url = downloadUrl(result.value.file.id);
  for (const [token, status] of [[undefined, 401], [mcp, 403]]) {
    expect((await fetch(url, { headers: token ? { 'Cf-Access-Jwt-Assertion': token } : {} })).status).toBe(status);
  }
  const read = await keys.token({ aud: audiences.dashboard, email: 'reader@example.invalid' });
  expect((await fetch(url, { headers: { 'Cf-Access-Jwt-Assertion': read } })).status).toBe(200);
  expect((await fetch(downloadUrl(result.value.file.id, 'missing:task'), { headers: { 'Cf-Access-Jwt-Assertion': dashboard } })).status).toBe(404);
  await stub.unlinkFile({ fileId: result.value.file.id, taskId: 'synthetic:transfer', idempotencyKey: randomUUID() }, identity);
  expect((await fetch(url, { headers: { 'Cf-Access-Jwt-Assertion': dashboard } })).status).toBe(404);
  await stub.linkFile({ fileId: result.value.file.id, taskIds: ['synthetic:transfer'], idempotencyKey: randomUUID() }, identity);
  await bucket.delete((await pending()).object_key);
  expect((await fetch(url, { headers: { 'Cf-Access-Jwt-Assertion': dashboard } })).status).toBe(503);
});

it('lets a writer without read complete and replay upload while denying raw download', async () => {
  await start({ permissions: ['supervisor:write'] });
  await seed(); const args = input(), result = await upload(args);
  expect(result.failed).toBe(false); expect((await upload(args)).value).toEqual(result.value);
  expect((await fetch(downloadUrl(result.value.file.id), { headers: { 'Cf-Access-Jwt-Assertion': dashboard } })).status).toBe(403);
  expect(await actions('put')).toHaveLength(1);
});

it.each(['late_match', 'late_mismatch'])('verifies the conditional PUT winner after a late writer (%s), without overwriting or deleting', async fault => {
  await seed(); const bytes = Buffer.from('Synthetic late writer'), args = input(bytes);
  const result = await upload(args, { fault });
  expect(await actions('head')).toHaveLength(1); expect(await actions('delete')).toHaveLength(0);
  expect((await bucket.list()).objects).toHaveLength(1);
  if (fault === 'late_match') {
    expect(result.failed).toBe(false); await oneCommit(result.value, bytes);
  } else {
    expect(result.value.error).toBe('upload_pending');
    expect(await actions('publish')).toHaveLength(0);
    expect(await rows('files')).toHaveLength(0); expect((await pending()).state).toBe('prepared');
    expect(Buffer.from(await (await bucket.get((await pending()).object_key)).arrayBuffer())).toEqual(Buffer.from('z'));
  }
});

it.each(['key', 'generation', 'fence'])('retains content/inventory if a delete_reserved response has the wrong %s', async part => {
  await seed(); const args = input();
  expect((await upload(args, { fault: `disposition_${part}` })).value.error).toBe('invalid_arguments');
  expect(await actions('delete')).toHaveLength(0); expect((await bucket.list()).objects).toHaveLength(1);
  expect((await pending()).state).toBe('prepared'); expect(await rows('files')).toHaveLength(0);
  expect(await attachmentAudits()).toHaveLength(0); expect(await version()).toBe(1);
});
