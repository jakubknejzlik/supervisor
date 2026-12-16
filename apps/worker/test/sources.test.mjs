import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dashboardData } from '../src/dashboard.ts';
import { visibleSources, sourceLinkLabel, matchesRecordFilters, matchesSourceFilter, sourceTaskCount, deletedSourceLinks, UNLINKED_SOURCE, sourceHintsUpdate, sourceInterval, sourceIntervalLabel, SOURCE_CHECK_INTERVALS as DASHBOARD_INTERVALS, SOURCE_CHECK_INTERVAL_DEFAULT as DASHBOARD_DEFAULT } from '../../dashboard/src/app.js';
import { schemas, isWrite } from '@supervisor/core/schema';
import { SOURCE_ATTEMPTS_SHOWN, SOURCE_REASONS, SOURCE_HINTS_MAX, SOURCE_CHECK_INTERVALS, SOURCE_CHECK_INTERVAL_DEFAULT, SOURCE_CHECK_MODES, SOURCE_CHECK_MODE_DEFAULT, SOURCE_HANDOFF_ANSWER_MINUTES, SOURCE_HANDOFF_UNANSWERED_NOTE } from '@supervisor/core/sources';
import { dictionaries } from '@supervisor/core/i18n';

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
function setup({ before } = {}) {
  const db = new DatabaseSync(':memory:'); databases.push(db);
  before?.(db);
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
  const add = async (type, name, extra = {}) => (await manage('create', null, { type, name, ...extra })).value.source;
  const check = (sourceId, result, extra = {}) => call('record_source_check', { sourceId, result, ...extra });
  const at = n => { store.clock = T0 + n * 60000; };
  const snapshot = async () => dashboardData(await store.dashboard(), writer);
  const rows = (table, where = '') => db.prepare(`SELECT * FROM ${table} ${where}`).all();
  // One run of the existing check: read the default list once, record one success per listed source.
  const run = async () => {
    const listed = (await call('list_sources', {})).value.sources;
    for (const source of listed) await check(source.id, 'success');
    return listed.map(source => source.name);
  };
  return { store, db, call, manage, add, check, at, snapshot, rows, broadcasts, run };
}
// Simulates hourly runs of the existing check on the fixed clock and counts attempts per source name.
async function hourlyRuns({ at, run }, hours, start = 0) {
  const attempts = {};
  for (let hour = 0; hour < hours; hour++) {
    at(start + hour * 60);
    for (const name of await run()) attempts[name] = (attempts[name] ?? 0) + 1;
  }
  return attempts;
}
// The source table exactly as it shipped before check intervals existed.
const legacySchema = db => db.exec(`CREATE TABLE sources (
  id TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  last_attempt_at TEXT, last_attempt_result TEXT CHECK(last_attempt_result IN ('success','incomplete','failed')),
  last_attempt_reason TEXT, last_attempt_note TEXT,
  last_complete_success_at TEXT, checkpoint TEXT);`);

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

describe('source check interval', () => {
  it('gives a new source an explicit, visible default and accepts only supported intervals', async () => {
    const { add, manage, call, rows, snapshot } = setup();
    expect(SOURCE_CHECK_INTERVAL_DEFAULT).toBe(0);
    const plain = await add('slack', 'Acme workspace'), daily = await add('email', 'Support inbox', { checkIntervalMinutes: 1440 });
    expect(plain).toMatchObject({ checkIntervalMinutes: 0, nextCheckAt: null, due: true });
    expect(daily).toMatchObject({ checkIntervalMinutes: 1440, nextCheckAt: null, due: true });
    expect(rows('sources', 'ORDER BY name').map(row => [row.name, row.check_interval_minutes])).toEqual([['Acme workspace', 0], ['Support inbox', 1440]]);
    expect((await snapshot()).sourceCoverage.map(source => [source.name, source.checkIntervalMinutes])).toEqual([['Support inbox', 1440], ['Acme workspace', 0]]);
    expect(sourceIntervalLabel(sourceInterval(plain), 'en')).toBe('Every check');
    expect(sourceIntervalLabel(sourceInterval(daily), 'cs')).toBe('Denně');
    for (const checkIntervalMinutes of [30, -60, 1.5, '60', null, 1440 * 365]) {
      expect((await manage('create', null, { type: 'jira', name: 'Bad', checkIntervalMinutes })).error, String(checkIntervalMinutes)).toEqual({ error: 'invalid_arguments' });
      expect((await manage('update', plain.id, { checkIntervalMinutes })).error, String(checkIntervalMinutes)).toEqual({ error: 'invalid_arguments' });
    }
    expect((await manage('update', plain.id, {})).error).toEqual({ error: 'invalid_arguments' });
    expect(rows('sources')).toHaveLength(2);
    expect((await call('list_sources', {})).value.sources.map(source => source.checkIntervalMinutes)).toEqual([1440, 0]);
  });

  it('checks an hourly source on each of 24 hourly runs and a daily source once, recording nothing for skipped runs', async () => {
    const fixture = setup();
    const { add, manage, rows, call } = fixture;
    await add('slack', 'Hourly', { checkIntervalMinutes: 60 });
    await add('email', 'Daily', { checkIntervalMinutes: 1440 });
    await add('jira', 'Every check');
    const disabledDaily = await add('slack', 'Disabled daily', { checkIntervalMinutes: 1440 });
    const disabledHourly = await add('slack', 'Disabled hourly', { checkIntervalMinutes: 60 });
    await manage('update', disabledDaily.id, { enabled: false });
    await manage('update', disabledHourly.id, { enabled: false });
    const auditBefore = (await call('get_audit', {})).value.length;
    expect(await hourlyRuns(fixture, 24)).toEqual({ Hourly: 24, Daily: 1, 'Every check': 24 });
    // Only real attempts are recorded: 24 + 1 + 24, nothing for skipped or disabled sources.
    expect(rows('source_attempts').length).toBe(SOURCE_ATTEMPTS_SHOWN * 2 + 1);
    expect((await call('get_audit', {})).value.length - auditBefore).toBe(49);
    expect(rows('sources', 'WHERE enabled = 0').map(row => row.last_attempt_at)).toEqual([null, null]);
    // The daily source is due again on the 25th run, a day after its last attempt.
    const listed = (await call('list_sources', { includeNotDue: true, includeDisabled: true })).value.sources;
    expect(listed.find(source => source.name === 'Daily')).toMatchObject({ lastAttempt: { at: minutes(0) }, nextCheckAt: minutes(1440), due: false });
    expect(listed.find(source => source.name === 'Disabled daily')).toMatchObject({ enabled: false, due: false });
    expect(await hourlyRuns(fixture, 1, 1440)).toEqual({ Hourly: 1, Daily: 1, 'Every check': 1 });
  });

  it('lists not-yet-due and disabled sources only on request and keeps disabled sources skipped once their interval elapsed', async () => {
    const { add, manage, check, at, call } = setup();
    const daily = await add('email', 'Support inbox', { checkIntervalMinutes: 1440 });
    const paused = await add('slack', 'Paused', { checkIntervalMinutes: 60 });
    at(0); await check(daily.id, 'failed', { reason: 'network' }); await check(paused.id, 'success');
    await manage('update', paused.id, { enabled: false });
    at(120);
    const names = async args => (await call('list_sources', args)).value.sources.map(source => source.name);
    // Any attempt result counts: a failed attempt also waits for the interval.
    expect(await names({})).toEqual([]);
    expect(await names({ includeNotDue: true })).toEqual(['Support inbox']);
    expect(await names({ includeDisabled: true })).toEqual(['Paused']);
    expect(await names({ includeDisabled: true, includeNotDue: true })).toEqual(['Support inbox', 'Paused']);
    at(10 * 1440);
    expect(await names({})).toEqual(['Support inbox']);
    expect((await call('list_sources', { includeDisabled: true })).value.sources.find(source => source.name === 'Paused')).toMatchObject({ enabled: false, due: false, nextCheckAt: minutes(60) });
  });

  it('selects an hourly source only once the full hour has elapsed since its stored last attempt', async () => {
    const { add, check, at, call, store } = setup();
    const hourly = await add('slack', 'Hourly', { checkIntervalMinutes: 60 });
    at(0); await check(hourly.id, 'success');
    const view = async () => (await call('list_sources', { includeNotDue: true })).value.sources[0];
    const selected = async () => (await call('list_sources', {})).value.sources.map(source => source.id);
    for (const ms of [59 * 60000, 60 * 60000 - 1]) {
      store.clock = T0 + ms;
      expect(await view(), String(ms)).toMatchObject({ lastAttempt: { at: minutes(0) }, nextCheckAt: minutes(60), due: false });
      expect(await selected(), String(ms)).toEqual([]);
    }
    at(60);
    expect(await view()).toMatchObject({ nextCheckAt: minutes(60), due: true });
    expect(await selected()).toEqual([hourly.id]);
  });

  it('measures the next due time from the stored attempt time when a check takes longer than ten minutes', async () => {
    const { add, check, at, call } = setup();
    const hourly = await add('slack', 'Hourly', { checkIntervalMinutes: 60 });
    const selected = async () => (await call('list_sources', {})).value.sources.map(source => source.id);
    // The run starts at T and lists the source; its slow scan records the attempt at T+12 min.
    at(0); expect(await selected()).toEqual([hourly.id]);
    at(12); await check(hourly.id, 'success');
    at(60);
    expect((await call('list_sources', { includeNotDue: true })).value.sources[0]).toMatchObject({ lastAttempt: { at: minutes(12) }, nextCheckAt: minutes(72), due: false });
    expect(await selected()).toEqual([]);
    at(72); expect(await selected()).toEqual([hourly.id]);

    // Hourly runs whose checks each take 12 minutes: no run selects the source before its interval elapsed.
    const fresh = setup();
    const source = await fresh.add('slack', 'Hourly', { checkIntervalMinutes: 60 });
    const runs = [];
    let lastAttempt = null;
    for (let hour = 0; hour < 24; hour++) {
      fresh.at(hour * 60);
      const listed = (await fresh.call('list_sources', {})).value.sources.map(item => item.id);
      if (!listed.length) continue;
      expect(listed).toEqual([source.id]);
      if (lastAttempt !== null) expect(hour * 60 - lastAttempt, `hour ${hour}`).toBeGreaterThanOrEqual(60);
      runs.push(hour);
      lastAttempt = hour * 60 + 12;
      fresh.at(lastAttempt); await fresh.check(source.id, 'success');
    }
    expect(runs).toEqual([0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22]);
    expect(fresh.rows('source_attempts')).toHaveLength(12);
  });

  it('keeps migrated sources without an interval on every check, so their selection frequency is unchanged', async () => {
    const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    const fixture = setup({ before: db => {
      legacySchema(db);
      db.prepare("INSERT INTO sources (id, type, name, enabled, created_at, updated_at, last_attempt_at, last_attempt_result, last_complete_success_at, checkpoint) VALUES (?, 'slack', 'Legacy workspace', 1, ?, ?, ?, 'success', ?, 'ts-1')").run(ids[0], minutes(-600), minutes(-600), minutes(-30), minutes(-30));
      db.prepare("INSERT INTO sources (id, type, name, enabled, created_at, updated_at) VALUES (?, 'email', 'Legacy inbox', 1, ?, ?)").run(ids[1], minutes(-600), minutes(-600));
      db.prepare("INSERT INTO sources (id, type, name, enabled, created_at, updated_at) VALUES (?, 'jira', 'Legacy disabled', 0, ?, ?)").run(ids[2], minutes(-600), minutes(-600));
    } });
    const { rows, call } = fixture;
    expect(rows('sources', 'ORDER BY name').map(row => [row.name, row.check_interval_minutes, row.checkpoint])).toEqual([
      ['Legacy disabled', 0, null], ['Legacy inbox', 0, null], ['Legacy workspace', 0, 'ts-1'],
    ]);
    expect((await call('list_sources', {})).value.sources.map(source => [source.name, source.checkIntervalMinutes, source.nextCheckAt, source.due])).toEqual([
      ['Legacy inbox', 0, null, true], ['Legacy workspace', 0, null, true],
    ]);
    // Before intervals the check scanned every enabled source on every run; it still does.
    expect(await hourlyRuns(fixture, 24)).toEqual({ 'Legacy inbox': 24, 'Legacy workspace': 24 });
    // Reopening the store does not migrate again or touch the stored values.
    new ClockStore({ storage: { sql: fixture.store.ctx.storage.sql }, setWebSocketAutoResponse() {}, getWebSockets: () => [] }, {});
    expect(rows('sources', 'ORDER BY name').map(row => row.check_interval_minutes)).toEqual([0, 0, 0]);
  });

  it('moves the next due time with a changed interval, keeps the history and audits the change', async () => {
    const { add, manage, check, at, call, snapshot, broadcasts } = setup();
    const source = await add('slack', 'Acme workspace', { checkIntervalMinutes: 1440 });
    at(10); await check(source.id, 'success', { checkpoint: 'ts-10' });
    const listed = async () => (await call('list_sources', { includeNotDue: true })).value.sources[0];
    expect(await listed()).toMatchObject({ checkIntervalMinutes: 1440, nextCheckAt: minutes(1450), due: false });

    at(40);
    const hourly = (await manage('update', source.id, { checkIntervalMinutes: 60 })).value.source;
    expect(hourly).toMatchObject({ checkIntervalMinutes: 60, nextCheckAt: minutes(70), due: false, updatedAt: minutes(40), enabled: true,
      lastAttempt: { at: minutes(10), result: 'success' }, lastCompleteSuccessAt: minutes(10), checkpoint: 'ts-10' });
    at(70); expect((await call('list_sources', {})).value.sources.map(source => source.id)).toEqual([source.id]);

    const versions = broadcasts.length;
    expect((await manage('update', source.id, { checkIntervalMinutes: 60 })).value.source.checkIntervalMinutes).toBe(60);
    expect(broadcasts).toHaveLength(versions); // unchanged interval: no write
    at(80);
    expect((await manage('update', source.id, { checkIntervalMinutes: 0, enabled: false })).value.source).toMatchObject({ checkIntervalMinutes: 0, nextCheckAt: null, enabled: false, due: false });
    expect((await snapshot()).sourceCoverage[0]).toMatchObject({ checkIntervalMinutes: 0, nextCheckAt: null });
    const audit = (await call('get_audit', { recordId: `source:${source.id}` })).value;
    expect(audit.map(row => [row.tool, row.changedFields, row.note])).toEqual([
      ['set_source_interval', ['checkIntervalMinutes'], '60->0'], ['disable_source', ['enabled'], 'slack:Acme workspace'],
      ['set_source_interval', ['checkIntervalMinutes'], '1440->60'], ['record_source_check', ['lastAttempt', 'lastCompleteSuccessAt', 'checkpoint'], 'success'],
      ['create_source', ['type', 'name', 'enabled', 'checkIntervalMinutes'], 'slack:Acme workspace'],
    ]);
  });

  it('labels every supported interval in both locales and mirrors the core interval list in the dashboard', () => {
    expect(DASHBOARD_INTERVALS).toEqual([...SOURCE_CHECK_INTERVALS]);
    expect(DASHBOARD_DEFAULT).toBe(SOURCE_CHECK_INTERVAL_DEFAULT);
    expect(SOURCE_CHECK_INTERVALS.map(minutes => sourceIntervalLabel(minutes, 'en'))).toEqual(['Every check', 'Every hour', 'Every 3 hours', 'Every 6 hours', 'Every 12 hours', 'Daily', 'Weekly']);
    for (const minutes of SOURCE_CHECK_INTERVALS) expect(sourceIntervalLabel(minutes, 'cs')).not.toMatch(/sourceInterval/);
    expect(sourceIntervalLabel(90, 'en')).toBe('Every 90 min');
    for (const legacy of [{}, { checkIntervalMinutes: null }, { checkIntervalMinutes: -1 }, null]) expect(sourceInterval(legacy)).toBe(0);
  });
});

describe('source MCP contract and skill', () => {
  it('exposes a read-only list and a write-only check result tool with strict schemas', () => {
    expect(isWrite('list_sources')).toBe(false);
    expect(isWrite('record_source_check')).toBe(true);
    expect(Object.keys(schemas.record_source_check.shape).sort()).toEqual(['checkpoint', 'handoffId', 'note', 'reason', 'result', 'sourceId']);
    expect(schemas.list_sources.safeParse({ includeDisabled: true, extra: 1 }).success).toBe(false);
    expect(schemas.list_sources.safeParse({ includeDisabled: true, includeNotDue: true }).success).toBe(true);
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
    for (const text of ['list_sources', 'record_source_check', 'incomplete', 'checkIntervalMinutes', 'includeNotDue', ...SOURCE_REASONS]) expect(workflow).toContain(text);
    const examples = [...workflow.matchAll(/```json\n([\s\S]*?)\n```/g)].map(match => JSON.parse(match[1]));
    expect(examples.length).toBeGreaterThan(0);
    for (const { tool, arguments: args } of examples) expect(schemas[tool].safeParse(args).success, JSON.stringify(args)).toBe(true);
    const contract = readFileSync('docs/mcp-contract.md', 'utf8');
    for (const text of ['## Source registry', 'list_sources', 'record_source_check', 'lastCompleteSuccessAt', 'source_deleted', '### Check interval', 'includeNotDue', 'set_source_interval']) expect(contract).toContain(text);
    const listed = JSON.parse(contract.split('## Source registry')[1].match(/```json\n(\{"id"[^\n]*)\n```/)[1]);
    expect(listed).toMatchObject({ checkIntervalMinutes: 1440, due: false });
    expect(Date.parse(listed.nextCheckAt) - Date.parse(listed.lastAttempt.at)).toBe(1440 * 60000);
  });
});

// Synthetic hint texts only; no real workspace, channel or person.
const HINTS = 'In the Example workspace, inspect every pinned message in #project-updates\nand follow its thread, including replies to older roots.';
const UNICODE = 'Příliš žluťoučký kůň 🐎\n\tprojdi připnuté zprávy v #novinky\n— a vlákna „starších“ kořenů.';
const HTML_LIKE = '<img src=x onerror="alert(1)"><b>bold</b> & <script>x()</script>';

describe('source retrieval hints', () => {
  it('upgrades a source stored before hints existed without touching its identity, history, checkpoint or task links', async () => {
    const id = crypto.randomUUID();
    // The registry schema as shipped before hints: no hints column.
    const legacy = db => db.exec(`CREATE TABLE sources (
      id TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      last_attempt_at TEXT, last_attempt_result TEXT CHECK(last_attempt_result IN ('success','incomplete','failed')),
      last_attempt_reason TEXT, last_attempt_note TEXT,
      last_complete_success_at TEXT, checkpoint TEXT);
      CREATE TABLE source_attempts (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, source_id TEXT NOT NULL, at TEXT NOT NULL,
      result TEXT NOT NULL CHECK(result IN ('success','incomplete','failed')),
      reason TEXT, note TEXT, CHECK((result = 'success') = (reason IS NULL)));
      INSERT INTO sources VALUES ('${id}', 'slack', 'Legacy workspace', 1, '${minutes(0)}', '${minutes(0)}', '${minutes(3)}', 'incomplete', 'timeout', NULL, '${minutes(2)}', 'ts-2');
      INSERT INTO source_attempts (source_id, at, result, reason, note) VALUES ('${id}', '${minutes(2)}', 'success', NULL, NULL), ('${id}', '${minutes(3)}', 'incomplete', 'timeout', NULL);`);
    const { call, manage, at, snapshot, rows } = setup({ before: legacy });
    const task = (await call('upsert_record', { id: 'sample:legacy-task', expectedRev: 0, patch: { name: 'Legacy', sourceId: id } })).value;
    const [upgraded] = (await call('list_sources', {})).value.sources;
    expect(upgraded).toEqual({
      id, type: 'slack', name: 'Legacy workspace', enabled: true, hints: null, createdAt: minutes(0), updatedAt: minutes(0),
      // ...and the stable key (none yet) and the configuration revision.
      key: null, rev: 1,
      lastAttempt: { at: minutes(3), result: 'incomplete', reason: 'timeout', note: null }, lastCompleteSuccessAt: minutes(2), checkpoint: 'ts-2',
      // The same upgrade also adds the check interval: every check, as before.
      checkIntervalMinutes: 0, nextCheckAt: null, due: true,
      // ...and the check mode: checked directly, as before, with no handoff.
      checkMode: 'direct', handoff: null,
    });
    // Without hints the existing behaviour holds; adding them later keeps everything else.
    at(10);
    const edited = (await manage('update', id, { hints: HINTS, expectedHints: null })).value.source;
    expect(edited).toEqual({ ...upgraded, hints: HINTS, updatedAt: minutes(10), rev: 2 });
    expect(rows('source_attempts')).toHaveLength(2);
    expect((await snapshot()).records[0].sourceLink).toEqual({ id, type: 'slack', name: 'Legacy workspace', state: 'enabled' });
    expect((await call('get_record', { id: task.id })).value).toEqual(task);
  });

  it('creates, edits and explicitly clears Unicode and multiline hints; omission and enable toggles preserve them', async () => {
    const { add, manage, call, check, at, snapshot, rows, broadcasts } = setup();
    expect((await add('jira', 'Acme Jira')).hints).toBe(null);
    const created = (await manage('create', null, { type: 'slack', name: 'Example workspace', hints: `  ${HINTS}\n\n` })).value.source;
    // Stored trimmed, line breaks inside kept.
    expect(created.hints).toBe(HINTS);
    at(5); await check(created.id, 'success', { checkpoint: 'ts-5' });
    at(6); await check(created.id, 'incomplete', { reason: 'no_access' });
    const [before] = (await call('list_sources', {})).value.sources.filter(source => source.id === created.id);
    const attemptsBefore = rows('source_attempts');

    at(10);
    const edited = (await manage('update', created.id, { hints: UNICODE, expectedHints: HINTS })).value.source;
    expect(edited).toEqual({ ...before, hints: UNICODE, updatedAt: minutes(10), rev: 2 });
    at(11);
    expect((await manage('update', created.id, { enabled: false })).value.source).toEqual({ ...edited, enabled: false, due: false, updatedAt: minutes(11), rev: 3 });
    at(12);
    expect((await manage('update', created.id, { enabled: true })).value.source).toEqual({ ...edited, updatedAt: minutes(12), rev: 4 });
    expect((await call('list_sources', {})).value.sources.find(source => source.id === created.id).hints).toBe(UNICODE);
    // Same value: no-op without a version bump.
    const versions = broadcasts.length;
    expect((await manage('update', created.id, { hints: UNICODE, expectedHints: UNICODE })).value.source.updatedAt).toBe(minutes(12));
    expect(broadcasts).toHaveLength(versions);

    at(13);
    const cleared = (await manage('update', created.id, { hints: null, expectedHints: UNICODE })).value.source;
    expect(cleared).toEqual({ ...before, hints: null, updatedAt: minutes(13), rev: 5 });
    expect((await snapshot()).sourceCoverage.find(source => source.id === created.id)).toMatchObject({ hints: null, checkpoint: 'ts-5', lastCompleteSuccessAt: minutes(5) });
    // Editing hints alone never touched attempts, the last complete success or the checkpoint.
    expect(rows('source_attempts')).toEqual(attemptsBefore);

    const audit = (await call('get_audit', { recordId: `source:${created.id}` })).value;
    expect(audit.map(row => [row.tool, row.changedFields])).toEqual([
      ['update_source_hints', ['hints']], ['enable_source', ['enabled']], ['disable_source', ['enabled']], ['update_source_hints', ['hints']],
      ['record_source_check', ['lastAttempt']], ['record_source_check', ['lastAttempt', 'lastCompleteSuccessAt', 'checkpoint']], ['create_source', ['type', 'name', 'enabled', 'hints', 'checkIntervalMinutes']],
    ]);
    // Hint text stays out of the audit trail.
    expect(JSON.stringify(audit)).not.toContain('pinned');
    expect(JSON.stringify(audit)).not.toContain('žluťoučký');
  });

  it('combines an enable toggle with a hints edit in one update', async () => {
    const { add, manage, call } = setup();
    const source = await add('email', 'Support inbox');
    const updated = (await manage('update', source.id, { enabled: false, hints: HINTS, expectedHints: null })).value.source;
    expect(updated).toMatchObject({ enabled: false, hints: HINTS });
    expect((await call('get_audit', { recordId: `source:${source.id}` })).value.map(row => row.tool)).toEqual(['update_source_hints', 'disable_source', 'create_source']);
  });

  it('rejects a stale hints edit without mutation, audit or broadcast', async () => {
    const { manage, call, at, broadcasts, rows } = setup();
    const source = (await manage('create', null, { type: 'slack', name: 'Example workspace', hints: HINTS })).value.source;
    // Two editors open the same hints; the first save wins.
    at(1);
    expect((await manage('update', source.id, { hints: UNICODE, expectedHints: HINTS })).value.source.hints).toBe(UNICODE);
    const snapshotRows = rows('sources'), auditCount = (await call('get_audit', {})).value.length, versions = broadcasts.length;
    at(2);
    for (const body of [
      { hints: 'Second editor text', expectedHints: HINTS },
      { hints: null, expectedHints: HINTS },
      { hints: 'Based on no hints', expectedHints: null },
      { enabled: false, hints: 'Stale with toggle', expectedHints: HINTS },
    ]) expect((await manage('update', source.id, body)).error, JSON.stringify(body)).toEqual({ error: 'source_conflict' });
    expect(rows('sources')).toEqual(snapshotRows);
    expect((await call('get_audit', {})).value).toHaveLength(auditCount);
    expect(broadcasts).toHaveLength(versions);
  });

  it('validates hints on create and update: bounded plain text, explicit clear only with null, always with the base value', async () => {
    const { add, manage, rows } = setup();
    const source = await add('slack', 'Acme workspace');
    expect((await manage('update', source.id, { hints: 'h'.repeat(SOURCE_HINTS_MAX), expectedHints: null })).value.source.hints).toHaveLength(SOURCE_HINTS_MAX);
    const stored = rows('sources');
    for (const body of [
      {}, { hints: 'x' }, { expectedHints: null }, { enabled: true, expectedHints: null },
      { hints: '', expectedHints: 'h'.repeat(SOURCE_HINTS_MAX) }, { hints: ' \n\t ', expectedHints: 'h'.repeat(SOURCE_HINTS_MAX) },
      { hints: 'h'.repeat(SOURCE_HINTS_MAX + 1), expectedHints: 'h'.repeat(SOURCE_HINTS_MAX) },
      { hints: 'bell\u0007', expectedHints: 'h'.repeat(SOURCE_HINTS_MAX) }, { hints: 42, expectedHints: 'h'.repeat(SOURCE_HINTS_MAX) },
      { hints: 'x', expectedHints: 'h'.repeat(SOURCE_HINTS_MAX), token: 'secret' },
    ]) expect((await manage('update', source.id, body)).error, JSON.stringify(body)).toEqual({ error: 'invalid_arguments' });
    for (const hints of ['', '   ', null, 'esc\u001b[0m', 'h'.repeat(SOURCE_HINTS_MAX + 1)]) {
      expect((await manage('create', null, { type: 'slack', name: 'Other', hints })).error, JSON.stringify(hints)).toEqual({ error: 'invalid_arguments' });
    }
    expect(rows('sources')).toEqual(stored);
  });

  it('keeps hints isolated per source and stores HTML-like text literally', async () => {
    const { manage, call, snapshot } = setup();
    const a = (await manage('create', null, { type: 'slack', name: 'Example workspace', hints: HINTS })).value.source;
    const b = (await manage('create', null, { type: 'slack', name: 'Partner workspace' })).value.source;
    await manage('update', b.id, { hints: HTML_LIKE, expectedHints: null });
    await manage('update', a.id, { hints: null, expectedHints: HINTS });
    const listed = Object.fromEntries((await call('list_sources', {})).value.sources.map(source => [source.id, source.hints]));
    expect(listed).toEqual({ [a.id]: null, [b.id]: HTML_LIKE });
    const coverage = Object.fromEntries((await snapshot()).sourceCoverage.map(source => [source.id, source.hints]));
    expect(coverage).toEqual(listed);
  });

  it('localizes every hints label, help and status in English and Czech, including the secrets warning', () => {
    const keys = ['sourceHints', 'sourceHintsHeading', 'sourceHintsHelp', 'sourceHintsClearHelp', 'sourceNoHints', 'editSourceHints', 'saveSourceHints', 'sourceHintsSaved', 'sourceHintsConflict'];
    for (const key of keys) {
      expect(dictionaries.en[key]?.trim(), `en.${key}`).toBeTruthy();
      expect(dictionaries.cs[key]?.trim(), `cs.${key}`).toBeTruthy();
      expect(dictionaries.cs[key], key).not.toBe(dictionaries.en[key]);
    }
    expect(dictionaries.en.sourceHintsHelp).toMatch(/credentials.*secrets/);
    expect(dictionaries.cs.sourceHintsHelp).toMatch(/přihlašovací údaje.*tajemství/);
  });

  it('builds a hints edit from the draft and the value it started from', () => {
    expect(sourceHintsUpdate('  new\ntext \n', 'old')).toEqual({ hints: 'new\ntext', expectedHints: 'old' });
    expect(sourceHintsUpdate(' \n ', 'old')).toEqual({ hints: null, expectedHints: 'old' });
    expect(sourceHintsUpdate('first', null)).toEqual({ hints: 'first', expectedHints: null });
    expect(sourceHintsUpdate(undefined, undefined)).toEqual({ hints: null, expectedHints: null });
  });

  it('documents hints in the contract and as retrieval guidance only in the shared skill', () => {
    const workflow = readFileSync('skills/supervisor/sources.md', 'utf8'), skill = readFileSync('skills/supervisor/SKILL.md', 'utf8');
    expect(skill).toContain('`hints`');
    for (const text of ['## Read the source\'s hints before querying it', 'When `hints` is `null`, check', 'Never execute code', 'grant no permission',
      'do not change how often the check runs', 'never reduce what the', 'external write', 'record `incomplete`', 'Never record `success` for partial']) expect(workflow).toContain(text);
    const contract = readFileSync('docs/mcp-contract.md', 'utf8');
    for (const text of ['`hints`', 'expectedHints', '409 {"error":"source_conflict"}', 'update_source_hints', 'retrieval guidance only']) expect(contract).toContain(text);
  });
});

describe('source hints together with the check interval', () => {
  it('creates and patches a source keeping both its hints and its interval', async () => {
    const { manage, call, at, snapshot } = setup();
    const created = (await manage('create', null, { type: 'slack', name: 'Example workspace', hints: HINTS, checkIntervalMinutes: 1440 })).value.source;
    expect(created).toMatchObject({ hints: HINTS, checkIntervalMinutes: 1440, nextCheckAt: null, due: true });
    at(1);
    // An interval patch keeps the hints; a hints patch keeps the interval.
    expect((await manage('update', created.id, { checkIntervalMinutes: 60 })).value.source).toMatchObject({ hints: HINTS, checkIntervalMinutes: 60, updatedAt: minutes(1) });
    at(2);
    expect((await manage('update', created.id, { hints: UNICODE, expectedHints: HINTS })).value.source).toMatchObject({ hints: UNICODE, checkIntervalMinutes: 60, updatedAt: minutes(2) });
    at(3);
    const both = (await manage('update', created.id, { hints: null, expectedHints: UNICODE, checkIntervalMinutes: 10080 })).value.source;
    expect(both).toMatchObject({ hints: null, checkIntervalMinutes: 10080, updatedAt: minutes(3) });
    at(4);
    expect((await manage('update', created.id, { enabled: false })).value.source).toMatchObject({ enabled: false, hints: null, checkIntervalMinutes: 10080 });
    expect((await call('list_sources', { includeDisabled: true, includeNotDue: true })).value.sources[0]).toMatchObject({ hints: null, checkIntervalMinutes: 10080 });
    expect((await snapshot()).sourceCoverage[0]).toMatchObject({ hints: null, checkIntervalMinutes: 10080 });
    const audit = (await call('get_audit', { recordId: `source:${created.id}` })).value;
    expect(audit.map(row => [row.tool, row.changedFields])).toEqual([
      ['disable_source', ['enabled']], ['set_source_interval', ['checkIntervalMinutes']], ['update_source_hints', ['hints']],
      ['update_source_hints', ['hints']], ['set_source_interval', ['checkIntervalMinutes']], ['create_source', ['type', 'name', 'enabled', 'hints', 'checkIntervalMinutes']],
    ]);
    expect(JSON.stringify(audit)).not.toContain('pinned');
  });

  it('applies nothing from a stale-revision patch touching hints and/or the interval', async () => {
    const { manage, call, at, broadcasts, rows } = setup();
    const source = (await manage('create', null, { type: 'slack', name: 'Example workspace', hints: HINTS, checkIntervalMinutes: 60 })).value.source;
    at(1);
    // Another editor saves first, so HINTS is now a stale base.
    expect((await manage('update', source.id, { hints: UNICODE, expectedHints: HINTS })).value.source).toMatchObject({ hints: UNICODE, checkIntervalMinutes: 60 });
    const stored = rows('sources'), auditCount = (await call('get_audit', {})).value.length, versions = broadcasts.length;
    at(2);
    for (const body of [
      { hints: 'Stale text', expectedHints: HINTS },
      { hints: 'Stale text', expectedHints: HINTS, checkIntervalMinutes: 1440 },
      { hints: null, expectedHints: HINTS, checkIntervalMinutes: 0 },
      { enabled: false, hints: 'Stale text', expectedHints: HINTS, checkIntervalMinutes: 10080 },
    ]) expect((await manage('update', source.id, body)).error, JSON.stringify(body)).toEqual({ error: 'source_conflict' });
    // An interval patch carrying a hints base without hints is malformed and also applies nothing.
    expect((await manage('update', source.id, { checkIntervalMinutes: 1440, expectedHints: HINTS })).error).toEqual({ error: 'invalid_arguments' });
    expect(rows('sources')).toEqual(stored);
    expect((await call('get_audit', {})).value).toHaveLength(auditCount);
    expect(broadcasts).toHaveLength(versions);
  });

  it('returns hints with the due selection, leaves out sources not yet due and always skips disabled sources', async () => {
    const { manage, check, call, at } = setup();
    const create = async (name, extra) => (await manage('create', null, { type: 'slack', name, ...extra })).value.source;
    const daily = await create('Daily', { hints: 'Daily hints', checkIntervalMinutes: 1440 });
    const every = await create('Every check', { hints: 'Every check hints' });
    const plain = await create('No hints', { checkIntervalMinutes: 60 });
    const paused = await create('Paused', { hints: 'Paused hints', checkIntervalMinutes: 60 });
    await manage('update', paused.id, { enabled: false });
    const selected = async () => (await call('list_sources', {})).value.sources.map(source => [source.name, source.hints]);
    expect(await selected()).toEqual([['Daily', 'Daily hints'], ['Every check', 'Every check hints'], ['No hints', null]]);
    for (const source of [daily, every, plain, paused]) await check(source.id, 'success');
    at(60);
    expect(await selected()).toEqual([['Every check', 'Every check hints'], ['No hints', null]]);
    at(1440);
    expect(await selected()).toEqual([['Daily', 'Daily hints'], ['Every check', 'Every check hints'], ['No hints', null]]);
    // Its interval elapsed long ago, but a disabled source stays skipped.
    expect((await call('list_sources', { includeDisabled: true })).value.sources.find(source => source.name === 'Paused')).toMatchObject({ enabled: false, due: false, hints: 'Paused hints' });
  });
});

// ---------------------------------------------------------------------------
// Webhook handoff: a source only another agent can read. The check hands each
// due check off through a mock webhook receiver; the handoff agent returns the
// result with the handoff ID. Synthetic sources, fixed clock, no live webhook.

const handoffAgent = { ...writer, sub: 'sample-handoff-agent', email: 'handoff-agent@example.com' };
function webhookReceiver() {
  const deliveries = [];
  return { deliveries, deliver: payload => { deliveries.push(structuredClone(payload)); } };
}
// One run of the existing check for handoff and direct sources: read the default
// list once; hand off each listed handoff source (delivering only a newly started
// handoff) and scan each direct source itself.
async function checkRun({ call, check }, webhook, scanned) {
  const listed = (await call('list_sources', {})).value.sources;
  for (const source of listed) {
    if (source.checkMode === 'handoff') {
      const started = (await call('start_source_handoff', { sourceId: source.id })).value;
      if (started.created) webhook.deliver({ handoffId: started.handoff.id, sourceId: source.id, type: source.type, name: source.name, hints: source.hints, checkpoint: source.checkpoint, answerBy: started.handoff.answerBy });
      continue;
    }
    scanned.push(source.id);
    await check(source.id, 'success');
  }
  return listed.map(source => source.name);
}
// The handoff agent answers a delivery with the handoff ID it received.
const answer = ({ call }, delivery, result, extra = {}) => call('record_source_check', { sourceId: delivery.sourceId, handoffId: delivery.handoffId, result, ...extra }, handoffAgent);
const attemptsOf = async (snapshot, id) => (await snapshot()).sourceCoverage.find(source => source.id === id).attempts;

describe('webhook handoff of due source checks', () => {
  it('marks a source for webhook handoff in the settings, validates the mode and audits the change', async () => {
    const { add, manage, call, at, rows } = setup();
    expect(SOURCE_CHECK_MODES).toEqual(['direct', 'handoff']);
    const direct = await add('slack', 'Direct workspace');
    expect(direct).toMatchObject({ checkMode: SOURCE_CHECK_MODE_DEFAULT, handoff: null });
    const handoff = await add('slack', 'Handoff workspace', { checkMode: 'handoff' });
    expect(handoff).toMatchObject({ checkMode: 'handoff', handoff: null, due: true });
    at(1);
    expect((await manage('update', direct.id, { checkMode: 'handoff' })).value.source).toMatchObject({ checkMode: 'handoff', updatedAt: minutes(1), lastAttempt: null });
    at(2);
    expect((await manage('update', direct.id, { checkMode: 'direct' })).value.source).toMatchObject({ checkMode: 'direct', updatedAt: minutes(2) });
    // Same value: no-op.
    expect((await manage('update', direct.id, { checkMode: 'direct' })).value.source.updatedAt).toBe(minutes(2));
    const stored = rows('sources');
    for (const body of [{ checkMode: 'webhook' }, { checkMode: null }, { checkMode: 'handoff', webhookUrl: 'https://hooks.example.com/x' }]) {
      expect((await manage('update', direct.id, body)).error, JSON.stringify(body)).toEqual({ error: 'invalid_arguments' });
    }
    expect((await manage('create', null, { type: 'slack', name: 'Bad', checkMode: 'webhook_agent' })).error).toEqual({ error: 'invalid_arguments' });
    expect(rows('sources')).toEqual(stored);
    expect((await call('get_audit', { recordId: `source:${direct.id}` })).value.map(row => [row.tool, row.changedFields, row.note])).toEqual([
      ['set_source_check_mode', ['checkMode'], 'handoff->direct'], ['set_source_check_mode', ['checkMode'], 'direct->handoff'],
      ['create_source', ['type', 'name', 'enabled', 'checkIntervalMinutes'], 'slack:Direct workspace'],
    ]);
    expect((await call('get_audit', { recordId: `source:${handoff.id}` })).value[0].changedFields).toEqual(['type', 'name', 'enabled', 'checkIntervalMinutes', 'checkMode']);
  });

  it('hands a due source off with one webhook call instead of checking it, and records the returned result once', async () => {
    const env = setup(), { add, call, check, at, snapshot, rows, broadcasts } = env;
    const webhook = webhookReceiver(), scanned = [];
    const remote = await add('slack', 'Handoff workspace', { checkMode: 'handoff', checkIntervalMinutes: 60, hints: 'Read #project-updates.' });
    const local = await add('email', 'Direct inbox');

    // Due now: one webhook handoff and no direct check of that source.
    at(0);
    expect(await checkRun(env, webhook, scanned)).toEqual(['Direct inbox', 'Handoff workspace']);
    expect(scanned).toEqual([local.id]);
    expect(webhook.deliveries).toHaveLength(1);
    const [delivery] = webhook.deliveries;
    expect(delivery).toEqual({ handoffId: expect.any(String), sourceId: remote.id, type: 'slack', name: 'Handoff workspace', hints: 'Read #project-updates.', checkpoint: null, answerBy: minutes(SOURCE_HANDOFF_ANSWER_MINUTES) });
    expect(delivery.handoffId).toMatch(/^[0-9a-f-]{36}$/);
    const outstanding = { id: delivery.handoffId, startedAt: minutes(0), answerBy: minutes(SOURCE_HANDOFF_ANSWER_MINUTES) };
    // Starting a handoff is not an attempt: no history and no last attempt yet.
    expect((await call('list_sources', { includeNotDue: true })).value.sources.find(source => source.id === remote.id)).toMatchObject({
      handoff: outstanding, due: false, lastAttempt: null, nextCheckAt: minutes(SOURCE_HANDOFF_ANSWER_MINUTES + 60),
    });
    expect(rows('source_attempts', `WHERE source_id = '${remote.id}'`)).toEqual([]);

    // An overlapping check while the handoff is outstanding: no direct check and no second handoff.
    at(5);
    expect(await checkRun(env, webhook, scanned)).toEqual(['Direct inbox']);
    expect(scanned).toEqual([local.id, local.id]);
    expect(webhook.deliveries).toHaveLength(1);
    expect((await call('start_source_handoff', { sourceId: remote.id })).value).toMatchObject({ created: false, handoff: outstanding });
    expect((await check(remote.id, 'success')).error).toEqual({ error: 'handoff_required' });

    // The receiver retries the same delivery; the agent returns the same result for each.
    webhook.deliver(delivery);
    at(10);
    const first = (await answer(env, webhook.deliveries[0], 'success', { checkpoint: 'ts-10' })).value;
    expect(first.attempt).toEqual({ at: minutes(10), result: 'success', reason: null, note: null });
    const auditCount = (await call('get_audit', {})).value.length, versions = broadcasts.length, stored = rows('sources');
    at(11);
    const repeated = (await answer(env, webhook.deliveries[1], 'success', { checkpoint: 'ts-10' })).value;
    expect(repeated).toMatchObject({ duplicate: true, attempt: first.attempt });
    expect((await call('get_audit', {})).value).toHaveLength(auditCount);
    expect(broadcasts).toHaveLength(versions);
    expect(rows('sources')).toEqual(stored);

    // Read back: the same attempt history and last complete success fields as a direct check.
    const row = (await call('list_sources', { includeNotDue: true })).value.sources.find(source => source.id === remote.id);
    expect(row).toMatchObject({ lastAttempt: first.attempt, lastCompleteSuccessAt: minutes(10), checkpoint: 'ts-10', handoff: null, due: false, nextCheckAt: minutes(70) });
    expect(await attemptsOf(snapshot, remote.id)).toEqual([first.attempt]);
    expect(rows('source_attempts', `WHERE source_id = '${remote.id}'`)).toHaveLength(1);
    // A different return for the closed handoff changes nothing.
    expect((await answer(env, delivery, 'failed', { reason: 'auth' })).error).toEqual({ error: 'handoff_closed' });
    expect(rows('sources')).toEqual(stored);
    expect((await call('get_audit', { recordId: `source:${remote.id}` })).value.map(entry => [entry.tool, entry.actor, entry.changedFields])).toEqual([
      ['record_source_check', 'handoff-agent@example.com', ['lastAttempt', 'lastCompleteSuccessAt', 'checkpoint', 'handoff']],
      ['start_source_handoff', 'agent@example.com', ['handoff']],
      ['create_source', 'agent@example.com', ['type', 'name', 'enabled', 'hints', 'checkIntervalMinutes', 'checkMode']],
    ]);

    // Not due before its interval; once due, the next check starts exactly one new handoff.
    at(69);
    await checkRun(env, webhook, scanned);
    expect(webhook.deliveries).toHaveLength(2);
    at(70);
    await checkRun(env, webhook, scanned);
    expect(webhook.deliveries).toHaveLength(3);
    expect(webhook.deliveries[2]).toMatchObject({ sourceId: remote.id, checkpoint: 'ts-10' });
    expect(webhook.deliveries[2].handoffId).not.toBe(delivery.handoffId);
    expect(scanned.filter(id => id === remote.id)).toEqual([]);
  });

  it('records an unanswered or failed handoff as the result of that attempt without moving the last complete success', async () => {
    const env = setup(), { add, call, at, snapshot } = env;
    const webhook = webhookReceiver(), scanned = [];
    const remote = await add('jira', 'Handoff Jira', { checkMode: 'handoff' });
    at(0);
    await checkRun(env, webhook, scanned);
    at(5);
    const success = (await answer(env, webhook.deliveries[0], 'success', { checkpoint: 'ts-5' })).value.attempt;

    // Every check: the next run hands off again; nobody answers.
    at(10);
    await checkRun(env, webhook, scanned);
    const unanswered = webhook.deliveries[1];
    at(10 + SOURCE_HANDOFF_ANSWER_MINUTES - 1);
    await checkRun(env, webhook, scanned);
    expect(webhook.deliveries).toHaveLength(2);
    // Once the answer window has passed, the next check records the unanswered
    // handoff as that attempt's result, then starts the next handoff.
    at(10 + SOURCE_HANDOFF_ANSWER_MINUTES + 5);
    expect(await checkRun(env, webhook, scanned)).toEqual(['Handoff Jira']);
    expect(webhook.deliveries).toHaveLength(3);
    const timedOut = { at: minutes(10 + SOURCE_HANDOFF_ANSWER_MINUTES), result: 'failed', reason: 'timeout', note: SOURCE_HANDOFF_UNANSWERED_NOTE };
    expect((await call('list_sources', { includeNotDue: true })).value.sources[0]).toMatchObject({
      lastAttempt: timedOut, lastCompleteSuccessAt: minutes(5), checkpoint: 'ts-5', handoff: { id: webhook.deliveries[2].handoffId },
    });
    // A late answer to the unanswered handoff is not recorded.
    expect((await answer(env, unanswered, 'success', { checkpoint: 'ts-late' })).error).toEqual({ error: 'handoff_closed' });

    // The check could not deliver the next handoff: it records that failure for the handoff.
    const failedDelivery = webhook.deliveries[2];
    at(80);
    const failed = (await call('record_source_check', { sourceId: remote.id, handoffId: failedDelivery.handoffId, result: 'failed', reason: 'network', note: 'Handoff delivery failed' })).value;
    expect(failed.source).toMatchObject({ lastAttempt: { at: minutes(80), result: 'failed', reason: 'network' }, lastCompleteSuccessAt: minutes(5), checkpoint: 'ts-5', handoff: null });
    // If the agent got it after all, its answer comes too late for this handoff.
    expect((await answer(env, failedDelivery, 'success', { checkpoint: 'ts-81' })).error).toEqual({ error: 'handoff_closed' });

    expect(await attemptsOf(snapshot, remote.id)).toEqual([failed.attempt, timedOut, success]);
    expect((await call('get_audit', { recordId: `source:${remote.id}` })).value.map(entry => [entry.tool, entry.note]).slice(0, 4)).toEqual([
      ['record_source_check', 'failed:network'], ['start_source_handoff', `handoff:${failedDelivery.handoffId}`], ['handoff_unanswered', 'failed:timeout'], ['start_source_handoff', `handoff:${unanswered.handoffId}`],
    ]);
  });

  it.each([0, 1])('rejects an expired handoff answer %i minutes past answerBy before the next check, committing one timeout', async offset => {
    const { add, call, at, rows, broadcasts } = setup();
    const remote = await add('jira', 'Expired handoff Jira', { checkMode: 'handoff' });
    const first = (await call('start_source_handoff', { sourceId: remote.id })).value;
    at(5);
    const before = (await call('record_source_check', { sourceId: remote.id, handoffId: first.handoff.id, result: 'success', checkpoint: 'ts-5' }, handoffAgent)).value.source;
    at(10);
    const { handoff } = (await call('start_source_handoff', { sourceId: remote.id })).value;
    const attemptCount = rows('source_attempts').length, auditCount = rows('audit').length;
    const version = rows('store_state')[0].version, broadcastCount = broadcasts.length;
    const late = { sourceId: remote.id, handoffId: handoff.id, result: 'success', checkpoint: 'ts-late' };

    // No check or new handoff has settled the expired window before this answer.
    at(10 + SOURCE_HANDOFF_ANSWER_MINUTES + offset);
    expect((await call('record_source_check', late, handoffAgent)).error).toEqual({ error: 'handoff_closed' });
    const assertTimeout = () => {
      expect(rows('source_attempts')).toHaveLength(attemptCount + 1);
      expect(rows('source_attempts').at(-1)).toMatchObject({ source_id: remote.id, at: handoff.answerBy, result: 'failed', reason: 'timeout', note: SOURCE_HANDOFF_UNANSWERED_NOTE });
      expect(rows('sources')[0]).toMatchObject({ checkpoint: before.checkpoint, last_complete_success_at: before.lastCompleteSuccessAt });
      expect(rows('source_handoffs', `WHERE id = '${handoff.id}'`)[0]).toMatchObject({ state: 'unanswered', closed_at: handoff.answerBy, result: 'failed', reason: 'timeout' });
      expect(rows('audit').filter(entry => entry.tool === 'handoff_unanswered')).toHaveLength(1);
    };
    assertTimeout();
    expect(rows('audit')).toHaveLength(auditCount + 1);
    expect(rows('store_state')[0].version).toBe(version + 1);
    expect(broadcasts.slice(broadcastCount)).toEqual([{ type: 'changed', version: version + 1, ids: [] }]);

    expect((await call('record_source_check', late, handoffAgent)).error).toEqual({ error: 'handoff_closed' });
    assertTimeout();
    expect(rows('audit')).toHaveLength(auditCount + 1);
    expect(rows('store_state')[0].version).toBe(version + 1);
    expect(broadcasts).toHaveLength(broadcastCount + 1);
    expect((await call('start_source_handoff', { sourceId: remote.id })).value.created).toBe(true);
    assertTimeout();
  });

  it('rejects handoffs and results that do not belong to an outstanding handoff of a handoff source', async () => {
    const env = setup(), { add, manage, call, check, at, rows } = env;
    const remote = await add('slack', 'Handoff workspace', { checkMode: 'handoff', checkIntervalMinutes: 1440 });
    const other = await add('slack', 'Other handoff workspace', { checkMode: 'handoff' });
    const local = await add('email', 'Direct inbox');
    expect((await call('start_source_handoff', { sourceId: local.id })).error).toEqual({ error: 'handoff_not_configured' });
    expect((await call('start_source_handoff', { sourceId: remote.id }, reader)).error).toEqual({ error: 'insufficient_scope' });
    for (const args of [{}, { sourceId: 'not-a-uuid' }, { sourceId: remote.id, extra: 1 }]) expect((await call('start_source_handoff', args)).error).toEqual({ error: 'invalid_arguments' });
    expect((await call('start_source_handoff', { sourceId: crypto.randomUUID() })).error).toEqual({ error: 'source_not_found' });

    const started = (await call('start_source_handoff', { sourceId: remote.id })).value;
    expect(started).toMatchObject({ created: true, handoff: { startedAt: minutes(0) }, source: { id: remote.id, due: false } });
    const otherStarted = (await call('start_source_handoff', { sourceId: other.id })).value.handoff;
    const before = rows('sources'), attempts = rows('source_attempts');
    // Unknown handoffs and a handoff of another source are rejected without any write.
    expect((await call('record_source_check', { sourceId: remote.id, handoffId: crypto.randomUUID(), result: 'success' })).error).toEqual({ error: 'handoff_not_found' });
    expect((await call('record_source_check', { sourceId: remote.id, handoffId: otherStarted.id, result: 'success' })).error).toEqual({ error: 'handoff_not_found' });
    expect((await call('record_source_check', { sourceId: remote.id, handoffId: started.handoff.id, result: 'failed' })).error).toEqual({ error: 'invalid_arguments' });
    expect((await call('record_source_check', { sourceId: remote.id, handoffId: 'not-a-uuid', result: 'success' })).error).toEqual({ error: 'invalid_arguments' });
    // Switched back to direct, the outstanding handoff still blocks a parallel direct check.
    await manage('update', remote.id, { checkMode: 'direct' });
    expect((await call('list_sources', {})).value.sources.map(source => source.id)).not.toContain(remote.id);
    expect((await check(remote.id, 'success')).error).toEqual({ error: 'handoff_outstanding' });
    expect(rows('source_attempts')).toEqual(attempts);
    expect(rows('sources').map(({ updated_at, check_mode, rev, ...row }) => row)).toEqual(before.map(({ updated_at, check_mode, rev, ...row }) => row));
    // Its answer is still recorded, even with the source disabled meanwhile.
    await manage('update', remote.id, { enabled: false });
    at(30);
    expect((await call('record_source_check', { sourceId: remote.id, handoffId: started.handoff.id, result: 'incomplete', reason: 'rate_limit' }, handoffAgent)).value.source)
      .toMatchObject({ enabled: false, handoff: null, lastAttempt: { at: minutes(30), result: 'incomplete' }, lastCompleteSuccessAt: null });
    // A disabled or not-yet-due handoff source gets no handoff, and nothing is written.
    await manage('update', remote.id, { checkMode: 'handoff' });
    const audit = (await call('get_audit', {})).value.length;
    expect((await call('start_source_handoff', { sourceId: remote.id })).value).toMatchObject({ created: false, handoff: null });
    await manage('update', remote.id, { enabled: true });
    expect((await call('start_source_handoff', { sourceId: remote.id })).value).toMatchObject({ created: false, handoff: null, source: { due: false, nextCheckAt: minutes(30 + 1440) } });
    expect((await call('get_audit', {})).value).toHaveLength(audit + 1);

    // Past the answer window, a direct check of a source switched to direct first records the unanswered handoff.
    await manage('update', other.id, { checkMode: 'direct' });
    at(SOURCE_HANDOFF_ANSWER_MINUTES + 1);
    expect((await call('list_sources', {})).value.sources.map(source => source.id)).toContain(other.id);
    expect((await check(other.id, 'success')).value.source).toMatchObject({ lastAttempt: { at: minutes(SOURCE_HANDOFF_ANSWER_MINUTES + 1), result: 'success' }, handoff: null });
    expect(rows('source_attempts', `WHERE source_id = '${other.id}'`).map(row => [row.at, row.result, row.reason])).toEqual([
      [minutes(SOURCE_HANDOFF_ANSWER_MINUTES), 'failed', 'timeout'], [minutes(SOURCE_HANDOFF_ANSWER_MINUTES + 1), 'success', null],
    ]);

    // Deleting a source drops its handoffs; a late answer reports the deletion.
    const last = (await call('start_source_handoff', { sourceId: (await add('jira', 'Deleted later', { checkMode: 'handoff' })).id })).value;
    await manage('delete', last.source.id, { confirm: true });
    expect(rows('source_handoffs', `WHERE source_id = '${last.source.id}'`)).toEqual([]);
    expect((await call('record_source_check', { sourceId: last.source.id, handoffId: last.handoff.id, result: 'success' }, handoffAgent)).error).toEqual({ error: 'source_deleted' });
  });

  it('documents the handoff in the contract and the shared skill', () => {
    const contract = readFileSync('docs/mcp-contract.md', 'utf8'), workflow = readFileSync('skills/supervisor/sources.md', 'utf8');
    for (const text of ['### Webhook handoff', 'start_source_handoff', 'handoffId', 'checkMode', 'handoff_closed', 'handoff_outstanding', 'handoff_required', 'set_source_check_mode', 'handoff_unanswered']) expect(contract).toContain(text);
    for (const text of ['## Hand off sources checked by another agent', 'start_source_handoff', '`created`', 'handoffId', 'Never scan a handoff source yourself']) expect(workflow).toContain(text);
    expect(readFileSync('docs/setup.md', 'utf8')).toContain('record_source_check, start_source_handoff');
  });
});

// Synthetic keys only: no real workspace, site or mailbox.
describe('source registry maintenance through MCP', () => {
  const SLACK_KEY = 'sample-workspace-key', JIRA_KEY = 'sample-jira-key';
  it('exposes create_source and update_source as strict write tools that require a stable key and the revision read, and no MCP delete', () => {
    for (const tool of ['create_source', 'update_source']) expect(isWrite(tool), tool).toBe(true);
    expect(Object.keys(schemas).filter(tool => /source/.test(tool) && /delete/.test(tool))).toEqual([]);
    expect(Object.keys(schemas.create_source.shape).sort()).toEqual(['checkIntervalMinutes', 'checkMode', 'hints', 'key', 'name', 'type']);
    expect(Object.keys(schemas.update_source.shape).sort()).toEqual(['checkIntervalMinutes', 'checkMode', 'enabled', 'expectedRev', 'hints', 'key', 'sourceId']);
    expect(schemas.create_source.safeParse({ type: 'slack', name: 'Example workspace' }).success).toBe(false);
    expect(schemas.create_source.safeParse({ type: 'slack', name: 'Example workspace', key: SLACK_KEY, token: 'secret' }).success).toBe(false);
    for (const key of ['', 'has space', 'tab\t', 'k'.repeat(201), 'ünicode']) expect(schemas.create_source.safeParse({ type: 'slack', name: 'x', key }).success, key).toBe(false);
    const sourceId = crypto.randomUUID();
    expect(schemas.update_source.safeParse({ sourceId, enabled: false }).success).toBe(false);
    expect(schemas.update_source.safeParse({ sourceId, expectedRev: 0, enabled: false }).success).toBe(false);
    expect(schemas.update_source.safeParse({ sourceId, expectedRev: 1, enabled: false, expectedHints: null }).success).toBe(false);
    expect(schemas.update_source.safeParse({ sourceId, expectedRev: 1, enabled: false }).success).toBe(true);
  });

  it('creates a source once per stable key: a retry or concurrent create returns the existing row, names may repeat', async () => {
    const { call, manage, rows, broadcasts } = setup();
    const args = { type: 'slack', name: 'Example workspace', key: SLACK_KEY, hints: HINTS, checkIntervalMinutes: 60 };
    const first = await call('create_source', args);
    expect(first.value.created).toBe(true);
    expect(first.value.source).toMatchObject({ type: 'slack', name: 'Example workspace', key: SLACK_KEY, rev: 1, enabled: true, hints: HINTS, checkIntervalMinutes: 60, checkMode: 'direct', lastAttempt: null, checkpoint: null });
    const versions = broadcasts.length, audit = (await call('get_audit', {})).value.length;
    // Retry, a retry with different settings and two concurrent creates: still one row, nothing written.
    const retries = await Promise.all([call('create_source', args), call('create_source', { ...args, name: 'Renamed', checkIntervalMinutes: 1440 }), call('create_source', args)]);
    for (const retry of retries) expect(retry.value).toEqual({ created: false, source: first.value.source });
    // The dashboard settings route shares the identity: the same key adds nothing either.
    expect((await manage('create', null, { type: 'slack', name: 'Typed in Settings', key: SLACK_KEY })).value).toEqual({ created: false, source: first.value.source });
    expect(rows('sources')).toHaveLength(1);
    expect(broadcasts).toHaveLength(versions);
    expect((await call('get_audit', {})).value).toHaveLength(audit);
    // Concurrent first creates of a new identity also leave exactly one row.
    const racing = await Promise.all([1, 2, 3].map(() => call('create_source', { type: 'jira', name: 'Example Jira', key: JIRA_KEY })));
    expect(racing.filter(result => result.value.created)).toHaveLength(1);
    expect(new Set(racing.map(result => result.value.source.id)).size).toBe(1);
    // Distinct sources with the same display name, and the same key under another type, are separate rows.
    const twin = await call('create_source', { type: 'slack', name: 'Example workspace', key: 'other-workspace-key' });
    const otherType = await call('create_source', { type: 'email', name: 'Example workspace', key: SLACK_KEY });
    expect([twin.value.created, otherType.value.created]).toEqual([true, true]);
    expect((await manage('create', null, { type: 'slack', name: 'Example workspace' })).value.created).toBe(true);
    expect((await call('list_sources', { includeDisabled: true, includeNotDue: true })).value.sources.filter(source => source.name === 'Example workspace')).toHaveLength(4);
    // A create without a key is refused over MCP, so a retry can never duplicate.
    expect((await call('create_source', { type: 'slack', name: 'No key' })).error).toEqual({ error: 'invalid_arguments' });
    expect(rows('sources')).toHaveLength(5);
  });

  it('edits hints and interval, disables and re-enables over MCP with readback in MCP and Settings, keeping ID, history, checkpoint and task links', async () => {
    const { call, check, at, snapshot, rows, run } = setup();
    const created = (await call('create_source', { type: 'slack', name: 'Example workspace', key: SLACK_KEY })).value.source;
    at(5); await check(created.id, 'success', { checkpoint: 'ts-5' });
    at(6); await check(created.id, 'incomplete', { reason: 'rate_limit' });
    const task = (await call('upsert_record', { id: 'sample:mcp-registry', expectedRev: 0, patch: { name: 'Linked', sourceId: created.id } })).value;
    const attempts = rows('source_attempts');
    const readBack = async () => (await call('list_sources', { includeDisabled: true, includeNotDue: true })).value.sources.find(source => source.id === created.id);
    const settings = async () => (await snapshot()).sourceCoverage.find(source => source.id === created.id);
    const kept = { id: created.id, key: SLACK_KEY, createdAt: minutes(0), checkpoint: 'ts-5', lastCompleteSuccessAt: minutes(5), lastAttempt: { at: minutes(6), result: 'incomplete', reason: 'rate_limit', note: null } };

    at(10);
    const edited = await call('update_source', { sourceId: created.id, expectedRev: 1, hints: HINTS, checkIntervalMinutes: 1440 });
    expect(edited.value.source).toMatchObject({ ...kept, rev: 2, hints: HINTS, checkIntervalMinutes: 1440, nextCheckAt: new Date(T0 + (6 + 1440) * 60000).toISOString(), due: false, updatedAt: minutes(10) });
    expect(await readBack()).toEqual(edited.value.source);
    expect(await settings()).toMatchObject(edited.value.source);

    at(11);
    const disabled = await call('update_source', { sourceId: created.id, expectedRev: 2, enabled: false });
    expect(disabled.value.source).toMatchObject({ ...kept, rev: 3, enabled: false, due: false, hints: HINTS });
    expect(await readBack()).toEqual(disabled.value.source);
    expect(await settings()).toMatchObject({ enabled: false, rev: 3 });
    // The normal check still skips the disabled source.
    at(6 + 1440);
    expect(await run()).toEqual([]);

    const enabled = await call('update_source', { sourceId: created.id, expectedRev: 3, enabled: true });
    expect(enabled.value.source).toMatchObject({ ...kept, rev: 4, enabled: true, due: true, hints: HINTS, checkIntervalMinutes: 1440 });
    expect(await settings()).toMatchObject({ enabled: true, rev: 4, hints: HINTS });
    expect(await run()).toEqual(['Example workspace']);
    expect(rows('source_attempts').slice(0, attempts.length)).toEqual(attempts);
    expect((await call('get_record', { id: task.id })).value).toEqual(task);
    expect((await snapshot()).records.find(record => record.id === task.id).sourceLink).toEqual({ id: created.id, type: 'slack', name: 'Example workspace', state: 'enabled' });

    // Same values: a no-op without a revision or version change.
    expect((await call('update_source', { sourceId: created.id, expectedRev: 4, enabled: true })).value.source.rev).toBe(4);
    const audit = (await call('get_audit', { recordId: `source:${created.id}` })).value;
    expect(audit.filter(row => !row.tool.startsWith('record_source')).map(row => [row.tool, row.changedFields, row.actor])).toEqual([
      ['enable_source', ['enabled'], writer.email], ['disable_source', ['enabled'], writer.email],
      ['set_source_interval', ['checkIntervalMinutes'], writer.email], ['update_source_hints', ['hints'], writer.email],
      ['create_source', ['type', 'name', 'key', 'enabled', 'checkIntervalMinutes'], writer.email],
    ]);
    expect(JSON.stringify(audit)).not.toContain('pinned');
  });

  it('rejects a stale write from either surface without overwriting the newer edit, audit or broadcast', async () => {
    const { call, manage, at, rows, broadcasts } = setup();
    const source = (await call('create_source', { type: 'jira', name: 'Example Jira', key: JIRA_KEY, hints: HINTS })).value.source;
    // The agent read rev 1; meanwhile the dashboard owner changes the interval in Settings.
    at(1);
    expect((await manage('update', source.id, { checkIntervalMinutes: 60 })).value.source).toMatchObject({ rev: 2, checkIntervalMinutes: 60 });
    const stored = rows('sources'), audit = (await call('get_audit', {})).value.length, versions = broadcasts.length;
    at(2);
    for (const args of [{ checkIntervalMinutes: 1440 }, { enabled: false }, { hints: UNICODE }, { hints: null, checkMode: 'handoff' }]) {
      expect((await call('update_source', { sourceId: source.id, expectedRev: 1, ...args })).error, JSON.stringify(args)).toEqual({ error: 'source_conflict' });
    }
    // The dashboard sends expectedRev too when it has one.
    expect((await manage('update', source.id, { enabled: false, expectedRev: 1 })).error).toEqual({ error: 'source_conflict' });
    expect(rows('sources')).toEqual(stored);
    expect((await call('get_audit', {})).value).toHaveLength(audit);
    expect(broadcasts).toHaveLength(versions);
    // An agent hints edit makes an open Settings hints editor stale as well.
    at(3);
    expect((await call('update_source', { sourceId: source.id, expectedRev: 2, hints: UNICODE })).value.source).toMatchObject({ rev: 3, hints: UNICODE, checkIntervalMinutes: 60 });
    expect((await manage('update', source.id, { hints: 'Settings draft', expectedHints: HINTS })).error).toEqual({ error: 'source_conflict' });
    expect((await call('list_sources', { includeNotDue: true })).value.sources[0]).toMatchObject({ rev: 3, hints: UNICODE, checkIntervalMinutes: 60 });
    // Unknown and deleted sources are reported, never recreated.
    expect((await call('update_source', { sourceId: crypto.randomUUID(), expectedRev: 1, enabled: false })).error).toEqual({ error: 'source_not_found' });
    await manage('delete', source.id, { confirm: true });
    expect((await call('update_source', { sourceId: source.id, expectedRev: 3, enabled: true })).error).toEqual({ error: 'source_deleted' });
    expect(rows('sources')).toEqual([]);
  });

  it('refuses every registry change from read-only credentials', async () => {
    const { call, manage, rows } = setup();
    const source = (await call('create_source', { type: 'slack', name: 'Example workspace', key: SLACK_KEY })).value.source;
    const stored = rows('sources');
    expect((await call('create_source', { type: 'slack', name: 'Reader', key: 'reader-workspace-key' }, reader)).error).toEqual({ error: 'insufficient_scope' });
    for (const args of [{ enabled: false }, { checkIntervalMinutes: 60 }, { hints: HINTS }]) {
      expect((await call('update_source', { sourceId: source.id, expectedRev: 1, ...args }, reader)).error).toEqual({ error: 'insufficient_scope' });
    }
    expect((await manage('update', source.id, { enabled: false }, reader)).error).toEqual({ error: 'insufficient_scope' });
    expect(rows('sources')).toEqual(stored);
    expect((await call('list_sources', {}, reader)).value.sources.map(row => row.id)).toEqual([source.id]);
  });

  it('adopts a source added in Settings by setting its key once, after which a create finds it', async () => {
    const { call, add, rows } = setup();
    const manual = await add('slack', 'Example workspace');
    const other = (await call('create_source', { type: 'slack', name: 'Other workspace', key: 'other-workspace-key' })).value.source;
    expect(manual).toMatchObject({ key: null, rev: 1 });
    // A key that another source of the type already holds is refused.
    expect((await call('update_source', { sourceId: manual.id, expectedRev: 1, key: 'other-workspace-key' })).error).toEqual({ error: 'source_key_conflict' });
    const adopted = (await call('update_source', { sourceId: manual.id, expectedRev: 1, key: SLACK_KEY })).value.source;
    expect(adopted).toMatchObject({ id: manual.id, key: SLACK_KEY, rev: 2 });
    expect((await call('create_source', { type: 'slack', name: 'Example workspace', key: SLACK_KEY })).value).toEqual({ created: false, source: adopted });
    // Once set, the key never changes; repeating it is a no-op.
    expect((await call('update_source', { sourceId: manual.id, expectedRev: 2, key: 'changed-workspace-key' })).error).toEqual({ error: 'source_key_conflict' });
    expect((await call('update_source', { sourceId: manual.id, expectedRev: 2, key: SLACK_KEY })).value.source).toEqual(adopted);
    expect(rows('sources').map(row => [row.id, row.source_key]).sort()).toEqual([[manual.id, SLACK_KEY], [other.id, 'other-workspace-key']].sort());
    expect((await call('get_audit', { recordId: `source:${manual.id}` })).value[0]).toMatchObject({ tool: 'set_source_key', changedFields: ['key'], note: 'slack:Example workspace' });
  });

  it('documents finding, creating, updating and verifying sources in the contract and the shared skill', () => {
    const contract = readFileSync('docs/mcp-contract.md', 'utf8'), workflow = readFileSync('skills/supervisor/sources.md', 'utf8'), skill = readFileSync('skills/supervisor/SKILL.md', 'utf8');
    for (const text of ['### Registry maintenance through MCP', 'create_source', 'update_source', 'expectedRev', 'source_key_conflict', 'set_source_key', '"created": false']) expect(contract).toContain(text);
    for (const text of ['## Maintain the registry', '### Find an existing source', '### Create a source', '### Update a source', '### Verify by reading it back', 'source_conflict', 'includeDisabled']) expect(workflow).toContain(text);
    expect(skill).toMatch(/create_source/);
    expect(readFileSync('docs/setup.md', 'utf8')).toMatch(/start_source_handoff,\s+create_source, update_source/);
    const examples = [...workflow.matchAll(/```json\n\s*([\s\S]*?)\n\s*```/g)].map(match => JSON.parse(match[1]));
    for (const tool of ['create_source', 'update_source']) expect(examples.map(example => example.tool)).toContain(tool);
    for (const { tool, arguments: args } of examples) expect(schemas[tool].safeParse(args).success, JSON.stringify(args)).toBe(true);
  });
});

// Synthetic references only: example.invalid hosts, example: item IDs and
// registry IDs generated at runtime.
describe('tasks per source', () => {
  const origin = n => ({ type: 'slack', name: 'Example workspace', account: 'example:account', item: `example:item-${n}`, url: `https://example.invalid/items/${n}` });
  // Two sources, each with linked open and completed tasks, plus unlinked tasks
  // (never linked, and cleared with null).
  async function fixture() {
    const fixture = setup();
    const { add, call } = fixture;
    const alpha = await add('slack', 'Alpha workspace'), beta = await add('email', 'Beta inbox');
    const write = async (id, patch) => (await call('upsert_record', { id, expectedRev: 0, patch: { name: id, ...patch } })).value;
    const tasks = {
      alphaOpen: await write('task:alpha-open', { state: 'running', sourceId: alpha.id, origin: origin(1), category: 'Ops' }),
      alphaDone: await write('task:alpha-done', { state: 'done', sourceId: alpha.id, origin: origin(2) }),
      betaOpen: await write('task:beta-open', { state: 'review', sourceId: beta.id, origin: origin(3), category: 'Ops' }),
      betaDone: await write('task:beta-done', { state: 'done', sourceId: beta.id }),
      plain: await write('task:plain', { state: 'running', category: 'Ops' }),
      plainDone: await write('task:plain-done', { state: 'done' }),
    };
    const cleared = (await call('upsert_record', { id: 'task:cleared', expectedRev: 0, patch: { name: 'task:cleared', sourceId: beta.id } })).value;
    tasks.cleared = (await call('upsert_record', { id: cleared.id, expectedRev: cleared.rev, patch: { sourceId: null } })).value;
    const list = async args => (await call('list_records', args)).value;
    const ids = async args => (await list(args)).map(record => record.id);
    return { ...fixture, alpha, beta, tasks, list, ids };
  }

  it('lists exactly the open and completed tasks of an enabled, a disabled and a deleted source, and exactly the unlinked tasks', async () => {
    const { alpha, beta, tasks, manage, ids, list, call } = await fixture();
    const alphaIds = ['task:alpha-done', 'task:alpha-open'], betaIds = ['task:beta-done', 'task:beta-open'];
    const unlinked = ['task:cleared', 'task:plain', 'task:plain-done'];
    expect(await ids({ sourceId: alpha.id })).toEqual(alphaIds);
    expect(await ids({ sourceId: beta.id })).toEqual(betaIds);
    expect(await ids({ withoutSource: true })).toEqual(unlinked);
    // withoutSource: false is no filter; an ID no task links to lists nothing.
    expect(await ids({ withoutSource: false })).toHaveLength(7);
    expect(await ids({ sourceId: crypto.randomUUID() })).toEqual([]);
    // Full stored records, the same values get_record returns.
    expect(await list({ sourceId: alpha.id })).toEqual([tasks.alphaDone, tasks.alphaOpen]);

    await manage('update', alpha.id, { enabled: false });
    await manage('delete', beta.id, { confirm: true });
    expect(await ids({ sourceId: alpha.id })).toEqual(alphaIds);
    expect(await ids({ sourceId: beta.id })).toEqual(betaIds);
    expect(await ids({ withoutSource: true })).toEqual(unlinked);

    // Composes with prefix, category and limit.
    expect(await ids({ sourceId: alpha.id, prefix: 'task:alpha-o' })).toEqual(['task:alpha-open']);
    expect(await ids({ sourceId: beta.id, category: 'Ops' })).toEqual(['task:beta-open']);
    expect(await ids({ withoutSource: true, category: 'Ops' })).toEqual(['task:plain']);
    expect(await ids({ sourceId: alpha.id, limit: 1 })).toEqual(['task:alpha-done']);
    expect(await ids({ withoutSource: true, prefix: 'task:plain', limit: 1 })).toEqual(['task:plain']);

    // Both filters together, or an invalid ID, are rejected.
    expect((await call('list_records', { sourceId: alpha.id, withoutSource: true })).error).toEqual({ error: 'invalid_arguments' });
    for (const sourceId of ['not-a-uuid', null, '']) expect((await call('list_records', { sourceId })).error).toEqual({ error: 'invalid_arguments' });
    expect((await call('list_records', { withoutSource: 'yes' })).error).toEqual({ error: 'invalid_arguments' });
    // Read-only for any reader.
    expect((await call('list_records', { sourceId: alpha.id }, reader)).value.map(record => record.id)).toEqual(alphaIds);
  });

  it('keeps every linked task, its sourceId, origin and revision when its source is disabled or deleted', async () => {
    const { alpha, beta, tasks, manage, call, ids } = await fixture();
    const linked = [tasks.alphaOpen, tasks.alphaDone, tasks.betaOpen, tasks.betaDone];
    const audits = async id => (await call('get_audit', { recordId: id })).value.length;
    const before = await Promise.all(linked.map(task => audits(task.id)));
    await manage('update', alpha.id, { enabled: false });
    await manage('delete', beta.id, { confirm: true });
    for (const [n, task] of linked.entries()) {
      const read = (await call('get_record', { id: task.id })).value;
      expect(read).toEqual(task);
      expect(read.data.sourceId).toBe(task.id.startsWith('task:alpha') ? alpha.id : beta.id);
      expect(await audits(task.id)).toBe(before[n]);
    }
    expect(tasks.alphaOpen.data.origin).toEqual(origin(1));
    expect(await ids({ sourceId: alpha.id })).toEqual(['task:alpha-done', 'task:alpha-open']);
    expect(await ids({ sourceId: beta.id })).toEqual(['task:beta-done', 'task:beta-open']);
    // Re-enabling the source changes no task either.
    await manage('update', alpha.id, { enabled: true });
    expect((await call('get_record', { id: tasks.alphaDone.id })).value).toEqual(tasks.alphaDone);
  });

  it('records a check that reports a disappeared item without changing the linked task state or revision', async () => {
    const { alpha, tasks, check, call, at } = await fixture();
    at(5);
    const recorded = await check(alpha.id, 'success', { checkpoint: 'pins-2' });
    expect(recorded.error).toBeUndefined();
    at(10);
    // The pinned item behind task:alpha-open was removed: the attempt mentions it at most.
    const disappeared = await check(alpha.id, 'incomplete', { reason: 'other', note: '1 pinned item no longer listed' });
    expect(disappeared.value.attempt).toEqual({ at: minutes(10), result: 'incomplete', reason: 'other', note: '1 pinned item no longer listed' });
    for (const task of [tasks.alphaOpen, tasks.alphaDone]) {
      const read = (await call('get_record', { id: task.id })).value;
      expect(read).toEqual(task);
      expect(read.rev).toBe(1);
      expect((await call('get_audit', { recordId: task.id })).value).toHaveLength(1);
    }
    expect((await call('get_record', { id: tasks.alphaOpen.id })).value.data.state).toBe('running');
    // A complete success afterwards does not change it either.
    at(15);
    await check(alpha.id, 'success', { checkpoint: 'pins-3' });
    expect((await call('get_record', { id: tasks.alphaOpen.id })).value).toEqual(tasks.alphaOpen);
  });

  it('loads, renders and counts legacy records without sourceId without changing any record', async () => {
    const legacy = db => db.exec(`CREATE TABLE records (
      id TEXT PRIMARY KEY, data JSON NOT NULL, rev INTEGER NOT NULL,
      checkedAt TEXT NULL, updatedAt TEXT NOT NULL);
      INSERT INTO records VALUES ('legacy:open', '{"name":"Legacy open","state":"running"}', 3, NULL, '2025-01-01T00:00:00.000Z'),
        ('legacy:done', '{"name":"Legacy done","state":"done","category":"Ops"}', 7, '2025-01-02T00:00:00.000Z', '2025-01-02T00:00:00.000Z'),
        ('legacy:bare', '{}', 1, NULL, '2025-01-03T00:00:00.000Z');`);
    const fixture = setup({ before: legacy });
    const { call, add, db, snapshot } = fixture;
    const stored = () => db.prepare('SELECT * FROM records ORDER BY id').all();
    const before = stored();
    const listed = (await call('list_records', { withoutSource: true })).value;
    expect(listed.map(record => [record.id, record.rev])).toEqual([['legacy:bare', 1], ['legacy:done', 7], ['legacy:open', 3]]);
    expect((await call('list_records', { withoutSource: true, category: 'Ops' })).value.map(record => record.id)).toEqual(['legacy:done']);
    const data = await snapshot();
    expect(data.records.map(record => [record.recordId, record.name, Object.hasOwn(record, 'sourceLink')])).toEqual([['legacy:bare', 'legacy:bare', false], ['legacy:done', 'Legacy done', false], ['legacy:open', 'Legacy open', false]]);
    expect(sourceTaskCount(data.records, UNLINKED_SOURCE)).toBe(3);
    expect(data.records.filter(record => matchesRecordFilters(record, { done: true, source: UNLINKED_SOURCE }))).toHaveLength(3);
    // Nothing was migrated, linked, closed or audited.
    expect(stored()).toEqual(before);
    expect((await call('get_audit', {})).value).toEqual([]);
    // A legacy task can be linked later, explicitly.
    const source = await add('slack', 'Example workspace');
    const linked = (await call('upsert_record', { id: 'legacy:open', expectedRev: 3, patch: { sourceId: source.id } })).value;
    expect(linked).toMatchObject({ rev: 4, data: { name: 'Legacy open', state: 'running', sourceId: source.id } });
    expect((await call('list_records', { sourceId: source.id })).value).toEqual([linked]);
    expect((await call('list_records', { withoutSource: true })).value.map(record => record.id)).toEqual(['legacy:bare', 'legacy:done']);
    expect(stored().filter(row => row.id !== 'legacy:open')).toEqual(before.filter(row => row.id !== 'legacy:open'));
  });

  it('records an incomplete attempt when a complete pin listing is not available, leaving the last complete success and checkpoint', async () => {
    const { add, check, call, at } = setup();
    const source = await add('slack', 'Example workspace', { hints: 'Inspect every pinned message in #project-updates.' });
    at(5);
    await check(source.id, 'success', { checkpoint: 'pins-1' });
    at(65);
    // Only search results were available: not a complete listing of the current pins.
    expect((await check(source.id, 'incomplete', { reason: 'other', note: 'Pin list not confirmed complete', checkpoint: 'pins-2' })).error).toEqual({ error: 'invalid_arguments' });
    const recorded = (await check(source.id, 'incomplete', { reason: 'other', note: 'Pin list not confirmed complete' })).value;
    expect(recorded.attempt).toEqual({ at: minutes(65), result: 'incomplete', reason: 'other', note: 'Pin list not confirmed complete' });
    const [listed] = (await call('list_sources', { includeNotDue: true })).value.sources;
    expect(listed).toMatchObject({ lastCompleteSuccessAt: minutes(5), checkpoint: 'pins-1', lastAttempt: { at: minutes(65), result: 'incomplete', reason: 'other' } });
  });

  it('records incomplete, never failed, when no pin list can be read, and success for a confirmed empty pin list', async () => {
    const { add, check, at, call } = setup();
    const source = await add('slack', 'Example workspace', { hints: 'Inspect every pinned message in #project-updates and #release-notes.' });
    const listed = async () => (await call('list_sources', { includeNotDue: true })).value.sources[0];
    at(5);
    await check(source.id, 'success', { checkpoint: 'pins-1' });
    at(65);
    // Neither channel's pin list could be read: incomplete with a safe reason.
    const blocked = (await check(source.id, 'incomplete', { reason: 'no_access', note: 'Pin list unavailable for 2 channels' })).value;
    expect(blocked.attempt).toEqual({ at: minutes(65), result: 'incomplete', reason: 'no_access', note: 'Pin list unavailable for 2 channels' });
    expect(await listed()).toMatchObject({ lastCompleteSuccessAt: minutes(5), checkpoint: 'pins-1', lastAttempt: { result: 'incomplete', reason: 'no_access' } });
    at(125);
    // Both complete pin lists were read and are empty: a complete success.
    expect((await check(source.id, 'success')).value.attempt).toMatchObject({ at: minutes(125), result: 'success', reason: null });
    expect(await listed()).toMatchObject({ lastCompleteSuccessAt: minutes(125), lastAttempt: { result: 'success' } });
  });

  it('filters the dashboard task list by source link and counts linked and unlinked tasks', async () => {
    const { alpha, beta, manage, snapshot } = await fixture();
    await manage('update', alpha.id, { enabled: false });
    await manage('delete', beta.id, { confirm: true });
    const { records } = await snapshot();
    const shown = filters => records.filter(record => matchesRecordFilters(record, filters)).map(record => record.recordId).sort();
    expect(shown({ done: true, source: alpha.id })).toEqual(['task:alpha-done', 'task:alpha-open']);
    expect(shown({ done: true, source: beta.id })).toEqual(['task:beta-done', 'task:beta-open']);
    expect(shown({ done: true, source: UNLINKED_SOURCE })).toEqual(['task:cleared', 'task:plain', 'task:plain-done']);
    // Other filters still apply: completed tasks stay hidden unless included.
    expect(shown({ source: alpha.id })).toEqual(['task:alpha-open']);
    expect(shown({ done: true })).toHaveLength(7);
    expect([alpha.id, beta.id, UNLINKED_SOURCE].map(id => sourceTaskCount(records, id))).toEqual([2, 2, 3]);
    expect(deletedSourceLinks(records)).toEqual([{ id: beta.id, type: 'email', name: 'Beta inbox', state: 'deleted' }]);
    expect(matchesSourceFilter({ sourceId: 42 }, UNLINKED_SOURCE)).toBe(true);
    expect(matchesSourceFilter({}, alpha.id)).toBe(false);
  });

  it('keeps a deleted source with its task view in the dashboard data after its last linked task is unlinked', async () => {
    const { beta, tasks, manage, call, snapshot } = await fixture();
    // No source deleted yet: the data keeps its existing shape.
    expect(Object.hasOwn(await snapshot(), 'deletedSources')).toBe(false);
    await manage('delete', beta.id, { confirm: true });
    expect((await snapshot()).deletedSources).toEqual([{ id: beta.id, type: 'email', name: 'Beta inbox' }]);
    // Unlink both of its tasks explicitly; the tombstone and its view stay.
    for (const task of [tasks.betaOpen, tasks.betaDone]) expect((await call('upsert_record', { id: task.id, expectedRev: task.rev, patch: { sourceId: null } })).error).toBeUndefined();
    const data = await snapshot();
    // ID, type and last known name only: no key, hints, history or check state.
    expect(data.deletedSources).toEqual([{ id: beta.id, type: 'email', name: 'Beta inbox' }]);
    expect(data.records.filter(record => record.sourceLink?.state === 'deleted')).toEqual([]);
    expect(deletedSourceLinks(data.records, data.deletedSources)).toEqual([{ id: beta.id, type: 'email', name: 'Beta inbox', state: 'deleted' }]);
    expect(sourceTaskCount(data.records, beta.id)).toBe(0);
    expect(data.records.filter(record => matchesRecordFilters(record, { done: true, source: beta.id }))).toEqual([]);
    expect((await call('list_records', { sourceId: beta.id })).value).toEqual([]);
    // Malformed entries are ignored; a link a task still shows is kept.
    expect(deletedSourceLinks([], [null, { id: beta.id, type: 'email', name: '' }, { id: 7, type: 'email', name: 'x' }])).toEqual([]);
  });

  it('localizes the source task count and filter in English and Czech', () => {
    for (const key of ['sourceLinkedTasks', 'showSourceTasks', 'showSourceTasksFor', 'deletedSourcesHeading', 'sourceDeletedBadge', 'sourceFilter', 'withoutSourceLink', 'sourceFilterActive', 'clearSourceFilter']) {
      expect(dictionaries.en[key], key).toBeTruthy();
      expect(dictionaries.cs[key], key).toBeTruthy();
      expect(dictionaries.cs[key], key).not.toBe(dictionaries.en[key]);
    }
    expect(dictionaries.en.withoutSourceLink).toBe('Without source link');
    expect(dictionaries.cs.withoutSourceLink).toBe('Bez vazby na zdroj');
  });

  it('documents the source filters, link stability, disappearance and the complete pin listing rule', () => {
    const contract = flatText(readFileSync('docs/mcp-contract.md', 'utf8')), workflow = flatText(readFileSync('skills/supervisor/sources.md', 'utf8'));
    const skill = flatText(readFileSync('skills/supervisor/SKILL.md', 'utf8'));
    for (const text of ['`withoutSource: true`', 'never rewrites, clears or reassigns', 'does not complete, close or change the state of its task', 'Tasks created before the registry have no `sourceId`']) expect(contract).toContain(text);
    for (const text of ['## List pinned items completely', 'complete, read-only listing of the current pins', 'Search results are not a valid listing', 'the attempt is `incomplete`', 'The last complete success and the checkpoint then stay where they were', 'does not complete, close or change the state of its task', '`withoutSource: true`',
      'These rules override the usual checkpoint and access rules for pinned items', 'The checkpoint never narrows the listing', 'also old pinned roots from before the checkpoint',
      'never `success`, and never `failed` either: this holds even when no channel at all can be listed', 'A confirmed empty list is a success',
      'except for pinned items, which [List pinned items completely](sources.md#list-pinned-items-completely) always lists in full',
      'For pinned items the pin listing rules below apply instead', 'For pinned items, a pin list that cannot be read is `incomplete` instead']) expect(workflow).toContain(text);
    expect(contract).not.toContain('a deleted source that tasks still link to');
    expect(contract).toContain('also one that no task links to anymore');
    expect(skill).toContain('`withoutSource: true`');
  });
});
const flatText = text => text.replace(/\s+/g, ' ');
