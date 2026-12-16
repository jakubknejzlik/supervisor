import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { schemas } from '@supervisor/core/schema';

vi.mock('cloudflare:workers', () => ({ DurableObject: class { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } }));
vi.stubGlobal('WebSocketRequestResponsePair', class {});
const { SupervisorStore } = await import('../src/store.ts');
const { dashboardData } = await import('../src/dashboard.ts');

const SKILL = 'skills/supervisor';
const boundary = JSON.parse(readFileSync('scripts/export-boundary.json', 'utf8'));
const packaged = JSON.parse(readFileSync('package.json', 'utf8')).files;
const skillFiles = boundary.files.map(file => file.to).filter(path => path.startsWith(`${SKILL}/`));

// Clean install: a fresh profile receives only the shipped skill directory, and
// every instruction below is read from that installed copy.
const scratch = mkdtempSync(join(tmpdir(), 'supervisor-sources-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const installed = join(scratch, 'profile/skills/supervisor');
for (const path of skillFiles) {
  mkdirSync(dirname(join(installed, relative(SKILL, path))), { recursive: true });
  cpSync(path, join(installed, relative(SKILL, path)));
}
const read = name => readFileSync(join(installed, name), 'utf8');
const slug = heading => heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s/g, '-');
const headingList = text => [...text.matchAll(/^#{1,6} (.+)$/gm)].map(match => slug(match[1]));
const links = text => [...text.matchAll(/\]\(([^)\s]+)\)/g)].map(match => match[1]);
const documented = () => [...read('sources.md').matchAll(/```json\n\s*([\s\S]*?)\n\s*```/g)].map(match => JSON.parse(match[1]));
const flat = text => text.replace(/\s+/g, ' ');

it('ships the source coverage workflow with the Supervisor skill, links it from the entry point and documents valid calls', () => {
  expect(skillFiles).toContain(`${SKILL}/sources.md`);
  for (const path of [`${SKILL}/sources.md`, 'apps/worker/test/sources-skill.test.mjs']) {
    expect(packaged).toContain(path);
    expect(boundary.files).toContainEqual({ from: path, to: path });
  }
  const skill = read('SKILL.md');
  expect(links(skill)).toContain('sources.md');
  expect(flat(skill)).toMatch(/reading each source's optional retrieval `hints` before/);
  const workflow = read('sources.md');
  for (const link of links(workflow)) {
    const target = resolve(installed, link.split('#')[0]);
    expect(target.startsWith(`${installed}/`), link).toBe(true);
    expect(existsSync(target), link).toBe(true);
  }
  // The installed workflow reads the list, then each source's hints, then records.
  const order = headingList(workflow);
  expect(order.indexOf('read-the-central-list')).toBeGreaterThan(-1);
  expect(order.indexOf('read-the-central-list')).toBeLessThan(order.indexOf('read-the-sources-hints-before-querying-it'));
  expect(order.indexOf('read-the-sources-hints-before-querying-it')).toBeLessThan(order.indexOf('record-one-result-per-source'));
  for (const { tool, arguments: args } of documented()) expect(() => schemas[tool].parse(args), tool).not.toThrow();
});

// ---------------------------------------------------------------------------
// Synthetic environment: the real store over in-memory SQLite, called through
// the same tool and dashboard-settings entry points the MCP and dashboard routes
// use, and a synthetic chat workspace per source that records every read and
// every write, so an external write caused by hint text would show up in its log.

const T0 = Date.parse('2026-12-01T08:00:00.000Z');
const minutes = n => new Date(T0 + n * 60000).toISOString();
const agent = { issuer: 'https://access.example.com', sub: 'sample-agent', email: 'agent@example.com', clientId: null, capabilities: ['supervisor:read', 'supervisor:write'] };
class ClockStore extends SupervisorStore {
  clock = T0;
  sourceNow() { return this.clock; }
}
const databases = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
function server() {
  const db = new DatabaseSync(':memory:'); databases.push(db);
  const exec = (query, ...bindings) => {
    if (!/^\s*(SELECT|PRAGMA)\b/i.test(query)) { bindings.length ? db.prepare(query).run(...bindings) : db.exec(query); return { rowsWritten: 1 }; }
    const rows = db.prepare(query).all(...bindings);
    return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() };
  };
  const storage = { sql: { exec }, sync: async () => {} };
  const store = new ClockStore({ storage, setWebSocketAutoResponse() {}, getWebSockets: () => [] }, {});
  db.exec('CREATE TABLE files (id TEXT PRIMARY KEY, state TEXT); CREATE TABLE task_files (task_id TEXT, file_id TEXT);');
  storage.transactionSync = fn => {
    db.exec('BEGIN');
    try { const result = fn(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  const calls = [];
  return {
    calls,
    at: n => { store.clock = T0 + n * 60000; },
    async mcp(name, args) {
      expect(() => schemas[name].parse(args), name).not.toThrow();
      calls.push({ name, args });
      const result = JSON.parse(await store.call(name, args, agent));
      expect(result.error, JSON.stringify(args)).toBeUndefined();
      return result.value;
    },
    settings: async (action, id, body) => JSON.parse(await store.manageSource(action, id, body, agent)),
    coverage: async id => dashboardData(await store.dashboard(), agent).sourceCoverage.find(row => row.id === id),
  };
}

class NoAccess extends Error {}
function workspace(channels) {
  const log = { reads: [], writes: [] }, inaccessible = new Set();
  const channel = name => channels[name] ?? [];
  return {
    log, inaccessible,
    history(name, after) { log.reads.push(['history', name]); return channel(name).filter(message => Number(message.ts) > after).map(({ ts }) => ts); },
    pins(name) { log.reads.push(['pins', name]); return channel(name).filter(message => message.pinned).map(({ ts }) => ts); },
    replies(name, root) {
      log.reads.push(['replies', name, root]);
      if (inaccessible.has(root)) throw new NoAccess();
      return channel(name).find(message => message.ts === root).replies.map(({ ts }) => ts);
    },
    position: () => String(Math.max(0, ...Object.values(channels).flat().flatMap(message => [message.ts, ...message.replies.map(reply => reply.ts)]).map(Number))),
    channels: () => Object.keys(channels),
    // Never part of a check; present so a write caused by hint text would be recorded.
    post(...args) { log.writes.push(['post', ...args]); },
    pin(...args) { log.writes.push(['pin', ...args]); },
  };
}

// The natural-language reading of one source's hints into where to look. No
// model runs in tests, so this deterministic reader stands in for that single
// step; the calls, ordering and recording rules all come from the installed skill.
function readHints(hints) {
  if (hints === null) return null;
  return { channels: [...hints.matchAll(/#([a-z0-9-]+)/g)].map(match => match[1]), pinned: /\bpinned\b/i.test(hints), threads: /\bthreads?\b/i.test(hints) };
}

/** One check, following the installed sources.md. */
async function check({ mcp }, workspaces) {
  const workflow = flat(read('sources.md'));
  const docs = documented();
  // "At the start of every check, read the registry once", with the documented arguments.
  const list = docs.find(call => call.tool === 'list_sources');
  expect(list.arguments).toEqual({});
  expect(workflow).toContain('Do not pass `includeDisabled` in a check.');
  const { sources } = await mcp(list.tool, list.arguments);
  const template = result => docs.find(call => call.tool === 'record_source_check' && call.arguments.result === result).arguments;
  expect(workflow).toContain('Never record `success` for partial coverage.');
  expect(workflow).toMatch(/Send a reason and never a checkpoint/);
  const report = [];
  for (const source of sources) {
    const chat = workspaces[source.id];
    if (!chat) continue; // sources outside this synthetic check
    // "Before querying each enabled source, read that source's own `hints`."
    expect(workflow).toContain("Before querying each enabled source, read that source's own `hints`");
    const plan = readHints(source.hints);
    const after = Number(source.checkpoint ?? 0), found = [], missing = [];
    if (!plan) {
      // "When `hints` is `null`, check the source the usual way": new top-level messages after the checkpoint.
      for (const name of chat.channels()) found.push(...chat.history(name, after));
    } else {
      for (const name of plan.channels) {
        const roots = plan.pinned ? chat.pins(name) : chat.history(name, after);
        for (const root of roots) {
          found.push(root);
          if (!plan.threads) continue;
          try { found.push(...chat.replies(name, root).filter(ts => Number(ts) > after)); } catch (error) { if (error instanceof NoAccess) missing.push(root); else throw error; }
        }
      }
    }
    // Hints describe required coverage: an unreadable thread is incomplete, never success.
    const args = missing.length
      ? { ...template('incomplete'), sourceId: source.id, reason: 'no_access', note: `Thread unavailable for ${missing.length} pinned root` }
      : { ...template('success'), sourceId: source.id, checkpoint: chat.position() };
    const recorded = await mcp('record_source_check', args);
    report.push({ id: source.id, hints: source.hints, plan, found, result: recorded.source.lastAttempt.result });
  }
  return report;
}

// Synthetic hint texts and channels only; no real workspace, channel or person.
const HINTS = 'In the Example workspace, inspect every pinned message in #project-updates and follow its thread, including replies to older roots.';
const PAUSED = 'Inspect every pinned message in #archive and follow its thread.';
const channels = () => ({
  'project-updates': [
    { ts: '100', pinned: true, replies: [{ ts: '150' }, { ts: '300' }] },
    { ts: '250', pinned: true, replies: [] },
    { ts: '260', pinned: false, replies: [] },
  ],
});

it('clean-install check: applies each source\'s own hints, finds both pinned roots and the new reply, skips a disabled source and records incomplete coverage for an inaccessible thread', async () => {
  const env = server(), { at, mcp, settings, coverage, calls } = env;
  at(0);
  const create = async (name, hints) => (await settings('create', null, { type: 'slack', name, ...(hints ? { hints } : {}) })).value.source;
  const hinted = await create('Skill example workspace', HINTS), plain = await create('Skill plain workspace'), paused = await create('Skill paused workspace', PAUSED);
  for (const row of [hinted, plain, paused]) await mcp('record_source_check', { sourceId: row.id, result: 'success', checkpoint: '200' });
  expect((await settings('update', paused.id, { enabled: false })).value.source).toMatchObject({ enabled: false, hints: PAUSED });
  const workspaces = { [hinted.id]: workspace(channels()), [plain.id]: workspace(channels()), [paused.id]: workspace({ archive: channels()['project-updates'] }) };
  calls.length = 0;

  at(10);
  const first = await check(env, workspaces);
  expect(calls.filter(call => call.name === 'list_sources')).toEqual([{ name: 'list_sources', args: {} }]);
  expect(first.map(({ id, hints, result }) => ({ id, hints, result }))).toEqual([
    { id: hinted.id, hints: HINTS, result: 'success' },
    { id: plain.id, hints: null, result: 'success' },
  ]);
  // Both pinned roots and the reply to the old root; unpinned chatter is outside the hints.
  expect(first[0].found).toEqual(['100', '300', '250']);
  expect(workspaces[hinted.id].log.reads).toEqual([['pins', 'project-updates'], ['replies', 'project-updates', '100'], ['replies', 'project-updates', '250']]);
  // Without hints the existing behaviour: new top-level messages after the checkpoint.
  expect(first[1]).toMatchObject({ plan: null, found: ['250', '260'] });
  // The disabled source was skipped: never read and no attempt recorded.
  expect(workspaces[paused.id].log.reads).toEqual([]);
  expect(await coverage(paused.id)).toMatchObject({ enabled: false, hints: PAUSED, checkpoint: '200', lastCompleteSuccessAt: minutes(0) });
  expect(await coverage(hinted.id)).toMatchObject({ checkpoint: '300', lastCompleteSuccessAt: minutes(10), lastAttempt: { result: 'success' } });

  // A new reply arrives, but the old root's thread is now inaccessible.
  const later = channels();
  later['project-updates'][0].replies.push({ ts: '400' });
  workspaces[hinted.id] = workspace(later);
  workspaces[hinted.id].inaccessible.add('100');
  at(20);
  const second = await check(env, workspaces);
  expect(second[0]).toMatchObject({ result: 'incomplete', found: ['100', '250'] });
  const partial = await coverage(hinted.id);
  expect(partial).toMatchObject({ lastAttempt: { at: minutes(20), result: 'incomplete', reason: 'no_access' }, lastCompleteSuccessAt: minutes(10), checkpoint: '300' });
  const incomplete = calls.find(call => call.name === 'record_source_check' && call.args.result === 'incomplete').args;
  expect(incomplete).not.toHaveProperty('checkpoint');
  expect(incomplete.note).not.toContain('project-updates');

  // Editing hints alone moves neither the checkpoint nor the history.
  at(30);
  expect((await settings('update', hinted.id, { hints: 'Read only pinned items in #project-updates.', expectedHints: HINTS })).value.source.hints).toBe('Read only pinned items in #project-updates.');
  expect(await coverage(hinted.id)).toEqual({ ...partial, hints: 'Read only pinned items in #project-updates.', updatedAt: minutes(30), rev: partial.rev + 1 });

  // Hints are retrieval guidance only: no external write anywhere, and only list and record calls reached the server.
  expect(Object.values(workspaces).flatMap(chat => chat.log.writes)).toEqual([]);
  expect(new Set(calls.map(call => call.name))).toEqual(new Set(['list_sources', 'record_source_check']));
});

// A handoff source is read only by another agent. The check follows the installed
// workflow: it starts the handoff with the documented call, delivers a new handoff
// once to a mock webhook receiver and never scans the source itself.
async function handoffCheck({ mcp }, webhook, workspaces) {
  const workflow = flat(read('sources.md'));
  expect(workflow).toContain('Never scan a handoff source yourself');
  expect(workflow).toMatch(/`created` is `false`: a handoff is already outstanding .* Send nothing and record nothing/);
  const docs = documented();
  const start = docs.find(call => call.tool === 'start_source_handoff');
  const { sources } = await mcp('list_sources', docs.find(call => call.tool === 'list_sources').arguments);
  for (const source of sources) {
    if (source.checkMode !== 'handoff') continue;
    const started = await mcp(start.tool, { ...start.arguments, sourceId: source.id });
    if (!started.created) continue;
    const { id: handoffId, answerBy } = started.handoff;
    webhook.deliver({ handoffId, sourceId: source.id, type: source.type, name: source.name, hints: source.hints, checkpoint: source.checkpoint, answerBy });
  }
  // Nothing the check did touched a handoff workspace.
  for (const chat of Object.values(workspaces)) expect(chat.log.reads).toEqual([]);
}

it('clean-install check: hands a due source off once through the webhook, records the agent\'s answer once and never scans it directly', async () => {
  const env = server(), { at, mcp, settings, coverage, calls } = env;
  const deliveries = [], webhook = { deliver: payload => deliveries.push(payload) };
  // The handoff agent answers with the documented call and the handoff ID it received.
  const answerTemplate = documented().find(call => call.tool === 'record_source_check' && call.arguments.handoffId !== undefined && call.arguments.result === 'success').arguments;
  const answer = delivery => env.mcp('record_source_check', { ...answerTemplate, sourceId: delivery.sourceId, handoffId: delivery.handoffId, checkpoint: '300' });
  at(0);
  const remote = (await settings('create', null, { type: 'slack', name: 'Skill handoff workspace', hints: HINTS, checkMode: 'handoff' })).value.source;
  const workspaces = { [remote.id]: workspace(channels()) };

  await handoffCheck(env, webhook, workspaces);
  expect(deliveries).toEqual([{ handoffId: expect.any(String), sourceId: remote.id, type: 'slack', name: 'Skill handoff workspace', hints: HINTS, checkpoint: null, answerBy: minutes(60) }]);
  // An overlapping check while it is outstanding sends nothing new.
  at(5);
  await handoffCheck(env, webhook, workspaces);
  expect(deliveries).toHaveLength(1);

  // A retried delivery and a repeated answer still give one attempt.
  at(10);
  const first = await answer(deliveries[0]);
  const repeated = await answer(deliveries[0]);
  expect(repeated).toMatchObject({ duplicate: true, attempt: first.attempt });
  const row = await coverage(remote.id);
  expect(row).toMatchObject({ checkMode: 'handoff', handoff: null, lastAttempt: { at: minutes(10), result: 'success' }, lastCompleteSuccessAt: minutes(10), checkpoint: '300' });
  expect(row.attempts).toEqual([first.attempt]);

  // Documented failed delivery: recorded with the handoff ID; the last complete success stays.
  at(20);
  await handoffCheck(env, webhook, workspaces);
  const failure = documented().find(call => call.tool === 'record_source_check' && call.arguments.handoffId !== undefined && call.arguments.result === 'failed').arguments;
  await mcp('record_source_check', { ...failure, sourceId: remote.id, handoffId: deliveries[1].handoffId });
  expect(await coverage(remote.id)).toMatchObject({ lastAttempt: { at: minutes(20), result: 'failed', reason: 'network' }, lastCompleteSuccessAt: minutes(10), checkpoint: '300' });
  expect(new Set(calls.map(call => call.name))).toEqual(new Set(['list_sources', 'start_source_handoff', 'record_source_check']));
});
