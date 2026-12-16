import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dashboardData } from '../src/dashboard.ts';
import { SupervisorLive, compareRecords, openBlockers } from '../../dashboard/src/app.js';
import { followUpStatus } from '@supervisor/core/next-action';
import { supervisionItem } from '@supervisor/core/supervision';

vi.mock('cloudflare:workers', () => ({ DurableObject: class { constructor(ctx) { this.ctx = ctx; } } }));
import { SupervisorStore } from '../src/store.ts';

const databases = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
const identity = { email: 'test@example.invalid', capabilities: ['supervisor:read'] };
function fixture(data, edges) {
  const db = new DatabaseSync(':memory:');
  databases.push(db);
  const exec = vi.fn((query, ...bindings) => {
    if (!/^\s*(SELECT|PRAGMA|EXPLAIN)\b/i.test(query)) {
      if (bindings.length) db.prepare(query).run(...bindings);
      else db.exec(query);
      return;
    }
    const rows = db.prepare(query).all(...bindings);
    return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() };
  });
  const store = new SupervisorStore({ storage: { sql: { exec } }, setWebSocketAutoResponse() {} }, {});
  db.exec("CREATE TABLE files (id TEXT PRIMARY KEY, state TEXT); CREATE TABLE task_files (task_id TEXT, file_id TEXT);");
  for (const [id, value] of Object.entries(data)) db.prepare('INSERT INTO records VALUES (?, ?, 1, NULL, ?)').run(id, JSON.stringify(value), '2026-11-28T00:00:00Z');
  for (const [kind, from, to] of edges) db.prepare('INSERT INTO task_relationships VALUES (?, ?, ?, ?, ?)').run(kind, from, to, 'test@example.invalid', '2026-11-28T00:00:00Z');
  exec.mockClear();
  return { store, exec, db };
}
// The production constructor only passes this pair to the context.
vi.stubGlobal('WebSocketRequestResponsePair', class {});

it('reads edges exactly once and decodes records once, matching targeted ordered views for a mixed fixture', async () => {
  const { store, exec } = fixture({ a: { name: 'Current A', state: 'done' }, b: { name: 'Current B', state: 'review' }, c: {}, zero: {} }, [
    ['relates_to', 'b', 'c'], ['blocks', 'b', 'a'], ['relates_to', 'a', 'c'], ['blocks', 'a', 'b'], ['blocks', 'c', 'a'],
  ]);
  const parse = vi.spyOn(JSON, 'parse');
  let snapshot;
  try {
    snapshot = await store.dashboard();
    expect(parse).toHaveBeenCalledTimes(4);
  } finally { parse.mockRestore(); }
  expect(exec.mock.calls.filter(([query]) => /\btask_relationships\b/i.test(query))).toHaveLength(1);
  expect(snapshot.records.map(r => r.id)).toEqual(['a', 'b', 'c', 'zero']);
  for (const record of snapshot.records) expect(record.relationships).toEqual(await store.execute('list_task_relationships', { taskId: record.id }, identity));
  expect(snapshot.records[0].relationships.map(r => [r.perspective, r.otherTask.id])).toEqual([
    ['blocks', 'b'], ['is_blocked_by', 'b'], ['is_blocked_by', 'c'], ['relates_to', 'c'],
  ]);
  expect(snapshot.records.at(-1).relationships).toEqual([]);
  const byId = new Map(snapshot.records.map(record => [record.id, record]));
  for (const record of snapshot.records) for (const { otherTask } of record.relationships) {
    expect(otherTask.name).toEqual(byId.get(otherTask.id).data.name ?? otherTask.id);
    expect(otherTask.state).toEqual(byId.get(otherTask.id).data.state ?? 'verification');
  }
});

it.each([
  ['missing', {}, id => ({ name: id, state: 'verification' }), 'state_verification', 'Verification'],
  ...[
    ['null', { name: null, state: null }],
    ['empty', { name: '', state: '' }],
    ['number', { name: 42, state: 17 }],
    ['boolean', { name: false, state: false }],
    ['object', { name: { text: 'Name' }, state: ['review'] }],
  ].map(([label, data]) => [label, data, id => ({ name: id, state: 'verification' }), 'state_verification', 'Verification']),
  ['normal', { name: 'Normal task', state: 'review' }, () => ({ name: 'Normal task', state: 'review' }), 'state_review', 'Review'],
])('projects valid %s name/state in detail, snapshot relationships and targeted relationships', async (_label, data, expected, stateKey, stateLabel) => {
  const { store } = fixture({ a: data, b: data }, [['relates_to', 'a', 'b'], ['blocks', 'a', 'b'], ['blocks', 'b', 'a']]);
  const snapshot = await store.dashboard();
  const details = dashboardData(snapshot).records;
  for (const record of snapshot.records) {
    expect(record.relationships).toEqual(await store.execute('list_task_relationships', { taskId: record.id }, identity));
    for (const { otherTask } of record.relationships) {
      const detail = details.find(record => record.id === otherTask.id);
      expect(otherTask).toEqual({ id: detail.id, ...expected(detail.id) });
      expect({ name: detail.name, state: detail.state }).toEqual(expected(detail.id));
      expect(detail.generatedLabels.state).toBe(stateKey);
      expect(detail.stateLabel).toBe(stateLabel);
    }
  }
});

it('sorts mixed legacy names through the real dashboard normalization and comparator without changing raw data', async () => {
  const data = {
    'sample:null': { name: null, state: null },
    'sample:number': { name: 42, state: 17 },
    'sample:missing': {},
    'sample:empty': { name: '', state: '' },
    'sample:normal': { name: 'Alpha normal', state: 'review' },
  };
  const { store } = fixture(data, Object.keys(data).filter(id => id !== 'sample:normal').map(id => ['blocks', 'sample:normal', id]));
  const snapshot = await store.dashboard();
  const before = JSON.stringify(snapshot);
  for (const locale of ['en', 'cs']) {
    const records = SupervisorLive.normalizeRecords(dashboardData(snapshot, undefined, locale).records);
    for (const sort of ['name', 'checked-asc', 'checked-desc', 'due-asc']) {
      for (const input of [records, records.toReversed()]) {
        expect(input.toSorted((a, b) => compareRecords(a, b, sort, locale)).map(r => r.name)).toEqual([
          'Alpha normal', 'sample:empty', 'sample:missing', 'sample:null', 'sample:number',
        ]);
      }
    }
    for (const record of records) {
      expect(record.stateLabel).toBe(record.id === 'sample:normal' ? (locale === 'en' ? 'Review' : 'Ke kontrole') : (locale === 'en' ? 'Verification' : 'K ověření'));
      expect(record.relationships).toEqual(await store.execute('list_task_relationships', { taskId: record.id }, identity));
      for (const { otherTask } of record.relationships) {
        const target = records.find(r => r.id === otherTask.id);
        expect(otherTask).toEqual({ id: target.id, name: target.name, state: target.state });
      }
    }
  }
  expect(JSON.stringify(snapshot)).toBe(before);
  expect(Object.fromEntries(snapshot.records.map(r => [r.id, r.data]))).toEqual(data);
});

it('projects open blockers from the stored relationships on every snapshot without leaking the owner request', async () => {
  const viewer = { issuer: 'https://issuer.example', sub: 'sample-owner', email: 'owner@example.com' };
  const requestedFrom = [{ issuer: viewer.issuer, sub: viewer.sub }];
  const { store, db } = fixture({
    upgrade: { name: 'Upgrade admin tool', state: 'running', implementer: 'Sample agent' },
    migration: { name: 'Database migration', state: 'running', implementer: 'Sample agent', requestedFrom, nextAction: { label: 'Decide on the first merge request' } },
    archive: { name: 'Archive cleanup', state: 'done' },
    related: { name: 'Related notes', state: 'running' },
  }, [['blocks', 'migration', 'upgrade'], ['blocks', 'archive', 'upgrade'], ['relates_to', 'related', 'upgrade'], ['blocks', 'upgrade', 'related']]);
  const load = async () => {
    const records = SupervisorLive.normalizeRecords(dashboardData(await store.dashboard(), viewer).records);
    return { records, byId: id => records.find(record => record.id === id) };
  };
  let { records, byId } = await load();
  // Only the open blocker counts; the done blocker, relates_to and the downstream edge do not.
  expect(openBlockers(byId('upgrade'))).toEqual([{ id: 'migration', name: 'Database migration', state: 'running' }]);
  expect(openBlockers(byId('related'))).toEqual([{ id: 'upgrade', name: 'Upgrade admin tool', state: 'running' }]);
  for (const id of ['migration', 'archive']) expect(openBlockers(byId(id))).toEqual([]);
  // The owner request stays on the task carrying it; the blocked task keeps its own assignee.
  expect(byId('migration').waitingOnYou).toBe(true);
  expect(byId('upgrade')).toMatchObject({ waitingOnYou: false, implementer: 'Sample agent' });
  expect(byId('upgrade').nextAction).toBeUndefined();
  expect(records.filter(record => record.waitingOnYou).map(record => record.id)).toEqual(['migration']);

  // Several open blockers keep the snapshot order.
  db.prepare("UPDATE records SET data = json_set(data, '$.state', 'review') WHERE id = 'archive'").run();
  ({ byId } = await load());
  expect(openBlockers(byId('upgrade')).map(task => [task.id, task.state])).toEqual([['archive', 'review'], ['migration', 'running']]);
  // A blocker marked done, a removed relationship and a deleted blocker all stop blocking on the next load.
  db.prepare("UPDATE records SET data = json_set(data, '$.state', 'done') WHERE id = 'migration'").run();
  ({ byId } = await load());
  expect(openBlockers(byId('upgrade')).map(task => task.id)).toEqual(['archive']);
  db.prepare("DELETE FROM task_relationships WHERE kind = 'blocks' AND from_id = 'archive'").run();
  ({ byId } = await load());
  expect(openBlockers(byId('upgrade'))).toEqual([]);
  db.prepare("UPDATE records SET data = json_set(data, '$.state', 'running') WHERE id = 'migration'").run();
  db.prepare("DELETE FROM records WHERE id = 'migration'").run();
  ({ records, byId } = await load());
  expect(openBlockers(byId('upgrade'))).toEqual([]);
  expect(records.some(record => record.waitingOnYou)).toBe(false);
});

it('uses endpoint indexes for the targeted OR query', () => {
  const { db } = fixture({}, []);
  const plan = db.prepare('EXPLAIN QUERY PLAN SELECT * FROM task_relationships WHERE from_id = ? OR to_id = ?').all('a', 'a');
  expect(plan.map(row => row.detail).join('\n')).toContain('MULTI-INDEX OR');
  expect(plan.some(row => /SCAN task_relationships/.test(row.detail))).toBe(false);
});

it('stores follow-up timing on nextAction with revision checks, preserving old rows, due dates and source checks', async () => {
  const legacy = { label: 'Legacy review', isViewer: true, links: { preview: { state: 'not_relevant' } } };
  const lastCheck = { result: 'Source checked', source: 'manual', evidence: [], recordedAt: '2026-11-28T00:00:00Z', actor: 'test@example.invalid', clientId: null };
  const { store, db } = fixture({ old: { name: 'Old', dueDate: '2026-03-20', nextAction: legacy, lastCheck } }, []);
  db.prepare("UPDATE records SET checkedAt = '2026-11-28T00:00:00Z'").run();
  Object.assign(store.ctx, { getWebSockets: () => [] });
  store.env = {};
  Object.assign(store.ctx.storage, { transactionSync: fn => fn(), sync: async () => {} });
  const writer = { ...identity, clientId: null, capabilities: ['supervisor:read', 'supervisor:write'] };
  const call = async (tool, args) => JSON.parse(await store.call(tool, args, writer));
  const raw = () => ({
    row: db.prepare('SELECT data, rev, checkedAt FROM records WHERE id = ?').get('old'),
    audit: db.prepare('SELECT count(*) AS n FROM audit').get().n,
    version: db.prepare('SELECT version FROM store_state').get().version,
  });
  // An older stored row reads back unchanged.
  expect((await call('get_record', { id: 'old' })).value.data).toEqual({ name: 'Old', dueDate: '2026-03-20', nextAction: legacy, lastCheck });

  const handoff = { sentAt: '2026-03-10T09:00:00Z', evidence: [{ label: 'Message', url: 'https://example.com/message' }] };
  const acceptance = { confirmedAt: '2026-03-11T09:00:00Z', evidence: [{ label: 'Reply', url: 'https://example.com/reply' }] };
  const steps = [
    { ...legacy, responsible: 'Sample reviewer', handoff, nextCheckAt: '2026-03-11T09:00:00Z' },
    { ...legacy, responsible: 'Sample reviewer', handoff, lastReminderAt: '2026-03-11T09:00:00Z', nextCheckAt: '2026-03-12T09:00:00Z' },
    { ...legacy, responsible: 'Sample reviewer', handoff, acceptance, lastReminderAt: '2026-03-11T09:00:00Z', nextCheckAt: '2026-03-12T09:00:00Z' },
    { label: 'Replacement action', responsible: 'Sample operator' },
    null,
  ];
  for (const [index, nextAction] of steps.entries()) {
    const rev = index + 1;
    const written = await call('upsert_record', { id: 'old', expectedRev: rev, patch: { nextAction } });
    expect(written.value).toMatchObject({ rev: rev + 1, checkedAt: '2026-11-28T00:00:00Z' });
    const stored = raw();
    expect(JSON.parse(stored.row.data)).toEqual({ name: 'Old', dueDate: '2026-03-20', nextAction, lastCheck });
    expect(stored.row).toMatchObject({ rev: rev + 1, checkedAt: '2026-11-28T00:00:00Z' });
    expect((await call('get_record', { id: 'old' })).value).toEqual(written.value);
    // Retry with the consumed revision, and invalid follow-up writes, leave storage untouched.
    expect(await call('upsert_record', { id: 'old', expectedRev: rev, patch: { nextAction } })).toEqual({ error: { error: 'rev_conflict', currentRev: rev + 1 } });
    for (const invalid of [{ acceptance: { confirmedAt: '2026-03-11T09:00:00Z' } }, { handoff: { ...handoff, accepted: true } }, { lastReminderAt: 'yesterday' }]) {
      expect(await call('upsert_record', { id: 'old', expectedRev: rev + 1, patch: { nextAction: { ...nextAction, ...invalid } } })).toEqual({ error: { error: 'invalid_arguments' } });
    }
    expect(raw()).toEqual(stored);
  }
});

it('never reads older stored acceptance backed only by the handoff message, or dated before it, as confirmed', async () => {
  const message = [{ label: 'Message', url: 'https://example.com/message' }];
  const handoff = { sentAt: '2026-03-10T09:00:00+01:00', evidence: message };
  const rows = {
    sameUrl: { name: 'Same URL', nextAction: { label: 'Review', handoff, acceptance: { confirmedAt: '2026-03-10T10:00:00Z', evidence: [{ label: 'Accepted', url: 'https://example.com/message' }] } } },
    early: { name: 'Early', nextAction: { label: 'Review', handoff, acceptance: { confirmedAt: '2026-03-10T09:30:00+02:00', evidence: [{ label: 'Reply', url: 'https://example.com/reply' }] } } },
    legacy: { name: 'Legacy', nextAction: { text: 'Inspect the plan', who: 'Operator', isViewer: false } },
  };
  const { store, db } = fixture(rows, []);
  Object.assign(store.ctx, { getWebSockets: () => [] });
  store.env = {};
  Object.assign(store.ctx.storage, { transactionSync: fn => fn(), sync: async () => {} });
  const writer = { ...identity, clientId: null, capabilities: ['supervisor:read', 'supervisor:write'] };
  const call = async (tool, args) => JSON.parse(await store.call(tool, args, writer));
  const raw = () => db.prepare('SELECT id, data, rev FROM records ORDER BY id').all();
  const before = raw();
  for (const [id, data] of Object.entries(rows)) {
    const read = (await call('get_record', { id })).value;
    expect(read.data).toEqual(data);
    expect(followUpStatus(read.data).acceptance).toEqual({ status: 'unknown' });
  }
  expect(followUpStatus(rows.legacy)).toMatchObject({ action: 'Inspect the plan', responsible: 'Operator' });
  // Rewriting an insufficient acceptance is rejected; the stored rows stay untouched.
  for (const id of ['sameUrl', 'early']) {
    expect(await call('upsert_record', { id, expectedRev: 1, patch: { nextAction: rows[id].nextAction } })).toEqual({ error: { error: 'invalid_arguments' } });
  }
  expect(raw()).toEqual(before);
  expect(db.prepare('SELECT count(*) AS n FROM audit').get().n).toBe(0);
});

describe('list_supervision_items', () => {
  const NOW = Date.parse('2026-03-10T12:00:00Z');
  const reader = { ...identity, issuer: 'https://synthetic.example', sub: 'reader', clientId: null };
  const handoff = { sentAt: '2026-03-09T09:00:00Z', evidence: [{ label: 'Message', url: 'https://example.com/message' }] };
  const acceptance = { confirmedAt: '2026-03-09T10:00:00Z', evidence: [{ label: 'Reply', url: 'https://example.com/reply' }] };
  const label = fields => ({ label: 'Review results', responsible: 'Sample reviewer', ...fields });
  const rows = {
    'a:check-due': { owner: 'Sample operator', nextAction: label({ nextCheckAt: '2026-03-10T12:00:00Z' }) },
    'b:future-wait': { nextAction: label({ nextCheckAt: '2026-03-10T12:00:00.001Z' }) },
    'c:retry-scheduled': { nextAction: label({ handoff, lastReminderAt: '2026-03-10T09:00:00Z', nextCheckAt: '2026-03-11T09:00:00Z' }) },
    'd:handoff-due': { nextAction: label({ handoff, lastReminderAt: '2026-03-10T09:00:00Z', nextCheckAt: '2026-03-10T11:59:59Z' }) },
    'e:done': { state: 'done', dueDate: '2026-03-01', nextAction: label({ handoff, nextCheckAt: '2026-03-01T00:00:00Z' }) },
    'f:legacy-next-step': { name: 'Legacy', nextStep: 'Inspect live updates' },
    'g:legacy-missing': { name: 'Legacy', status: 'Older record without a next step' },
    'h:commitment': { dueDate: '2026-03-09', nextAction: label() },
    'i:decision': { dueDate: '2026-03-01', requestedFrom: [{ issuer: reader.issuer, sub: reader.sub }], nextAction: label() },
    'j:accepted': { nextAction: label({ handoff, acceptance, nextCheckAt: '2026-03-11T00:00:00Z' }) },
    'k:legacy-text': { nextAction: { text: 'Inspect the plan', who: 'Operator', isViewer: true, nextCheckAt: '2026-03-10T00:00:00Z' } },
    'l:due-today': { dueDate: '2026-03-10', nextAction: label() },
    'z:future-late': { nextAction: label({ nextCheckAt: '2026-03-10T13:00:00Z' }) },
  };
  const expected = [
    ['a:check-due', ['check_overdue'], 'owner_follow_up'],
    ['d:handoff-due', ['check_overdue', 'handoff_unacknowledged'], 'owner_follow_up'],
    ['g:legacy-missing', ['next_step_missing'], 'owner_follow_up'],
    ['h:commitment', ['commitment_missed'], 'owner_follow_up'],
    ['i:decision', ['commitment_missed'], 'user_decision'],
    ['k:legacy-text', ['check_overdue'], 'owner_follow_up'],
  ];
  const summary = items => items.map(item => [item.id, item.reasons.map(reason => reason.code), item.kind]);
  let store, exec, db;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    ({ store, exec, db } = fixture(rows, []));
    store.env = {};
  });
  afterEach(() => vi.useRealTimers());
  const call = async (args, who = reader) => JSON.parse(await store.call('list_supervision_items', args, who));
  async function pages(limit) {
    const all = [];
    let cursor, page;
    do {
      page = (await call({ limit, ...(cursor ? { cursor } : {}) })).value;
      expect(page.items.length).toBeLessThanOrEqual(limit);
      all.push(page);
      cursor = page.nextCursor;
    } while (cursor);
    return all;
  }
  const dump = () => ({
    records: db.prepare('SELECT * FROM records ORDER BY id').all(),
    audit: db.prepare('SELECT count(*) AS n FROM audit').get().n,
    version: db.prepare('SELECT version FROM store_state').get().version,
  });

  it('pages across boundaries to exactly the full fixture selection at a fixed clock, without side effects', async () => {
    const before = dump();
    const full = (await call({})).value;
    expect(full).toMatchObject({ asOf: '2026-03-10T12:00:00.000Z', nextCursor: null });
    expect(summary(full.items)).toEqual(expected);
    const reference = Object.entries(rows).map(([id, data]) => supervisionItem({ id, data, rev: 1, checkedAt: null, updatedAt: '2026-11-28T00:00:00Z' }, NOW, 'UTC', reader)).filter(Boolean);
    expect(full.items).toEqual(reference);
    expect(full.items[0]).toEqual({ id: 'a:check-due', rev: 1, updatedAt: '2026-11-28T00:00:00Z', checkedAt: null, owner: 'Sample operator', responsible: 'Sample reviewer', kind: 'owner_follow_up', waitingOnYou: false, reasons: [{ code: 'check_overdue', nextCheckAt: '2026-03-10T12:00:00Z', lastReminderAt: null }] });
    expect(full.items.find(item => item.id === 'i:decision')).toMatchObject({ kind: 'user_decision', waitingOnYou: true });
    for (const limit of [1, 2, 4, 6]) {
      const all = await pages(limit);
      expect(all.flatMap(page => page.items)).toEqual(full.items);
      expect(new Set(all.map(page => page.asOf))).toEqual(new Set([full.asOf]));
    }
    // Repeated reads are identical and never write, audit, bump the version or broadcast.
    expect((await call({})).value).toEqual(full);
    expect(exec.mock.calls.every(([query]) => /^\s*SELECT\b/i.test(query))).toBe(true);
    expect(dump()).toEqual(before);
  });

  it('evaluates every later page at the first page clock, and a fresh read at the new clock', async () => {
    const first = (await call({ limit: 1 })).value;
    expect(summary(first.items)).toEqual([expected[0]]);
    vi.setSystemTime(NOW + 2 * 60 * 60 * 1000);
    const rest = [];
    for (let cursor = first.nextCursor; cursor;) {
      const page = (await call({ limit: 2, cursor })).value;
      expect(page.asOf).toBe(first.asOf);
      rest.push(...page.items); cursor = page.nextCursor;
    }
    expect(summary([...first.items, ...rest])).toEqual(expected);
    const later = (await call({})).value;
    expect(later.asOf).toBe('2026-03-10T14:00:00.000Z');
    expect(summary(later.items).map(([id]) => id)).toEqual(['a:check-due', 'b:future-wait', 'd:handoff-due', 'g:legacy-missing', 'h:commitment', 'i:decision', 'k:legacy-text', 'z:future-late']);
  });

  it('uses the deployment display timezone for missed commitments', async () => {
    vi.setSystemTime(Date.parse('2026-03-09T23:30:00Z'));
    const ids = async () => (await call({})).value.items.filter(item => item.reasons.some(reason => reason.code === 'commitment_missed')).map(item => item.id);
    expect(await ids()).toEqual(['i:decision']);
    store.env = { DISPLAY_TIMEZONE: 'Europe/Prague' };
    expect(await ids()).toEqual(['h:commitment', 'i:decision']);
  });

  it('bounds the records examined per call and still covers every record', async () => {
    const many = {};
    for (let index = 0; index < 1200; index++) many[`fill:${String(index).padStart(4, '0')}`] = { nextStep: 'Recorded' };
    for (const id of ['fill:0000', 'fill:0500', 'fill:1199']) many[id] = { nextStep: '' };
    ({ store, exec } = fixture(many, []));
    store.env = {};
    const all = await pages(100);
    expect(all.map(page => page.items.map(item => item.id))).toEqual([['fill:0000'], ['fill:0500'], ['fill:1199']]);
    const scans = exec.mock.calls.filter(([query]) => /FROM records WHERE id > \?/.test(query));
    expect(scans.map(([, after, limit]) => [after, limit])).toEqual([['', 501], ['fill:0499', 501], ['fill:0999', 501]]);
  });

  it('requires read scope and rejects invalid pagination arguments without reading records', async () => {
    const writeOnly = { ...reader, capabilities: ['supervisor:write'] };
    expect(await call({}, writeOnly)).toEqual({ error: { error: 'insufficient_scope' } });
    for (const args of [{ limit: 0 }, { limit: 101 }, { limit: 1.5 }, { cursor: '' }, { cursor: 'not a cursor' }, { cursor: 'eyJ4IjoxfQ' }, { prefix: 'a' }, { cursor: 'a'.repeat(2049) }]) {
      expect(await call(args)).toEqual({ error: { error: 'invalid_arguments' } });
    }
    expect(exec.mock.calls.filter(([query]) => /FROM records/.test(query))).toEqual([]);
  });
});
