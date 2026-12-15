import { DatabaseSync } from 'node:sqlite';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { schemas, requestedFrom } from '@supervisor/core/schema';
import { followUpStatus, validateNextAction } from '@supervisor/core/next-action';
import { escalationRequest, retireEscalation } from '@supervisor/core/escalation';

vi.mock('cloudflare:workers', () => ({ DurableObject: class { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } }));
vi.stubGlobal('WebSocketRequestResponsePair', class {});
const { SupervisorStore } = await import('../src/store.ts');
const { dashboardData } = await import('../src/dashboard.ts');

const SKILL = 'skills/supervisor';
const boundary = JSON.parse(readFileSync('scripts/export-boundary.json', 'utf8'));
const packaged = JSON.parse(readFileSync('package.json', 'utf8')).files;
const skillFiles = boundary.files.map(file => file.to).filter(path => path.startsWith(`${SKILL}/`));

// Clean install: a fresh profile receives only the shipped skill directory.
const scratch = mkdtempSync(join(tmpdir(), 'supervisor-follow-up-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const installed = join(scratch, 'profile/skills/supervisor');
for (const path of skillFiles) {
  mkdirSync(dirname(join(installed, relative(SKILL, path))), { recursive: true });
  cpSync(path, join(installed, relative(SKILL, path)));
}
const read = name => readFileSync(join(installed, name), 'utf8');
const slug = heading => heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s/g, '-');
const headings = text => new Set([...text.matchAll(/^#{1,6} (.+)$/gm)].map(match => slug(match[1])));
const links = text => [...text.matchAll(/\]\(([^)\s]+)\)/g)].map(match => match[1]);
const blocks = text => [...text.matchAll(/```json\n([\s\S]*?)\n\s*```/g)].map(match => JSON.parse(match[1]));
const documented = () => blocks(read('follow-up.md'));
const example = (id, expectedRev) => documented().find(call => call.tool === 'upsert_record' && call.arguments.id === id && call.arguments.expectedRev === expectedRev).arguments;

it('ships the follow-up workflow with the Supervisor skill and links it from the entry point', () => {
  expect(skillFiles).toContain(`${SKILL}/follow-up.md`);
  for (const path of [`${SKILL}/follow-up.md`, 'apps/worker/test/follow-up-skill.test.mjs']) {
    expect(packaged).toContain(path);
    expect(boundary.files).toContainEqual({ from: path, to: path });
  }
  const skill = read('SKILL.md');
  expect(skill.match(/^---\n[\s\S]*?\n---\n/)[0]).toMatch(/expired plans and unconfirmed handoffs/);
  expect(links(skill)).toContain('follow-up.md');
  const workflow = read('follow-up.md');
  for (const link of links(workflow)) {
    if (/^https:\/\//.test(link)) {
      // Repository docs are reached through release-tag URLs that exist in the release source.
      const [, path] = link.match(/^https:\/\/github\.com\/\{repository\}\/blob\/v\{version\}\/([^#]+)$/);
      expect(boundary.files).toContainEqual({ from: path, to: path });
      continue;
    }
    const [file, anchor] = link.split('#');
    const target = resolve(installed, file || 'follow-up.md');
    expect(target.startsWith(`${installed}/`), link).toBe(true);
    expect(existsSync(target), link).toBe(true);
    if (anchor) expect(headings(readFileSync(target, 'utf8')).has(anchor), link).toBe(true);
  }
});

it('uses portable paths, synthetic hosts and tool calls that match the MCP schema', () => {
  const workflow = read('follow-up.md');
  expect(workflow).not.toMatch(/\/Users\/|\/home\/|~\/|[A-Za-z]:\\|\.codex\/|\.claude\//);
  expect(workflow).not.toMatch(/\b(?:token|secret|password|api[_-]?key)\s*[:=]/i);
  for (const [, host] of workflow.matchAll(/https?:\/\/([^/\s"'`)?#]+)/g)) expect(host).toMatch(/(^|\.)example\.com$|^github\.com$/);
  for (const [, domain] of workflow.matchAll(/[\w.+-]+@([\w.-]+)/g)) expect(domain).toBe('example.com');
  const calls = documented();
  expect(new Set(calls.map(call => call.tool))).toEqual(new Set(['list_supervision_items', 'list_records', 'list_task_relationships', 'upsert_record']));
  for (const { tool, arguments: args } of calls) {
    expect(() => schemas[tool].parse(args), tool).not.toThrow();
    if (tool === 'upsert_record') expect(() => validateNextAction(args.patch.nextAction), args.id).not.toThrow();
  }
});

// ---------------------------------------------------------------------------
// Synthetic environment: the real store, synthetic work threads and a messenger
// that never reaches a live channel.

const DAY = 24 * 60 * 60 * 1000, HOUR = 60 * 60 * 1000;
const iso = ms => new Date(ms).toISOString().replace('.000Z', 'Z');
const ms = value => Date.parse(value);
const USER = { email: 'user@example.com' };
const SUPERVISOR = 'Supervisor';

const databases = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); vi.useRealTimers(); });
function store() {
  const db = new DatabaseSync(':memory:'); databases.push(db);
  const exec = (query, ...bindings) => {
    if (!/^\s*(SELECT|PRAGMA)\b/i.test(query)) { bindings.length ? db.prepare(query).run(...bindings) : db.exec(query); return { rowsWritten: 1 }; }
    const rows = db.prepare(query).all(...bindings);
    return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() };
  };
  const storage = { sql: { exec }, sync: async () => {} };
  const instance = new SupervisorStore({ storage, setWebSocketAutoResponse() {}, getWebSockets: () => [] }, {});
  // Relationship writes run in a storage transaction; alarms are not part of this fixture.
  storage.transactionSync = fn => fn();
  const identity = { issuer: 'https://access.example.com', sub: 'sample-supervisor', email: 'agent@example.com', clientId: null, capabilities: ['supervisor:read', 'supervisor:write'] };
  return async (tool, args) => JSON.parse(await instance.call(tool, args, identity));
}
// An instance released before list_supervision_items.
const legacyServer = call => async (tool, args) => tool === 'list_supervision_items' ? { error: { error: 'unknown_tool' } } : call(tool, args);

function messenger(outcomes = []) {
  const log = { attempted: [] };
  return {
    log,
    /** Synthetic delivery into a synthetic thread; `lost` and `ambiguous` throw like a timeout. */
    send(threads, message) {
      const outcome = outcomes.shift() ?? 'delivered';
      log.attempted.push({ ...message, outcome });
      const url = `${message.thread}/reminder-${log.attempted.length}`;
      if (outcome !== 'lost') threads.get(message.thread).messages.push({ kind: 'reminder', from: SUPERVISOR, at: message.at, url });
      if (outcome !== 'delivered') throw new Error('Synthetic timeout');
      return url;
    },
  };
}
function environment(threadUrls, { call = store(), mandate = {}, outcomes } = {}) {
  const threads = new Map(threadUrls.map(url => [url, { readable: true, messages: [] }]));
  return { call, threads, messenger: messenger(outcomes), mandate: { user: USER, contact: ['Sample builder', 'Sample reviewer', 'Sample tester'], noContact: {}, ...mandate } };
}
const at = value => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(ms(value)); return ms(value); };
function barrier(parties) {
  let waiting = 0, release;
  const gate = new Promise(done => { release = done; });
  return async () => { if (++waiting === parties) release(); await gate; };
}

// Compatible fallback: the documented selection rules applied to list_records at one asOf.
function fallbackItem(record, asOf) {
  const data = record.data;
  if (data.state === 'done') return null;
  const follow = followUpStatus(data), reasons = [];
  const nextCheckAt = follow?.nextCheckAt ?? null, lastReminderAt = follow?.lastReminderAt ?? null;
  const due = value => value !== null && ms(value) <= asOf;
  if (due(nextCheckAt)) reasons.push({ code: 'check_overdue', nextCheckAt, lastReminderAt });
  if (follow?.handoff.status === 'sent' && follow.acceptance.status !== 'confirmed' && (nextCheckAt === null || due(nextCheckAt))) {
    reasons.push({ code: 'handoff_unacknowledged', sentAt: follow.handoff.sentAt, nextCheckAt, lastReminderAt });
  }
  // Deployment display timezone is UTC: missed once the following UTC day has started.
  if (typeof data.dueDate === 'string' && ms(`${data.dueDate}T00:00:00Z`) + DAY <= asOf) reasons.push({ code: 'commitment_missed', dueDate: data.dueDate });
  const text = value => typeof value === 'string' && value.trim().length > 0;
  if (!follow?.action && !text(data.nextAction) && !text(data.nextStep)) reasons.push({ code: 'next_step_missing' });
  if (!reasons.length) return null;
  const requests = requestedFrom.safeParse(data.requestedFrom);
  const decision = requests.success && requests.data.length > 0 && !['paused', 'deferred', 'backlog'].includes(data.state);
  return { id: record.id, kind: decision ? 'user_decision' : 'owner_follow_up', reasons };
}
async function select(call, asOf, limit) {
  const page = args => call('list_supervision_items', limit ? { ...args, limit } : args);
  const first = await page({});
  if (first.error?.error === 'unknown_tool') {
    const records = (await call('list_records', { limit: 500 })).value;
    expect(records.length).toBeLessThan(500);
    return { method: 'fallback', items: records.map(record => fallbackItem(record, asOf)).filter(Boolean) };
  }
  expect(ms(first.value.asOf)).toBe(asOf);
  const items = [...first.value.items];
  for (let cursor = first.value.nextCursor; cursor;) {
    const next = (await page({ cursor })).value;
    items.push(...next.items);
    cursor = next.nextCursor;
  }
  return { method: 'compact', items: items.map(({ id, kind, reasons }) => ({ id, kind, reasons })) };
}

const follow = record => followUpStatus(record.data);
const handoffUrls = record => { const value = follow(record); return value?.handoff.status === 'sent' ? value.handoff.evidence.map(item => item.url) : []; };
const structured = record => follow(record)?.handoff.status === 'sent';
const linkUrls = record => Object.values(record.data.links ?? {}).flat().map(item => item.url);
const shares = (a, b) => a.some(url => b.includes(url));
const binary = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
function isDue(record, asOf) {
  const value = follow(record);
  if (value.nextCheckAt) return ms(value.nextCheckAt) <= asOf;
  return value.acceptance.status !== 'confirmed' || (typeof record.data.dueDate === 'string' && ms(`${record.data.dueDate}T00:00:00Z`) + DAY <= asOf);
}

/** One pass of the documented follow-up workflow. A dry run never calls the messenger. */
async function pass(env, { asOf, dryRun = true, beforeClaim = async () => {} }) {
  const { call, threads, mandate } = env;
  const report = { selected: [], intended: [], decisions: [], handedOff: [], skipped: [], unresolved: [], unverified: [], writes: [] };
  const get = async id => (await call('get_record', { id })).value;
  const write = async (record, patch) => {
    const result = await call('upsert_record', { id: record.id, expectedRev: record.rev, patch });
    if (result.error) { expect(result.error).toEqual({ error: 'rev_conflict', currentRev: expect.any(Number) }); return false; }
    report.writes.push({ id: record.id, expectedRev: record.rev, patch });
    return true;
  };
  const update = async (id, change) => {
    for (;;) { const record = await get(id); const patch = change(record); if (!patch || await write(record, patch)) return; }
  };
  const { items } = await select(call, asOf);
  report.selected = items;
  const selected = new Set(items.map(item => item.id));
  // Load selected records and their linked records, even when those are not selected.
  const records = new Map(), edges = new Set();
  for (const id of selected) records.set(id, await get(id));
  for (const id of selected) {
    for (const { otherTask } of (await call('list_task_relationships', { taskId: id })).value) {
      edges.add([id, otherTask.id].sort(binary).join('\n'));
      if (!records.has(otherTask.id)) records.set(otherTask.id, await get(otherTask.id));
    }
  }
  for (const id of selected) if (records.get(id).data.state === 'paused') report.skipped.push({ id, reason: 'paused' });
  const active = [...records.values()].filter(record => !['done', 'paused'].includes(record.data.state)).sort((a, b) => binary(a.id, b.id));
  // Group by commitment; an owner, a responsible party or a relationship alone never joins records.
  const parent = new Map(active.map(record => [record.id, record.id]));
  const root = id => (parent.get(id) === id ? id : root(parent.get(id)));
  const join = (a, b) => parent.set(root(a), root(b));
  for (const a of active) for (const b of active) {
    if (binary(a.id, b.id) >= 0) continue;
    if (structured(a) && structured(b)) {
      if (follow(a).responsible && follow(a).responsible === follow(b).responsible && shares(handoffUrls(a), handoffUrls(b))) join(a.id, b.id);
    } else if (structured(a) !== structured(b)) {
      const [plan, legacy] = structured(a) ? [a, b] : [b, a];
      if (edges.has([a.id, b.id].join('\n')) && shares(handoffUrls(plan), linkUrls(legacy))) join(a.id, b.id);
    }
  }
  const groups = new Map();
  for (const record of active) groups.set(root(record.id), [...(groups.get(root(record.id)) ?? []), record.id]);
  for (const item of items) {
    const record = records.get(item.id);
    if (item.kind === 'user_decision' && structured(record) && follow(record).acceptance.status !== 'confirmed') report.handedOff.push(item.id);
  }

  for (const group of groups.values()) {
    if (!group.some(id => selected.has(id))) continue;
    for (let attempt = 0; attempt < 5; attempt++) {
      const members = [];
      for (const id of group) members.push(await get(id));
      const plans = members.filter(structured);
      if (!plans.length) { report.unresolved.push(...group.filter(id => selected.has(id))); break; }
      const anchor = plans[0], current = follow(anchor), responsible = current.responsible, url = handoffUrls(anchor)[0];
      const thread = threads.get(url);
      if (!thread?.readable) {
        report.unverified.push({ records: group, source: url });
        if (isDue(anchor, asOf)) await update(anchor.id, record => ({ nextAction: { ...record.data.nextAction, nextCheckAt: iso(asOf + HOUR) } }));
        break;
      }
      const sentAt = ms(current.handoff.sentAt);
      const fromResponsible = (kind, since) => thread.messages.filter(message => message.kind === kind && message.from === responsible && ms(message.at) > since);
      const replacement = fromResponsible('plan', sentAt).at(-1);
      if (replacement) {
        // Recorded once per commitment, on the anchor only; a record of the commitment or linked to it may already link it.
        if ([...members, ...records.values()].some(record => linkUrls(record).includes(replacement.url))) break;
        const { decision } = replacement, data = anchor.data;
        // The user decision keeps every other request and records what it added.
        const retired = retireEscalation(data);
        const ask = decision && escalationRequest({ ...data, requestedFrom: retired.requestedFrom, waitingOn: retired.outstanding ? retired.waitingOn : null }, { label: 'User', principal: mandate.user }, decision.question);
        const commitment = data.nextAction.escalation?.commitment;
        const patch = {
          ...(decision ? { state: 'approval' } : {}),
          status: `${responsible} sent a replacement plan at ${replacement.at}.`,
          ...(ask ? { nextStep: decision.nextStep, waitingOn: ask.waitingOn, requestedFrom: ask.requestedFrom } : {}),
          links: { ...data.links, plan: [...(data.links?.plan ?? []), { label: 'Replacement plan', url: replacement.url }] },
          nextAction: { label: replacement.label, responsible: ask ? 'User' : responsible, ...(ask ? { request: ask.escalated } : { nextCheckAt: replacement.checkAt }), ...(commitment ? { escalation: { commitment } } : {}) },
        };
        await beforeClaim();
        if (!(await write(anchor, patch))) continue;
        if (ask) report.decisions.push({ id: anchor.id, question: replacement.label, evidence: [replacement.url], requestedFrom: [mandate.user] });
        break;
      }
      const acknowledgement = fromResponsible('ack', sentAt)[0];
      const unaccepted = plans.filter(record => follow(record).acceptance.status !== 'confirmed');
      if (acknowledgement && unaccepted.length) {
        let conflict = false;
        for (const record of unaccepted) {
          const { reminder, ...action } = record.data.nextAction;
          const patch = {
            status: `${responsible} confirmed takeover at ${acknowledgement.at}; awaiting a replacement plan.`,
            ...(Array.isArray(record.data.requestedFrom) && record.data.requestedFrom.length ? { requestedFrom: [] } : {}),
            nextAction: { ...action, acceptance: { confirmedAt: acknowledgement.at, evidence: [{ label: 'Acknowledgement', url: acknowledgement.url }] }, nextCheckAt: iso(asOf + DAY) },
          };
          if (!(await write(record, patch))) { conflict = true; break; }
        }
        if (conflict) continue;
        break;
      }
      const reminder = anchor.data.nextAction.reminder;
      const mirror = async () => {
        const lock = await get(anchor.id), schedule = follow(lock);
        for (const record of plans.slice(1)) {
          await update(record.id, latest => (isDue(latest, asOf) ? { nextAction: { ...latest.data.nextAction, lastReminderAt: schedule.lastReminderAt, nextCheckAt: schedule.nextCheckAt, reminder: { outcome: lock.data.nextAction.reminder.outcome, recordId: anchor.id } } } : null));
        }
      };
      if (reminder && current.nextCheckAt && ms(current.nextCheckAt) > asOf) { await mirror(); break; }
      if (reminder?.outcome === 'pending' && isDue(anchor, asOf)) {
        // Reconcile the earlier attempt before any retry.
        const delivered = thread.messages.find(message => message.from === SUPERVISOR && ms(message.at) >= ms(current.lastReminderAt));
        if (delivered) {
          await write(anchor, { nextAction: { ...anchor.data.nextAction, nextCheckAt: iso(ms(current.lastReminderAt) + DAY), reminder: { outcome: 'sent', evidence: [{ label: 'Follow-up', url: delivered.url }] } } });
          continue;
        }
      }
      const due = plans.filter(record => isDue(record, asOf));
      if (!due.length) break;
      const quietUntil = mandate.noContact[responsible];
      if (quietUntil && ms(quietUntil) > asOf) {
        for (const record of due) await update(record.id, latest => ({ status: `No contact with ${responsible} until ${quietUntil}; follow-up deferred.`, nextAction: { ...latest.data.nextAction, nextCheckAt: quietUntil } }));
        report.skipped.push({ id: anchor.id, reason: 'no_contact' });
        break;
      }
      if (!mandate.contact.includes(responsible)) {
        for (const record of due) await update(record.id, latest => ({ status: `Follow-up to ${responsible} needed; not authorized to contact.`, nextAction: { ...latest.data.nextAction, nextCheckAt: iso(asOf + DAY) } }));
        report.skipped.push({ id: anchor.id, reason: 'not_authorized' });
        break;
      }
      await beforeClaim();
      const claimed = await write(anchor, {
        status: `Plan expired; follow-up to ${responsible} claimed at ${iso(asOf)}, delivery not confirmed.`,
        nextAction: { ...anchor.data.nextAction, lastReminderAt: iso(asOf), nextCheckAt: iso(asOf + DAY), reminder: { outcome: 'pending' } },
      });
      if (!claimed) continue;
      const message = {
        kind: 'follow_up', to: responsible, thread: url, records: [...group].sort(binary), at: iso(asOf),
        text: `The plan "${current.action}" for ${[...group].sort(binary).join(', ')} expired without confirmation. Please share the current state or a replacement plan.`,
      };
      report.intended.push(message);
      if (!dryRun) {
        try {
          const link = env.messenger.send(threads, message);
          await update(anchor.id, latest => ({ status: `Plan expired; follow-up to ${responsible} sent at ${iso(asOf)}; awaiting acknowledgement.`, nextAction: { ...latest.data.nextAction, reminder: { outcome: 'sent', evidence: [{ label: 'Follow-up', url: link }] } } }));
        } catch {
          await update(anchor.id, latest => ({ nextAction: { ...latest.data.nextAction, nextCheckAt: iso(asOf + HOUR) } }));
        }
      }
      await mirror();
      break;
    }
  }
  return report;
}
const viewer = { issuer: 'https://access.example.com', sub: 'sample-user', email: USER.email, clientId: null, capabilities: ['supervisor:read'] };
const dashboardRow = async (call, id) => dashboardData({ version: 1, records: [(await call('get_record', { id })).value] }, viewer).records[0];
const supervisorMessages = env => [...env.threads.values()].flatMap(thread => thread.messages.filter(message => message.from === SUPERVISOR));

// ---------------------------------------------------------------------------

it('clean-install dry run: one intended follow-up across overlapping passes, zero sends, then one concrete decision', async () => {
  const seed = example('sample:deploy-plan', 0);
  const thread = seed.patch.nextAction.handoff.evidence[0].url;
  const env = environment([thread]);
  const { call } = env, id = seed.id;
  let asOf = at('2026-03-12T09:00:00Z');
  expect((await call('list_records', {})).value).toEqual([]);
  expect((await call('upsert_record', seed)).value.rev).toBe(1);

  // Two concurrent passes read the same revision before either claims.
  const gate = barrier(2);
  const overlapping = await Promise.all([pass(env, { asOf, beforeClaim: gate }), pass(env, { asOf, beforeClaim: gate })]);
  for (const report of overlapping) {
    expect(report.selected).toEqual([{ id, kind: 'owner_follow_up', reasons: [expect.objectContaining({ code: 'check_overdue' }), expect.objectContaining({ code: 'handoff_unacknowledged' })] }]);
    expect(report.decisions).toEqual([]);
  }
  const intended = overlapping.flatMap(report => report.intended);
  expect(intended).toHaveLength(1);
  expect(intended[0]).toMatchObject({ kind: 'follow_up', to: 'Sample builder', thread, records: [id] });
  expect(overlapping.flatMap(report => report.writes)).toEqual([example(id, 1)]);
  let back = (await call('get_record', { id })).value;
  expect(back.data.requestedFrom).toBeUndefined();
  expect(back.data.state).toBe('waiting');

  // A repeated check an hour later selects nothing.
  asOf = at('2026-03-12T10:00:00Z');
  const repeated = await pass(env, { asOf });
  expect(repeated).toMatchObject({ selected: [], intended: [], writes: [], decisions: [] });

  // Acknowledgement: takeover is confirmed; still nothing is asked of the user.
  env.threads.get(thread).messages.push({ kind: 'ack', from: 'Sample builder', at: '2026-03-12T15:00:00Z', url: `${thread}/2` });
  asOf = at('2026-03-13T09:00:00Z');
  const acknowledged = await pass(env, { asOf });
  expect(acknowledged).toMatchObject({ intended: [], decisions: [] });
  expect(acknowledged.writes).toEqual([example(id, 2)]);
  back = (await call('get_record', { id })).value;
  expect(follow(back).acceptance.status).toBe('confirmed');
  expect(back.data.requestedFrom).toBeUndefined();
  expect((await dashboardRow(call, id)).waitingOnYou).toBe(false);

  // Replacement plan: exactly one concrete decision with current evidence.
  const proposal = { kind: 'plan', from: 'Sample builder', at: '2026-03-13T12:00:00Z', url: `${thread}/3`, label: 'Choose the sample deploy window: 2026-03-16 or 2026-03-18', decision: { nextStep: 'User chooses the sample deploy window.', question: 'choose the sample deploy window' } };
  env.threads.get(thread).messages.push(proposal);
  asOf = at('2026-03-14T09:00:00Z');
  const ready = await pass(env, { asOf });
  expect(ready.intended).toEqual([]);
  expect(ready.writes).toEqual([example(id, 3)]);
  expect(ready.decisions).toEqual([{ id, question: proposal.label, evidence: [proposal.url], requestedFrom: [USER] }]);
  const row = await dashboardRow(call, id);
  expect(row.waitingOnYou).toBe(true);
  expect(row.nextAction.label).toBe(proposal.label);
  // The expired plan was replaced, never executed.
  back = (await call('get_record', { id })).value;
  expect(follow(back).handoff.status).toBe('unknown');
  expect(back.data.state).toBe('approval');

  const later = await pass(env, { asOf: at('2026-03-14T10:00:00Z') });
  expect(later).toMatchObject({ selected: [], intended: [], decisions: [], writes: [] });
  const all = [...overlapping, repeated, acknowledged, ready, later];
  expect(all.flatMap(report => report.intended)).toHaveLength(1);
  expect(all.flatMap(report => report.decisions)).toHaveLength(1);
  // Zero sends: the dry run never called the messenger and no message reached a thread.
  expect(env.messenger.log.attempted).toEqual([]);
  expect(supervisorMessages(env)).toEqual([]);
});

const R = 'https://example.com/threads/rollout', B = 'https://example.com/threads/billing';
const plan = (label, responsible, url, nextCheckAt) => ({ label, responsible, handoff: { sentAt: '2026-03-09T09:00:00Z', evidence: [{ label: 'Plan thread', url }] }, nextCheckAt });
async function linkedFixture(call) {
  const records = {
    'sample:rollout-api': { name: 'Rollout API', owner: 'Sample operator', state: 'waiting', nextAction: plan('Share the rollout plan', 'Sample reviewer', R, '2026-03-11T09:00:00Z') },
    'sample:rollout-web': { name: 'Rollout web', owner: 'Sample operator', state: 'waiting', nextAction: plan('Share the rollout plan', 'Sample reviewer', R, '2026-03-11T12:00:00Z') },
    // Legacy record: free-text next step and a link to the same plan thread, no structured action.
    'sample:rollout-docs': { name: 'Rollout docs', owner: 'Sample operator', state: 'waiting', nextStep: 'Sample reviewer shares the rollout plan (see the plan thread).', dueDate: '2026-03-10', links: { plan: [{ label: 'Plan thread', url: R }] } },
    // No next step text at all, but linked evidence ties it to the same commitment.
    'sample:rollout-mobile': { name: 'Rollout mobile', owner: 'Sample operator', state: 'waiting', links: { plan: [{ label: 'Plan thread', url: R }] } },
    // Same owner and responsible party, unrelated commitment.
    'sample:billing': { name: 'Billing', owner: 'Sample operator', state: 'waiting', nextAction: plan('Confirm the billing change', 'Sample reviewer', B, '2026-03-11T09:00:00Z') },
    'sample:orphan': { name: 'Orphan', owner: 'Sample operator', state: 'waiting' },
    'sample:paused': { name: 'Paused', owner: 'Sample operator', state: 'paused', nextAction: plan('Share the paused plan', 'Sample reviewer', 'https://example.com/threads/paused', '2026-03-11T09:00:00Z') },
    'sample:quiet': { name: 'Quiet', owner: 'Sample operator', state: 'waiting', nextAction: plan('Share the test plan', 'Sample tester', 'https://example.com/threads/quiet', '2026-03-11T09:00:00Z') },
    'sample:outside': { name: 'Outside', owner: 'Sample operator', state: 'waiting', nextAction: plan('Share the vendor plan', 'Sample contractor', 'https://example.com/threads/outside', '2026-03-11T09:00:00Z') },
    'sample:done': { name: 'Done', owner: 'Sample operator', state: 'done', nextAction: plan('Share the old plan', 'Sample reviewer', R, '2026-03-11T09:00:00Z') },
    'sample:scheduled': { name: 'Scheduled', owner: 'Sample operator', state: 'waiting', nextAction: plan('Share the next plan', 'Sample reviewer', 'https://example.com/threads/scheduled', '2026-03-20T09:00:00Z') },
  };
  for (const [id, patch] of Object.entries(records)) expect((await call('upsert_record', { id, expectedRev: 0, patch })).value.rev).toBe(1);
  for (const [fromTaskId, toTaskId] of [['sample:rollout-api', 'sample:rollout-web'], ['sample:rollout-api', 'sample:rollout-docs'], ['sample:rollout-web', 'sample:rollout-mobile'], ['sample:rollout-api', 'sample:billing'], ['sample:rollout-api', 'sample:done']]) {
    expect((await call('add_task_relationship', { type: 'relates_to', fromTaskId, toTaskId })).value.created).toBe(true);
  }
  return records;
}
const threadsFor = ['paused', 'quiet', 'outside', 'scheduled'].map(name => `https://example.com/threads/${name}`).concat([R, B]);
const mandate = { noContact: { 'Sample tester': '2026-03-20T00:00:00Z' } };
const ROLLOUT = ['sample:rollout-api', 'sample:rollout-docs', 'sample:rollout-mobile', 'sample:rollout-web'];

it('the fallback selects exactly what list_supervision_items selects', async () => {
  const call = store();
  await linkedFixture(call);
  const asOf = at('2026-03-12T09:00:00Z');
  const compact = await select(call, asOf, 2);
  const fallback = await select(legacyServer(call), asOf);
  expect(compact.method).toBe('compact');
  expect(fallback.method).toBe('fallback');
  expect(fallback.items).toEqual(compact.items);
  expect(compact.items.map(item => item.id)).toEqual(['sample:billing', 'sample:orphan', 'sample:outside', 'sample:paused', 'sample:quiet', 'sample:rollout-api', 'sample:rollout-docs', 'sample:rollout-mobile', 'sample:rollout-web']);
});

it('linked records sharing one expired commitment get one follow-up; unrelated commitments keep their own', async () => {
  const env = environment(threadsFor, { mandate });
  const { call } = env;
  await linkedFixture(call);
  let asOf = at('2026-03-12T09:00:00Z');
  const first = await pass(env, { asOf, dryRun: false });
  expect(first.intended.map(({ to, thread, records }) => ({ to, thread, records }))).toEqual([
    { to: 'Sample reviewer', thread: B, records: ['sample:billing'] },
    { to: 'Sample reviewer', thread: R, records: ROLLOUT },
  ]);
  expect(supervisorMessages(env)).toHaveLength(2);
  // The claim and its outcome live on the anchor; the structured sibling mirrors it; legacy records stay unchanged.
  const api = (await call('get_record', { id: 'sample:rollout-api' })).value;
  expect(api.data.nextAction.reminder).toEqual({ outcome: 'sent', evidence: [{ label: 'Follow-up', url: `${R}/reminder-2` }] });
  const web = (await call('get_record', { id: 'sample:rollout-web' })).value;
  expect(web.data.nextAction).toMatchObject({ lastReminderAt: '2026-03-12T09:00:00Z', nextCheckAt: '2026-03-13T09:00:00Z', reminder: { outcome: 'sent', recordId: 'sample:rollout-api' } });
  const touched = new Set(first.writes.map(entry => entry.id));
  for (const id of ['sample:rollout-docs', 'sample:rollout-mobile', 'sample:orphan', 'sample:paused', 'sample:done']) {
    expect(touched.has(id), id).toBe(false);
    expect((await call('get_record', { id })).value.rev, id).toBe(1);
  }
  // A missing structured action is reconciled, not treated as "no next step".
  expect(first.unresolved).toEqual(['sample:orphan']);
  expect(first.skipped).toEqual([{ id: 'sample:paused', reason: 'paused' }, { id: 'sample:outside', reason: 'not_authorized' }, { id: 'sample:quiet', reason: 'no_contact' }]);
  expect(follow((await call('get_record', { id: 'sample:quiet' })).value).nextCheckAt).toBe('2026-03-20T00:00:00Z');
  expect(first.decisions).toEqual([]);

  // Overlapping later check: legacy records stay selected, but the commitment is already claimed.
  asOf = at('2026-03-12T10:00:00Z');
  const second = await pass(env, { asOf, dryRun: false });
  expect(second.selected.map(item => item.id)).toEqual(['sample:orphan', 'sample:paused', 'sample:rollout-docs', 'sample:rollout-mobile']);
  expect(second.intended).toEqual([]);
  expect(second.writes).toEqual([]);
  expect(env.messenger.log.attempted).toHaveLength(2);
});

it('concurrent and fallback passes produce the same intended follow-ups as one compact pass', async () => {
  const shape = reports => reports.flatMap(report => report.intended).map(({ to, thread, records }) => ({ to, thread, records })).sort((a, b) => binary(a.thread, b.thread));
  const asOf = ms('2026-03-12T09:00:00Z');
  const single = environment(threadsFor, { mandate });
  await linkedFixture(single.call);
  at('2026-03-12T09:00:00Z');
  const expected = shape([await pass(single, { asOf })]);
  expect(expected).toHaveLength(2);

  const concurrent = environment(threadsFor, { mandate });
  await linkedFixture(concurrent.call);
  const gate = barrier(2);
  expect(shape(await Promise.all([pass(concurrent, { asOf, beforeClaim: gate }), pass(concurrent, { asOf, beforeClaim: gate })]))).toEqual(expected);

  const legacy = environment(threadsFor, { mandate, call: legacyServer(store()) });
  await linkedFixture(legacy.call);
  const fallback = await pass(legacy, { asOf });
  expect(shape([fallback])).toEqual(expected);
  expect(shape([await pass(legacy, { asOf: at('2026-03-12T10:00:00Z') })])).toEqual([]);
});

it('keeps an existing user request pending until the responsible party confirms takeover', async () => {
  const A = 'https://example.com/threads/approval';
  const env = environment([A]);
  const { call } = env, id = 'sample:approval';
  await call('upsert_record', { id, expectedRev: 0, patch: { name: 'Approved sample merge', owner: 'Sample operator', state: 'waiting', waitingOn: 'User: approve the sample merge', requestedFrom: [USER], nextAction: plan('Merge the approved sample change', 'Sample builder', A, '2026-03-11T09:00:00Z') } });
  let asOf = at('2026-03-12T09:00:00Z');
  const first = await pass(env, { asOf, dryRun: false });
  expect(first.selected).toEqual([expect.objectContaining({ id, kind: 'user_decision' })]);
  // The user already answered; it is reported as handed off, never asked again.
  expect(first.handedOff).toEqual([id]);
  expect(first.decisions).toEqual([]);
  expect(first.intended).toHaveLength(1);
  let back = (await call('get_record', { id })).value;
  expect(back.data.requestedFrom).toEqual([USER]);
  expect(follow(back).acceptance.status).toBe('unknown');

  // Sending and a generic reply are not takeover: the request stays and the next window follows up again.
  env.threads.get(A).messages.push({ kind: 'reply', from: 'Sample builder', at: '2026-03-12T10:00:00Z', url: `${A}/thanks` });
  asOf = at('2026-03-13T09:00:00Z');
  const second = await pass(env, { asOf, dryRun: false });
  expect(second.intended).toHaveLength(1);
  back = (await call('get_record', { id })).value;
  expect(back.data.requestedFrom).toEqual([USER]);
  expect(follow(back).acceptance.status).toBe('unknown');
  expect((await dashboardRow(call, id)).waitingOnYou).toBe(true);

  env.threads.get(A).messages.push({ kind: 'ack', from: 'Sample builder', at: '2026-03-13T11:00:00Z', url: `${A}/ack` });
  asOf = at('2026-03-14T09:00:00Z');
  const third = await pass(env, { asOf, dryRun: false });
  expect(third.intended).toEqual([]);
  back = (await call('get_record', { id })).value;
  expect(back.data.requestedFrom).toEqual([]);
  expect(follow(back).acceptance).toMatchObject({ status: 'confirmed', evidence: [{ label: 'Acknowledgement', url: `${A}/ack` }] });
  expect(back.data.nextAction.reminder).toBeUndefined();
  expect((await dashboardRow(call, id)).waitingOnYou).toBe(false);
  expect(supervisorMessages(env)).toHaveLength(2);
});

it.each([
  ['the reminder arrived despite a timeout', ['ambiguous'], true, 1],
  ['the reminder never arrived', ['lost', 'delivered'], true, 2],
  ['the thread cannot be read', ['lost'], false, 1],
])('reconciles an ambiguous send before any retry when %s', async (_, outcomes, readable, attempts) => {
  const seed = example('sample:deploy-plan', 0);
  const thread = seed.patch.nextAction.handoff.evidence[0].url;
  const env = environment([thread], { outcomes });
  const { call } = env, id = seed.id;
  await call('upsert_record', seed);
  const first = await pass(env, { asOf: at('2026-03-12T09:00:00Z'), dryRun: false });
  expect(first.intended).toHaveLength(1);
  let back = (await call('get_record', { id })).value;
  expect(back.data.nextAction).toMatchObject({ lastReminderAt: '2026-03-12T09:00:00Z', nextCheckAt: '2026-03-12T10:00:00Z', reminder: { outcome: 'pending' } });
  // An immediate retry of the pass does not resend.
  expect((await pass(env, { asOf: at('2026-03-12T09:05:00Z'), dryRun: false })).intended).toEqual([]);

  env.threads.get(thread).readable = readable;
  const reconcile = await pass(env, { asOf: at('2026-03-12T10:00:00Z'), dryRun: false });
  expect(env.messenger.log.attempted).toHaveLength(attempts);
  expect(supervisorMessages(env)).toHaveLength(readable ? 1 : 0);
  back = (await call('get_record', { id })).value;
  if (!readable) {
    expect(reconcile.unverified).toEqual([{ records: [id], source: thread }]);
    expect(back.data.nextAction).toMatchObject({ nextCheckAt: '2026-03-12T11:00:00Z', reminder: { outcome: 'pending' } });
  } else {
    expect(back.data.nextAction.reminder).toEqual({ outcome: 'sent', evidence: [{ label: 'Follow-up', url: supervisorMessages(env)[0].url }] });
    expect(ms(follow(back).nextCheckAt)).toBe(ms(follow(back).lastReminderAt) + DAY);
  }
  expect(follow(back).acceptance.status).toBe('unknown');
  expect(back.data.requestedFrom).toBeUndefined();
});

it('six linked records of one expired commitment: one follow-up, one decision on the anchor for the replacement plan, none after completion', async () => {
  const T = 'https://example.com/threads/six';
  const env = environment([T]);
  const { call } = env;
  const ids = [1, 2, 3, 4, 5, 6].map(n => `sample:six-${n}`), [anchor, ...siblings] = ids;
  const REVIEWER = { email: 'reviewer@example.com' };
  const budget = { requestedFrom: [REVIEWER], waitingOn: 'Sample reviewer: confirm the sample budget' };
  const original = plan('Deploy the sample build', 'Sample builder', T, '2026-03-11T09:00:00Z');
  for (const id of ids) expect((await call('upsert_record', { id, expectedRev: 0, patch: { name: id, owner: 'Sample operator', state: 'waiting', nextAction: original, ...(id === anchor ? budget : {}) } })).value.rev).toBe(1);
  for (const id of siblings) expect((await call('add_task_relationship', { type: 'relates_to', fromTaskId: anchor, toTaskId: id })).value.created).toBe(true);
  const askedOf = async principal => {
    const asked = [];
    for (const id of ids) if (((await call('get_record', { id })).value.data.requestedFrom ?? []).some(item => item.email === principal.email)) asked.push(id);
    return asked;
  };
  const overlapping = async asOf => { const gate = barrier(2); return Promise.all([pass(env, { asOf, dryRun: false, beforeClaim: gate }), pass(env, { asOf, dryRun: false, beforeClaim: gate })]); };

  const first = await overlapping(at('2026-03-12T09:00:00Z'));
  expect(first.flatMap(report => report.intended).map(({ to, thread, records }) => ({ to, thread, records }))).toEqual([{ to: 'Sample builder', thread: T, records: ids }]);

  // The replacement plan needs the user's choice: recorded once, on the anchor, with one decision.
  const proposal = { kind: 'plan', from: 'Sample builder', at: '2026-03-12T15:00:00Z', url: `${T}/plan`, label: 'Choose the sample deploy window: 2026-03-16 or 2026-03-18', decision: { nextStep: 'User chooses the sample deploy window.', question: 'choose the sample deploy window' } };
  env.threads.get(T).messages.push(proposal);
  const replaced = await overlapping(at('2026-03-13T09:00:00Z'));
  expect(replaced.flatMap(report => report.intended)).toEqual([]);
  expect(replaced.flatMap(report => report.writes).map(entry => entry.id)).toEqual([anchor]);
  expect(replaced.flatMap(report => report.decisions)).toEqual([{ id: anchor, question: proposal.label, evidence: [proposal.url], requestedFrom: [USER] }]);
  let back = (await call('get_record', { id: anchor })).value;
  expect(back.data).toMatchObject({ requestedFrom: [REVIEWER, USER], waitingOn: 'Sample reviewer: confirm the sample budget; User: choose the sample deploy window', nextAction: { label: proposal.label, responsible: 'User' } });
  // The other records keep the original plan; only the anchor asks the user.
  for (const id of siblings) expect((await call('get_record', { id })).value.data.nextAction).toMatchObject({ label: original.label, handoff: original.handoff });
  expect(await askedOf(USER)).toEqual([anchor]);

  // A later pass with the other records due: covered, nothing sent or asked.
  for (const time of ['2026-03-13T10:00:00Z', '2026-03-14T09:00:00Z']) {
    for (const report of await overlapping(at(time))) {
      expect(report.selected.map(item => item.id)).toEqual(siblings);
      expect(report).toMatchObject({ intended: [], decisions: [], writes: [] });
    }
  }

  // Completion: the user chose and the deploy is done. Only the decision's request is retired.
  back = (await call('get_record', { id: anchor })).value;
  const { requestedFrom, waitingOn, outstanding } = retireEscalation(back.data);
  expect(outstanding).toBe(true);
  await call('upsert_record', { id: anchor, expectedRev: back.rev, patch: { status: 'Deployed in the chosen window.', nextStep: 'Sample reviewer confirms the sample budget.', state: 'waiting', requestedFrom, waitingOn, nextAction: null } });
  for (const time of ['2026-03-15T09:00:00Z', '2026-03-16T09:00:00Z']) {
    for (const report of await overlapping(at(time))) expect(report).toMatchObject({ intended: [], decisions: [], writes: [] });
  }
  expect(await askedOf(USER)).toEqual([]);
  expect(await askedOf(REVIEWER)).toEqual([anchor]);
  expect((await call('get_record', { id: anchor })).value.data.waitingOn).toBe('Sample reviewer: confirm the sample budget');
  expect(env.messenger.log.attempted).toHaveLength(1);
});
