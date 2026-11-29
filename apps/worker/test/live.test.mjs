import { afterAll, beforeAll, expect, it } from 'vitest';
import { fixture, actor, issuer } from './fixture.mjs';
import { runtime } from './runtime.mjs';
let keys, mf, owner, service;
beforeAll(async () => {
  keys = await fixture(); owner = await keys.token();
  service = await keys.token({ aud: 'import-audience', email: undefined, sub: '', common_name: 'test-service.access' });
  mf = await runtime(keys.jwks, { audiences: Object.fromEntries(Object.entries({ '127.0.0.1': ['test-audience', 'import-audience'], 'dashboard.example.com': ['dashboard-aud', 'import-audience'], 'mcp.example.com': ['live-aud'] }).map(([host, auds]) => [host, { dashboard: auds, mcp: auds }])) });
});
afterAll(async () => { await mf?.dispose(); });
const headers = assertion => ({ 'Cf-Access-Jwt-Assertion': assertion });
const read = () => mf.dispatchFetch('http://127.0.0.1/api/data.json', { headers: headers(owner) }).then(r => r.json());
async function call(name, args, assertion = owner) {
  const res = await mf.dispatchFetch('http://127.0.0.1/mcp', { method: 'POST', headers: { ...headers(assertion), 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  const body = await res.json();
  if (body.result.isError && body.result.content[0].text.startsWith('MCP error')) return { error: 'invalid_arguments' };
  return JSON.parse(body.result.content[0].text);
}
async function ws() {
  const response = await mf.dispatchFetch('http://127.0.0.1/api/ws', { headers: { ...headers(owner), Upgrade: 'websocket' } });
  expect(response.status).toBe(101);
  const socket = response.webSocket, events = [];
  socket.addEventListener('message', event => events.push(event.data === 'pong' ? 'pong' : JSON.parse(event.data)));
  socket.accept();
  await tick(); return { socket, events };
}
const tick = () => new Promise(resolve => setTimeout(resolve, 25));
it('record query uses the same authenticated asset boundary as root', async () => {
  for (const path of ['/', '/?record=sample-a%3Abrowser-0', '/?record=%3Cscript%3E']) {
    const denied = await mf.dispatchFetch(`http://127.0.0.1${path}`);
    // Access owns the outer 302; the Worker itself fails closed with JSON 401.
    expect(denied.status).toBe(401);
    expect(await denied.json()).toEqual({ error: 'forbidden' });
    const allowed = await mf.dispatchFetch(`http://127.0.0.1${path}`, { headers: headers(owner) });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('Content-Type')).toContain('text/html');
    expect(await allowed.text()).toBe(await (await mf.dispatchFetch('http://127.0.0.1/', { headers: headers(owner) })).text());
  }
});
it('hibernation websocket broadcasts committed upsert/check only, version persists and ping auto-responds', async () => {
  const { socket, events } = await ws();
  const initial = (await read()).version;
  const id = 'sample:ws';
  await call('upsert_record', { id, expectedRev: 0, patch: { name: 'WS' } });
  await call('check_record', { id, expectedRev: 1, source: 'manual', result: 'claim' });
  await tick();
  expect(events.filter(e => e.version > initial)).toEqual([{ type: 'changed', version: initial + 1, ids: [id] }, { type: 'changed', version: initial + 2, ids: [id] }]);
  const count = events.length;
  expect((await call('upsert_record', { id, expectedRev: 0, patch: {} })).error).toBe('rev_conflict');
  expect((await call('upsert_record', { id, expectedRev: 2, patch: { checkedAt: null } })).error).toBe('checkedAt_requires_check_tool');
  await tick(); expect(events).toHaveLength(count);
  socket.send('ping'); await tick(); expect(events.at(-1)).toBe('pong');
  expect((await read()).version).toBe(initial + 2);
  socket.close();
});
it('websocket upgrade uses JSON 401/403 identity authorization and rejects invalid JWT', async () => {
  for (const [token, status] of [[undefined, 401], [await keys.token({ email: 'wrong@example.invalid' }), 403], [await keys.token({ aud: 'wrong' }), 403], [service, 403]]) {
    const response = await mf.dispatchFetch('http://127.0.0.1/api/ws', { headers: { Upgrade: 'websocket', ...(token ? headers(token) : {}) } });
    expect(response.status).toBe(status); expect(response.headers.get('Content-Type')).toContain('application/json');
    expect(response.headers.has('Location')).toBe(false); expect(await response.json()).toEqual({ error: 'forbidden' });
  }
});
it('audiences are bound to the exact request hostname, never trusted from forwarded headers', async () => {
  for (const [host, aud, status] of [['dashboard.example.com', 'dashboard-aud', 200], ['mcp.example.com', 'live-aud', 200], ['dashboard.example.com', 'live-aud', 403], ['mcp.example.com', 'dashboard-aud', 403], ['evil.invalid', 'dashboard-aud', 403]]) {
    const response = await mf.dispatchFetch(`https://${host}/api/data.json`, { headers: { ...headers(await keys.token({ aud })), 'X-Forwarded-Host': 'dashboard.example.com' } });
    expect(response.status).toBe(status);
  }
});
it('removed import route is unavailable and cannot change data', async () => {
  const before = await read();
  const response = await mf.dispatchFetch('http://127.0.0.1/api/import', { headers: headers(owner) });
  expect(response.status).toBe(404);
  expect((await read()).version).toBe(before.version);
});
it('migrates a pre-relationship SQLite store without changing records/audit/version and persists edges across restarts', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const persist = mkdtempSync(join(tmpdir(), 'sv32-persist-'));
  let instance;
  const rpc = async (name, args) => {
    const res = await instance.dispatchFetch('http://127.0.0.1/mcp', { method: 'POST', headers: { ...headers(owner), 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    return JSON.parse((await res.json()).result.content[0].text);
  };
  try {
    instance = await runtime(keys.jwks, { persist });
    const id = 'sample:persistent';
    await rpc('upsert_record', { id, expectedRev: 0, patch: { name: 'Persistent', requestedFrom: [{ issuer, sub: 'test-subject' }] } });
    const checked = await rpc('check_record', { id, expectedRev: 1, source: 'manual', result: 'Persisted check' });
    const legacy = await storage(instance);
    const originalRows = await legacy.exec('SELECT * FROM records ORDER BY id');
    const originalAudit = await legacy.exec('SELECT * FROM audit ORDER BY seq');
    const originalColumns = await legacy.exec('PRAGMA table_info(audit)');
    await legacy.exec('DROP TABLE task_relationships');
    expect(await legacy.exec("SELECT name FROM sqlite_master WHERE name = 'task_relationships'")).toEqual([]);
    await instance.dispose(); instance = await runtime(keys.jwks, { persist });
    expect(await rpc('get_record', { id })).toEqual(checked);
    expect(await rpc('get_audit', { recordId: id })).toHaveLength(2);
    const data = await instance.dispatchFetch('http://127.0.0.1/api/data.json', { headers: headers(owner) }).then(r => r.json());
    expect(data.version).toBe(2);
    expect(data.records[0]).toMatchObject({ id, rev: 2, checkedAt: checked.checkedAt, waitingOnYou: true, relationships: [] });
    const migrated = await storage(instance);
    expect(await migrated.exec('SELECT * FROM records ORDER BY id')).toEqual(originalRows);
    expect(await migrated.exec('SELECT * FROM audit ORDER BY seq')).toEqual(originalAudit);
    expect(await migrated.exec('PRAGMA table_info(audit)')).toEqual(originalColumns);
    expect(await migrated.exec('SELECT * FROM task_relationships')).toEqual([]);
    expect(await rpc('upsert_record', { id, expectedRev: 0, patch: {} })).toEqual({ error: 'rev_conflict', currentRev: 2 });
    const other = `${id}-other`;
    await rpc('upsert_record', { id: other, expectedRev: 0, patch: {} });
    await rpc('add_task_relationship', relate(id, other));
    const linkedAudit = await migrated.exec('SELECT * FROM audit ORDER BY seq');
    await instance.dispose(); instance = await runtime(keys.jwks, { persist });
    expect(await rpc('get_record', { id })).toEqual(checked);
    expect(await rpc('list_task_relationships', { taskId: id })).toEqual([view('relates_to', 'relates_to', other)]);
    const restarted = await storage(instance);
    expect(await restarted.exec('SELECT * FROM audit ORDER BY seq')).toEqual(linkedAudit);
    expect(await restarted.exec('SELECT version FROM store_state')).toEqual([{ version: 4 }]);
  } finally { await instance?.dispose(); rmSync(persist, { recursive: true, force: true }); }
});
it('two independent verified viewers receive private projections of the same store', async () => {
  const second = await keys.token({ sub: 'second-subject', email: 'READER@example.invalid' });
  const rows = [
    ['first', { requestedFrom: [{ issuer, sub: 'test-subject' }] }, true, false],
    ['second', { requestedFrom: [{ issuer, sub: 'second-subject' }] }, false, true],
    ['email', { requestedFrom: [{ email: 'OWNER@EXAMPLE.INVALID' }] }, true, false],
    ['conflict', { requestedFrom: [{ issuer, sub: 'second-subject', email: actor }] }, false, true],
    ['scoped', { requestedFrom: [{ issuer: 'https://other.cloudflareaccess.com', sub: 'test-subject', email: actor }] }, false, false],
    ['case', { requestedFrom: [{ issuer, sub: 'TEST-SUBJECT', email: actor }] }, false, false],
    ['missing', { waitingOn: 'Viewer', nextAction: { isViewer: true } }, false, false],
    ...['done', 'paused', 'deferred', 'backlog'].map(state => [state, { state, requestedFrom: [{ issuer, sub: 'test-subject' }, { email: 'reader@example.invalid' }] }, false, false]),
  ];
  for (const [id, patch] of rows) expect((await call('upsert_record', { id: `identity:${id}`, expectedRev: 0, patch })).rev).toBe(1);
  const snapshots = [];
  for (const token of [owner, second]) {
    const response = await mf.dispatchFetch('http://127.0.0.1/api/data.json?sub=test-subject&email=' + actor, { headers: { ...headers(token), 'Cf-Access-Authenticated-User-Email': actor, 'X-Subject': 'test-subject' } });
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    snapshots.push(await response.json());
  }
  for (const [id, , first, second] of rows) {
    expect(snapshots[0].records.find(r => r.id === `identity:${id}`).waitingOnYou).toBe(first);
    expect(snapshots[1].records.find(r => r.id === `identity:${id}`).waitingOnYou).toBe(second);
    expect((await call('get_record', { id: `identity:${id}` })).data).not.toHaveProperty('waitingOnYou');
  }
  for (const requestedFrom of [null, {}, [{ email: 'invalid' }], [{ sub: 'unscoped' }], [{ issuer, sub: '', email: actor }]]) {
    expect(await call('upsert_record', { id: 'identity:invalid', expectedRev: 0, patch: { requestedFrom } })).toHaveProperty('error');
  }
  expect(await call('get_audit', { recordId: 'identity:invalid' })).toEqual([]);
  expect(await call('upsert_record', { id: 'identity:spoof', expectedRev: 0, patch: { waitingOnYou: true } })).toHaveProperty('error');
  // Presentation does not grant write capability to the second viewer.
  const denied = await mf.dispatchFetch('http://127.0.0.1/mcp', { method: 'POST', headers: { ...headers(second), 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'upsert_record', arguments: { id: 'identity:second', expectedRev: 1, patch: {} } } }) }).then(r => r.json());
  expect(JSON.parse(denied.result.content[0].text).error).toBe('insufficient_scope');
});
it('absent and malformed host configuration fail closed without a fallback', async () => {
  for (const ACCESS_AUDS of ['', 'null', '{}', '{"127.0.0.1":[]}', '{"127.0.0.1":[null]}']) {
    const instance = await runtime(keys.jwks, { extraBindings: { ACCESS_AUDS } });
    try { expect((await instance.dispatchFetch('http://127.0.0.1/api/data.json', { headers: headers(owner) })).status).toBe(403); }
    finally { await instance.dispose(); }
  }
});

const storage = instance => instance.unsafeGetDurableObjectStorage('', 'SupervisorStore', { name: 'supervisor-store-v1' });
const relate = (fromTaskId, toTaskId, type = 'relates_to') => ({ type, fromTaskId, toTaskId });
const listRelationships = taskId => call('list_task_relationships', { taskId });
const view = (type, perspective, id, name = id, state = 'verification') => ({ type, perspective, otherTask: { id, name, state } });

it('deletes one record with one audit/version/live event, preserves other rows and recreates at rev 1 with history', async () => {
  const id = 'delete:success', other = 'delete:untouched';
  for (const taskId of [id, other]) {
    await call('upsert_record', { id: taskId, expectedRev: 0, patch: { name: taskId, custom: { preserved: true } } });
    await call('check_record', { id: taskId, expectedRev: 1, source: 'manual', result: 'Existing check' });
  }
  const sql = await storage(mf);
  const otherRows = await sql.exec('SELECT * FROM records WHERE id <> ? ORDER BY id', id);
  const allAudit = await sql.exec('SELECT * FROM audit ORDER BY seq');
  const history = await call('get_audit', { recordId: id });
  const version = (await read()).version;
  const { socket, events } = await ws();
  const count = events.length;
  try {
    expect(await call('delete_record', { id, expectedRev: 2 })).toEqual({ deleted: true, id, fromRev: 2 });
    expect(await call('get_record', { id })).toEqual({ error: 'record_not_found' });
    expect(await call('list_records', { prefix: id })).toEqual([]);
    const snapshot = await read();
    expect(snapshot.records.some(record => record.id === id)).toBe(false);
    expect(snapshot.version).toBe(version + 1);
    expect(await sql.exec('SELECT * FROM records WHERE id <> ? ORDER BY id', id)).toEqual(otherRows);
    const afterAudit = await sql.exec('SELECT * FROM audit ORDER BY seq');
    expect(afterAudit.slice(0, -1)).toEqual(allAudit);
    expect(afterAudit).toHaveLength(allAudit.length + 1);
    const deletedAudit = {
      seq: expect.any(Number), at: expect.any(String), actor, clientId: null, source: null,
      tool: 'delete_record', recordId: id, fromRev: 2, toRev: 0, changedFields: ['deleted'], note: null,
    };
    expect(await call('get_audit', { recordId: id })).toEqual([deletedAudit, ...history]);
    await tick();
    expect(events.slice(count)).toEqual([{ type: 'changed', version: version + 1, ids: [id] }]);
    expect(await call('delete_record', { id, expectedRev: 2 })).toEqual({ error: 'record_not_found' });
    await tick();
    expect(events).toHaveLength(count + 1);
    expect((await read()).version).toBe(version + 1);
    expect(await sql.exec('SELECT * FROM audit ORDER BY seq')).toEqual(afterAudit);
    const fresh = await call('upsert_record', { id, expectedRev: 0, patch: { name: 'Fresh record' } });
    expect(fresh).toEqual({ id, data: { name: 'Fresh record' }, rev: 1, checkedAt: null, updatedAt: expect.any(String) });
    const recreatedHistory = await call('get_audit', { recordId: id });
    expect(recreatedHistory).toEqual([
      expect.objectContaining({ tool: 'upsert_record', recordId: id, fromRev: 0, toRev: 1 }), deletedAudit, ...history,
    ]);
    expect(await sql.exec('SELECT * FROM records WHERE id <> ? ORDER BY id', id)).toEqual(otherRows);
  } finally { socket.close(); }
});

it.each(['wrong revision', 'missing zero revision', 'missing nonzero revision', 'read-only', 'extra field'])('rejects delete with %s without writes, audit, version or live events', async reason => {
  const id = `delete:rejected:${reason}`;
  const missing = reason.startsWith('missing');
  if (!missing) await call('upsert_record', { id, expectedRev: 0, patch: { name: 'Preserved' } });
  const sql = await storage(mf);
  const records = await sql.exec('SELECT * FROM records ORDER BY id');
  const audits = await sql.exec('SELECT * FROM audit ORDER BY seq');
  const before = await read();
  const assertion = reason === 'read-only' ? await keys.token({ email: 'reader@example.invalid', scope: 'supervisor:write' }) : owner;
  const args = { id, expectedRev: reason === 'wrong revision' || reason === 'missing zero revision' ? 0 : 1, ...(reason === 'extra field' ? { extra: true } : {}) };
  const expected = reason === 'wrong revision' ? { error: 'rev_conflict', currentRev: 1 }
    : { error: missing ? 'record_not_found' : reason === 'read-only' ? 'insufficient_scope' : 'invalid_arguments' };
  const { socket, events } = await ws();
  const count = events.length;
  try {
    expect(await call('delete_record', args, assertion)).toEqual(expected);
    if (reason === 'extra field') {
      const ns = await mf.getDurableObjectNamespace('STORE');
      const stub = ns.get(ns.idFromName('supervisor-store-v1'));
      expect(JSON.parse(await stub.call('delete_record', args, { issuer, sub: 'test-subject', email: actor, clientId: null, capabilities: ['supervisor:write'] }))).toEqual({ error: { error: 'invalid_arguments' } });
    }
    expect(await sql.exec('SELECT * FROM records ORDER BY id')).toEqual(records);
    expect(await sql.exec('SELECT * FROM audit ORDER BY seq')).toEqual(audits);
    expect(await read()).toEqual({ ...before, generatedAt: expect.any(String) });
    await tick(); expect(events).toHaveLength(count);
  } finally { socket.close(); }
});

it.each([['blocks', 'from'], ['blocks', 'to'], ['relates_to', 'from'], ['relates_to', 'to']])('blocks deletion of a %s %s endpoint until its relationship is removed', async (type, endpoint) => {
  const a = `delete:relationship:${type}:${endpoint}:a`, b = `delete:relationship:${type}:${endpoint}:b`;
  for (const id of [a, b]) await call('upsert_record', { id, expectedRev: 0, patch: { name: id } });
  const edge = relate(a, b, type), id = endpoint === 'from' ? a : b;
  await call('add_task_relationship', edge);
  const sql = await storage(mf);
  const records = await sql.exec('SELECT * FROM records ORDER BY id');
  const audits = await sql.exec('SELECT * FROM audit ORDER BY seq');
  const edges = await sql.exec('SELECT * FROM task_relationships ORDER BY kind, from_id, to_id');
  const before = await read();
  const { socket, events } = await ws();
  const count = events.length;
  try {
    expect(await call('delete_record', { id, expectedRev: 0 })).toEqual({ error: 'rev_conflict', currentRev: 1 });
    expect(await call('delete_record', { id, expectedRev: 1 })).toEqual({ error: 'record_has_relationships' });
    expect(await sql.exec('SELECT * FROM records ORDER BY id')).toEqual(records);
    expect(await sql.exec('SELECT * FROM audit ORDER BY seq')).toEqual(audits);
    expect(await sql.exec('SELECT * FROM task_relationships ORDER BY kind, from_id, to_id')).toEqual(edges);
    expect(await read()).toEqual({ ...before, generatedAt: expect.any(String) });
    await tick(); expect(events).toHaveLength(count);
    expect(await call('remove_task_relationship', edge)).toEqual({ removed: true });
    expect(await call('delete_record', { id, expectedRev: 1 })).toEqual({ deleted: true, id, fromRev: 1 });
    expect(await sql.exec('SELECT * FROM records WHERE id <> ? ORDER BY id', id)).toEqual(records.filter(record => record.id !== id));
  } finally { socket.close(); }
});

it('parallel symmetric adds canonicalize by binary order with one row, version, audit pair and committed invalidation', async () => {
  // UTF-16 order differs from SQLite UTF-8 BINARY order for these two IDs.
  const a = 'relationship:parallel:\ue000', b = 'relationship:parallel:\u{10000}';
  const original = [];
  for (const id of [a, b]) {
    await call('upsert_record', { id, expectedRev: 0, patch: { name: id, state: 'review', relatedRecords: ['legacy'], extra: true } });
    original.push(await call('check_record', { id, expectedRev: 1, result: 'Existing check', source: 'api' }));
  }
  const sql = await storage(mf);
  const auditBefore = await sql.exec('SELECT * FROM audit ORDER BY seq');
  const auditColumns = await sql.exec('PRAGMA table_info(audit)');
  const version = (await read()).version;
  const { socket, events } = await ws();
  try {
    const results = await Promise.all([call('add_task_relationship', relate(b, a)), call('add_task_relationship', relate(a, b))]);
    expect(results.map(r => r.created).sort()).toEqual([false, true]);
    for (const result of results) expect(result.relationship).toEqual(relate(a, b));
    expect(await sql.exec('SELECT * FROM task_relationships WHERE from_id = ? OR to_id = ?', a, a)).toEqual([
      { kind: 'relates_to', from_id: a, to_id: b, created_by: actor, created_at: expect.any(String) },
    ]);
    expect((await read()).version).toBe(version + 1);
    const audits = (await sql.exec('SELECT * FROM audit ORDER BY seq')).slice(auditBefore.length);
    expect(audits).toHaveLength(2);
    for (const [id, other] of [[a, b], [b, a]]) {
      expect(audits.find(row => row.recordId === id)).toMatchObject({ actor, clientId: null, source: null, tool: 'add_task_relationship', fromRev: 2, toRev: 2, changedFields: '["relationships"]', note: `relates_to:${other}` });
    }
    expect(await sql.exec('PRAGMA table_info(audit)')).toEqual(auditColumns);
    for (const [index, id] of [a, b].entries()) expect(await call('get_record', { id })).toEqual(original[index]);
    const snapshot = await read();
    expect(snapshot.schemaVersion).toBe(1);
    expect(snapshot.records.find(r => r.id === a).relationships).toEqual([view('relates_to', 'relates_to', b, b, 'review')]);
    expect(await listRelationships(b)).toEqual([view('relates_to', 'relates_to', a, a, 'review')]);
    await tick();
    expect(events.filter(e => e.version > version)).toEqual([{ type: 'changed', version: version + 1, ids: [a, b] }]);
  } finally { socket.close(); }
});

it('repeated add/remove are silent no-ops; removal is immediately visible from both endpoints and snapshot', async () => {
  const a = 'relationship:retry:a', b = 'relationship:retry:b';
  for (const id of [a, b]) await call('upsert_record', { id, expectedRev: 0, patch: {} });
  const sql = await storage(mf);
  const { socket, events } = await ws();
  const initial = (await read()).version;
  const baseline = (await sql.exec('SELECT * FROM audit')).length;
  try {
    expect((await call('add_task_relationship', relate(a, b))).created).toBe(true);
    await tick();
    const count = events.length;
    for (const args of [relate(a, b), relate(b, a)]) expect((await call('add_task_relationship', args)).created).toBe(false);
    await tick();
    expect(events).toHaveLength(count);
    expect((await read()).version).toBe(initial + 1);
    expect(await sql.exec('SELECT * FROM audit')).toHaveLength(baseline + 2);
    expect(await call('remove_task_relationship', relate(b, a))).toEqual({ removed: true });
    expect(await listRelationships(a)).toEqual([]);
    expect(await listRelationships(b)).toEqual([]);
    const snapshot = await read();
    for (const id of [a, b]) expect(snapshot.records.find(r => r.id === id).relationships).toEqual([]);
    expect(await sql.exec('SELECT * FROM task_relationships WHERE from_id = ? OR to_id = ?', a, a)).toEqual([]);
    await tick();
    const afterRemove = events.length;
    for (const args of [relate(a, b), relate(b, a)]) expect(await call('remove_task_relationship', args)).toEqual({ removed: false });
    await tick();
    expect(events).toHaveLength(afterRemove);
    expect((await read()).version).toBe(initial + 2);
    const audit = await sql.exec('SELECT * FROM audit ORDER BY seq');
    expect(audit).toHaveLength(baseline + 4);
    expect(audit.slice(-2).map(row => [row.tool, row.recordId, row.fromRev, row.toRev, row.changedFields, row.note])).toEqual([
      ['remove_task_relationship', b, 1, 1, '["relationships"]', `relates_to:${a}`],
      ['remove_task_relationship', a, 1, 1, '["relationships"]', `relates_to:${b}`],
    ]);
    expect(events.filter(e => e.version > initial)).toEqual([
      { type: 'changed', version: initial + 1, ids: [a, b] },
      { type: 'changed', version: initial + 2, ids: [a, b] },
    ]);
  } finally { socket.close(); }
});

it('directed blocks show inverse perspectives, preserve reverse edges and project current names/states', async () => {
  const [a, b, c, zero] = ['a', 'b', 'c', 'zero'].map(id => `relationship:directed:${id}`);
  const originals = [];
  for (const id of [a, b, c, zero]) originals.push(await call('upsert_record', { id, expectedRev: 0, patch: { name: id, state: 'running' } }));
  await call('add_task_relationship', relate(a, b, 'blocks'));
  expect(await listRelationships(a)).toEqual([view('blocks', 'blocks', b, b, 'running')]);
  expect(await listRelationships(b)).toEqual([view('blocks', 'is_blocked_by', a, a, 'running')]);
  await call('add_task_relationship', relate(b, a, 'blocks'));
  await call('add_task_relationship', relate(a, c));
  const sql = await storage(mf);
  expect(await sql.exec('SELECT * FROM task_relationships WHERE kind = ? AND (from_id = ? OR to_id = ?)', 'blocks', a, a)).toHaveLength(2);
  let snapshot = await read();
  expect(snapshot.records.find(r => r.id === a).relationships).toHaveLength(3);
  expect(snapshot.records.find(r => r.id === c).relationships).toEqual([view('relates_to', 'relates_to', a, a, 'running')]);
  expect(snapshot.records.find(r => r.id === zero).relationships).toEqual([]);
  for (const original of originals) expect(await call('get_record', { id: original.id })).toEqual(original);
  await call('upsert_record', { id: b, expectedRev: 1, patch: { name: 'Renamed B', state: 'done' } });
  const expected = [view('blocks', 'blocks', b, 'Renamed B', 'done'), view('blocks', 'is_blocked_by', b, 'Renamed B', 'done'), view('relates_to', 'relates_to', c, c, 'running')];
  expect(await listRelationships(a)).toEqual(expected);
  snapshot = await read();
  expect(snapshot.records.find(r => r.id === a).relationships).toEqual(expected);
  expect(await call('remove_task_relationship', relate(a, b, 'blocks'))).toEqual({ removed: true });
  expect(await listRelationships(a)).toEqual(expected.slice(1));
  expect(await listRelationships(b)).toEqual([view('blocks', 'blocks', a, a, 'running')]);
});

it('invalid relationship inputs and reserved patches reject without writes, audit, version or live messages', async () => {
  const a = 'relationship:invalid:a', b = 'relationship:invalid:b', missing = 'relationship:missing';
  for (const id of [a, b]) await call('upsert_record', { id, expectedRev: 0, patch: {} });
  const sql = await storage(mf);
  const before = await read();
  const audits = await sql.exec('SELECT * FROM audit ORDER BY seq');
  const records = await sql.exec('SELECT * FROM records ORDER BY id');
  const edges = await sql.exec('SELECT * FROM task_relationships ORDER BY kind, from_id, to_id');
  const { socket, events } = await ws();
  const count = events.length;
  try {
    for (const name of ['add_task_relationship', 'remove_task_relationship']) {
      for (const args of [relate(missing, b), relate(a, missing)]) expect(await call(name, args)).toEqual({ error: 'record_not_found' });
      expect(await call(name, relate(a, a))).toEqual({ error: 'self_relationship' });
      for (const args of [relate(a, b, 'is_blocked_by'), relate(a, b, 'unknown'), { ...relate(a, b), extra: true }, { ...relate(a, b), fromTaskId: '' }, { ...relate(a, b), toTaskId: 'a'.repeat(201) }, { fromTaskId: a, toTaskId: b }]) {
        expect(await call(name, args)).toHaveProperty('error');
      }
    }
    expect(await listRelationships(missing)).toEqual({ error: 'record_not_found' });
    expect(await call('list_task_relationships', { taskId: a, extra: true })).toHaveProperty('error');
    for (const relationships of [[], null, [{ type: 'blocks' }]]) expect(await call('upsert_record', { id: a, expectedRev: 1, patch: { relationships } })).toHaveProperty('error');
    expect(await call('upsert_record', { id: 'relationship:reserved-new', expectedRev: 0, patch: { relationships: [] } })).toHaveProperty('error');
    await tick();
    expect(events).toHaveLength(count);
    expect((await read()).version).toBe(before.version);
    expect(await sql.exec('SELECT * FROM records ORDER BY id')).toEqual(records);
    expect(await sql.exec('SELECT * FROM audit ORDER BY seq')).toEqual(audits);
    expect(await sql.exec('SELECT * FROM task_relationships ORDER BY kind, from_id, to_id')).toEqual(edges);
    // The store RPC independently rejects invalid types inside its transaction.
    const ns = await mf.getDurableObjectNamespace('STORE');
    const stub = ns.get(ns.idFromName('supervisor-store-v1'));
    expect(JSON.parse(await stub.call('add_task_relationship', relate(a, b, 'invalid'), { issuer, sub: 'test-subject', email: actor, clientId: null, capabilities: ['supervisor:write'] }))).toEqual({ error: { error: 'invalid_arguments' } });
    expect(await sql.exec('SELECT * FROM audit ORDER BY seq')).toEqual(audits);
    expect((await read()).version).toBe(before.version);
    await tick(); expect(events).toHaveLength(count);
  } finally { socket.close(); }
});

it('relationship add concurrent with expectedRev upsert succeeds without changing task revision or check fields', async () => {
  const a = 'relationship:revision:a', b = 'relationship:revision:b';
  for (const id of [a, b]) await call('upsert_record', { id, expectedRev: 0, patch: { preserved: true } });
  const checked = await call('check_record', { id: a, expectedRev: 1, result: 'Keep check', source: 'manual' });
  const other = await call('get_record', { id: b });
  const version = (await read()).version;
  const [edge, updated] = await Promise.all([
    call('add_task_relationship', relate(a, b)),
    call('upsert_record', { id: a, expectedRev: checked.rev, patch: { name: 'Updated A' } }),
  ]);
  expect(edge.created).toBe(true);
  expect(updated).toEqual({ ...checked, data: { ...checked.data, name: 'Updated A' }, rev: checked.rev + 1, updatedAt: expect.any(String) });
  expect(await call('get_record', { id: a })).toEqual(updated);
  expect(await call('get_record', { id: b })).toEqual(other);
  expect((await read()).version).toBe(version + 2);
  const audit = await call('get_audit', { recordId: a });
  const edgeAudit = audit.find(row => row.tool === 'add_task_relationship');
  expect(edgeAudit.fromRev).toBe(edgeAudit.toRev);
  expect([checked.rev, updated.rev]).toContain(edgeAudit.toRev);
});
