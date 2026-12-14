import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { fixture } from '../../apps/worker/test/fixture.mjs';
import { runtime } from '../../apps/worker/test/runtime.mjs';
import { inspectText } from '../boundary-lib.mjs';

const SIDECHAT = 'supervisor-sidechat-workflow';
const SIDE_CHAT_THREAD = 'example-side-chat';
const PARENT_THREAD = 'example-parent';
const USER = 'user@example.invalid';
const boundary = JSON.parse(readFileSync('scripts/export-boundary.json', 'utf8'));
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));

// Install every packaged skill into a fresh profile, the way an agent host keeps
// one directory per skill, then discover skills only from that profile.
function installProfile() {
  const profile = mkdtempSync(join(tmpdir(), 'supervisor-skills-'));
  for (const path of boundary.files.map(file => file.to).filter(path => /^skills\/[^/]+\/SKILL\.md$/.test(path))) {
    expect(pkg.files).toContain(path);
    mkdirSync(dirname(join(profile, path)), { recursive: true });
    cpSync(path, join(profile, path));
  }
  return profile;
}
function discover(profile) {
  const root = join(profile, 'skills');
  return Object.fromEntries(readdirSync(root).map(directory => {
    const path = join(root, directory, 'SKILL.md');
    const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(readFileSync(path, 'utf8'));
    if (!match) throw new Error(`Missing front matter in ${directory}`);
    const meta = Object.fromEntries(match[1].split('\n').map(line => [line.slice(0, line.indexOf(':')).trim(), line.slice(line.indexOf(':') + 1).trim()]));
    return [directory, { ...meta, directory, path, body: match[2] }];
  }));
}
function examples(body) {
  const found = {};
  for (const [, name, lang, content] of body.matchAll(/<!-- sidechat-example:([a-z-]+) -->\n```(json|text)\n([\s\S]*?)\n```/g)) {
    found[name] = lang === 'json' ? JSON.parse(content) : content;
  }
  return found;
}
function links(skill) {
  return [...skill.body.matchAll(/\]\((\.\.\/[^)]+)\)/g)].map(match => match[1]);
}

let profile, skills, sidechat;
beforeAll(() => { profile = installProfile(); skills = discover(profile); sidechat = skills[SIDECHAT]; });
afterAll(() => { if (profile) rmSync(profile, { recursive: true, force: true }); });

describe('packaged side-chat workflow skill', () => {
  it('installs into a clean profile and is discoverable from the supervisor skill', () => {
    expect(Object.keys(skills).sort()).toEqual(['supervisor', SIDECHAT]);
    for (const skill of Object.values(skills)) {
      expect(skill.name).toBe(skill.directory);
      expect(skill.description.length).toBeGreaterThan(20);
    }
    const supervisor = skills.supervisor;
    expect(supervisor.description).toContain(SIDECHAT);
    expect(links(supervisor)).toContain(`../${SIDECHAT}/SKILL.md`);
    expect(links(sidechat)).toContain('../supervisor/SKILL.md');
    // Links between skills resolve inside the installed profile alone.
    for (const skill of [supervisor, sidechat]) {
      for (const link of links(skill).filter(link => /^\.\.\/[^/]+\/SKILL\.md$/.test(link))) {
        expect(existsSync(resolve(dirname(skill.path), link)), `${skill.name} -> ${link}`).toBe(true);
      }
    }
  });

  it('keeps the detailed side-chat instructions in one maintained source', () => {
    const markdown = boundary.files.map(file => file.to).filter(path => path.endsWith('.md'));
    const holders = markdown.filter(path => /set_thread_title|☑/.test(readFileSync(path, 'utf8')));
    expect(holders).toEqual([`skills/${SIDECHAT}/SKILL.md`]);
  });

  it('uses portable paths and neutral examples only', () => {
    const text = readFileSync(sidechat.path, 'utf8');
    expect(inspectText(text, SIDECHAT)).toEqual([]);
    expect(text).not.toMatch(/\/Users\/|\/home\/|[A-Za-z]:\\|~\/|\$HOME|\.codex\//);
    for (const [url] of text.matchAll(/https?:\/\/[^\s`)"]+/g)) {
      const host = url.replace(/^https?:\/\//, '').split(/[/?#]/)[0];
      expect(host === '<host>' || /(^|\.)example\.(com|org|net|invalid)$/.test(host), url).toBe(true);
    }
    for (const [address] of text.matchAll(/[\w.+-]+@[\w.-]+/g)) expect(address).toMatch(/@example\.invalid$/);
  });

  it('documents the side-chat title contract', () => {
    const body = sidechat.body;
    expect(body).toContain('call `set_thread_title` with exactly two arguments: the\n   verified side-chat `threadId` and the desired `title`. Omit the optional\n   `source` argument.');
    expect(body).toContain('**Never rename the parent conversation**');
    expect(body).toMatch(/saved title[\s\S]*displayed\s+title/);
    const titles = Object.values(examples(body)).filter(example => example.tool === 'set_thread_title');
    expect(titles).toHaveLength(3);
    for (const { arguments: args } of titles) {
      expect(Object.keys(args).sort()).toEqual(['threadId', 'title']);
      expect(args.threadId).toBe(SIDE_CHAT_THREAD);
    }
  });
});

// A mock host with a parent conversation and one child side chat. Saved title
// metadata and the displayed tab title are separate; the tab updates on render.
function mockHost() {
  const threads = new Map([
    [PARENT_THREAD, { parentId: null, saved: 'Supervisor', displayed: 'Supervisor' }],
    [SIDE_CHAT_THREAD, { parentId: PARENT_THREAD, saved: 'New chat', displayed: 'New chat' }],
  ]);
  const calls = [];
  return {
    calls,
    set_thread_title(args) {
      calls.push(args);
      const thread = threads.get(args.threadId);
      if (!thread) throw new Error('unknown thread');
      thread.saved = args.title;
      return { threadId: args.threadId, title: args.title };
    },
    saved: id => threads.get(id).saved,
    displayed: id => threads.get(id).displayed,
    parentOf: id => threads.get(id).parentId,
    render() { for (const thread of threads.values()) thread.displayed = thread.saved; },
  };
}
function mockOwner() {
  const inbox = [];
  let failNext = false;
  return {
    inbox,
    failOnce() { failNext = true; },
    relay(message) {
      if (failNext) { failNext = false; throw new Error('handoff failed: owner thread unavailable'); }
      inbox.push(message);
      return { delivered: true };
    },
  };
}
// The workflow's ☑ rule: the marker means no user action remains on the record.
const userActionOpen = record => !!record.data.nextAction || (record.data.requestedFrom ?? []).some(entry => entry.email === USER);
const desiredTitle = record => (userActionOpen(record) ? '' : '☑ ') + record.data.name;

describe('side-chat worked example against a local Supervisor and a mock host', () => {
  let mf, client;
  beforeAll(async () => {
    const keys = await fixture();
    mf = await runtime(keys.jwks);
    const base = await mf.ready;
    client = new Client({ name: 'sidechat-test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), { requestInit: { headers: { 'Cf-Access-Jwt-Assertion': await keys.token() } } }));
  });
  afterAll(async () => { await client?.close(); await mf?.dispose(); });
  async function tool(name, args) {
    const result = await client.callTool({ name, arguments: args });
    return { failed: !!result.isError, value: JSON.parse(result.content[0].text) };
  }
  const read = async id => (await tool('get_record', { id })).value;
  const auditCount = async id => (await tool('get_audit', { recordId: id })).value.length;

  it('handles normal flow, a failed handoff, a conflicting revision and a reopened user action', async () => {
    const steps = examples(sidechat.body);
    expect(Object.keys(steps).sort()).toEqual(['confirmed', 'handoff', 'title-done', 'title-open', 'title-reopened', 'url']);
    const host = mockHost();
    const owner = mockOwner();
    const setTitle = async step => {
      const { threadId, title } = step.arguments;
      expect(host.parentOf(threadId)).toBe(PARENT_THREAD);
      const before = host.displayed(threadId);
      expect(host.set_thread_title(step.arguments)).toEqual({ threadId, title });
      // Saved metadata is verified separately from the visible tab title.
      expect(host.saved(threadId)).toBe(title);
      expect(host.displayed(threadId)).toBe(before);
      host.render();
      expect(host.displayed(threadId)).toBe(title);
      expect([host.saved(PARENT_THREAD), host.displayed(PARENT_THREAD)]).toEqual(['Supervisor', 'Supervisor']);
    };

    // Resolve the selected record from a synthetic dashboard link.
    const id = new URL(steps.url).searchParams.get('record');
    expect(id).toBe('example:review');
    const created = await tool('upsert_record', { id, expectedRev: 0, patch: {
      name: 'Review example', state: 'review', agent: 'Example agent', waitingOn: 'User',
      nextAction: { label: 'Approve the example release' }, requestedFrom: [{ email: USER }],
    } });
    expect(created.failed).toBe(false);
    let record = await read(id);
    expect(record.rev).toBe(1);
    expect(steps['title-open'].arguments.title).toBe(desiredTitle(record));
    await setTitle(steps['title-open']);

    // Failed handoff: nothing is written and the user request stays open.
    const audits = await auditCount(id);
    owner.failOnce();
    expect(() => owner.relay({ record: id, answer: 'Approved' })).toThrow('handoff failed');
    expect(await read(id)).toEqual(record);
    expect(await auditCount(id)).toBe(audits);
    expect(host.saved(SIDE_CHAT_THREAD)).toBe(desiredTitle(record));
    expect(host.saved(SIDE_CHAT_THREAD).startsWith('☑')).toBe(false);

    // Normal handoff: record it with the read revision, keep the request until confirmed.
    expect(owner.relay({ record: id, answer: 'Approved' })).toEqual({ delivered: true });
    expect(steps.handoff.arguments.expectedRev).toBe(record.rev);
    expect((await tool(steps.handoff.tool, steps.handoff.arguments)).failed).toBe(false);
    record = await read(id);
    expect(record.rev).toBe(2);
    expect(record.data).toMatchObject(steps.handoff.arguments.patch);
    expect(desiredTitle(record)).toBe('Review example');

    // Conflicting revision: another writer sets a due date before our write.
    expect((await tool('upsert_record', { id, expectedRev: 2, patch: { dueDate: '2026-12-31' } })).failed).toBe(false);
    const stale = await tool(steps.confirmed.tool, { ...steps.confirmed.arguments, expectedRev: record.rev });
    expect(stale).toEqual({ failed: true, value: { error: 'rev_conflict', currentRev: 3 } });
    record = await read(id);
    expect(steps.confirmed.arguments.expectedRev).toBe(record.rev);
    expect((await tool(steps.confirmed.tool, steps.confirmed.arguments)).failed).toBe(false);
    record = await read(id);
    expect(record.rev).toBe(4);
    expect(record.data).toMatchObject({ ...steps.confirmed.arguments.patch, dueDate: '2026-12-31', name: 'Review example' });

    // No user action remains: add the marker as the last step.
    expect(steps['title-done'].arguments.title).toBe(desiredTitle(record));
    expect(steps['title-done'].arguments.title).toBe('☑ Review example');
    await setTitle(steps['title-done']);

    // Reopened user action: the marker is removed again.
    expect((await tool('upsert_record', { id, expectedRev: 4, patch: { nextAction: { label: 'Confirm the example rollout window' }, requestedFrom: [{ email: USER }] } })).failed).toBe(false);
    record = await read(id);
    expect(steps['title-reopened'].arguments.title).toBe(desiredTitle(record));
    await setTitle(steps['title-reopened']);

    expect(host.calls.map(call => call.threadId)).toEqual([SIDE_CHAT_THREAD, SIDE_CHAT_THREAD, SIDE_CHAT_THREAD]);
    expect(host.calls.some(call => 'source' in call)).toBe(false);
  });
});
