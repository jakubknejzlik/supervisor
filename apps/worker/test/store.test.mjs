import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { dashboardData } from '../src/dashboard.ts';
import { SupervisorLive, compareRecords } from '../../dashboard/src/app.js';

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

it('uses endpoint indexes for the targeted OR query', () => {
  const { db } = fixture({}, []);
  const plan = db.prepare('EXPLAIN QUERY PLAN SELECT * FROM task_relationships WHERE from_id = ? OR to_id = ?').all('a', 'a');
  expect(plan.map(row => row.detail).join('\n')).toContain('MULTI-INDEX OR');
  expect(plan.some(row => /SCAN task_relationships/.test(row.detail))).toBe(false);
});
