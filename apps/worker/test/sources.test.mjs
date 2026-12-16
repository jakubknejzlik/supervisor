import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dashboardData } from '../src/dashboard.ts';
import { visibleSources, sourceLinkLabel, sourceIntervalLabel, SOURCE_CHECK_INTERVALS as DASHBOARD_INTERVALS } from '../../dashboard/src/app.js';
import { schemas, isWrite } from '@supervisor/core/schema';
import { SOURCE_ATTEMPTS_SHOWN, SOURCE_REASONS, SOURCE_CHECK_INTERVALS, SOURCE_DEFAULT_CHECK_INTERVAL, SOURCE_DUE_TOLERANCE_MINUTES } from '@supervisor/core/sources';

vi.mock('cloudflare:workers', () => ({ DurableObject: class { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } }));
vi.stubGlobal('WebSocketRequestResponsePair', class {});
const { SupervisorStore } = await import('../src/store.ts');

// Synthetic fixtures with a fixed clock: the real store over in-memory SQLite.
const T0 = Date.parse('2026-12-01T08:00:00.000Z');
const minutes = n => new Date(T0 + n * 60000).toISOString();
const writer = { issuer: 'https://access.example.com', sub: 'sample-agent', email: 'agent@example.com', clientId: null, capabilities: ['supervisor:read', 'supervisor:write'] };
const reader = { ...writer, sub: 'sample-reader', email: 'reader@example.com', capabilities: ['supervisor:read'] };
const databases = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

class ClockStore extends SupervisorStore {
  clock = T0;
  sourceNow() { return this.clock; }
}
function setup(seed) {
  const db = new DatabaseSync(':memory:'); databases.push(db);
  seed?.(db);
  const exec = (query, ...bindings) => {
    if (!/^\s*(SELECT|PRAGMA)\b/i.test(query)) { bindings.length ? db.prepare(query).run(...bindings) : db.exec(query); return { rowsWritten: 1 }; }
    const rows = db.prepare(query).all(...bindings);
    return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() };
  };
  const broadcasts = [];
  const storage = { sql: { exec }, sync: async () => {} };
  const store = new ClockStore({ storage, setWebSocketAutoResponse() {}, getWebSockets: () => [{ send: event => broadcasts.push(JSON.parse(event)) }] }, {});
  // Attachments are out of this fixture; the snapshot only counts linked files.
  db.exec('CREATE TABLE files (id TEXT PRIMARY KEY, state TEXT); CREATE TABLE task_files (task_id TEXT, file_id TEXT);');
  // A real SQLite transaction proves rejected writes leave nothing behind.
  storage.transactionSync = fn => {
    db.exec('BEGIN');
    try { const result = fn(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  const call = async (tool, args, who = writer) => JSON.parse(await store.call(tool, args, who));
  const manage = async (action, id, body, who = writer) => JSON.parse(await store.manageSource(action, id, body, who));
  const add = async (type, name) => (await manage('create', null, { type, name })).value.source;
  const check = (sourceId, result, extra = {}) => call('record_source_check', { sourceId, result, ...extra });
  const at = n => { store.clock = T0 + n * 60000; };
  const snapshot = async () => dashboardData(await store.dashboard(), writer);
  const rows = (table, where = '') => db.prepare(`SELECT * FROM ${table} ${where}`).all();
  return { store, db, call, manage, add, check, at, snapshot, rows, broadcasts };
}

describe('source registry', () => {
  it('keeps two Slack workspaces, one email account and one Jira instance as separate manually added rows', async () => {
    const { add, call, snapshot } = setup();
    const created = [await add('slack', 'Acme workspace'), await add('slack', 'Partner workspace'), await add('email', 'Support inbox'), await add('jira', 'Acme Jira')];
    expect(new Set(created.map(source => source.id)).size).toBe(4);
    for (const source of created) expect(source).toMatchObject({ enabled: true, createdAt: minutes(0), lastAttempt: null, lastCompleteSuccessAt: null, checkpoint: null });
    const listed = (await call('list_sources', {})).value.sources;
    expect(listed.map(source => [source.type, source.name])).toEqual([
      ['email', 'Support inbox'], ['jira', 'Acme Jira'], ['slack', 'Acme workspace'], ['slack', 'Partner workspace'],
    ]);
    expect((await snapshot()).sourceCoverage.map(source => source.id).sort()).toEqual(created.map(source => source.id).sort());
  });

  it('rejects invalid source rows, read-only writers and unknown actions without creating anything', async () => {
    const { manage, rows } = setup();
    for (const body of [{ type: 'Slack', name: 'x' }, { type: 'slack', name: '' }, { type: 'slack', name: ' ' }, { type: 'slack', name: 'a'.repeat(121) },
      { type: 'slack', name: 'Bad\nname' }, { type: 'slack' }, { type: 'slack', name: 'x', token: 'secret' }, null]) {
      expect((await manage('create', null, body)).error).toEqual({ error: 'invalid_arguments' });
    }
    expect((await manage('create', null, { type: 'slack', name: 'x' }, reader)).error).toEqual({ error: 'insufficient_scope' });
    expect(rows('sources')).toEqual([]);
  });

  it('records success, incomplete and failed attempts; only a complete success moves the last complete success and checkpoint', async () => {
    const { add, check, at, call, snapshot, store } = setup();
    const source = await add('slack', 'Acme workspace');
    const task = (await call('upsert_record', { id: 'sample:task', expectedRev: 0, patch: { name: 'Task', sourceId: source.id } })).value;

    at(10);
    const success = (await check(source.id, 'success', { checkpoint: '1764576000.000100' })).value;
    expect(success.attempt).toEqual({ at: minutes(10), result: 'success', reason: null, note: null });
    expect(success.source).toMatchObject({ lastAttempt: success.attempt, lastCompleteSuccessAt: minutes(10), checkpoint: '1764576000.000100' });

    at(20);
    const incomplete = (await check(source.id, 'incomplete', { reason: 'rate_limit', note: 'Stopped after 3 of 5 channels' })).value;
    expect(incomplete.source).toMatchObject({
      lastAttempt: { at: minutes(20), result: 'incomplete', reason: 'rate_limit', note: 'Stopped after 3 of 5 channels' },
      lastCompleteSuccessAt: minutes(10), checkpoint: '1764576000.000100',
    });
    // A partial scan cannot hand in a checkpoint past data it did not process.
    expect((await check(source.id, 'incomplete', { reason: 'timeout', checkpoint: '1764579999.000000' })).error).toEqual({ error: 'invalid_arguments' });

    at(30);
    const failed = (await check(source.id, 'failed', { reason: 'auth' })).value;
    expect(failed.source).toMatchObject({ lastAttempt: { at: minutes(30), result: 'failed', reason: 'auth', note: null }, lastCompleteSuccessAt: minutes(10), checkpoint: '1764576000.000100' });

    const [row] = (await call('list_sources', {})).value.sources;
    expect(row).toMatchObject({ lastAttempt: { at: minutes(30), result: 'failed', reason: 'auth' }, lastCompleteSuccessAt: minutes(10), checkpoint: '1764576000.000100', updatedAt: minutes(0) });
    const coverage = (await snapshot()).sourceCoverage[0];
    expect(coverage.attempts.map(attempt => [attempt.at, attempt.result, attempt.reason])).toEqual([
      [minutes(30), 'failed', 'auth'], [minutes(20), 'incomplete', 'rate_limit'], [minutes(10), 'success', null],
    ]);
    // A failure is only the result of that attempt: tasks are untouched.
    expect((await call('get_record', { id: task.id })).value).toEqual(task);
    expect(store.clock).toBe(T0 + 30 * 60000);
  });

  it('requires a fixed safe reason category for incomplete and failed attempts and bounds the note on the server', async () => {
    const { add, check, rows } = setup();
    const source = await add('email', 'Support inbox');
    expect(SOURCE_REASONS).toEqual(['auth', 'permission', 'rate_limit', 'network', 'no_access', 'timeout', 'other']);
    for (const reason of SOURCE_REASONS) expect((await check(source.id, 'failed', { reason })).value.attempt.reason).toBe(reason);
    expect((await check(source.id, 'incomplete', { reason: 'other', note: 'n'.repeat(200) })).value.attempt.note).toHaveLength(200);
    const before = rows('source_attempts').length;
    for (const [result, extra] of [
      ['failed', {}], ['incomplete', {}], ['failed', { reason: 'server_error' }], ['success', { reason: 'auth' }], ['success', { note: 'ok' }],
      ['failed', { reason: 'other', note: 'n'.repeat(201) }], ['failed', { reason: 'other', note: 'line\nbreak' }],
      ['failed', { reason: 'other', note: 'from owner@example.com' }], ['failed', { reason: 'other', note: 'see https://example.com/log' }],
      ['failed', { reason: 'other', body: '{"error":"raw"}' }], ['partial', { reason: 'other' }],
      ['success', { checkpoint: 'has space' }], ['success', { checkpoint: 'c'.repeat(201) }],
    ]) expect((await check(source.id, result, extra)).error, JSON.stringify([result, extra])).toEqual({ error: 'invalid_arguments' });
    expect(rows('source_attempts')).toHaveLength(before);
  });

  it('shows at most the last 15 attempts while an older last complete success stays visible', async () => {
    const { add, check, at, snapshot, rows } = setup();
    const source = await add('jira', 'Acme Jira');
    at(1); await check(source.id, 'success', { checkpoint: 'cursor-1' });
    for (let n = 2; n <= 18; n++) { at(n); await check(source.id, n % 2 ? 'failed' : 'incomplete', { reason: 'network' }); }
    const coverage = (await snapshot()).sourceCoverage[0];
    expect(SOURCE_ATTEMPTS_SHOWN).toBe(15);
    expect(coverage.attempts).toHaveLength(15);
    expect(coverage.attempts[0].at).toBe(minutes(18));
    expect(coverage.attempts.at(-1).at).toBe(minutes(4));
    expect(coverage.attempts.some(attempt => attempt.result === 'success')).toBe(false);
    expect(coverage).toMatchObject({ lastCompleteSuccessAt: minutes(1), checkpoint: 'cursor-1', lastAttempt: { at: minutes(18) } });
    expect(rows('source_attempts')).toHaveLength(15);
  });

  it('hides a disabled source from the default list and check, still records its results and restores it intact when re-enabled', async () => {
    const { add, manage, check, at, call, snapshot } = setup();
    const active = await add('slack', 'Acme workspace'), paused = await add('slack', 'Partner workspace');
    at(5); await check(paused.id, 'success', { checkpoint: 'p-5' });
    at(6); await check(paused.id, 'failed', { reason: 'permission' });
    at(7);
    const disabled = (await manage('update', paused.id, { enabled: false })).value.source;
    expect(disabled).toMatchObject({ enabled: false, updatedAt: minutes(7), lastCompleteSuccessAt: minutes(5), checkpoint: 'p-5' });
    // The check reads the default list, so it skips the disabled source.
    expect((await call('list_sources', {})).value.sources.map(source => source.id)).toEqual([active.id]);
    expect((await call('list_sources', { includeDisabled: true })).value.sources.map(source => [source.id, source.enabled])).toEqual([[active.id, true], [paused.id, false]]);
    const data = await snapshot();
    expect(visibleSources(data.sourceCoverage).map(source => source.id)).toEqual([active.id]);
    expect(visibleSources(data.sourceCoverage, true).map(source => source.id)).toEqual([active.id, paused.id]);
    // A result written for a source disabled during the check is still recorded.
    at(8);
    expect((await check(paused.id, 'incomplete', { reason: 'timeout' })).value.source).toMatchObject({ enabled: false, lastAttempt: { at: minutes(8), result: 'incomplete' } });
    at(9);
    const restored = (await manage('update', paused.id, { enabled: true })).value.source;
    expect(restored).toMatchObject({ enabled: true, lastCompleteSuccessAt: minutes(5), checkpoint: 'p-5', lastAttempt: { at: minutes(8), result: 'incomplete', reason: 'timeout' } });
    expect((await snapshot()).sourceCoverage.find(source => source.id === paused.id).attempts.map(attempt => attempt.at)).toEqual([minutes(8), minutes(6), minutes(5)]);
  });

  it('deletes only after confirmation, keeps the audit trail and every linked task, and renders it as a deleted source', async () => {
    const { add, manage, check, call, snapshot, rows } = setup();
    const source = await add('email', 'Support inbox');
    await check(source.id, 'success');
    const tasks = [];
    for (const id of ['sample:from-email-a', 'sample:from-email-b']) {
      tasks.push((await call('upsert_record', { id, expectedRev: 0, patch: { name: id, sourceId: source.id, links: { other: [{ label: 'Thread', url: 'https://example.com/thread' }] } } })).value);
    }
    expect((await call('add_task_relationship', { type: 'relates_to', fromTaskId: tasks[0].id, toTaskId: tasks[1].id })).value.created).toBe(true);
    expect((await snapshot()).records[0].sourceLink).toEqual({ id: source.id, type: 'email', name: 'Support inbox', state: 'enabled' });

    for (const body of [{}, { confirm: false }, null]) expect((await manage('delete', source.id, body)).error).toEqual({ error: 'invalid_arguments' });
    expect(rows('sources')).toHaveLength(1);
    expect((await manage('delete', source.id, { confirm: true }, reader)).error).toEqual({ error: 'insufficient_scope' });

    expect((await manage('delete', source.id, { confirm: true })).value).toEqual({ deleted: true, id: source.id });
    expect(rows('sources')).toEqual([]);
    expect(rows('source_attempts')).toEqual([]);
    expect((await call('list_sources', { includeDisabled: true })).value.sources).toEqual([]);
    const audit = (await call('get_audit', { recordId: `source:${source.id}` })).value;
    expect(audit.map(row => row.tool)).toEqual(['delete_source', 'record_source_check', 'create_source']);
    expect(audit[0]).toMatchObject({ actor: 'agent@example.com', note: 'email:Support inbox', changedFields: ['deleted'] });
    for (const task of tasks) expect((await call('get_record', { id: task.id })).value).toEqual(task);
    expect((await call('list_task_relationships', { taskId: tasks[0].id })).value).toHaveLength(1);

    const data = await snapshot();
    expect(data.sourceCoverage).toEqual([]);
    for (const record of data.records) {
      expect(record.sourceLink).toEqual({ id: source.id, type: 'email', name: 'Support inbox', state: 'deleted' });
      expect(record.links.other).toHaveLength(1);
    }
    expect(sourceLinkLabel(data.records[0].sourceLink, 'en')).toBe('Deleted source: Support inbox');
    expect(sourceLinkLabel(data.records[0].sourceLink, 'cs')).toBe('Smazaný zdroj: Support inbox');
    expect((await manage('delete', source.id, { confirm: true })).error).toEqual({ error: 'source_deleted' });
  });

  it('rejects a result for a deleted or unknown source without recreating it', async () => {
    const { add, manage, check, call, rows } = setup();
    const source = await add('slack', 'Acme workspace');
    await manage('delete', source.id, { confirm: true });
    const auditBefore = (await call('get_audit', {})).value.length;
    expect((await check(source.id, 'success')).error).toEqual({ error: 'source_deleted' });
    expect((await check(source.id, 'failed', { reason: 'auth' })).error).toEqual({ error: 'source_deleted' });
    expect((await check('00000000-0000-4000-8000-000000000001', 'success')).error).toEqual({ error: 'source_not_found' });
    expect((await manage('update', source.id, { enabled: true })).error).toEqual({ error: 'source_deleted' });
    expect(rows('sources')).toEqual([]);
    expect(rows('source_attempts')).toEqual([]);
    expect((await call('get_audit', {})).value).toHaveLength(auditBefore);
  });

  it('validates task links to the registry while keeping an unchanged link to a deleted source', async () => {
    const { add, manage, call } = setup();
    const kept = await add('jira', 'Acme Jira'), removed = await add('slack', 'Old workspace');
    const task = (await call('upsert_record', { id: 'sample:linked', expectedRev: 0, patch: { sourceId: removed.id } })).value;
    await manage('delete', removed.id, { confirm: true });
    expect((await call('upsert_record', { id: 'sample:other', expectedRev: 0, patch: { sourceId: 'not-a-uuid' } })).error).toEqual({ error: 'invalid_arguments' });
    expect((await call('upsert_record', { id: 'sample:other', expectedRev: 0, patch: { sourceId: '00000000-0000-4000-8000-000000000001' } })).error).toEqual({ error: 'source_not_found' });
    expect((await call('upsert_record', { id: 'sample:other', expectedRev: 0, patch: { sourceId: removed.id } })).error).toEqual({ error: 'source_deleted' });
    expect((await call('get_record', { id: 'sample:other' })).error).toEqual({ error: 'record_not_found' });
    const unchanged = (await call('upsert_record', { id: task.id, expectedRev: 1, patch: { sourceId: removed.id, state: 'review' } })).value;
    expect(unchanged.data).toEqual({ sourceId: removed.id, state: 'review' });
    expect((await call('upsert_record', { id: task.id, expectedRev: 2, patch: { sourceId: kept.id } })).value.data.sourceId).toBe(kept.id);
    expect((await call('upsert_record', { id: task.id, expectedRev: 3, patch: { sourceId: null } })).value.data.sourceId).toBe(null);
  });

  it('requires write capability for check results and broadcasts each committed source change', async () => {
    const { add, check, call, manage, broadcasts } = setup();
    const source = await add('slack', 'Acme workspace');
    expect((await call('record_source_check', { sourceId: source.id, result: 'success' }, reader)).error).toEqual({ error: 'insufficient_scope' });
    expect((await call('list_sources', {}, reader)).value.sources).toHaveLength(1);
    await check(source.id, 'success');
    await manage('update', source.id, { enabled: true }); // no-op: no version bump
    await manage('update', source.id, { enabled: false });
    expect(broadcasts.map(event => event.version)).toEqual([1, 2, 3]);
  });

  it('labels enabled, disabled and deleted links and ignores malformed ones', () => {
    expect(sourceLinkLabel({ name: 'Acme', state: 'enabled' }, 'en')).toBe('Acme');
    expect(sourceLinkLabel({ name: 'Acme', state: 'disabled' }, 'en')).toBe('Acme (disabled)');
    for (const link of [null, undefined, {}, { name: '' }, 'Acme']) expect(sourceLinkLabel(link, 'en')).toBe(null);
    expect(visibleSources(null)).toEqual([]);
    expect(visibleSources([null, { id: 'a' }, { id: 'b', enabled: false }, { enabled: true }])).toEqual([{ id: 'a' }]);
  });
});

// The #119 registry table, before check intervals existed.
const LEGACY_SOURCES = `CREATE TABLE sources (
  id TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  last_attempt_at TEXT, last_attempt_result TEXT CHECK(last_attempt_result IN ('success','incomplete','failed')),
  last_attempt_reason TEXT, last_attempt_note TEXT,
  last_complete_success_at TEXT, checkpoint TEXT)`;
const HOUR = 60;
// One run of the existing check: read the default list, scan, record one result
// per listed source `scanMinutes` later. Returns the IDs it selected.
async function checkRun({ call, check, at }, startMinute, scanMinutes = 0) {
  at(startMinute);
  const selected = (await call('list_sources', {})).value.sources.map(source => source.id);
  at(startMinute + scanMinutes);
  for (const id of selected) expect((await check(id, 'success')).error).toBeUndefined();
  return selected;
}
function countRuns(runs) {
  const counts = {};
  for (const run of runs) for (const id of run) counts[id] = (counts[id] ?? 0) + 1;
  return counts;
}

describe('source check interval', () => {
  it('checks an hourly source on each of 24 hourly runs and a daily source once; skipped runs record nothing', async () => {
    const env = setup();
    const { add, manage, rows, call } = env;
    const hourly = (await manage('create', null, { type: 'slack', name: 'Hourly workspace', checkIntervalMinutes: 60 })).value.source;
    const daily = (await manage('create', null, { type: 'email', name: 'Daily inbox', checkIntervalMinutes: 1440 })).value.source;
    const everyRun = await add('jira', 'Default Jira');
    expect([hourly.checkIntervalMinutes, daily.checkIntervalMinutes, everyRun.checkIntervalMinutes]).toEqual([60, 1440, 0]);
    const runs = [];
    for (let run = 0; run < 24; run++) runs.push(await checkRun(env, run * HOUR));
    expect(countRuns(runs)).toEqual({ [hourly.id]: 24, [daily.id]: 1, [everyRun.id]: 24 });
    expect(runs[0]).toContain(daily.id);
    // Skipped runs leave neither an attempt nor an audit row behind.
    const attempts = source => rows('source_attempts', `WHERE source_id = '${source.id}'`).length;
    expect(attempts(daily)).toBe(1);
    expect((await call('get_audit', { recordId: `source:${daily.id}` })).value.map(row => row.tool)).toEqual(['record_source_check', 'create_source']);
    // The 25th hourly run is a day after the daily source's last attempt.
    expect(await checkRun(env, 24 * HOUR)).toContain(daily.id);
  });

  it('keeps hourly sources on every hourly run when the attempt is recorded after a few minutes of scanning', async () => {
    const env = setup();
    const hourly = (await env.manage('create', null, { type: 'slack', name: 'Hourly workspace', checkIntervalMinutes: 60 })).value.source;
    const daily = (await env.manage('create', null, { type: 'email', name: 'Daily inbox', checkIntervalMinutes: 1440 })).value.source;
    const runs = [];
    for (let run = 0; run < 24; run++) runs.push(await checkRun(env, run * HOUR, 7));
    expect(countRuns(runs)).toEqual({ [hourly.id]: 24, [daily.id]: 1 });
    expect(SOURCE_DUE_TOLERANCE_MINUTES).toBe(10);
    // A half-hourly check does not pull the hourly source forward.
    const half = setup();
    const source = (await half.manage('create', null, { type: 'slack', name: 'Hourly workspace', checkIntervalMinutes: 60 })).value.source;
    const halfRuns = [];
    for (let run = 0; run < 48; run++) halfRuns.push(await checkRun(half, run * 30, 3));
    expect(countRuns(halfRuns)).toEqual({ [source.id]: 24 });
  });

  it('migrates sources created without an interval to every check run, so their selection frequency is unchanged', async () => {
    const legacy = [
      ['00000000-0000-4000-8000-000000000001', 'slack', 'Legacy workspace', 1, minutes(-5)],
      ['00000000-0000-4000-8000-000000000002', 'email', 'Legacy inbox', 1, null],
      ['00000000-0000-4000-8000-000000000003', 'jira', 'Legacy paused', 0, minutes(-5)],
    ];
    const env = setup(db => {
      db.exec(LEGACY_SOURCES);
      for (const [id, type, name, enabled, attemptAt] of legacy) {
        db.prepare('INSERT INTO sources (id, type, name, enabled, created_at, updated_at, last_attempt_at, last_attempt_result) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(id, type, name, enabled, minutes(-60), minutes(-60), attemptAt, attemptAt ? 'success' : null);
      }
    });
    expect(env.rows('sources', 'ORDER BY id').map(row => [row.id, row.check_interval_minutes, row.updated_at])).toEqual(legacy.map(([id]) => [id, 0, minutes(-60)]));
    const listed = (await env.call('list_sources', { includeDisabled: true })).value.sources;
    for (const source of listed) expect(source).toMatchObject({ checkIntervalMinutes: 0, nextDueAt: null });
    // Before intervals, every run selected every enabled source; it still does.
    const runs = [];
    for (let run = 0; run < 24; run++) runs.push(await checkRun(env, run * HOUR, 2));
    expect(countRuns(runs)).toEqual({ [legacy[0][0]]: 24, [legacy[1][0]]: 24 });
    // The migration runs once; a restarted store keeps the column and values.
    const columns = env.db.prepare('PRAGMA table_info(sources)').all().filter(column => column.name === 'check_interval_minutes');
    expect(columns).toEqual([expect.objectContaining({ notnull: 1, dflt_value: '0' })]);
  });

  it('gives a new source an explicit, visible default interval', async () => {
    const { add, rows, snapshot, call } = setup();
    expect(SOURCE_DEFAULT_CHECK_INTERVAL).toBe(0);
    const source = await add('slack', 'New workspace');
    expect(source).toMatchObject({ checkIntervalMinutes: SOURCE_DEFAULT_CHECK_INTERVAL, nextDueAt: null });
    expect(rows('sources')[0].check_interval_minutes).toBe(SOURCE_DEFAULT_CHECK_INTERVAL);
    expect((await snapshot()).sourceCoverage[0]).toMatchObject({ checkIntervalMinutes: 0, nextDueAt: null });
    expect(sourceIntervalLabel(0, 'en')).toBe('Every check run');
    expect(sourceIntervalLabel(0, 'cs')).toBe('Při každé kontrole');
    const audit = (await call('get_audit', { recordId: `source:${source.id}` })).value;
    expect(audit[0]).toMatchObject({ tool: 'create_source', changedFields: ['type', 'name', 'enabled', 'checkIntervalMinutes'] });
  });

  it('moves the next due time with a changed interval and keeps the attempt history', async () => {
    const env = setup();
    const { manage, check, at, call, snapshot } = env;
    const source = (await manage('create', null, { type: 'slack', name: 'Acme workspace', checkIntervalMinutes: 60 })).value.source;
    at(0); await check(source.id, 'success', { checkpoint: 'ts-0' });
    expect((await call('list_sources', { includeNotDue: true })).value.sources[0].nextDueAt).toBe(minutes(60));

    at(30);
    const daily = (await manage('update', source.id, { checkIntervalMinutes: 1440 })).value.source;
    expect(daily).toMatchObject({ checkIntervalMinutes: 1440, nextDueAt: minutes(1440), updatedAt: minutes(30), enabled: true, lastAttempt: { at: minutes(0) }, checkpoint: 'ts-0' });
    expect((await snapshot()).sourceCoverage[0]).toMatchObject({ checkIntervalMinutes: 1440, nextDueAt: minutes(1440) });
    // The next hourly run no longer selects it; the run a day after the attempt does.
    expect(await checkRun(env, 60)).toEqual([]);
    expect(await checkRun(env, 23 * HOUR)).toEqual([]);
    expect(await checkRun(env, 24 * HOUR)).toEqual([source.id]);

    // A shorter interval that has already elapsed makes it due on the next run.
    at(24 * HOUR + 180);
    expect((await manage('update', source.id, { checkIntervalMinutes: 60 })).value.source).toMatchObject({ nextDueAt: minutes(25 * HOUR) });
    expect(await checkRun(env, 25 * HOUR)).toEqual([source.id]);
    // Unchanged values are a no-op; the audit names the old and new interval.
    const audit = (await call('get_audit', { recordId: `source:${source.id}` })).value;
    expect((await manage('update', source.id, { checkIntervalMinutes: 60 })).value.source.updatedAt).toBe(minutes(24 * HOUR + 180));
    expect((await call('get_audit', { recordId: `source:${source.id}` })).value).toHaveLength(audit.length);
    expect(audit.filter(row => row.tool === 'set_source_interval').map(row => [row.note, row.changedFields])).toEqual([
      ['slack:Acme workspace:1440->60', ['checkIntervalMinutes']], ['slack:Acme workspace:60->1440', ['checkIntervalMinutes']],
    ]);
  });

  it('keeps disabled sources skipped regardless of their interval', async () => {
    const env = setup();
    const { add, manage, call } = env;
    const active = await add('slack', 'Active workspace');
    const paused = await add('email', 'Paused inbox');
    const pausedDaily = (await manage('create', null, { type: 'jira', name: 'Paused Jira', checkIntervalMinutes: 1440 })).value.source;
    await manage('update', paused.id, { enabled: false });
    await manage('update', pausedDaily.id, { enabled: false });
    const runs = [];
    for (let run = 0; run < 3; run++) runs.push(await checkRun(env, run * HOUR));
    expect(countRuns(runs)).toEqual({ [active.id]: 3 });
    expect((await call('list_sources', { includeNotDue: true })).value.sources.map(source => source.id)).toEqual([active.id]);
    expect((await call('list_sources', { includeDisabled: true })).value.sources.map(source => source.id).sort()).toEqual([active.id, paused.id, pausedDaily.id].sort());
    // Enable and interval change in one request; it is still due after the change.
    const both = (await manage('update', paused.id, { enabled: true, checkIntervalMinutes: 360 })).value.source;
    expect(both).toMatchObject({ enabled: true, checkIntervalMinutes: 360, nextDueAt: null });
    expect(await checkRun(env, 3 * HOUR)).toEqual([paused.id, active.id]);
    expect((await call('get_audit', { recordId: `source:${paused.id}` })).value.slice(0, 3).map(row => row.tool)).toEqual(['record_source_check', 'set_source_interval', 'enable_source']);
  });

  it('accepts only the supported intervals and rejects empty updates without writing', async () => {
    const { add, manage, rows } = setup();
    expect(SOURCE_CHECK_INTERVALS).toEqual([0, 60, 180, 360, 720, 1440, 10080]);
    expect(DASHBOARD_INTERVALS).toEqual([...SOURCE_CHECK_INTERVALS]);
    for (const minutes of SOURCE_CHECK_INTERVALS) {
      expect(sourceIntervalLabel(minutes, 'en')).not.toBe(`sourceInterval_${minutes}`);
      expect(sourceIntervalLabel(minutes, 'cs')).not.toBe(sourceIntervalLabel(minutes, 'en'));
    }
    expect([sourceIntervalLabel(60, 'en'), sourceIntervalLabel(1440, 'en'), sourceIntervalLabel(45, 'en')]).toEqual(['Hourly', 'Daily', 'Not recorded']);
    const source = await add('slack', 'Acme workspace');
    for (const checkIntervalMinutes of [45, -60, 1.5, '60', null, 60 * 24 * 365]) {
      expect((await manage('create', null, { type: 'slack', name: 'Bad interval', checkIntervalMinutes })).error, String(checkIntervalMinutes)).toEqual({ error: 'invalid_arguments' });
      expect((await manage('update', source.id, { checkIntervalMinutes })).error, String(checkIntervalMinutes)).toEqual({ error: 'invalid_arguments' });
    }
    expect((await manage('update', source.id, {})).error).toEqual({ error: 'invalid_arguments' });
    expect(rows('sources').map(row => [row.name, row.check_interval_minutes, row.updated_at])).toEqual([['Acme workspace', 0, minutes(0)]]);
  });
});

describe('source MCP contract and skill', () => {
  it('exposes a read-only list and a write-only check result tool with strict schemas', () => {
    expect(isWrite('list_sources')).toBe(false);
    expect(isWrite('record_source_check')).toBe(true);
    expect(Object.keys(schemas.record_source_check.shape).sort()).toEqual(['checkpoint', 'note', 'reason', 'result', 'sourceId']);
    expect(schemas.list_sources.safeParse({ includeDisabled: true, extra: 1 }).success).toBe(false);
    expect(schemas.list_sources.safeParse({ includeNotDue: 'yes' }).success).toBe(false);
  });

  it('ships the source coverage workflow with the skill and documents the contract', () => {
    const boundary = JSON.parse(readFileSync('scripts/export-boundary.json', 'utf8')).files;
    const packaged = JSON.parse(readFileSync('package.json', 'utf8')).files;
    for (const path of ['skills/supervisor/sources.md', 'packages/core/src/sources.ts', 'apps/worker/test/sources.test.mjs', 'apps/worker/test/sources-routes.test.mjs', 'apps/dashboard/test/e2e/sources.spec.mjs']) {
      expect(packaged).toContain(path);
      expect(boundary).toContainEqual({ from: path, to: path });
    }
    const skill = readFileSync('skills/supervisor/SKILL.md', 'utf8'), workflow = readFileSync('skills/supervisor/sources.md', 'utf8');
    expect(skill).toContain('(sources.md)');
    for (const text of ['list_sources', 'record_source_check', 'incomplete', ...SOURCE_REASONS]) expect(workflow).toContain(text);
    const examples = [...workflow.matchAll(/```json\n([\s\S]*?)\n```/g)].map(match => JSON.parse(match[1]));
    expect(examples.length).toBeGreaterThan(0);
    for (const { tool, arguments: args } of examples) expect(schemas[tool].safeParse(args).success, JSON.stringify(args)).toBe(true);
    const contract = readFileSync('docs/mcp-contract.md', 'utf8');
    for (const text of ['## Source registry', 'list_sources', 'record_source_check', 'lastCompleteSuccessAt', 'source_deleted', 'checkIntervalMinutes', 'nextDueAt', 'includeNotDue', 'set_source_interval']) expect(contract).toContain(text);
    for (const text of ['checkIntervalMinutes', 'nextDueAt', 'includeNotDue']) expect(workflow).toContain(text);
  });
});
