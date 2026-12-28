import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createLocalJWKSet } from 'jose';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { schemas } from '@supervisor/core/schema';
import { normalizeTags, taskTags } from '@supervisor/core/tags';
import { fixture, actor, audience, issuer } from './fixture.mjs';

vi.mock('cloudflare:workers', () => ({ DurableObject: class { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } }));
vi.stubGlobal('WebSocketRequestResponsePair', class {});
const { SupervisorStore } = await import('../src/store.ts');
const { createWorker } = await import('../src/worker.ts');

const BASE = 'https://dashboard.example.com', READER = 'reader@example.invalid';
const databases = [];
let keys, token, readerToken;
beforeAll(async () => { keys = await fixture(); token = await keys.token({ aud: audience }); readerToken = await keys.token({ aud: audience, email: READER }); });
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

// The production Worker and store in process, on a real SQLite database: MCP and
// dashboard requests both pass authentication, routing and the store.
function setup() {
  const db = new DatabaseSync(':memory:'); databases.push(db);
  const exec = (query, ...bindings) => {
    if (!/^\s*(SELECT|PRAGMA)\b/i.test(query)) { bindings.length ? db.prepare(query).run(...bindings) : db.exec(query); return { rowsWritten: 1 }; }
    const rows = db.prepare(query).all(...bindings);
    return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() };
  };
  const broadcasts = [], storage = { sql: { exec }, sync: async () => {} };
  const store = new SupervisorStore({ storage, setWebSocketAutoResponse() {}, getWebSockets: () => [{ send: event => broadcasts.push(JSON.parse(event)) }] }, {});
  db.exec('CREATE TABLE files (id TEXT PRIMARY KEY, state TEXT); CREATE TABLE task_files (task_id TEXT, file_id TEXT);');
  storage.transactionSync = fn => {
    db.exec('BEGIN');
    try { const result = fn(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  const env = {
    ACCESS_TEAM_DOMAIN: new URL(issuer).host, ACCESS_AUDS: JSON.stringify({ [new URL(BASE).hostname]: { dashboard: [audience], mcp: [audience] } }),
    ALLOWED_EMAILS: JSON.stringify({ [actor]: ['supervisor:read', 'supervisor:write'], [READER]: ['supervisor:read'] }),
    STORE: { idFromName: name => name, get: () => store },
  };
  const worker = createWorker(createLocalJWKSet(keys.jwks));
  const request = (method, path, body, { assertion = token, headers = {} } = {}) => worker.fetch(new Request(BASE + path, {
    method, headers: { ...(assertion ? { 'Cf-Access-Jwt-Assertion': assertion } : {}), 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  }), env, {});
  const tool = async (name, args, options) => {
    const { result } = await (await request('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, options)).json();
    return JSON.parse(result.content[0].text);
  };
  const edit = (id, body, options) => request('PATCH', `/api/tasks/${encodeURIComponent(id)}/tags`, body, options);
  const snapshot = async options => (await request('GET', '/api/data.json', undefined, options)).json();
  const footprint = () => [db.prepare('SELECT count(*) AS n FROM audit').get().n, db.prepare('SELECT version FROM store_state').get().version, broadcasts.length];
  return { db, tool, edit, request, snapshot, broadcasts, footprint };
}

describe('tags through MCP', () => {
  it('adds, removes and clears tags with the current revision, audited and broadcast', async () => {
    const { tool, broadcasts } = setup(), id = 'example:task';
    expect(await tool('upsert_record', { id, expectedRev: 0, patch: { name: 'Task', tags: [' Design ', 'design', 'Čeká na klienta'] } })).toMatchObject({ rev: 1, data: { tags: ['Design', 'Čeká na klienta'] } });
    expect((await tool('get_record', { id })).data.tags).toEqual(['Design', 'Čeká na klienta']);
    expect((await tool('list_records', {}))[0].data.tags).toEqual(['Design', 'Čeká na klienta']);
    // Omitting the field preserves the tags.
    expect(await tool('upsert_record', { id, expectedRev: 1, patch: { status: 'Updated' } })).toMatchObject({ rev: 2, data: { tags: ['Design', 'Čeká na klienta'] } });
    expect((await tool('upsert_record', { id, expectedRev: 2, patch: { tags: ['Čeká na klienta'] } })).data.tags).toEqual(['Čeká na klienta']);
    expect((await tool('upsert_record', { id, expectedRev: 3, patch: { tags: [] } })).data.tags).toEqual([]);
    expect((await tool('upsert_record', { id, expectedRev: 4, patch: { tags: null } })).data.tags).toBeNull();
    const audit = await tool('get_audit', { recordId: id });
    expect(audit.map(row => [row.actor, row.tool, row.toRev, row.changedFields.includes('data.tags')])).toEqual([5, 4, 3, 2, 1].map(rev => [actor, 'upsert_record', rev, rev !== 2]));
    expect(broadcasts.map(event => event.ids)).toEqual(Array(5).fill([id]));
  });

  it('stores, extends and shortens a list of more than 50 distinct tags over MCP and the dashboard', async () => {
    const { tool, edit, snapshot } = setup(), id = 'example:many', many = Array.from({ length: 60 }, (_, index) => `Tag ${index}`);
    expect(await tool('upsert_record', { id, expectedRev: 0, patch: { name: 'Many', tags: many } })).toMatchObject({ rev: 1, data: { tags: many } });
    const more = [...many, 'Čeká na klienta'];
    expect(await (await edit(id, { expectedRev: 1, tags: more })).json()).toMatchObject({ rev: 2, tags: more });
    expect((await tool('get_record', { id })).data.tags).toEqual(more);
    expect((await snapshot()).records[0].tags).toEqual(more);
    const fewer = more.filter(tag => tag !== 'Tag 55');
    expect((await tool('upsert_record', { id, expectedRev: 2, patch: { tags: fewer } })).data.tags).toEqual(fewer);
    expect(await (await edit(id, { expectedRev: 3, tags: fewer.slice(1) })).json()).toMatchObject({ rev: 4, tags: fewer.slice(1) });
  });

  it('rejects a stale edit, a read-only identity and invalid tags without any change', async () => {
    const { tool, footprint } = setup(), id = 'example:task';
    await tool('upsert_record', { id, expectedRev: 0, patch: { name: 'Task', tags: ['Design'] } });
    const current = await tool('upsert_record', { id, expectedRev: 1, patch: { tags: ['Design', 'Concurrent'] } }), before = footprint();
    expect(await tool('upsert_record', { id, expectedRev: 1, patch: { tags: ['Stale'] } })).toEqual({ error: 'rev_conflict', currentRev: 2 });
    expect(await tool('upsert_record', { id, expectedRev: 2, patch: { tags: [] } }, { assertion: readerToken })).toEqual({ error: 'insufficient_scope' });
    for (const tags of ['Design', ['Design', '  '], [7], ['x'.repeat(65)], ['a\u0000b'], {}]) {
      expect(await tool('upsert_record', { id, expectedRev: 2, patch: { tags } }), JSON.stringify(tags)).toEqual({ error: 'invalid_arguments' });
    }
    expect(await tool('get_record', { id })).toEqual(current);
    expect(footprint()).toEqual(before);
  });

  it('keeps records stored before tags existed working without migration', async () => {
    const { db, tool, snapshot, edit } = setup();
    const insert = db.prepare("INSERT INTO records (id, data, rev, checkedAt, updatedAt) VALUES (?, ?, 1, NULL, '2026-12-01T08:00:00.000Z')");
    insert.run('example:legacy', JSON.stringify({ name: 'Legacy' })); insert.run('example:odd', JSON.stringify({ name: 'Odd', tags: 'legacy text' }));
    const { records } = await snapshot();
    expect(Object.hasOwn(records[0], 'tags')).toBe(false);
    expect(records.map(taskTags)).toEqual([[], []]);
    expect((await tool('upsert_record', { id: 'example:odd', expectedRev: 1, patch: { status: 'Kept' } })).data.tags).toBe('legacy text');
    expect(await (await edit('example:legacy', { expectedRev: 1, tags: ['Design'] })).json()).toMatchObject({ rev: 2, tags: ['Design'] });
  });
});

describe('tags on the dashboard', () => {
  it('saves only the tags of one task and leaves state, category, waiting, checks and supervision unchanged', async () => {
    const { tool, edit, snapshot, broadcasts } = setup(), id = 'example:Úkol/1?&';
    await tool('upsert_record', { id: 'example:other', expectedRev: 0, patch: { name: 'Other', tags: ['Design'] } });
    await tool('upsert_record', { id, expectedRev: 0, patch: { name: 'Task', state: 'waiting', category: 'Operations', waitingOn: 'Alex', requestedFrom: [{ email: actor }], nextAction: { label: 'Reply', nextCheckAt: '2026-01-01T00:00:00Z' } } });
    const before = await tool('check_record', { id, expectedRev: 1, result: 'Checked', source: 'manual' });
    const [other, view] = (await snapshot()).records, supervised = (await tool('list_supervision_items', {})).items;
    const response = await edit(id, { expectedRev: 2, tags: [' Design', 'a, b & c=d?#/<b>'] });
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    const saved = await response.json();
    expect(saved).toEqual({ id, rev: 3, updatedAt: expect.any(String), tags: ['Design', 'a, b & c=d?#/<b>'] });
    const { tags, rev, updatedAt } = saved;
    expect(await tool('get_record', { id })).toEqual({ ...before, rev, updatedAt, data: { ...before.data, tags } });
    expect((await snapshot()).records).toEqual([other, { ...view, tags, rev, updatedAt }]);
    expect((await tool('list_supervision_items', {})).items).toEqual(supervised.map(item => item.id === id ? { ...item, rev, updatedAt } : item));
    expect((await tool('get_audit', { recordId: id }))[0]).toMatchObject({ actor, tool: 'upsert_record', fromRev: 2, toRev: 3, changedFields: ['data.tags', 'rev', 'updatedAt'] });
    expect(broadcasts.at(-1)).toEqual({ type: 'changed', version: 4, ids: [id] });
    // Removing the tag here leaves the other task's copy alone.
    expect((await (await edit(id, { expectedRev: 3, tags: [] })).json()).tags).toEqual([]);
    expect((await tool('get_record', { id: 'example:other' })).data.tags).toEqual(['Design']);
  });

  it('rejects stale, unknown, unauthorized, cross-site and malformed edits without any change', async () => {
    const { tool, edit, request, snapshot, footprint } = setup(), id = 'example:task';
    await tool('upsert_record', { id, expectedRev: 0, patch: { name: 'Task', tags: ['Design'] } });
    const current = await tool('upsert_record', { id, expectedRev: 1, patch: { status: 'Newer' } }), before = footprint(), body = { expectedRev: 2, tags: ['New'] };
    const stale = await edit(id, { expectedRev: 1, tags: ['Stale'] });
    expect([stale.status, await stale.json()]).toEqual([409, { error: 'rev_conflict', currentRev: 2 }]);
    const missing = await edit('example:missing', { expectedRev: 1, tags: ['New'] });
    expect([missing.status, await missing.json()]).toEqual([404, { error: 'record_not_found' }]);
    expect((await edit(id, body, { assertion: null })).status).toBe(401);
    const reader = await edit(id, body, { assertion: readerToken });
    expect([reader.status, await reader.json()]).toEqual([403, { error: 'insufficient_scope' }]);
    expect((await edit(id, body, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403);
    expect((await edit(id, body, { headers: { Origin: 'https://other.example.com' } })).status).toBe(403);
    expect((await edit(id, body, { headers: { 'Content-Type': 'text/plain' } })).status).toBe(415);
    // Revision 0 would create a record; other fields are not editable here.
    for (const invalid of [{ expectedRev: 0, tags: [] }, { tags: [] }, { expectedRev: 2 }, { expectedRev: 2, tags: [' '] }, { expectedRev: 2, tags: null }, { ...body, state: 'done' }, '{']) expect((await edit(id, invalid)).status, JSON.stringify(invalid)).toBe(400);
    expect((await request('PATCH', '/api/tasks/%/tags', body)).status).toBe(400);
    for (const method of ['GET', 'POST', 'DELETE']) expect((await request(method, `/api/tasks/${id}/tags`)).status).toBe(405);
    expect(await tool('get_record', { id })).toEqual(current);
    expect(footprint()).toEqual(before);
    // Only viewers without write access are marked, so the page offers them no editing.
    expect((await snapshot({ assertion: readerToken })).readOnly).toBe(true);
    expect(Object.hasOwn(await snapshot(), 'readOnly')).toBe(false);
  });
});

it('documents adding, removing and clearing tags with valid examples in the contract and the skill', () => {
  const contract = readFileSync('docs/mcp-contract.md', 'utf8').split('## Task tags')[1].split('\n## ')[0];
  const skill = readFileSync('skills/supervisor/SKILL.md', 'utf8').split('## Task tags')[1].split('\n## ')[0];
  for (const text of ['Add a tag', 'Remove a tag', 'Clear all tags', 'rev_conflict', 'PATCH /api/tasks/{id}/tags', 'Untagged']) expect(contract).toContain(text);
  for (const section of [contract, skill]) {
    const examples = [...section.matchAll(/```json\n([\s\S]*?)\n```/g)].flatMap(match => match[1].split('\n')).map(line => JSON.parse(line));
    expect(examples.length).toBeGreaterThan(0);
    for (const { tool, arguments: args } of examples) {
      expect(schemas[tool].safeParse(args).success).toBe(true);
      expect(normalizeTags(args.patch.tags)).toEqual(args.patch.tags);
    }
  }
});
