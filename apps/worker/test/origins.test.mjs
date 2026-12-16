import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dashboardData } from '../src/dashboard.ts';
import { originView } from '../../dashboard/src/app.js';
import { schemas, isWrite } from '@supervisor/core/schema';
import { requestRelation, taskOrigin } from '@supervisor/core/origin';
import { dictionaries } from '@supervisor/core/i18n';

vi.mock('cloudflare:workers', () => ({ DurableObject: class { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } }));
vi.stubGlobal('WebSocketRequestResponsePair', class {});
const { SupervisorStore } = await import('../src/store.ts');

// Synthetic references only: example.invalid hosts and example: IDs.
const writer = { issuer: 'https://access.example.com', sub: 'sample-agent', email: 'agent@example.com', clientId: null, capabilities: ['supervisor:read', 'supervisor:write'] };
const reader = { ...writer, sub: 'sample-reader', email: 'reader@example.com', capabilities: ['supervisor:read'] };
const ACCOUNT = 'example:T0001', THREAD = 'example:C0001/1764576000.000100';
const ITEM = 'example:C0001/1764576000.000200', OTHER_ITEM = 'example:C0001/1764576000.000300', REMINDER = 'example:C0001/1764576000.000400';
const slack = (item, extra = {}) => ({ type: 'slack', name: 'Example workspace', account: ACCOUNT, thread: THREAD, item, url: `https://example.invalid/archives/C0001/p${item.slice(-17).replace('.', '')}`, ...extra });
const meeting = { type: 'meeting', name: 'Weekly sync notes', account: 'example:workspace', thread: 'example:meeting-2026-12-01', context: 'Alex will send the rollout plan.\nSam will review it.', links: [{ label: 'Meeting note', url: 'https://example.invalid/notes/2026-12-01' }] };
const databases = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function setup() {
  const db = new DatabaseSync(':memory:'); databases.push(db);
  const exec = (query, ...bindings) => {
    if (!/^\s*(SELECT|PRAGMA)\b/i.test(query)) { bindings.length ? db.prepare(query).run(...bindings) : db.exec(query); return { rowsWritten: 1 }; }
    const rows = db.prepare(query).all(...bindings);
    return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() };
  };
  const broadcasts = [];
  const storage = { sql: { exec }, sync: async () => {} };
  const store = new SupervisorStore({ storage, setWebSocketAutoResponse() {}, getWebSockets: () => [{ send: event => broadcasts.push(JSON.parse(event)) }] }, {});
  db.exec('CREATE TABLE files (id TEXT PRIMARY KEY, state TEXT); CREATE TABLE task_files (task_id TEXT, file_id TEXT);');
  storage.transactionSync = fn => {
    db.exec('BEGIN');
    try { const result = fn(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  const call = async (tool, args, who = writer) => JSON.parse(await store.call(tool, args, who));
  const tasks = () => db.prepare('SELECT id FROM records ORDER BY id').all().map(row => row.id);
  const version = () => db.prepare('SELECT version FROM store_state').get().version;
  const audits = () => db.prepare('SELECT count(*) AS n FROM audit').get().n;
  // The shared skill's intake step: look the request up first and create a task
  // only when nothing matches and no candidate is judged the same request.
  let next = 0;
  const intake = async (request, origin, sameAs = () => false) => {
    const found = (await call('match_request', request)).value;
    if (found.matches.length) return { created: false, found };
    const same = found.candidates.find(sameAs);
    if (same) return { created: false, found, same };
    const id = `example:task-${++next}`;
    const created = await call('upsert_record', { id, expectedRev: 0, patch: { name: `Synthetic request ${next}`, state: 'running', origin } });
    expect(created.error).toBeUndefined();
    return { created: true, id, found };
  };
  return { store, db, call, tasks, version, audits, broadcasts, intake };
}

describe('task origin', () => {
  it('stores a verified origin through upsert_record, revision-checked and audited, and clears it with null', async () => {
    const { call, db } = setup();
    const created = (await call('upsert_record', { id: 'example:task', expectedRev: 0, patch: { name: 'Task', origin: slack(ITEM) } })).value;
    expect(created).toMatchObject({ rev: 1, data: { origin: slack(ITEM) } });
    // A stale revision changes nothing and writes no audit.
    expect(await call('upsert_record', { id: 'example:task', expectedRev: 0, patch: { origin: meeting } })).toEqual({ error: { error: 'rev_conflict', currentRev: 1 } });
    expect((await call('get_record', { id: 'example:task' })).value.data.origin).toEqual(slack(ITEM));
    const updated = (await call('upsert_record', { id: 'example:task', expectedRev: 1, patch: { origin: { ...slack(ITEM), action: 'example:action-2' } } })).value;
    expect(updated).toMatchObject({ rev: 2, data: { origin: { action: 'example:action-2' } } });
    const cleared = (await call('upsert_record', { id: 'example:task', expectedRev: 2, patch: { origin: null } })).value;
    expect(cleared.data.origin).toBeNull();
    const audit = (await call('get_audit', { recordId: 'example:task' })).value;
    expect(audit.map(row => [row.fromRev, row.toRev, row.changedFields])).toEqual([
      [2, 3, ['data.origin', 'rev', 'updatedAt']], [1, 2, ['data.origin', 'rev', 'updatedAt']], [0, 1, ['data.name', 'data.origin', 'rev', 'updatedAt']],
    ]);
    expect(db.prepare('SELECT actor FROM audit').all().every(row => row.actor === writer.email)).toBe(true);
  });

  it('rejects invalid origins without writing, audit or version change', async () => {
    const { call, tasks, audits, version } = setup();
    for (const origin of [
      'slack', [], {}, { name: 'No type' }, { type: 'Slack' },
      slack(ITEM, { url: 'http://example.invalid/item' }), slack(ITEM, { url: 'https://user:secret@example.invalid/item' }),
      { type: 'slack', item: ITEM }, { type: 'slack', account: ACCOUNT, action: 'example:action-1' },
      { type: 'meeting', account: 'example:workspace', url: 'https://example.invalid/notes/2026-12-01' },
      { type: 'slack', account: ACCOUNT, repeats: [{ account: ACCOUNT, item: REMINDER }] },
      slack(` ${ITEM}`), slack(ITEM, { account: 'example:\nT0001' }), slack(ITEM, { unknown: true }),
      slack(ITEM, { links: [{ label: 'Note', url: 'http://example.invalid/note' }] }), slack(ITEM, { repeats: [{ account: ACCOUNT }] }),
      { ...meeting, context: ' ' }, { ...meeting, context: 'x'.repeat(4001) },
    ]) {
      expect(await call('upsert_record', { id: 'example:invalid', expectedRev: 0, patch: { name: 'Invalid', origin } }), JSON.stringify(origin)).toEqual({ error: { error: 'invalid_arguments' } });
    }
    expect([tasks(), audits(), version()]).toEqual([[], 0, 0]);
  });

  it('keeps existing records without an origin, or with an unreadable stored one, working without migration', async () => {
    const { call, db, store } = setup();
    // Records written before origins existed, including a stored legacy value.
    db.prepare('INSERT INTO records (id, data, rev, checkedAt, updatedAt) VALUES (?, ?, 1, NULL, ?)').run('example:legacy', JSON.stringify({ name: 'Legacy', links: { other: [{ label: 'Task list', url: 'https://example.invalid/lists/1' }] } }), '2026-12-01T08:00:00.000Z');
    db.prepare('INSERT INTO records (id, data, rev, checkedAt, updatedAt) VALUES (?, ?, 1, NULL, ?)').run('example:odd', JSON.stringify({ name: 'Odd', origin: { type: 'slack', account: ACCOUNT, item: 7 } }), '2026-12-01T08:00:00.000Z');
    expect((await call('match_request', { type: 'slack', account: ACCOUNT, item: ITEM, thread: THREAD })).value).toEqual({ matches: [], candidates: [] });
    const snapshot = dashboardData(await store.dashboard(), writer);
    expect(snapshot.records.map(record => [record.id, originView(record).resolved])).toEqual([['example:legacy', false], ['example:odd', false]]);
    // An unrelated write keeps working and does not need an origin.
    expect((await call('upsert_record', { id: 'example:legacy', expectedRev: 1, patch: { state: 'running' } })).value.rev).toBe(2);
  });
});

describe('handled requests', () => {
  it('scans the same request twice and again after completion, leaving a single task', async () => {
    const { call, tasks, intake } = setup();
    const request = { type: 'slack', account: ACCOUNT, item: ITEM, thread: THREAD };
    const first = await intake(request, slack(ITEM));
    expect(first.created).toBe(true);
    const second = await intake(request, slack(ITEM));
    expect(second).toMatchObject({ created: false, found: { matches: [{ id: first.id, via: 'origin', completed: false, state: 'running', rev: 1 }], candidates: [] } });
    expect((await call('upsert_record', { id: first.id, expectedRev: 1, patch: { state: 'done' } })).value.rev).toBe(2);
    const third = await intake(request, slack(ITEM));
    expect(third).toMatchObject({ created: false, found: { matches: [{ id: first.id, completed: true, state: 'done', rev: 2, origin: slack(ITEM) }] } });
    expect(tasks()).toEqual([first.id]);
    expect((await call('get_record', { id: first.id })).value.data.state).toBe('done');
  });

  it('tracks a distinct request in the same thread independently; a shared thread is only a candidate', async () => {
    const { tasks, intake, call } = setup();
    const first = await intake({ type: 'slack', account: ACCOUNT, item: ITEM, thread: THREAD }, slack(ITEM));
    const distinct = await intake({ type: 'slack', account: ACCOUNT, item: OTHER_ITEM, thread: THREAD }, slack(OTHER_ITEM));
    expect(distinct.found).toEqual({ matches: [], candidates: [expect.objectContaining({ id: first.id, reason: 'same_thread' })] });
    expect(distinct.created).toBe(true);
    expect(tasks()).toEqual([first.id, distinct.id]);
    // Each request now matches only its own task; the other stays a candidate.
    expect((await call('match_request', { type: 'slack', account: ACCOUNT, item: OTHER_ITEM, thread: THREAD })).value).toMatchObject({
      matches: [{ id: distinct.id, via: 'origin' }], candidates: [{ id: first.id, reason: 'same_thread' }],
    });
    // Actions of one meeting item are distinct requests: another action is a same_item candidate.
    await call('upsert_record', { id: first.id, expectedRev: 1, patch: { origin: slack(ITEM, { action: 'example:action-1' }) } });
    expect((await call('match_request', { type: 'slack', account: ACCOUNT, item: ITEM, action: 'example:action-2' })).value).toMatchObject({ matches: [], candidates: [{ id: first.id, reason: 'same_item' }] });
    expect((await call('match_request', { type: 'slack', account: ACCOUNT, item: ITEM, action: 'example:action-1' })).value).toMatchObject({ matches: [{ id: first.id, via: 'origin' }] });
  });

  it('returns a context-only similarity as a candidate, never as a match', async () => {
    const { intake, tasks, call } = setup();
    const inferred = await intake({ type: 'meeting', account: 'example:workspace', thread: meeting.thread }, meeting);
    expect(inferred.created).toBe(true);
    // The same meeting scanned again only suggests the inferred task.
    const found = (await call('match_request', { type: 'meeting', account: 'example:workspace', thread: meeting.thread })).value;
    expect(found).toEqual({ matches: [], candidates: [expect.objectContaining({ id: inferred.id, reason: 'context_only', completed: false, origin: meeting })] });
    const withItem = (await call('match_request', { type: 'meeting', account: 'example:workspace', item: meeting.thread, action: 'example:action-1' })).value;
    expect(withItem).toEqual({ matches: [], candidates: [expect.objectContaining({ id: inferred.id, reason: 'context_only' })] });
    // Reviewed as the same request: no second task.
    expect((await intake({ type: 'meeting', account: 'example:workspace', thread: meeting.thread }, meeting, candidate => candidate.id === inferred.id)).created).toBe(false);
    expect(tasks()).toEqual([inferred.id]);
  });

  it('keeps a completed request closed on a reminder and matches the recorded reminder next time', async () => {
    const { call, intake, tasks } = setup();
    const first = await intake({ type: 'slack', account: ACCOUNT, item: ITEM, thread: THREAD }, slack(ITEM));
    await call('upsert_record', { id: first.id, expectedRev: 1, patch: { state: 'done' } });
    const reminder = { type: 'slack', account: ACCOUNT, item: REMINDER, thread: THREAD };
    const reviewed = await intake(reminder, slack(REMINDER), candidate => candidate.id === first.id);
    expect(reviewed).toMatchObject({ created: false, same: { id: first.id, reason: 'same_thread', completed: true } });
    // The agent records the reminder on the handled task; its state stays done.
    const task = (await call('get_record', { id: first.id })).value;
    await call('upsert_record', { id: first.id, expectedRev: task.rev, patch: { origin: { ...task.data.origin, repeats: [{ account: ACCOUNT, item: REMINDER }] } } });
    expect((await call('match_request', reminder)).value).toMatchObject({ matches: [{ id: first.id, via: 'repeat', completed: true }], candidates: [] });
    expect(tasks()).toEqual([first.id]);
    expect((await call('get_record', { id: first.id })).value.data.state).toBe('done');
  });

  it('reopens the existing task on an explicit reopening instead of creating a duplicate', async () => {
    const { call, intake, tasks } = setup();
    const request = { type: 'email', account: 'support@example.invalid', item: '<example-1@example.invalid>' };
    const origin = { type: 'email', name: 'Support inbox', ...request };
    const first = await intake(request, origin);
    await call('upsert_record', { id: first.id, expectedRev: 1, patch: { state: 'done' } });
    const found = (await call('match_request', request)).value.matches[0];
    expect(found).toMatchObject({ id: first.id, completed: true, rev: 2 });
    // An explicit reopening: revision-checked like any task write.
    expect(await call('upsert_record', { id: first.id, expectedRev: 1, patch: { state: 'running' } })).toEqual({ error: { error: 'rev_conflict', currentRev: 2 } });
    expect((await call('upsert_record', { id: first.id, expectedRev: found.rev, patch: { state: 'running' } })).value).toMatchObject({ rev: 3, data: { state: 'running' } });
    expect((await call('match_request', request)).value.matches).toEqual([expect.objectContaining({ id: first.id, completed: false, state: 'running' })]);
    expect(tasks()).toEqual([first.id]);
  });

  it('scopes item IDs to their account and type', async () => {
    const { intake, call } = setup();
    const first = await intake({ type: 'slack', account: ACCOUNT, item: ITEM }, slack(ITEM));
    expect((await call('match_request', { type: 'slack', account: 'example:T0002', item: ITEM, thread: THREAD })).value).toEqual({ matches: [], candidates: [] });
    expect((await call('match_request', { type: 'email', account: ACCOUNT, item: ITEM })).value).toEqual({ matches: [], candidates: [] });
    expect((await call('match_request', { type: 'slack', account: ACCOUNT, item: ITEM })).value.matches.map(task => task.id)).toEqual([first.id]);
  });

  it('is a strict read-only tool: no write, audit, version or broadcast, and readers may use it', async () => {
    const { call, intake, audits, version, broadcasts } = setup();
    await intake({ type: 'slack', account: ACCOUNT, item: ITEM }, slack(ITEM));
    const before = [audits(), version(), broadcasts.length];
    expect((await call('match_request', { type: 'slack', account: ACCOUNT, item: ITEM }, reader)).value.matches).toHaveLength(1);
    for (const args of [{ type: 'slack', account: ACCOUNT }, { type: 'slack', account: ACCOUNT, thread: THREAD, action: 'example:action-1' },
      { type: 'slack', item: ITEM }, { type: 'slack', account: ACCOUNT, item: ITEM, extra: true }, { type: 'Slack', account: ACCOUNT, item: ITEM }, { type: 'slack', account: ACCOUNT, item: '' }]) {
      expect(await call('match_request', args), JSON.stringify(args)).toEqual({ error: { error: 'invalid_arguments' } });
    }
    expect([audits(), version(), broadcasts.length]).toEqual(before);
    expect(isWrite('match_request')).toBe(false);
    expect(Object.keys(schemas.match_request.shape).sort()).toEqual(['account', 'action', 'item', 'thread', 'type']);
  });
});

describe('origin relation rules', () => {
  it('matches only equal verified references; absent action equals only absent action', () => {
    const origin = slack(ITEM);
    expect(requestRelation(origin, { type: 'slack', account: ACCOUNT, item: ITEM })).toEqual({ kind: 'match', via: 'origin' });
    expect(requestRelation(origin, { type: 'slack', account: ACCOUNT, item: ITEM, action: 'example:action-1' })).toEqual({ kind: 'candidate', reason: 'same_item' });
    expect(requestRelation({ ...origin, repeats: [{ type: 'email', account: 'support@example.invalid', item: '<example-2@example.invalid>' }] }, { type: 'email', account: 'support@example.invalid', item: '<example-2@example.invalid>' })).toBeNull();
    expect(requestRelation({ ...origin, repeats: [{ account: ACCOUNT, item: REMINDER }] }, { type: 'slack', account: ACCOUNT, item: REMINDER })).toEqual({ kind: 'match', via: 'repeat' });
    expect(requestRelation(origin, { type: 'slack', account: ACCOUNT, thread: ITEM })).toEqual({ kind: 'candidate', reason: 'same_thread' });
    expect(requestRelation(meeting, { type: 'meeting', account: 'example:workspace', item: 'example:other', thread: meeting.thread })).toEqual({ kind: 'candidate', reason: 'context_only' });
    expect(requestRelation({ type: 'meeting', thread: meeting.thread }, { type: 'meeting', account: 'example:workspace', thread: meeting.thread })).toEqual({ kind: 'candidate', reason: 'context_only' });
    expect(requestRelation(null, { type: 'slack', account: ACCOUNT, item: ITEM })).toBeNull();
    expect(taskOrigin.safeParse(meeting).success).toBe(true);
  });
});

describe('dashboard origin view', () => {
  it('resolves only verified origins and links only a safe direct URL', () => {
    expect(originView({ origin: slack(ITEM) })).toMatchObject({ resolved: true, name: 'Example workspace', url: slack(ITEM).url, account: ACCOUNT, item: ITEM, thread: THREAD });
    expect(originView({ origin: { ...slack(ITEM), url: 'javascript:alert(1)' } })).toMatchObject({ resolved: true, url: null });
    expect(originView({ origin: { type: 'slack', account: ACCOUNT, item: ITEM }, sourceLink: { name: 'Registry workspace' } }).name).toBe('Registry workspace');
    expect(originView({ origin: { type: 'slack', account: ACCOUNT, item: ITEM } }).name).toBe('slack');
    expect(originView({ origin: meeting })).toMatchObject({ resolved: false, url: null, name: 'Weekly sync notes', thread: meeting.thread, context: meeting.context, links: meeting.links });
    expect(originView({ origin: { ...slack(ITEM), repeats: [{ account: ACCOUNT, item: REMINDER }, { item: 'x' }, null] } }).repeats).toEqual([`slack · ${ACCOUNT} · ${REMINDER}`]);
    for (const record of [{}, { origin: null }, { origin: 'slack' }, { origin: [] }, { origin: { type: 'slack', account: ACCOUNT } }]) {
      expect(originView(record)).toMatchObject({ resolved: false, url: null, links: [], repeats: [] });
    }
  });

  it('has the agreed English and Czech labels', () => {
    expect([dictionaries.en.originMissing, dictionaries.cs.originMissing]).toEqual(['Add source', 'Zdroj k doplnění']);
    for (const key of Object.keys(dictionaries.en).filter(key => key.startsWith('origin'))) expect(dictionaries.cs[key], key).toBeTruthy();
  });
});

describe('documentation', () => {
  const contract = readFileSync('docs/mcp-contract.md', 'utf8'), skill = readFileSync('skills/supervisor/SKILL.md', 'utf8'), workflow = readFileSync('skills/supervisor/sources.md', 'utf8');
  it('documents the origin fields and the lookup in the MCP contract', () => {
    for (const text of ['## Task origins and handled requests', '### Look up a request', '`match_request`', 'data.origin', '`same_item`', '`same_thread`', '`context_only`', '`repeats`', 'Zdroj k doplnění']) expect(contract).toContain(text);
    const examples = [...contract.split('## Task origins and handled requests')[1].split('## Source registry')[0].matchAll(/```json\n([\s\S]*?)\n```/g)].map(match => JSON.parse(match[1]));
    expect(taskOrigin.safeParse(examples[0]).success).toBe(true);
    expect(schemas.match_request.safeParse(examples[1]).success).toBe(true);
  });
  it('documents the lookup in the shared skill as the step before creating a task from a scanned request', () => {
    const section = skill.split('## Task origins and handled requests')[1].split('\n## ')[0];
    const examples = [...section.matchAll(/```json\n([\s\S]*?)\n```/g)].map(match => JSON.parse(match[1]));
    expect(examples.map(example => example.tool)).toEqual(['match_request', 'upsert_record']);
    expect(section.indexOf('"match_request"')).toBeLessThan(section.indexOf('"upsert_record"'));
    for (const { tool, arguments: args } of examples) expect(schemas[tool].safeParse(args).success, tool).toBe(true);
    expect(taskOrigin.safeParse(examples[1].arguments.patch.origin).success).toBe(true);
    expect(section).toMatch(/Before creating a task from a scanned email, Slack message or meeting note/);
    expect(workflow).toContain('(SKILL.md#task-origins-and-handled-requests)');
  });
});
