import { DatabaseSync } from 'node:sqlite';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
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

// A clean profile receives only the shipped skill directory, exactly as exported.
const scratch = mkdtempSync(join(tmpdir(), 'supervisor-skill-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const installed = join(scratch, 'profile/skills/supervisor');
for (const path of skillFiles) {
  mkdirSync(dirname(join(installed, relative(SKILL, path))), { recursive: true });
  cpSync(path, join(installed, relative(SKILL, path)));
}
const read = name => readFileSync(join(installed, name), 'utf8');
const frontmatter = text => Object.fromEntries(text.match(/^---\n([\s\S]*?)\n---\n/)[1].split('\n').map(line => {
  const at = line.indexOf(':'); return [line.slice(0, at).trim(), line.slice(at + 1).trim()];
}));
const slug = heading => heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s/g, '-');
const headings = text => new Set([...text.matchAll(/^#{1,6} (.+)$/gm)].map(match => slug(match[1])));
const links = text => [...text.matchAll(/\]\(([^)\s]+)\)/g)].map(match => match[1]);
const blocks = text => [...text.matchAll(/```json\n([\s\S]*?)\n\s*```/g)].map(match => JSON.parse(match[1]));

it('ships the side-chat workflow with the Supervisor skill in every distribution list', () => {
  expect(skillFiles).toEqual([`${SKILL}/SKILL.md`, `${SKILL}/side-chat.md`, `${SKILL}/follow-up.md`, `${SKILL}/escalation.md`, `${SKILL}/attachments.md`, `${SKILL}/sources.md`]);
  for (const path of skillFiles) expect(packaged).toContain(path);
  expect(boundary.files).toContainEqual({ from: `${SKILL}/side-chat.md`, to: `${SKILL}/side-chat.md` });
});

it('discovers the side-chat workflow from the installed Supervisor skill in a clean profile', () => {
  const skill = read('SKILL.md');
  const meta = frontmatter(skill);
  expect(meta.name).toBe('supervisor');
  expect(meta.description).toMatch(/side chat/);
  expect(links(skill)).toContain('side-chat.md');
  // Every relative link in the installed skill resolves within its directory.
  for (const name of ['SKILL.md', 'side-chat.md']) {
    for (const link of links(read(name))) {
      if (/^https:\/\//.test(link)) continue;
      const [file, anchor] = link.split('#');
      const target = resolve(installed, file || name);
      expect(target.startsWith(`${installed}/`), `${name}: ${link}`).toBe(true);
      expect(existsSync(target), `${name}: ${link}`).toBe(true);
      if (anchor) expect(headings(readFileSync(target, 'utf8')).has(anchor), `${name}: ${link}`).toBe(true);
    }
  }
});

it('points the installed skill at repository docs through release-tag URLs that exist in the release source', () => {
  const skill = read('SKILL.md');
  expect(skill).not.toMatch(/\]\(\.\.\//);
  const references = [...skill.matchAll(/https:\/\/github\.com\/\{repository\}\/blob\/v\{[A-Za-z]+\}\/([^\s`#]+)(?:#([^\s`]+))?/g)];
  expect(references.map(([, path]) => path).sort()).toEqual(['docs/mcp-contract.md', 'docs/releases.md', 'docs/releases.md']);
  for (const [url, path, anchor] of references) {
    expect(boundary.files, url).toContainEqual({ from: path, to: path });
    expect(packaged, url).toContain(path);
    if (anchor) expect(headings(readFileSync(path, 'utf8')).has(anchor), url).toBe(true);
  }
});

it('keeps one maintained source for the detailed side-chat instructions', () => {
  const skill = read('SKILL.md');
  // The entry point stays a short pointer; the detailed procedure lives only in side-chat.md.
  for (const detail of ['set_thread_title', 'threadId']) expect(skill).not.toContain(detail);
  for (const path of ['README.md', ...boundary.files.map(file => file.from).filter(path => path.startsWith('docs/'))]) {
    expect(readFileSync(path, 'utf8'), path).not.toContain('set_thread_title');
  }
});

it('uses portable paths and neutral examples only', () => {
  for (const name of ['SKILL.md', 'side-chat.md']) {
    const text = read(name);
    expect(text, name).not.toMatch(/\/Users\/|\/home\/|~\/|[A-Za-z]:\\|\.codex\/|\.claude\//);
    expect(text, name).not.toMatch(/\b(?:token|secret|password|api[_-]?key)\s*[:=]/i);
  }
  const workflow = read('side-chat.md');
  for (const [, host] of workflow.matchAll(/https?:\/\/([^/\s"'`)?#]+)/g)) expect(host).toMatch(/(^|\.)example\.com$/);
  for (const [, domain] of workflow.matchAll(/[\w.+-]+@([\w.-]+)/g)) expect(domain).toBe('example.com');
});

const PARENT = 'parent-thread-example', CHILD = 'child-thread-example';
const workflowCalls = () => blocks(read('side-chat.md'));
it('documents tool calls that match the MCP schema and the title contract', () => {
  const calls = workflowCalls();
  expect(new Set(calls.map(call => call.tool))).toEqual(new Set(['get_record', 'upsert_record', 'check_record', 'set_thread_title']));
  for (const { tool, arguments: args } of calls) {
    if (tool === 'set_thread_title') {
      // Only the verified side-chat threadId and title; the optional source is omitted.
      expect(Object.keys(args).sort()).toEqual(['threadId', 'title']);
      expect(args.threadId).toBe(CHILD);
    } else expect(() => schemas[tool].parse(args), tool).not.toThrow();
  }
});

// Synthetic walkthrough: real store revision semantics and a mock host with
// separate saved and displayed titles for a parent and a child conversation.
const databases = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
function store() {
  const db = new DatabaseSync(':memory:'); databases.push(db);
  const exec = (query, ...bindings) => {
    if (!/^\s*(SELECT|PRAGMA)\b/i.test(query)) { bindings.length ? db.prepare(query).run(...bindings) : db.exec(query); return { rowsWritten: 1 }; }
    const rows = db.prepare(query).all(...bindings);
    return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() };
  };
  const storage = { sql: { exec }, sync: async () => {} };
  const instance = new SupervisorStore({ storage, setWebSocketAutoResponse() {}, getWebSockets: () => [] }, {});
  storage.transactionSync = fn => fn();
  const identity = { issuer: 'https://access.example.com', sub: 'sample-agent', email: 'agent@example.com', clientId: null, capabilities: ['supervisor:read', 'supervisor:write'] };
  return async (tool, args) => JSON.parse(await instance.call(tool, args, identity));
}
function host({ staleOnCall = 0 } = {}) {
  const saved = { [PARENT]: 'Parent conversation', [CHILD]: 'New chat' };
  const displayed = { ...saved };
  const calls = [];
  return {
    saved, displayed, calls,
    set_thread_title({ threadId, title, ...rest }) {
      calls.push({ threadId, title, ...rest });
      expect(rest).toEqual({});
      expect(threadId).toBe(CHILD);
      saved[threadId] = title;
      // The visible tab can lag behind saved metadata for one specific call.
      if (calls.length !== staleOnCall) displayed[threadId] = title;
    },
  };
}
const MARK = '☑ ';
function retitle(app, name, userActionOpen) {
  const title = userActionOpen ? name : MARK + name;
  if (app.saved[CHILD] !== title) app.set_thread_title({ threadId: CHILD, title });
  expect(app.saved[CHILD]).toBe(title);
  expect(app.saved[CHILD].startsWith(MARK + MARK)).toBe(false);
}
const example = tool => workflowCalls().filter(call => call.tool === tool);
const seed = () => example('upsert_record').find(call => call.arguments.expectedRev === 0).arguments;
const handoff = () => example('upsert_record').find(call => call.arguments.expectedRev === 1).arguments;
const confirmation = () => example('check_record')[0].arguments;
const takeover = () => example('upsert_record').find(call => call.arguments.expectedRev === 3 && 'nextAction' in call.arguments.patch).arguments;
const partial = () => example('upsert_record').find(call => call.arguments.expectedRev === 3 && !('nextAction' in call.arguments.patch)).arguments;
const viewer = { issuer: 'https://access.example.com', sub: 'sample-user', email: 'user@example.com', clientId: null, capabilities: ['supervisor:read'] };
const dashboardRow = async (call, id) => dashboardData({ version: 1, records: [(await call('get_record', { id })).value] }, viewer).records[0];
// The dashboard shows the structured action label ahead of the free-text wait.
const shownWait = row => row.nextAction?.label || row.waitingOn;

it('normal handling relays the approval, revision-checks and reads back, then marks the side chat', async () => {
  const call = await store(), app = host({ staleOnCall: 2 });
  const { id, patch } = seed();
  expect((await call('upsert_record', seed())).value.rev).toBe(1);
  const record = (await call('get_record', { id })).value;
  retitle(app, record.data.name, true);
  expect(app.saved[CHILD]).toBe(patch.name);
  const written = await call('upsert_record', handoff());
  expect(written.value.rev).toBe(2);
  let back = (await call('get_record', { id })).value;
  expect(back.data).toMatchObject(handoff().patch);
  // Handoff alone keeps the original request on the user and does not change checkedAt.
  expect(back.data).toMatchObject({ requestedFrom: patch.requestedFrom, waitingOn: patch.waitingOn, nextAction: patch.nextAction });
  expect(back.checkedAt).toBeNull();
  let row = await dashboardRow(call, id);
  expect(row.waitingOnYou).toBe(true);
  expect(shownWait(row)).toBe(patch.nextAction.label);
  expect((await call('check_record', confirmation())).value.rev).toBe(3);
  back = (await call('get_record', { id })).value;
  expect(back.checkedAt).not.toBeNull();
  expect(takeover().expectedRev).toBe(back.rev);
  expect(takeover().patch.nextAction).toBeNull();
  const cleared = await call('upsert_record', takeover());
  expect(cleared.value.rev).toBe(4);
  back = (await call('get_record', { id })).value;
  expect(back.data).toMatchObject(takeover().patch);
  expect(back.data.links).toEqual(patch.links);
  // The resolved request is gone from every place the dashboard reads it.
  row = await dashboardRow(call, id);
  expect(row.waitingOnYou).toBe(false);
  expect(row.nextAction).toBeNull();
  expect(shownWait(row)).toBe('Sample agent');
  retitle(app, back.data.name, back.data.requestedFrom.length > 0);
  // Saved metadata is verified separately from the visible tab, which lags here.
  expect(app.saved[CHILD]).toBe(MARK + patch.name);
  expect(app.displayed[CHILD]).toBe(patch.name);
  app.set_thread_title({ threadId: CHILD, title: app.saved[CHILD] });
  expect(app.displayed[CHILD]).toBe(MARK + patch.name);
  expect(app.saved[PARENT]).toBe('Parent conversation');
  expect(app.displayed[PARENT]).toBe('Parent conversation');
});

it('a confirmed takeover clears only the resolved request and keeps an unrelated pending action', async () => {
  const call = await store(), app = host();
  const { id, patch } = seed();
  const releaseDate = { label: 'Choose the sample release date', isViewer: true };
  await call('upsert_record', { id, expectedRev: 0, patch: { ...patch, nextAction: releaseDate, waitingOn: `${patch.waitingOn}; choose the sample release date` } });
  retitle(app, patch.name, true);
  await call('upsert_record', handoff());
  await call('check_record', confirmation());
  expect('requestedFrom' in partial().patch).toBe(false);
  expect((await call('upsert_record', partial())).value.rev).toBe(4);
  const back = (await call('get_record', { id })).value;
  expect(back.data).toMatchObject(partial().patch);
  expect(back.data.nextAction).toEqual(releaseDate);
  expect(back.data.requestedFrom).toEqual(patch.requestedFrom);
  expect(back.data.waitingOn).not.toMatch(/approve/i);
  const row = await dashboardRow(call, id);
  expect(row.waitingOnYou).toBe(true);
  expect(shownWait(row)).toBe(releaseDate.label);
  retitle(app, back.data.name, back.data.requestedFrom.length > 0);
  expect(app.saved[CHILD]).toBe(patch.name);
  expect(app.saved[PARENT]).toBe('Parent conversation');
});

it('a conflicting revision is reread and merged without losing the newer write', async () => {
  const call = await store();
  const { id } = seed();
  await call('upsert_record', seed());
  const other = { label: 'Other agent note', url: 'https://example.com/notes/2' };
  await call('upsert_record', { id, expectedRev: 1, patch: { links: { ...seed().patch.links, other: [other] } } });
  expect(await call('upsert_record', handoff())).toEqual({ error: { error: 'rev_conflict', currentRev: 2 } });
  const current = (await call('get_record', { id })).value;
  expect(current.data.status).toBe(seed().patch.status);
  expect((await call('upsert_record', { ...handoff(), expectedRev: current.rev })).value.rev).toBe(3);
  const back = (await call('get_record', { id })).value;
  expect(back.data).toMatchObject(handoff().patch);
  expect(back.data.links.other).toEqual([other]);
});

it('a failed handoff keeps the user wait and the unmarked title', async () => {
  const call = await store(), app = host();
  const { id, patch } = seed();
  await call('upsert_record', seed());
  retitle(app, patch.name, true);
  const relay = () => { throw new Error('Synthetic delivery failure'); };
  expect(relay).toThrow('Synthetic delivery failure');
  await call('upsert_record', { id, expectedRev: 1, patch: { status: 'Not handed off: synthetic delivery failure. Approval is not yet with Sample agent.' } });
  const back = (await call('get_record', { id })).value;
  expect(back.data.status).not.toMatch(/^Handed off/i);
  expect(back.data).toMatchObject({ requestedFrom: patch.requestedFrom, waitingOn: patch.waitingOn, nextAction: patch.nextAction });
  retitle(app, back.data.name, back.data.requestedFrom.length > 0);
  expect(app.saved[CHILD]).toBe(patch.name);
  expect(app.saved[PARENT]).toBe('Parent conversation');
});

it('a reopened user action removes the marker before the revision-checked write', async () => {
  const call = await store(), app = host();
  const { id, patch } = seed();
  await call('upsert_record', { id, expectedRev: 0, patch: { ...patch, requestedFrom: [], waitingOn: '', nextAction: null } });
  retitle(app, patch.name, false);
  expect(app.saved[CHILD]).toBe(MARK + patch.name);
  retitle(app, patch.name, true);
  expect(app.saved[CHILD]).toBe(patch.name);
  const current = (await call('get_record', { id })).value;
  const question = { label: 'Answer the new sample question', isViewer: true };
  await call('upsert_record', { id, expectedRev: current.rev, patch: { requestedFrom: patch.requestedFrom, waitingOn: 'User: answer the new sample question', nextAction: question } });
  const back = (await call('get_record', { id })).value;
  expect(back.data.requestedFrom).toEqual(patch.requestedFrom);
  expect(back.data.nextAction).toEqual(question);
  expect(app.calls.map(entry => entry.threadId)).toEqual([CHILD, CHILD]);
  expect(app.saved[PARENT]).toBe('Parent conversation');
});
