import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dashboardData } from '../src/dashboard.ts';
import { visibleSources, sourceLinkLabel, sourceHintsUpdate } from '../../dashboard/src/app.js';
import { schemas, isWrite } from '@supervisor/core/schema';
import { SOURCE_ATTEMPTS_SHOWN, SOURCE_REASONS, SOURCE_HINTS_MAX } from '@supervisor/core/sources';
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

describe('source MCP contract and skill', () => {
  it('exposes a read-only list and a write-only check result tool with strict schemas', () => {
    expect(isWrite('list_sources')).toBe(false);
    expect(isWrite('record_source_check')).toBe(true);
    expect(Object.keys(schemas.record_source_check.shape).sort()).toEqual(['checkpoint', 'note', 'reason', 'result', 'sourceId']);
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
    const examples = [...workflow.matchAll(/```json\n([\s\S]*?)\n```/g)].map(match => JSON.parse(match[1]));
    expect(examples.length).toBeGreaterThan(0);
    for (const { tool, arguments: args } of examples) expect(schemas[tool].safeParse(args).success, JSON.stringify(args)).toBe(true);
    const contract = readFileSync('docs/mcp-contract.md', 'utf8');
    for (const text of ['## Source registry', 'list_sources', 'record_source_check', 'lastCompleteSuccessAt', 'source_deleted']) expect(contract).toContain(text);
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
      lastAttempt: { at: minutes(3), result: 'incomplete', reason: 'timeout', note: null }, lastCompleteSuccessAt: minutes(2), checkpoint: 'ts-2',
    });
    // Without hints the existing behaviour holds; adding them later keeps everything else.
    at(10);
    const edited = (await manage('update', id, { hints: HINTS, expectedHints: null })).value.source;
    expect(edited).toEqual({ ...upgraded, hints: HINTS, updatedAt: minutes(10) });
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
    expect(edited).toEqual({ ...before, hints: UNICODE, updatedAt: minutes(10) });
    at(11);
    expect((await manage('update', created.id, { enabled: false })).value.source).toEqual({ ...edited, enabled: false, updatedAt: minutes(11) });
    at(12);
    expect((await manage('update', created.id, { enabled: true })).value.source).toEqual({ ...edited, updatedAt: minutes(12) });
    expect((await call('list_sources', {})).value.sources.find(source => source.id === created.id).hints).toBe(UNICODE);
    // Same value: no-op without a version bump.
    const versions = broadcasts.length;
    expect((await manage('update', created.id, { hints: UNICODE, expectedHints: UNICODE })).value.source.updatedAt).toBe(minutes(12));
    expect(broadcasts).toHaveLength(versions);

    at(13);
    const cleared = (await manage('update', created.id, { hints: null, expectedHints: UNICODE })).value.source;
    expect(cleared).toEqual({ ...before, hints: null, updatedAt: minutes(13) });
    expect((await snapshot()).sourceCoverage.find(source => source.id === created.id)).toMatchObject({ hints: null, checkpoint: 'ts-5', lastCompleteSuccessAt: minutes(5) });
    // Editing hints alone never touched attempts, the last complete success or the checkpoint.
    expect(rows('source_attempts')).toEqual(attemptsBefore);

    const audit = (await call('get_audit', { recordId: `source:${created.id}` })).value;
    expect(audit.map(row => [row.tool, row.changedFields])).toEqual([
      ['update_source_hints', ['hints']], ['enable_source', ['enabled']], ['disable_source', ['enabled']], ['update_source_hints', ['hints']],
      ['record_source_check', ['lastAttempt']], ['record_source_check', ['lastAttempt', 'lastCompleteSuccessAt', 'checkpoint']], ['create_source', ['type', 'name', 'enabled', 'hints']],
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
