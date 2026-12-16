import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dashboardData } from '../src/dashboard.ts';
import { visibleSources, sourceLinkLabel } from '../../dashboard/src/app.js';
import { schemas, isWrite } from '@supervisor/core/schema';
import { SOURCE_ATTEMPTS_SHOWN, SOURCE_REASONS } from '@supervisor/core/sources';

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
function setup(before) {
  const db = new DatabaseSync(':memory:'); databases.push(db);
  before?.(db);
  const exec = (query, ...bindings) => {
    if (!/^\s*(SELECT|PRAGMA)\b/i.test(query)) { bindings.length ? db.prepare(query).run(...bindings) : db.exec(query); return { rowsWritten: 1 }; }
    const rows = db.prepare(query).all(...bindings);
    return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() };
  };
  const broadcasts = [];
  const storage = { sql: { exec }, sync: async () => {} };
  const open = () => new ClockStore({ storage, setWebSocketAutoResponse() {}, getWebSockets: () => [{ send: event => broadcasts.push(JSON.parse(event)) }] }, {});
  let store = open();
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
  // A fresh store instance over the same SQLite storage, as after a restart.
  const reopen = () => {
    const { clock } = store, { transactionSync } = storage;
    delete storage.transactionSync; store = open(); storage.transactionSync = transactionSync; store.clock = clock;
  };
  return { get store() { return store; }, db, call, manage, add, check, at, snapshot, rows, broadcasts, reopen };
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

// Pre-hints registry schema, as created before retrieval hints existed.
const LEGACY_SOURCES = `CREATE TABLE sources (
  id TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  last_attempt_at TEXT, last_attempt_result TEXT CHECK(last_attempt_result IN ('success','incomplete','failed')),
  last_attempt_reason TEXT, last_attempt_note TEXT,
  last_complete_success_at TEXT, checkpoint TEXT);
  CREATE TABLE source_attempts (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, source_id TEXT NOT NULL, at TEXT NOT NULL,
  result TEXT NOT NULL CHECK(result IN ('success','incomplete','failed')),
  reason TEXT, note TEXT, CHECK((result = 'success') = (reason IS NULL)));`;
const LEGACY_ID = '00000000-0000-4000-8000-0000000000a1';
// Synthetic multiline Unicode hints with HTML-like text; no real workspace data.
const HINTS = 'In the Sample workspace, inspect every pinned message in #sample-updates and follow its thread, including replies to older roots.\nŽluťoučký kůň — 確認 ✅';
const HTML_HINTS = '<b>bold</b> <img src=x onerror="alert(1)"> &amp; <script>alert(2)</script>';

describe('source retrieval hints', () => {
  it('upgrades an existing registry without hints and keeps its row, history and checkpoint', async () => {
    const { call, manage, snapshot, rows, at } = setup(db => {
      db.exec(LEGACY_SOURCES);
      db.prepare("INSERT INTO sources VALUES (?, 'slack', 'Legacy workspace', 0, ?, ?, ?, 'success', NULL, NULL, ?, 'legacy-1')").run(LEGACY_ID, minutes(0), minutes(1), minutes(2), minutes(2));
      db.prepare("INSERT INTO source_attempts (source_id, at, result) VALUES (?, ?, 'success')").run(LEGACY_ID, minutes(2));
    });
    const [legacy] = (await call('list_sources', { includeDisabled: true })).value.sources;
    expect(legacy).toEqual({
      id: LEGACY_ID, type: 'slack', name: 'Legacy workspace', enabled: false, createdAt: minutes(0), updatedAt: minutes(1),
      lastAttempt: { at: minutes(2), result: 'success', reason: null, note: null }, lastCompleteSuccessAt: minutes(2), checkpoint: 'legacy-1', hints: null,
    });
    expect((await snapshot()).sourceCoverage[0]).toMatchObject({ hints: null, attempts: [{ at: minutes(2), result: 'success' }] });
    // Without hints, toggling keeps working as before.
    at(5);
    expect((await manage('update', LEGACY_ID, { enabled: true })).value.source).toMatchObject({ enabled: true, hints: null, checkpoint: 'legacy-1' });
    at(6);
    expect((await manage('update', LEGACY_ID, { hints: HINTS, expectedHints: null })).value.source).toMatchObject({ id: LEGACY_ID, hints: HINTS, checkpoint: 'legacy-1', lastCompleteSuccessAt: minutes(2) });
    expect(rows('source_attempts')).toHaveLength(1);
  });

  it('creates, edits and explicitly clears hints with Unicode and line breaks; omission preserves them', async () => {
    const { manage, call, at, snapshot, reopen } = setup();
    const created = (await manage('create', null, { type: 'slack', name: 'Sample workspace', hints: `  ${HINTS}\n\n` })).value.source;
    expect(created.hints).toBe(HINTS);
    expect((await manage('create', null, { type: 'email', name: 'No hints', hints: null })).value.source.hints).toBe(null);
    expect((await manage('create', null, { type: 'jira', name: 'Omitted' })).value.source.hints).toBe(null);

    at(5);
    const edited = (await manage('update', created.id, { hints: HTML_HINTS, expectedHints: HINTS })).value.source;
    expect(edited).toMatchObject({ id: created.id, hints: HTML_HINTS, enabled: true, createdAt: minutes(0), updatedAt: minutes(5) });
    // Toggling enabled, with hints omitted, keeps them both ways.
    at(6);
    expect((await manage('update', created.id, { enabled: false })).value.source).toMatchObject({ enabled: false, hints: HTML_HINTS });
    expect((await manage('update', created.id, { enabled: true })).value.source).toMatchObject({ enabled: true, hints: HTML_HINTS });
    // Readback after a restart through MCP and the dashboard snapshot, stored literally.
    reopen();
    expect((await call('list_sources', {})).value.sources.find(source => source.id === created.id).hints).toBe(HTML_HINTS);
    expect((await snapshot()).sourceCoverage.find(source => source.id === created.id).hints).toBe(HTML_HINTS);

    at(7);
    expect((await manage('update', created.id, { hints: null, expectedHints: HTML_HINTS })).value.source).toMatchObject({ hints: null, updatedAt: minutes(7) });
    reopen();
    expect((await call('list_sources', {})).value.sources.find(source => source.id === created.id).hints).toBe(null);
  });

  it('rejects stale hint edits and invalid hints without writing anything', async () => {
    const { manage, call, rows, broadcasts } = setup();
    const source = (await manage('create', null, { type: 'slack', name: 'Sample workspace', hints: 'first' })).value.source;
    // Tab A saves; tab B, still based on "first", is stale.
    expect((await manage('update', source.id, { hints: 'from tab A', expectedHints: 'first' })).value.source.hints).toBe('from tab A');
    const before = { rows: rows('sources'), audit: (await call('get_audit', {})).value.length, broadcasts: broadcasts.length };
    expect((await manage('update', source.id, { hints: 'from tab B', expectedHints: 'first' })).error).toEqual({ error: 'source_conflict' });
    expect((await manage('update', source.id, { hints: null, expectedHints: null })).error).toEqual({ error: 'source_conflict' });
    // A stale hints edit is rejected as a whole, including an enabled change sent with it.
    expect((await manage('update', source.id, { enabled: false, hints: 'x', expectedHints: 'first' })).error).toEqual({ error: 'source_conflict' });
    for (const body of [{}, { hints: 'no base' }, { expectedHints: 'from tab A' }, { hints: '', expectedHints: 'from tab A' }, { hints: ' \n\t ', expectedHints: 'from tab A' },
      { hints: 'h'.repeat(2001), expectedHints: 'from tab A' }, { hints: 'nul\u0000byte', expectedHints: 'from tab A' }, { hints: 'carriage\rreturn', expectedHints: 'from tab A' },
      { hints: 42, expectedHints: 'from tab A' }, { hints: 'x', expectedHints: 'from tab A', token: 'secret' }]) {
      expect((await manage('update', source.id, body)).error, JSON.stringify(body)).toEqual({ error: 'invalid_arguments' });
    }
    for (const hints of ['', 'h'.repeat(2001), 'bell\u0007']) expect((await manage('create', null, { type: 'slack', name: 'Bad', hints })).error).toEqual({ error: 'invalid_arguments' });
    expect(rows('sources')).toEqual(before.rows);
    expect((await call('get_audit', {})).value).toHaveLength(before.audit);
    expect(broadcasts).toHaveLength(before.broadcasts);
    // 2000 characters with tabs and line breaks are accepted; an unchanged save is a no-op.
    const long = ('a\tb\n'.repeat(500)).slice(0, 1999) + 'z';
    expect((await manage('update', source.id, { hints: long, expectedHints: 'from tab A' })).value.source.hints).toBe(long);
    const version = broadcasts.length;
    expect((await manage('update', source.id, { hints: long, expectedHints: long })).value.source.hints).toBe(long);
    expect(broadcasts).toHaveLength(version);
    expect((await manage('update', source.id, { hints: 'x', expectedHints: 'x' }, reader)).error).toEqual({ error: 'insufficient_scope' });
  });

  it('keeps hints per source and never changes identity, attempts, checkpoint, task links or check history', async () => {
    const { manage, add, check, call, at, snapshot, rows } = setup();
    const a = await add('slack', 'Sample workspace'), b = await add('slack', 'Second workspace');
    const task = (await call('upsert_record', { id: 'sample:linked-task', expectedRev: 0, patch: { name: 'Linked', sourceId: a.id } })).value;
    at(1); await check(a.id, 'success', { checkpoint: 'cp-1' });
    at(2); await check(a.id, 'incomplete', { reason: 'timeout' });
    const attemptsBefore = rows('source_attempts'), coverageBefore = (await snapshot()).sourceCoverage.find(source => source.id === a.id);
    at(3);
    await manage('update', a.id, { hints: HINTS, expectedHints: null });
    await manage('update', b.id, { hints: 'Only read #sample-releases.', expectedHints: null });
    const sources = (await call('list_sources', {})).value.sources;
    expect(sources.map(source => [source.id, source.hints])).toEqual([[a.id, HINTS], [b.id, 'Only read #sample-releases.']]);
    expect(rows('source_attempts')).toEqual(attemptsBefore);
    const after = (await snapshot()).sourceCoverage.find(source => source.id === a.id);
    expect({ ...after, hints: null, updatedAt: null }).toEqual({ ...coverageBefore, hints: null, updatedAt: null });
    expect(after).toMatchObject({ id: a.id, createdAt: minutes(0), lastCompleteSuccessAt: minutes(1), checkpoint: 'cp-1', lastAttempt: { at: minutes(2), result: 'incomplete' } });
    expect((await call('get_record', { id: task.id })).value).toEqual(task);
    expect((await snapshot()).records[0].sourceLink).toEqual({ id: a.id, type: 'slack', name: 'Sample workspace', state: 'enabled' });
    // The audit names the field only; hint text stays out of the audit trail.
    const audit = (await call('get_audit', { recordId: `source:${a.id}` })).value;
    expect(audit[0]).toMatchObject({ tool: 'update_source_hints', changedFields: ['hints'], note: 'slack:Sample workspace' });
    expect(JSON.stringify((await call('get_audit', {})).value)).not.toContain('#sample');
    expect(JSON.stringify((await manage('create', null, { type: 'email', name: 'Audited', hints: 'secret-free guidance' })).value)).toContain('secret-free guidance');
    expect(JSON.stringify((await call('get_audit', {})).value)).not.toContain('secret-free guidance');
  });
});

// Synthetic stand-in for a checking agent that follows skills/supervisor/sources.md:
// read the list once, read each enabled source's hints before querying it, use the
// default scan without hints, and record one result per source. The workspace API
// below is a synthetic fixture; nothing external is contacted.
function syntheticWorkspace(channels, { inaccessibleThreads = [] } = {}) {
  const queries = [];
  return {
    queries,
    history(channel, after) { queries.push(['history', channel]); return channels[channel].filter(message => message.ts > after); },
    pins(channel) { queries.push(['pins', channel]); return channels[channel].filter(message => message.pinned); },
    replies(channel, ts) {
      queries.push(['replies', channel, ts]);
      if (inaccessibleThreads.includes(ts)) throw Object.assign(new Error('no access'), { reason: 'no_access' });
      return channels[channel].find(message => message.ts === ts).replies;
    },
  };
}
async function syntheticCheck(call, workspaces) {
  const { sources } = (await call('list_sources', {})).value;
  const report = {};
  for (const source of sources) {
    const api = workspaces[source.id], hints = source.hints ?? '', found = new Map();
    const after = source.checkpoint ?? '0';
    let reason = null;
    // Without hints: the existing default scan of the default channel after the checkpoint.
    const channels = hints.match(/#[\w-]+/g) ?? ['#general'];
    for (const channel of channels) {
      for (const message of api.history(channel, after)) found.set(message.ts, message.text);
      if (!/pinned/i.test(hints)) continue;
      for (const root of api.pins(channel)) {
        found.set(root.ts, root.text);
        if (!/thread/i.test(hints) || !root.replies.length) continue;
        try { for (const reply of api.replies(channel, root.ts)) if (reply.ts > after) found.set(reply.ts, reply.text); }
        catch (error) { reason = error.reason; }
      }
    }
    const newest = [...found.keys()].filter(ts => ts > after).sort().at(-1);
    const result = reason
      ? await call('record_source_check', { sourceId: source.id, result: 'incomplete', reason, note: 'A required thread was not accessible' })
      : await call('record_source_check', { sourceId: source.id, result: 'success', ...(newest ? { checkpoint: newest } : {}) });
    report[source.name] = { hints: source.hints, found: [...found.values()], result: result.value.attempt.result };
  }
  return report;
}

describe('a check guided by retrieval hints (synthetic channel)', () => {
  const channels = () => ({
    '#sample-updates': [
      { ts: '1700000000.000100', text: 'Old pinned root', pinned: true, replies: [{ ts: '1764576300.000300', text: 'New reply to the old root' }] },
      { ts: '1764576000.000050', text: 'Unpinned chatter', pinned: false, replies: [] },
      { ts: '1764576200.000200', text: 'Second pinned item', pinned: true, replies: [] },
    ],
    '#general': [{ ts: '1764576250.000000', text: 'Default scan item', pinned: false, replies: [] }],
    '#sample-releases': [{ ts: '1764576400.000000', text: 'Release note', pinned: false, replies: [] }],
  });

  it('uses each source\'s own hints, finds both pinned roots and the new reply, skips a disabled source and records incomplete coverage for an inaccessible thread', async () => {
    const { add, manage, call, check, at, rows } = setup();
    const guided = await add('slack', 'Sample workspace'), other = await add('slack', 'Second workspace');
    const plain = await add('email', 'Plain inbox'), paused = await add('slack', 'Paused workspace');
    await manage('update', guided.id, { hints: HINTS, expectedHints: null });
    await manage('update', other.id, { hints: 'Only read #sample-releases.', expectedHints: null });
    await manage('update', paused.id, { hints: 'Inspect pinned messages in #sample-updates.', expectedHints: null });
    await manage('update', paused.id, { enabled: false });
    at(1); await check(guided.id, 'success', { checkpoint: '1764576100.000000' });
    const before = (await call('list_sources', { includeDisabled: true })).value.sources.find(source => source.id === guided.id);

    const workspaces = { [guided.id]: syntheticWorkspace(channels()), [other.id]: syntheticWorkspace(channels()), [plain.id]: syntheticWorkspace(channels()), [paused.id]: syntheticWorkspace(channels()) };
    at(2);
    const report = await syntheticCheck(call, workspaces);
    expect(report['Sample workspace']).toMatchObject({ hints: HINTS, result: 'success' });
    expect(report['Sample workspace'].found.sort()).toEqual(['New reply to the old root', 'Old pinned root', 'Second pinned item']);
    expect(report['Second workspace']).toMatchObject({ hints: 'Only read #sample-releases.', found: ['Release note'], result: 'success' });
    // Without hints the existing default behavior applies.
    expect(report['Plain inbox']).toMatchObject({ hints: null, found: ['Default scan item'], result: 'success' });
    // The disabled source is not listed, so it is never queried.
    expect(report['Paused workspace']).toBeUndefined();
    expect(workspaces[paused.id].queries).toEqual([]);
    expect(workspaces[guided.id].queries).toContainEqual(['replies', '#sample-updates', '1700000000.000100']);

    // A required thread is inaccessible: the attempt is incomplete and the checkpoint stays.
    const complete = (await call('list_sources', {})).value.sources.find(source => source.id === guided.id);
    at(3);
    const partial = await syntheticCheck(call, { ...workspaces, [guided.id]: syntheticWorkspace(channels(), { inaccessibleThreads: ['1700000000.000100'] }) });
    expect(partial['Sample workspace'].result).toBe('incomplete');
    const after = (await call('list_sources', {})).value.sources.find(source => source.id === guided.id);
    expect(after).toMatchObject({ lastAttempt: { at: minutes(3), result: 'incomplete', reason: 'no_access' }, lastCompleteSuccessAt: complete.lastCompleteSuccessAt, checkpoint: complete.checkpoint });
    expect(before.checkpoint).toBe('1764576100.000000');
    expect(complete.checkpoint).toBe('1764576300.000300');

    // Editing hints alone changes neither the checkpoint nor the check history.
    const attempts = rows('source_attempts');
    at(4);
    await manage('update', guided.id, { hints: 'Inspect #sample-updates only.', expectedHints: HINTS });
    expect((await call('list_sources', {})).value.sources.find(source => source.id === guided.id)).toMatchObject({ lastAttempt: after.lastAttempt, lastCompleteSuccessAt: after.lastCompleteSuccessAt, checkpoint: after.checkpoint });
    expect(rows('source_attempts')).toEqual(attempts);
  });
});

describe('source MCP contract and skill', () => {
  it('exposes a read-only list and a write-only check result tool with strict schemas', () => {
    expect(isWrite('list_sources')).toBe(false);
    expect(isWrite('record_source_check')).toBe(true);
    expect(Object.keys(schemas.record_source_check.shape).sort()).toEqual(['checkpoint', 'note', 'reason', 'result', 'sourceId']);
    // Hints are written only through the authorized dashboard settings path, never by a check.
    expect(Object.keys(schemas).filter(name => /source/.test(name)).sort()).toEqual(['list_sources', 'record_source_check']);
    expect(schemas.list_sources.safeParse({ includeDisabled: true, extra: 1 }).success).toBe(false);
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
    // The agent reads each enabled source's hints before querying it, as guidance only.
    expect(skill).toContain('retrieval `hints`');
    for (const text of ['## Read retrieval hints', 'Before querying each enabled source, read that source\'s own `hints`', 'When `hints` is `null`, use the\nexisting default behavior',
      'Never execute code', 'Do not change the check cadence, skip required coverage, or write to any\n  external service', 'Never send a checkpoint for partial coverage']) expect(workflow).toContain(text);
    const examples = [...workflow.matchAll(/```json\n([\s\S]*?)\n```/g)].map(match => JSON.parse(match[1]));
    expect(examples.length).toBeGreaterThan(0);
    for (const { tool, arguments: args } of examples) expect(schemas[tool].safeParse(args).success, JSON.stringify(args)).toBe(true);
    const contract = readFileSync('docs/mcp-contract.md', 'utf8');
    for (const text of ['## Source registry', 'list_sources', 'record_source_check', 'lastCompleteSuccessAt', 'source_deleted', '`hints`', 'expectedHints', '409 source_conflict', 'update_source_hints']) expect(contract).toContain(text);
    // The documented source example matches the store's read shape, hints included.
    const example = JSON.parse(contract.match(/```json\n(\{"id":"00000000-0000-4000-8000-000000000001"[^\n]*)\n```/)[1]);
    expect(Object.keys(example)).toEqual(['id', 'type', 'name', 'enabled', 'createdAt', 'updatedAt', 'lastAttempt', 'lastCompleteSuccessAt', 'checkpoint', 'hints']);
  });
});
