import { DatabaseSync } from 'node:sqlite';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { schemas } from '@supervisor/core/schema';
import { validateNextAction } from '@supervisor/core/next-action';
import { escalationKey, escalationOf, escalationStep, responseCheckAt } from '@supervisor/core/escalation';

vi.mock('cloudflare:workers', () => ({ DurableObject: class { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } }));
vi.stubGlobal('WebSocketRequestResponsePair', class {});
const { SupervisorStore } = await import('../src/store.ts');

const SKILL = 'skills/supervisor';
const boundary = JSON.parse(readFileSync('scripts/export-boundary.json', 'utf8'));
const packaged = JSON.parse(readFileSync('package.json', 'utf8')).files;
const skillFiles = boundary.files.map(file => file.to).filter(path => path.startsWith(`${SKILL}/`));

// Clean install: a fresh profile receives only the shipped skill directory.
const scratch = mkdtempSync(join(tmpdir(), 'supervisor-escalation-'));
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
const documented = () => [...read('escalation.md').matchAll(/```json\n([\s\S]*?)\n\s*```/g)].map(match => JSON.parse(match[1]));
const example = expectedRev => documented().find(call => call.arguments.expectedRev === expectedRev).arguments;

it('ships the escalation workflow with the Supervisor skill and links it from the entry point and follow-up workflow', () => {
  expect(skillFiles).toContain(`${SKILL}/escalation.md`);
  for (const path of [`${SKILL}/escalation.md`, 'apps/worker/test/escalation-skill.test.mjs', 'packages/core/src/escalation.ts', 'packages/core/test/escalation.test.mjs']) {
    expect(packaged).toContain(path);
    expect(boundary.files).toContainEqual({ from: path, to: path });
  }
  expect(read('SKILL.md').match(/^---\n[\s\S]*?\n---\n/)[0]).toMatch(/escalate overdue next actions/);
  expect(links(read('SKILL.md'))).toContain('escalation.md');
  expect(links(read('follow-up.md'))).toContain('escalation.md');
  const workflow = read('escalation.md');
  for (const link of links(workflow)) {
    if (/^https:\/\//.test(link)) {
      const [, path] = link.match(/^https:\/\/github\.com\/\{repository\}\/blob\/v\{version\}\/([^#]+)$/);
      expect(boundary.files).toContainEqual({ from: path, to: path });
      continue;
    }
    const [file, anchor] = link.split('#');
    const target = resolve(installed, file || 'escalation.md');
    expect(target.startsWith(`${installed}/`), link).toBe(true);
    expect(existsSync(target), link).toBe(true);
    if (anchor) expect(headings(readFileSync(target, 'utf8')).has(anchor), link).toBe(true);
  }
  expect(workflow).not.toMatch(/\/Users\/|\/home\/|~\/|[A-Za-z]:\\|\.codex\/|\.claude\//);
  for (const [, host] of workflow.matchAll(/https?:\/\/([^/\s"'`)?#]+)/g)) expect(host).toMatch(/(^|\.)example\.com$|^github\.com$/);
  for (const [, domain] of workflow.matchAll(/[\w.+-]+@([\w.-]+)/g)) expect(domain).toBe('example.com');
  for (const { tool, arguments: args } of documented()) {
    expect(tool).toBe('upsert_record');
    expect(() => schemas[tool].parse(args)).not.toThrow();
    expect(() => validateNextAction(args.patch.nextAction)).not.toThrow();
  }
});

// ---------------------------------------------------------------------------
// Synthetic environment: the real store, synthetic sources, a mock sender, a
// mock executor and a fixed clock. Nothing reaches a live channel.

const MIN = 60 * 1000, HOUR = 60 * MIN;
const ms = value => Date.parse(value);
const iso = value => new Date(value).toISOString().replace('.000Z', 'Z');
const OWNER = { label: 'Sample owner', principal: { email: 'owner@example.com' } };
const AGENT = { party: 'agent', channel: 'Webhook', owner: OWNER, responseMinutes: 60, reminderLimit: 2, timeLimitMinutes: 1440 };
const HUMAN = { party: 'human', channel: 'Email', owner: OWNER, responseMinutes: 1440, reminderLimit: 2 };

const databases = [];
let fetchSpy;
beforeEach(() => { fetchSpy = vi.fn(() => { throw new Error('Live network access in a synthetic test'); }); vi.stubGlobal('fetch', fetchSpy); });
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  // No live contact in any scenario.
  expect(fetchSpy).not.toHaveBeenCalled();
  vi.useRealTimers();
});
const at = value => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(ms(value)); return ms(value); };

function store() {
  const db = new DatabaseSync(':memory:'); databases.push(db);
  const exec = (query, ...bindings) => {
    if (!/^\s*(SELECT|PRAGMA)\b/i.test(query)) { bindings.length ? db.prepare(query).run(...bindings) : db.exec(query); return { rowsWritten: 1 }; }
    const rows = db.prepare(query).all(...bindings);
    return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() };
  };
  const storage = { sql: { exec }, sync: async () => {} };
  const instance = new SupervisorStore({ storage, setWebSocketAutoResponse() {}, getWebSockets: () => [] }, {});
  // Writes run in a storage transaction; alarms are not part of this fixture.
  storage.transactionSync = fn => fn();
  const identity = { issuer: 'https://access.example.com', sub: 'sample-supervisor', email: 'agent@example.com', clientId: null, capabilities: ['supervisor:read', 'supervisor:write'] };
  return async (tool, args) => JSON.parse(await instance.call(tool, args, identity));
}

/**
 * Mock sender. Outcomes: `sent` returns a message reference; `failed` is a
 * definite rejection; `unknown` times out but the message arrived; `lost` times
 * out and the message never arrived.
 */
function mockSender(sources, base, outcomes = []) {
  const calls = [];
  return {
    calls,
    send(message) {
      const outcome = outcomes.shift() ?? 'sent';
      calls.push({ ...message, outcome });
      const url = `${base}/${calls.length}`;
      if (outcome === 'sent' || outcome === 'unknown') sources.get(message.source).messages.push({ kind: 'delivered', at: message.at, url });
      if (outcome === 'sent') return { status: 'sent', url, at: message.at };
      if (outcome === 'failed') return { status: 'failed', error: 'HTTP 503' };
      return { status: 'unknown' };
    },
  };
}
function environment({ base = 'https://example.com/hooks/dns', outcomes, authorized = ['Sample agent', 'Sample reviewer', 'Sample builder'], unavailable = [], noContact = {} } = {}) {
  const sources = new Map();
  const call = store();
  return {
    call, sources,
    sender: mockSender(sources, base, outcomes),
    // Approving, reassigning or applying a plan is never part of a check.
    executor: { apply: vi.fn(), approve: vi.fn(), reassign: vi.fn() },
    mandate: { authorized: new Set(authorized), unavailable: new Set(unavailable), noContact },
    source(id, readable = true) { this.sources.set(id, { readable, messages: [] }); return this.sources.get(id); },
  };
}

const sourceId = record => escalationOf(record.data)?.commitment ?? record.id;
/** Reread the authoritative source: the latest message of each kind. */
function evidenceFor(env, record) {
  const source = env.sources.get(sourceId(record));
  if (!source?.readable) return { readable: false };
  const latest = kind => source.messages.filter(message => message.kind === kind).at(-1);
  const evidence = { readable: true };
  for (const kind of ['completed', 'acknowledgement', 'blocker', 'progress', 'delivered']) if (latest(kind)) evidence[kind] = latest(kind);
  return evidence;
}
const binary = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const without = (object, key) => { const { [key]: _, ...rest } = object; return rest; };

/** One check of the documented escalation workflow. */
async function check(env, { asOf, gate = async () => {} }) {
  const { call, mandate } = env;
  const report = { selected: [], sent: [], failed: [], unconfirmed: [], escalations: [], missingPolicy: [], reconciled: [], blocked: [], held: [], covered: [], recommendations: [], writes: [] };
  const get = async id => (await call('get_record', { id })).value;
  let gated = false;
  const write = async (record, patch) => {
    if (!gated) { gated = true; await gate(); }
    const result = await call('upsert_record', { id: record.id, expectedRev: record.rev, patch });
    if (result.error) { expect(result.error).toEqual({ error: 'rev_conflict', currentRev: expect.any(Number) }); return false; }
    report.writes.push({ id: record.id, expectedRev: record.rev, patch });
    return true;
  };
  const items = [];
  for (let cursor = null, first = true; first || cursor; first = false) {
    const page = (await call('list_supervision_items', cursor ? { cursor } : {})).value;
    expect(ms(page.asOf)).toBe(asOf);
    items.push(...page.items);
    cursor = page.nextCursor;
  }
  report.selected = items.map(item => item.id);
  // Group by commitment; the binary-first open record is the anchor.
  const groups = new Map();
  for (const id of report.selected) {
    const record = await get(id);
    if (record.data.state === 'paused') { report.held.push({ id, reason: 'paused' }); continue; }
    groups.set(sourceId(record), [...(groups.get(sourceId(record)) ?? []), id].sort(binary));
  }
  for (const [, [anchorId, ...others]] of groups) {
    for (const id of others) report.covered.push({ id, anchor: anchorId });
    for (let attempt = 0; attempt < 6; attempt++) {
      const record = await get(anchorId);
      const { data } = record;
      const action = data.nextAction, state = escalationOf(data) ?? {};
      const responsible = action?.responsible;
      const contact = { authorized: mandate.authorized.has(responsible), available: !mandate.unavailable.has(state.policy?.channel), quietUntil: mandate.noContact[responsible] ?? null };
      const step = escalationStep({ id: record.id, data, asOf, evidence: evidenceFor(env, record), contact });
      const nextAction = patch => ({ nextAction: { ...without(action, 'escalation'), ...patch.top, escalation: { ...without(state, 'attempt'), ...patch.escalation } } });
      let done = true;
      // `none`, `wait` and a paused `hold` need no write.
      if (step.type === 'policy_missing') report.missingPolicy.push(record.id);
      if (step.type === 'hold') report.held.push({ id: record.id, reason: step.reason });
      if (step.type === 'hold' && step.reason === 'no_contact') {
        done = await write(record, { status: `No contact with ${responsible} until ${step.until}; follow-up deferred.`, ...nextAction({ top: { nextCheckAt: step.until }, escalation: state.attempt ? { attempt: state.attempt } : {} }) });
      } else if (step.type === 'review') {
        const why = { evidence_unavailable: `Evidence for "${action.label}" cannot be read; nothing sent.`, not_authorized: `Contact with ${responsible} is due; ${state.policy?.channel} contact is not authorized.`, channel_unavailable: `Contact with ${responsible} is due; ${state.policy?.channel} is unavailable.` }[step.reason];
        report.blocked.push({ id: record.id, reason: step.reason });
        done = await write(record, { status: why, ...nextAction({ top: { nextCheckAt: step.nextCheckAt }, escalation: state.attempt ? { attempt: state.attempt } : {} }) });
      } else if (step.type === 'reconcile') {
        done = await write(record, { state: 'done', status: `Already done: ${step.evidence.url} (${step.evidence.at}); no follow-up needed.`, links: { ...data.links, evidence: [...(data.links?.evidence ?? []), { label: 'Change evidence', url: step.evidence.url }] }, nextAction: null });
        if (done) report.reconciled.push(record.id);
      } else if (step.type === 'record_acknowledgement') {
        const ok = await write(record, { status: `${responsible} acknowledged at ${step.acknowledgement.at}.`, ...nextAction({ top: { acceptance: { confirmedAt: step.acknowledgement.at, evidence: [{ label: 'Acknowledgement', url: step.acknowledgement.url }] }, nextCheckAt: state.checkpoint?.dueAt ?? null } }) });
        done = false; if (!ok) continue;
      } else if (step.type === 'record_blocker') {
        const { at: reportedAt, url, reason, nextStep, decision } = step.blocker;
        const ok = await write(record, { status: `Blocked: ${reason}.${nextStep ? ` Next: ${nextStep}.` : ''}`, ...nextAction({ top: { nextCheckAt: state.checkpoint?.dueAt ?? null }, escalation: { blocker: { reportedAt, reason, evidence: [{ label: 'Blocker', url }], ...(nextStep ? { nextStep } : {}), ...(decision ? { decision } : {}) } } }) });
        done = false; if (!ok) continue;
      } else if (step.type === 'confirm_attempt' || step.type === 'send') {
        let receipt = step.type === 'confirm_attempt' ? { status: 'sent', url: step.delivered.url, at: step.delivered.at } : null;
        const kind = step.kind;
        if (step.type === 'send') {
          // Claim before sending; a conflicting pass rereads and decides again.
          const claim = { kind, startedAt: iso(asOf), outcome: 'pending', recovery: 'Delivery unconfirmed; reread the thread for this message before sending again.' };
          if (!(await write(record, nextAction({ top: { nextCheckAt: iso(asOf + HOUR) }, escalation: { attempt: claim } })))) { done = false; continue; }
          const text = kind === 'replan'
            ? `The plan "${action.label}" expired at ${state.planExpiresAt}. Do not apply it. Please share the current state or prepare a fresh plan.`
            : `${kind === 'handoff' ? 'Please take over' : 'Reminder'}: "${action.label}". Please acknowledge or report a blocker.`;
          receipt = env.sender.send({ channel: step.channel, to: step.to, kind, text, source: sourceId(record), records: [record.id, ...others], at: iso(asOf) });
          const claimed = await get(record.id);
          if (receipt.status !== 'sent') {
            const failed = receipt.status === 'failed';
            const recovery = failed ? `${step.channel} rejected the ${kind} (${receipt.error}); resend at the next check once ${step.channel} accepts messages, or ask the owner for another channel.` : claim.recovery;
            (failed ? report.failed : report.unconfirmed).push({ id: record.id, kind, recovery });
            await write(claimed, { status: `${kind} to ${step.to} ${failed ? 'failed' : 'unconfirmed'}: ${recovery}`, nextAction: { ...claimed.data.nextAction, escalation: { ...claimed.data.nextAction.escalation, attempt: { ...claim, outcome: failed ? 'failed' : 'pending', recovery } } } });
            break;
          }
          record.rev = claimed.rev;
        }
        const limitAt = kind === 'handoff' ? (state.policy.timeLimitMinutes ? iso(ms(receipt.at) + state.policy.timeLimitMinutes * MIN) : null) : step.limitAt ?? null;
        const next = iso(ms(responseCheckAt(state.policy, receipt.at, limitAt)));
        const message = [{ label: kind === 'handoff' ? 'Handoff' : kind === 'checkpoint' ? 'Checkpoint' : 'Reminder', url: receipt.url }];
        const reminders = [...(state.reminders ?? []), { kind, sentAt: receipt.at, evidence: message }];
        const status = {
          handoff: `Handoff sent to ${responsible} via ${state.policy.channel} at ${receipt.at}; awaiting response.`,
          reminder: `Reminder ${reminders.length} sent to ${responsible} at ${receipt.at}; awaiting response.`,
          replan: `The plan expired at ${state.planExpiresAt}; asked ${responsible} for a fresh plan at ${receipt.at}.`,
          checkpoint: `Checkpoint follow-up sent to ${responsible} at ${receipt.at}.`,
        }[kind];
        const current = await get(record.id);
        expect(current.rev).toBe(record.rev);
        const ok = await write(current, { status, ...nextAction(kind === 'handoff'
          ? { top: { handoff: { sentAt: receipt.at, evidence: message }, nextCheckAt: next } }
          : { top: { lastReminderAt: receipt.at, nextCheckAt: next }, escalation: { reminders } }) });
        if (ok) report.sent.push({ id: record.id, kind, url: receipt.url, at: receipt.at });
      } else if (step.type === 'escalate') {
        const requested = [...(Array.isArray(data.requestedFrom) ? data.requestedFrom : [])];
        if (!requested.some(item => item.email === step.owner.principal.email)) requested.push(step.owner.principal);
        const tried = step.tried.map(item => `${item.kind} ${item.sentAt} ${item.url}`).join('; ');
        const patch = {
          status: `Escalated to ${step.owner.label} (${step.why}): ${step.responsible} owns the work. Tried: ${tried}.${step.blocker ? ` Blocker: ${step.blocker.reason}.` : ''}`,
          waitingOn: `${step.owner.label}: decide how to proceed with "${action.label}"`,
          requestedFrom: requested,
          ...nextAction({ top: { nextCheckAt: null }, escalation: {
            ...(step.blocker ? { blocker: { reportedAt: step.blocker.at, reason: step.blocker.reason, evidence: [{ label: 'Blocker', url: step.blocker.url }], decision: step.blocker.decision } } : {}),
            escalated: { key: step.key, at: iso(asOf), why: step.why, decision: step.decision },
          } }),
        };
        if (!(await write(record, patch))) { done = false; continue; }
        report.escalations.push({ id: record.id, key: step.key, owner: step.owner.label, responsible: step.responsible, why: step.why, decision: step.decision, tried: step.tried, records: [record.id, ...others] });
      }
      if (done) break;
    }
  }
  return report;
}

const recordOf = async (env, id) => (await env.call('get_record', { id })).value;
/** A due handoff must reach the sender and its receipt must be on the record. */
async function expectDispatched(env, id, kind = 'handoff') {
  expect(env.sender.calls.filter(item => item.kind === kind && item.outcome === 'sent').length).toBeGreaterThan(0);
  const record = await recordOf(env, id), action = record.data.nextAction;
  const urls = kind === 'handoff' ? action.handoff?.evidence?.map(item => item.url) ?? [] : (action.escalation?.reminders ?? []).filter(item => item.kind === kind).flatMap(item => item.evidence.map(link => link.url));
  // The recorded receipt is the message reference the sender returned and the source shows.
  expect(urls.length).toBeGreaterThan(0);
  for (const url of urls) expect(env.sources.get(sourceId(record)).messages.some(message => message.kind === 'delivered' && message.url === url), url).toBe(true);
}
const seed = async (env, id, patch, rev = 1) => expect((await env.call('upsert_record', { id, expectedRev: 0, patch })).value.rev).toBe(rev);
const barrier = parties => { let waiting = 0, release; const gate = new Promise(done => { release = done; }); return async () => { if (++waiting === parties) release(); await gate; }; };
const untouched = async (env, id, responsible) => {
  const back = await recordOf(env, id);
  expect(back.data.nextAction?.responsible ?? responsible).toBe(responsible);
  expect(back.data.state).not.toBe('approval');
  expect(env.executor.apply).not.toHaveBeenCalled();
  expect(env.executor.approve).not.toHaveBeenCalled();
  expect(env.executor.reassign).not.toHaveBeenCalled();
};

// ---------------------------------------------------------------------------

it('documented walkthrough: dispatches the handoff and reminders, asks for a fresh plan, then raises one escalation', async () => {
  const env = environment();
  const first = example(0), id = first.id;
  env.source(id);
  await seed(env, id, first.patch);

  const handoff = await check(env, { asOf: at('2026-03-10T09:00:00Z') });
  expect(handoff.sent).toEqual([{ id, kind: 'handoff', url: 'https://example.com/hooks/dns/1', at: '2026-03-10T09:00:00Z' }]);
  await expectDispatched(env, id);
  let back = await recordOf(env, id);
  expect(back.data.nextAction).toMatchObject({ handoff: { sentAt: '2026-03-10T09:00:00Z' }, nextCheckAt: '2026-03-10T10:00:00Z' });
  expect(back.data.nextAction.escalation.attempt).toBeUndefined();
  // A check inside the response window sends nothing.
  expect(await check(env, { asOf: at('2026-03-10T09:30:00Z') })).toMatchObject({ selected: [], sent: [], writes: [] });

  const reminder = await check(env, { asOf: at('2026-03-10T10:00:00Z') });
  expect(reminder.sent).toEqual([{ id, kind: 'reminder', url: 'https://example.com/hooks/dns/2', at: '2026-03-10T10:00:00Z' }]);
  // The plan expired at 11:00: the follow-up asks for a fresh plan and never applies the old one.
  const replan = await check(env, { asOf: at('2026-03-10T11:00:00Z') });
  expect(replan.sent).toEqual([{ id, kind: 'replan', url: 'https://example.com/hooks/dns/3', at: '2026-03-10T11:00:00Z' }]);
  expect(env.sender.calls.at(-1).text).toMatch(/Do not apply it\. .*fresh plan/);
  expect(replan.writes.at(-1)).toEqual(example(6));
  expect(env.sender.calls.map(item => [item.kind, item.channel, item.to])).toEqual([['handoff', 'Webhook', 'Sample agent'], ['reminder', 'Webhook', 'Sample agent'], ['replan', 'Webhook', 'Sample agent']]);

  // Overlapping checks at the limit: both read revision 7; exactly one escalation is raised.
  const gate = barrier(2);
  const asOf = at('2026-03-10T12:00:00Z');
  const overlapping = await Promise.all([check(env, { asOf, gate }), check(env, { asOf, gate })]);
  const escalations = overlapping.flatMap(report => report.escalations);
  expect(escalations).toHaveLength(1);
  expect(escalations[0]).toMatchObject({ owner: 'Sample owner', responsible: 'Sample agent', why: 'reminder_limit' });
  expect(escalations[0].tried.map(item => item.url)).toEqual([1, 2, 3].map(n => `https://example.com/hooks/dns/${n}`));
  expect(overlapping.flatMap(report => report.writes)).toEqual([example(7)]);
  back = await recordOf(env, id);
  expect(back.data.nextAction.escalation.escalated.key).toBe(escalationKey(id, back.data));
  expect(back.data.requestedFrom).toEqual([OWNER.principal]);
  // Repeated checks never duplicate the escalation or contact anyone again.
  for (const time of ['2026-03-10T13:00:00Z', '2026-03-12T09:00:00Z']) expect(await check(env, { asOf: at(time) })).toMatchObject({ sent: [], escalations: [], writes: [] });
  expect(env.sender.calls).toHaveLength(3);
  await untouched(env, id, 'Sample agent');
  expect(back.data.state).toBe('waiting');
});

it('a recommendation alone fails the dispatch check', async () => {
  const env = environment();
  const id = 'sample:recommend';
  env.source(id);
  await seed(env, id, { name: 'Recommend only', state: 'waiting', nextAction: { label: 'Review the sample change', responsible: 'Sample reviewer', nextCheckAt: '2026-03-10T09:00:00Z', escalation: { policy: HUMAN } } });
  at('2026-03-10T09:00:00Z');
  // A pass that only writes a recommendation is not a handoff.
  const record = await recordOf(env, id);
  await env.call('upsert_record', { id, expectedRev: record.rev, patch: { status: 'Waiting on the responsible party; contact them next.' } });
  await expect(expectDispatched(env, id)).rejects.toThrow();
  // The workflow itself dispatches it through the mock sender.
  const report = await check(env, { asOf: ms('2026-03-10T09:00:00Z') });
  expect(report.sent).toEqual([{ id, kind: 'handoff', url: 'https://example.com/hooks/dns/1', at: '2026-03-10T09:00:00Z' }]);
  await expectDispatched(env, id);
  expect(env.sender.calls[0]).toMatchObject({ channel: 'Email', to: 'Sample reviewer', kind: 'handoff' });
});

const fresh = (policy, extra = {}) => ({ name: 'Sample review', owner: 'Sample operator', state: 'waiting', nextAction: { label: 'Review the sample change', responsible: 'Sample reviewer', nextCheckAt: '2026-03-10T09:00:00Z', escalation: { policy, ...extra } } });

it.each([
  ['the channel is unavailable', { unavailable: ['Email'] }, 'channel_unavailable', '2026-03-10T10:00:00Z', /Email is unavailable/],
  ['contact is not authorized', { authorized: [] }, 'not_authorized', '2026-03-11T09:00:00Z', /not authorized/],
])('states the blocker and schedules review without sending when %s', async (_, options, reason, nextCheckAt, status) => {
  const env = environment(options);
  const id = 'sample:review';
  env.source(id);
  await seed(env, id, fresh(HUMAN));
  const report = await check(env, { asOf: at('2026-03-10T09:00:00Z') });
  expect(report).toMatchObject({ sent: [], escalations: [], blocked: [{ id, reason }] });
  expect(env.sender.calls).toEqual([]);
  const back = await recordOf(env, id);
  expect(back.data.status).toMatch(status);
  expect(back.data.nextAction).toMatchObject({ nextCheckAt });
  expect(back.data.nextAction.handoff).toBeUndefined();
});

it('keeps failed and unconfirmed sends pending or failed, without a response clock or a counted reminder', async () => {
  const env = environment({ outcomes: ['failed', 'lost', 'unknown'] });
  const id = 'sample:review';
  env.source(id);
  await seed(env, id, fresh(HUMAN));
  const failed = await check(env, { asOf: at('2026-03-10T09:00:00Z') });
  expect(failed.sent).toEqual([]);
  expect(failed.failed).toEqual([{ id, kind: 'handoff', recovery: expect.stringMatching(/Email rejected the handoff \(HTTP 503\); resend at the next check/) }]);
  let back = await recordOf(env, id);
  expect(back.data.nextAction.handoff).toBeUndefined();
  expect(back.data.nextAction.escalation.attempt).toMatchObject({ kind: 'handoff', outcome: 'failed' });
  expect(back.data.nextAction).toMatchObject({ nextCheckAt: '2026-03-10T10:00:00Z' });

  // Lost in a timeout: unconfirmed, still pending, no clock.
  const lost = await check(env, { asOf: at('2026-03-10T10:00:00Z') });
  expect(lost.unconfirmed).toEqual([{ id, kind: 'handoff', recovery: expect.stringMatching(/Delivery unconfirmed/) }]);
  back = await recordOf(env, id);
  expect(back.data.nextAction.handoff).toBeUndefined();
  expect(back.data.nextAction.escalation.attempt).toMatchObject({ outcome: 'pending' });
  // An immediate rerun does not resend.
  expect((await check(env, { asOf: at('2026-03-10T10:30:00Z') })).sent).toEqual([]);
  expect(env.sender.calls).toHaveLength(2);

  // The thread shows no message: the next check sends again; this one times out but arrives.
  const ambiguous = await check(env, { asOf: at('2026-03-10T11:00:00Z') });
  expect(ambiguous.unconfirmed).toHaveLength(1);
  expect(env.sender.calls).toHaveLength(3);
  // Reconciled from the thread before any retry: recorded as sent, with its message link.
  const reconciled = await check(env, { asOf: at('2026-03-10T12:00:00Z') });
  expect(env.sender.calls).toHaveLength(3);
  expect(reconciled.sent).toEqual([{ id, kind: 'handoff', url: 'https://example.com/hooks/dns/3', at: '2026-03-10T11:00:00Z' }]);
  back = await recordOf(env, id);
  expect(back.data.nextAction).toMatchObject({ handoff: { sentAt: '2026-03-10T11:00:00Z' }, nextCheckAt: '2026-03-11T11:00:00Z' });
  expect(back.data.nextAction.escalation.attempt).toBeUndefined();
  expect(back.data.nextAction.escalation.reminders).toBeUndefined();
});

it('distinguishes no response from acknowledged work that misses its result checkpoint', async () => {
  const env = environment({ base: 'https://example.com/mail/review' });
  const id = 'sample:review';
  const source = env.source(id);
  await seed(env, id, fresh(HUMAN, { checkpoint: { kind: 'result', dueAt: '2026-03-13T09:00:00Z' } }));
  await check(env, { asOf: at('2026-03-10T09:00:00Z') });
  source.messages.push({ kind: 'acknowledgement', at: '2026-03-10T15:00:00Z', url: 'https://example.com/mail/review/ack' });
  const acknowledged = await check(env, { asOf: at('2026-03-11T09:00:00Z') });
  expect(acknowledged.sent).toEqual([]);
  let back = await recordOf(env, id);
  expect(back.data.nextAction).toMatchObject({ acceptance: { confirmedAt: '2026-03-10T15:00:00Z' }, nextCheckAt: '2026-03-13T09:00:00Z' });
  // No non-response reminders while the checkpoint is ahead.
  expect(await check(env, { asOf: at('2026-03-12T09:00:00Z') })).toMatchObject({ sent: [], writes: [] });
  // Missed checkpoint: two follow-ups, then one escalation.
  for (const [time, n] of [['2026-03-13T09:00:00Z', 2], ['2026-03-14T09:00:00Z', 3]]) {
    const report = await check(env, { asOf: at(time) });
    expect(report.sent).toEqual([{ id, kind: 'checkpoint', url: `https://example.com/mail/review/${n}`, at: time }]);
  }
  await expectDispatched(env, id, 'checkpoint');
  const escalated = await check(env, { asOf: at('2026-03-15T09:00:00Z') });
  expect(escalated.escalations).toEqual([expect.objectContaining({ why: 'reminder_limit', decision: expect.stringMatching(/result checkpoint at 2026-03-13T09:00:00Z was missed; 2 follow-up\(s\) sent/) })]);
  expect(env.sender.calls.map(item => item.kind)).toEqual(['handoff', 'checkpoint', 'checkpoint']);
  back = await recordOf(env, id);
  expect(back.data.nextAction.acceptance.confirmedAt).toBe('2026-03-10T15:00:00Z');
  await untouched(env, id, 'Sample reviewer');
});

it('records a reported blocker and escalates only the decision the owner must make', async () => {
  const env = environment({ base: 'https://example.com/mail/review' });
  const id = 'sample:review';
  const source = env.source(id);
  await seed(env, id, fresh(HUMAN));
  await check(env, { asOf: at('2026-03-10T09:00:00Z') });
  source.messages.push({ kind: 'blocker', at: '2026-03-10T12:00:00Z', url: 'https://example.com/mail/review/blocked', reason: 'The sample bucket is read-only', nextStep: 'Sample reviewer requests write access' });
  const recorded = await check(env, { asOf: at('2026-03-11T09:00:00Z') });
  expect(recorded).toMatchObject({ sent: [], escalations: [] });
  let back = await recordOf(env, id);
  expect(back.data.status).toBe('Blocked: The sample bucket is read-only. Next: Sample reviewer requests write access.');
  expect(back.data.nextAction.escalation.blocker).toMatchObject({ reason: 'The sample bucket is read-only', nextStep: 'Sample reviewer requests write access' });
  // A blocker is a response: no non-response reminders follow.
  expect(await check(env, { asOf: at('2026-03-14T09:00:00Z') })).toMatchObject({ sent: [], escalations: [] });

  source.messages.push({ kind: 'blocker', at: '2026-03-14T10:00:00Z', url: 'https://example.com/mail/review/decide', reason: 'Write access needs owner approval', decision: 'Approve write access to the sample bucket for Sample reviewer, or drop the task' });
  // Overlapping checks raise one escalation with the owner-only decision.
  const gate = barrier(2), asOf = at('2026-03-14T11:00:00Z');
  const reports = await Promise.all([check(env, { asOf, gate }), check(env, { asOf, gate })]);
  expect(reports.flatMap(report => report.escalations)).toEqual([expect.objectContaining({ why: 'blocker', decision: 'Approve write access to the sample bucket for Sample reviewer, or drop the task' })]);
  back = await recordOf(env, id);
  expect(back.data.requestedFrom).toEqual([OWNER.principal]);
  expect(back.data.nextAction.escalation.blocker.reason).toBe('Write access needs owner approval');
  expect(env.sender.calls.map(item => item.kind)).toEqual(['handoff']);
  await untouched(env, id, 'Sample reviewer');
});

it('honors the deadline vs reminder limit, and human vs agent policies, from each action’s own policy', async () => {
  const env = environment({ base: 'https://example.com/out' });
  const ids = { human: 'sample:human', agent: 'sample:agent', both: 'sample:both' };
  for (const id of Object.values(ids)) env.source(id);
  await seed(env, ids.human, fresh(HUMAN));
  await seed(env, ids.agent, fresh({ ...AGENT, responseMinutes: 15, reminderLimit: undefined, timeLimitMinutes: 60 }));
  await seed(env, ids.both, fresh({ ...HUMAN, timeLimitMinutes: 1800 }));
  await check(env, { asOf: at('2026-03-10T09:00:00Z') });
  const sentTo = report => report.sent.map(item => [item.id, item.kind]);
  // 15 minutes: only the agent's window has ended.
  expect(sentTo(await check(env, { asOf: at('2026-03-10T09:15:00Z') }))).toEqual([[ids.agent, 'reminder']]);
  // The agent's time limit (60 minutes) is reached before any reminder limit.
  const agentLimit = await check(env, { asOf: at('2026-03-10T10:00:00Z') });
  expect(agentLimit.escalations.map(item => [item.id, item.why])).toEqual([[ids.agent, 'time_limit']]);
  // One day: the human reminders are due; no human deadline was applied to the agent or vice versa.
  expect(sentTo(await check(env, { asOf: at('2026-03-11T09:00:00Z') }))).toEqual([[ids.both, 'reminder'], [ids.human, 'reminder']]);
  // The 1800-minute time limit comes before the second reminder for `both`.
  const both = await check(env, { asOf: at('2026-03-11T15:00:00Z') });
  expect(both.escalations.map(item => [item.id, item.why])).toEqual([[ids.both, 'time_limit']]);
  expect(sentTo(await check(env, { asOf: at('2026-03-12T09:00:00Z') }))).toEqual([[ids.human, 'reminder']]);
  const human = await check(env, { asOf: at('2026-03-13T09:00:00Z') });
  expect(human.escalations.map(item => [item.id, item.why])).toEqual([[ids.human, 'reminder_limit']]);
  // The task due date never triggered anything, and each action escalated exactly once.
  const all = await check(env, { asOf: at('2026-03-20T09:00:00Z') });
  expect(all).toMatchObject({ sent: [], escalations: [] });
  for (const id of Object.values(ids)) await untouched(env, id, 'Sample reviewer');
});

it('reconciles an expired infrastructure plan whose change already happened, without contact or execution', async () => {
  const env = environment();
  const first = example(0), id = first.id;
  const source = env.source(id);
  await seed(env, id, first.patch);
  await check(env, { asOf: at('2026-03-10T09:00:00Z') });
  // Authoritative state shows the change was applied before the plan expired.
  source.messages.push({ kind: 'completed', at: '2026-03-10T09:40:00Z', url: 'https://example.com/state/dns/applied' });
  const report = await check(env, { asOf: at('2026-03-10T12:00:00Z') });
  expect(report).toMatchObject({ sent: [], escalations: [], reconciled: [id] });
  const back = await recordOf(env, id);
  expect(back.data).toMatchObject({ state: 'done', nextAction: null, links: { evidence: [{ label: 'Change evidence', url: 'https://example.com/state/dns/applied' }] } });
  expect(env.sender.calls.map(item => item.kind)).toEqual(['handoff']);
  expect(await check(env, { asOf: at('2026-03-11T12:00:00Z') })).toMatchObject({ selected: [], writes: [] });
  expect(env.executor.apply).not.toHaveBeenCalled();
});

it('a replacement plan gets its own policy; stale escalation for the superseded action is suppressed', async () => {
  const env = environment();
  const first = example(0), id = first.id;
  env.source(id);
  await seed(env, id, first.patch);
  for (const time of ['09:00', '10:00', '11:00', '12:00']) await check(env, { asOf: at(`2026-03-10T${time}:00Z`) });
  let back = await recordOf(env, id);
  const oldKey = back.data.nextAction.escalation.escalated.key;
  // The owner asks for a fresh plan with a new expiry and a human-style policy; the old request is cleared.
  const renewed = { label: 'Apply the sample DNS change (renewed plan)', responsible: 'Sample agent', nextCheckAt: '2026-03-10T14:00:00Z', escalation: { policy: { ...AGENT, responseMinutes: 120, reminderLimit: 1 }, planExpiresAt: '2026-03-11T14:00:00Z' } };
  await env.call('upsert_record', { id, expectedRev: back.rev, patch: { status: 'Fresh plan requested.', waitingOn: null, requestedFrom: [], nextAction: renewed } });
  back = await recordOf(env, id);
  expect(escalationKey(id, back.data)).not.toBe(oldKey);

  const handoff = await check(env, { asOf: at('2026-03-10T14:00:00Z') });
  expect(handoff.sent).toEqual([{ id, kind: 'handoff', url: 'https://example.com/hooks/dns/4', at: '2026-03-10T14:00:00Z' }]);
  // The old action's limit does not carry over: the renewed plan has its own window and limit.
  expect(await check(env, { asOf: at('2026-03-10T15:00:00Z') })).toMatchObject({ sent: [], escalations: [] });
  expect((await check(env, { asOf: at('2026-03-10T16:00:00Z') })).sent.map(item => item.kind)).toEqual(['reminder']);
  const escalated = await check(env, { asOf: at('2026-03-10T18:00:00Z') });
  expect(escalated.escalations).toEqual([expect.objectContaining({ why: 'reminder_limit', key: escalationKey(id, back.data) })]);
  expect(escalated.escalations[0].tried.map(item => item.url)).toEqual(['https://example.com/hooks/dns/4', 'https://example.com/hooks/dns/5']);

  // Completing the action suppresses every later alert.
  back = await recordOf(env, id);
  await env.call('upsert_record', { id, expectedRev: back.rev, patch: { state: 'done', nextAction: null, requestedFrom: [] } });
  expect(await check(env, { asOf: at('2026-03-20T09:00:00Z') })).toMatchObject({ selected: [], sent: [], escalations: [], writes: [] });
});

it('linked records of one commitment raise a single escalation; missing policy, pause and no-contact never trigger contact', async () => {
  const env = environment({ base: 'https://example.com/mail/shared', noContact: { 'Sample builder': '2026-03-20T00:00:00Z' } });
  env.source('sample-rollout');
  for (const id of ['sample:paused', 'sample:quiet', 'sample:legacy']) env.source(id);
  const shared = { policy: { ...HUMAN, reminderLimit: 0 }, commitment: 'sample-rollout' };
  for (const id of ['sample:rollout-web', 'sample:rollout-api']) await seed(env, id, fresh(HUMAN, shared));
  await seed(env, 'sample:legacy', { name: 'No policy', state: 'waiting', nextAction: { label: 'Review the sample change', responsible: 'Sample reviewer', nextCheckAt: '2026-03-10T09:00:00Z' } });
  await seed(env, 'sample:paused', { ...fresh(HUMAN), state: 'paused' });
  await seed(env, 'sample:quiet', { ...fresh(HUMAN), nextAction: { ...fresh(HUMAN).nextAction, responsible: 'Sample builder' } });
  const first = await check(env, { asOf: at('2026-03-10T09:00:00Z') });
  expect(first.sent.map(item => item.id)).toEqual(['sample:rollout-api']);
  expect(env.sender.calls[0].records).toEqual(['sample:rollout-api', 'sample:rollout-web']);
  expect(first.covered).toEqual([{ id: 'sample:rollout-web', anchor: 'sample:rollout-api' }]);
  expect(first.missingPolicy).toEqual(['sample:legacy']);
  expect(first.held).toEqual([{ id: 'sample:paused', reason: 'paused' }, { id: 'sample:quiet', reason: 'no_contact' }]);
  expect((await recordOf(env, 'sample:quiet')).data.nextAction.nextCheckAt).toBe('2026-03-20T00:00:00Z');
  // Missing policy is reported, never written or contacted.
  expect(first.writes.some(item => item.id === 'sample:legacy' || item.id === 'sample:paused')).toBe(false);

  const later = await check(env, { asOf: at('2026-03-11T09:00:00Z') });
  expect(later.escalations).toEqual([expect.objectContaining({ id: 'sample:rollout-api', why: 'reminder_limit', records: ['sample:rollout-api', 'sample:rollout-web'] })]);
  expect(later.missingPolicy).toEqual(['sample:legacy']);
  const again = await check(env, { asOf: at('2026-03-11T10:00:00Z') });
  expect(again.escalations).toEqual([]);
  expect((await recordOf(env, 'sample:rollout-web')).data.requestedFrom).toBeUndefined();
  expect(env.sender.calls.map(item => item.to)).toEqual(['Sample reviewer']);
  expect((await recordOf(env, 'sample:legacy')).rev).toBe(1);
  expect((await recordOf(env, 'sample:paused')).rev).toBe(1);
});
