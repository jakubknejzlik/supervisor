import { expect, it } from 'vitest';
import { escalationState, nextActionFollowUp, validateNextAction } from '@supervisor/core/next-action';
import { commitmentGroups, decisionOf, escalationKey, escalationRequest, escalationStep, retireEscalation } from '@supervisor/core/escalation';

const MIN = 60 * 1000;
const T0 = '2026-03-10T09:00:00Z';
const at = minutes => Date.parse(T0) + minutes * MIN;
const iso = minutes => new Date(at(minutes)).toISOString().replace('.000Z', 'Z');
const owner = { label: 'Sample owner', principal: { email: 'owner@example.com' } };
const human = { party: 'human', channel: 'Email', owner, responseMinutes: 1440, reminderLimit: 2 };
const agent = { party: 'agent', channel: 'Webhook', owner, responseMinutes: 15, timeLimitMinutes: 60 };
const link = (label, n) => [{ label, url: `https://example.com/thread/${n}` }];
const handoff = { sentAt: T0, evidence: link('Handoff', 1) };
const record = (escalation, extra = {}) => ({ state: 'waiting', nextAction: { label: 'Review the sample change', responsible: 'Sample reviewer', handoff, ...extra, escalation } });
const open = { readable: true };
const allowed = { authorized: true, available: true };
const step = (data, minutes, evidence = open, contact = allowed) => escalationStep({ id: 'sample:task', data, asOf: at(minutes), evidence, contact });

it('validates the per-action policy strictly and keeps older nextAction shapes valid', () => {
  const full = {
    policy: { ...human, timeLimitMinutes: 4320 }, commitment: 'sample-commitment', planExpiresAt: T0,
    checkpoint: { kind: 'result', dueAt: T0 },
    reminders: [{ kind: 'reminder', sentAt: T0, evidence: link('Reminder', 2) }],
    attempt: { kind: 'reminder', startedAt: T0, outcome: 'failed', recovery: 'Resend once Email accepts messages.' },
    blocker: { reportedAt: T0, reason: 'Waiting for access', evidence: link('Blocker', 3), nextStep: 'Request access', decision: 'Grant access or drop the task' },
    escalated: { key: 'k', at: T0, why: 'blocker', decision: 'Grant access or drop the task', requested: owner.principal, waitingOn: 'Sample owner: decide', priorWaitingOn: null },
  };
  expect(escalationState.parse(full)).toEqual(full);
  for (const value of [{ label: 'x', escalation: full }, { label: 'x', escalation: null }, { label: 'x', escalation: {} }, { label: 'x' }]) expect(() => validateNextAction(value)).not.toThrow();
  const invalid = [
    { policy: { ...human, reminderLimit: undefined } }, // neither limit
    { policy: { ...agent, responseMinutes: undefined } }, // no default deadline
    { policy: { ...agent, responseMinutes: 0 } }, { policy: { ...agent, timeLimitMinutes: 1.5 } }, { policy: { ...human, reminderLimit: 21 } },
    { policy: { ...agent, party: 'webhook' } }, { policy: { ...agent, owner: { label: 'Sample owner' } } }, { policy: { ...agent, extra: true } },
    { attempt: { kind: 'reminder', startedAt: T0, outcome: 'sent', recovery: 'x' } }, // a confirmed send is a reminder, not an attempt
    { attempt: { kind: 'reminder', startedAt: T0, outcome: 'failed', recovery: ' ' } },
    { reminders: [{ kind: 'reminder', sentAt: T0, evidence: [] }] }, // no message reference
    { reminders: [{ kind: 'reminder', sentAt: T0 }] },
    { blocker: { reportedAt: T0, reason: 'x', evidence: [] } },
    { escalated: { key: 'k', at: T0, why: 'reassigned', decision: 'x' } },
    { escalated: { key: 'k', at: T0, why: 'blocker', decision: 'x' } }, // must say what it requested
    { checkpoint: { kind: 'progress', dueAt: '2026-03-10' } },
    { approved: true },
  ];
  for (const escalation of invalid) {
    expect(nextActionFollowUp.safeParse({ label: 'x', escalation }).success, JSON.stringify(escalation)).toBe(false);
    expect(() => validateNextAction({ label: 'x', escalation })).toThrow();
  }
});

it('correlates by commitment and current action, so replaced actions and renewed plans get a new key', () => {
  const base = record({ policy: agent, commitment: 'shared' });
  expect(escalationKey('sample:a', base)).toBe(escalationKey('sample:b', base));
  expect(escalationKey('sample:a', record({ policy: agent }))).not.toBe(escalationKey('sample:b', record({ policy: agent })));
  expect(escalationKey('sample:a', base)).not.toBe(escalationKey('sample:a', { ...base, nextAction: { ...base.nextAction, label: 'Replacement plan' } }));
  expect(escalationKey('sample:a', base)).not.toBe(escalationKey('sample:a', { ...base, nextAction: { ...base.nextAction, responsible: 'Sample builder' } }));
  expect(escalationKey('sample:a', record({ policy: agent, planExpiresAt: iso(60) }))).not.toBe(escalationKey('sample:a', record({ policy: agent, planExpiresAt: iso(120) })));
});

it('never contacts without a policy, while paused, without evidence or for completed work', () => {
  const noPolicy = { state: 'waiting', nextAction: { label: 'Review', responsible: 'Sample reviewer', handoff } };
  expect(step(noPolicy, 10000)).toEqual({ type: 'policy_missing' });
  expect(step(record({ policy: undefined }), 10000)).toEqual({ type: 'policy_missing' });
  // An invalid stored policy (for example one written before validation) counts as missing.
  expect(step(record({ policy: { ...agent, responseMinutes: undefined } }), 10000)).toEqual({ type: 'policy_missing' });
  expect(step({ ...record({ policy: agent }), state: 'paused' }, 10000)).toEqual({ type: 'hold', reason: 'paused' });
  expect(step({ ...record({ policy: agent }), state: 'done' }, 10000)).toEqual({ type: 'none', reason: 'done' });
  expect(step(record({ policy: agent }), 10000, { readable: false })).toEqual({ type: 'review', reason: 'evidence_unavailable', nextCheckAt: iso(10060) });
  const completed = { at: iso(30), url: 'https://example.com/state/applied' };
  expect(step(record({ policy: agent }), 10000, { readable: true, completed })).toEqual({ type: 'reconcile', evidence: completed });
  expect(step(record({ policy: agent }), 120, open, { authorized: true, available: true, quietUntil: iso(600) })).toEqual({ type: 'hold', reason: 'no_contact', until: iso(600) });
});

it('applies each policy’s own deadline: an agent webhook window never borrows a human email window', () => {
  // 20 minutes after the handoff: the agent's 15-minute window has ended; the human's day has not.
  expect(step(record({ policy: agent }), 20)).toEqual({ type: 'send', kind: 'reminder', to: 'Sample reviewer', channel: 'Webhook', limitAt: iso(60) });
  expect(step(record({ policy: human }), 20)).toEqual({ type: 'wait', until: iso(1440), reason: 'response_window' });
  expect(step(record({ policy: human }), 1440)).toMatchObject({ type: 'send', kind: 'reminder', channel: 'Email', limitAt: null });
  // No confirmed handoff yet: the handoff itself is due and no response clock runs.
  const fresh = { state: 'waiting', nextAction: { label: 'Review', responsible: 'Sample reviewer', escalation: { policy: human } } };
  expect(step(fresh, 100000)).toEqual({ type: 'send', kind: 'handoff', to: 'Sample reviewer', channel: 'Email', limitAt: null });
});

it('escalates on the reminder limit, the time limit or whichever comes first', () => {
  const sent = n => Array.from({ length: n }, (_, i) => ({ kind: 'reminder', sentAt: iso(1440 * (i + 1)), evidence: link('Reminder', i + 2) }));
  // Reminder limit only: two reminders, then escalation once the second window ends.
  expect(step(record({ policy: human, reminders: sent(1) }), 2880)).toMatchObject({ type: 'send', kind: 'reminder' });
  expect(step(record({ policy: human, reminders: sent(2) }), 4319)).toMatchObject({ type: 'wait', reason: 'response_window' });
  const limited = step(record({ policy: human, reminders: sent(2) }), 4320);
  expect(limited).toMatchObject({ type: 'escalate', why: 'reminder_limit', owner, responsible: 'Sample reviewer' });
  expect(limited.tried.map(item => item.kind)).toEqual(['handoff', 'reminder', 'reminder']);
  expect(limited.decision).toMatch(/no response since the handoff at 2026-03-10T09:00:00Z; 2 reminder\(s\) sent/);
  // Time limit only: escalates at the deadline even inside a response window.
  expect(step(record({ policy: agent, reminders: [] }), 59)).toMatchObject({ type: 'send', kind: 'reminder' });
  expect(step(record({ policy: agent, reminders: [{ kind: 'reminder', sentAt: iso(50), evidence: link('Reminder', 2) }] }), 60)).toMatchObject({ type: 'escalate', why: 'time_limit' });
  // Both: whichever is reached first.
  const both = { ...human, timeLimitMinutes: 2000 };
  expect(step(record({ policy: both, reminders: sent(1) }), 2000)).toMatchObject({ type: 'escalate', why: 'time_limit' });
  expect(step(record({ policy: { ...human, reminderLimit: 0, timeLimitMinutes: 2000 } }), 1440)).toMatchObject({ type: 'escalate', why: 'reminder_limit' });
  // The task due date plays no part.
  expect(step({ ...record({ policy: human }), dueDate: '2026-03-01' }, 20)).toMatchObject({ type: 'wait', reason: 'response_window' });
  // Already escalated for this key: nothing more.
  const data = record({ policy: human, reminders: sent(2) });
  const escalated = { ...data, nextAction: { ...data.nextAction, escalation: { ...data.nextAction.escalation, escalated: { key: escalationKey('sample:task', data), at: iso(4320), why: 'reminder_limit', decision: 'x', requested: null, waitingOn: 'Sample owner: decide', priorWaitingOn: null } } } };
  expect(step(escalated, 9000)).toEqual({ type: 'wait', until: null, reason: 'escalated' });
});

it('distinguishes no response, acknowledged work with a missed checkpoint, and reported blockers', () => {
  const acknowledgement = { at: iso(30), url: 'https://example.com/thread/ack' };
  expect(step(record({ policy: human }), 40, { readable: true, acknowledgement })).toEqual({ type: 'record_acknowledgement', acknowledgement });
  const acceptance = { confirmedAt: iso(30), evidence: [{ label: 'Acknowledgement', url: acknowledgement.url }] };
  const checkpoint = { kind: 'result', dueAt: iso(2000) };
  // Acknowledged: no more non-response reminders, even long after the window.
  expect(step(record({ policy: human }, { acceptance }), 10000)).toEqual({ type: 'wait', until: null, reason: 'responded' });
  expect(step(record({ policy: human, checkpoint }, { acceptance }), 1999)).toEqual({ type: 'wait', until: checkpoint.dueAt, reason: 'checkpoint' });
  expect(step(record({ policy: human, checkpoint }, { acceptance }), 2000)).toMatchObject({ type: 'send', kind: 'checkpoint' });
  const followed = [1, 2].map(n => ({ kind: 'checkpoint', sentAt: iso(2000 + (n - 1) * 1440), evidence: link('Checkpoint', n + 10) }));
  const missed = step(record({ policy: human, checkpoint, reminders: followed }, { acceptance }), 2000 + 2880);
  expect(missed).toMatchObject({ type: 'escalate', why: 'reminder_limit' });
  expect(missed.decision).toMatch(/result checkpoint at .* was missed; 2 follow-up\(s\) sent/);
  // Expired plan after a missed checkpoint: fresh-plan requests count toward the reminder limit.
  const expired = { policy: human, checkpoint, planExpiresAt: iso(1000) };
  expect(step(record(expired, { acceptance }), 2000)).toMatchObject({ type: 'send', kind: 'replan', limitAt: null });
  const replans = n => Array.from({ length: n }, (_, i) => ({ kind: 'replan', sentAt: iso(2000 + i * 1440), evidence: link('Replan', i + 20) }));
  expect(step(record({ ...expired, reminders: replans(1) }, { acceptance }), 3439)).toEqual({ type: 'wait', until: iso(3440), reason: 'response_window' });
  expect(step(record({ ...expired, reminders: replans(1) }, { acceptance }), 3440)).toMatchObject({ type: 'send', kind: 'replan' });
  expect(step(record({ ...expired, reminders: replans(2) }, { acceptance }), 4879)).toEqual({ type: 'wait', until: iso(4880), reason: 'response_window' });
  const replanLimited = step(record({ ...expired, reminders: replans(2) }, { acceptance }), 4880);
  expect(replanLimited).toMatchObject({ type: 'escalate', why: 'reminder_limit', responsible: 'Sample reviewer' });
  expect(replanLimited.tried.map(item => item.kind)).toEqual(['handoff', 'replan', 'replan']);
  expect(replanLimited.decision).toMatch(/result checkpoint at .* was missed; 2 follow-up\(s\) sent/);
  // A fresh-plan request sent before the acknowledgement does not count toward the checkpoint limit.
  const early = [{ kind: 'replan', sentAt: iso(10), evidence: link('Replan', 30) }, ...replans(1)];
  expect(step(record({ ...expired, reminders: early }, { acceptance }), 3440)).toMatchObject({ type: 'send', kind: 'replan' });
  // Progress reported after acknowledgement meets the checkpoint.
  expect(step(record({ policy: human, checkpoint }, { acceptance }), 3000, { readable: true, progress: { at: iso(1900), url: 'https://example.com/thread/result' } })).toEqual({ type: 'wait', until: null, reason: 'responded' });

  const blocker = { at: iso(100), url: 'https://example.com/thread/blocked', reason: 'No access to the sample bucket', nextStep: 'Ask for access' };
  expect(step(record({ policy: human }), 200, { readable: true, blocker })).toEqual({ type: 'record_blocker', blocker });
  const decision = { ...blocker, decision: 'Grant Sample reviewer access to the sample bucket, or drop the task' };
  expect(step(record({ policy: human }), 200, { readable: true, blocker: decision })).toMatchObject({ type: 'escalate', why: 'blocker', decision: decision.decision, blocker: decision });
  // A recorded blocker counts as a response: no non-response reminders.
  const recorded = { reportedAt: blocker.at, reason: blocker.reason, evidence: [{ label: 'Blocker', url: blocker.url }] };
  expect(step(record({ policy: human, blocker: recorded }), 10000, { readable: true, blocker })).toEqual({ type: 'wait', until: null, reason: 'responded' });
});

it('never counts failed or unconfirmed sends and states blockers instead of sending', () => {
  const pending = { kind: 'reminder', startedAt: iso(1440), outcome: 'pending', recovery: 'Delivery unconfirmed; reread the thread.' };
  const delivered = { at: iso(1440), url: 'https://example.com/thread/9' };
  expect(step(record({ policy: human, attempt: pending }), 1500, { readable: true, delivered })).toEqual({ type: 'confirm_attempt', kind: 'reminder', delivered });
  // Not delivered: the reminder is still due and the count is unchanged.
  expect(step(record({ policy: human, attempt: { ...pending, outcome: 'failed' } }), 1500)).toMatchObject({ type: 'send', kind: 'reminder' });
  expect(step(record({ policy: human, attempt: pending }), 1500, { readable: true, delivered: { ...delivered, at: iso(1000) } })).toMatchObject({ type: 'send', kind: 'reminder' });
  expect(step(record({ policy: human }), 1440, open, { authorized: false, available: true })).toEqual({ type: 'review', reason: 'not_authorized', nextCheckAt: iso(2880) });
  expect(step(record({ policy: human }), 1440, open, { authorized: true, available: false })).toEqual({ type: 'review', reason: 'channel_unavailable', nextCheckAt: iso(1500) });
  // An expired plan is never applied: the follow-up asks for a fresh plan.
  expect(step(record({ policy: human, planExpiresAt: iso(100) }), 1440)).toMatchObject({ type: 'send', kind: 'replan' });
});

it('picks the same anchor from all records of a commitment, whichever of them are due or inserted first', () => {
  const linked = id => ({ id, data: record({ policy: agent, commitment: 'sample-plan' }) });
  const ids = ['sample:plan-6', 'sample:plan-2', 'sample:plan-1', 'sample:plan-5', 'sample:plan-4', 'sample:plan-3'];
  const forward = commitmentGroups(ids.map(linked));
  expect(commitmentGroups([...ids].reverse().map(linked))).toEqual(forward);
  expect(forward).toEqual(new Map([['sample-plan', ['sample:plan-1', 'sample:plan-2', 'sample:plan-3', 'sample:plan-4', 'sample:plan-5', 'sample:plan-6']]]));
  // Records found twice (selected and linked) count once; done and paused records never anchor.
  const done = { id: 'sample:plan-0', data: { ...record({ policy: agent, commitment: 'sample-plan' }), state: 'done' } };
  const paused = { id: 'sample:plan-00', data: { ...record({ policy: agent, commitment: 'sample-plan' }), state: 'paused' } };
  expect(commitmentGroups([done, paused, ...ids.map(linked), linked('sample:plan-1')]).get('sample-plan')[0]).toBe('sample:plan-1');
  // A distinct commitment of the same responsible party is its own group; without a commitment the record is.
  const other = { id: 'sample:other', data: record({ policy: agent, commitment: 'sample-other' }) };
  const alone = { id: 'sample:alone', data: record({ policy: agent }) };
  expect([...commitmentGroups([linked('sample:plan-2'), other, alone]).entries()]).toEqual([['sample-plan', ['sample:plan-2']], ['sample-other', ['sample:other']], ['sample:alone', ['sample:alone']]]);
  // Binary (UTF-8) order, as in the store.
  expect(commitmentGroups([linked('sample:\u{1F600}'), linked('sample:\uFF61')]).get('sample-plan')).toEqual(['sample:\uFF61', 'sample:\u{1F600}']);
  // A replacement plan on the anchor that keeps `commitment` keeps the anchor while the others hold the original plan.
  const replaced = { id: 'sample:plan-1', data: { state: 'waiting', requestedFrom: [owner.principal], nextAction: { label: 'Choose the sample window', responsible: 'User', escalation: { commitment: 'sample-plan' } } } };
  expect(commitmentGroups([replaced, ...ids.slice(0, 2).map(linked)]).get('sample-plan')).toEqual(['sample:plan-1', 'sample:plan-2', 'sample:plan-6']);
  // Dropping it would split the commitment and promote a record that still holds the expired plan.
  const dropped = { ...replaced, data: { ...replaced.data, nextAction: { label: 'Choose the sample window', responsible: 'User' } } };
  expect(commitmentGroups([dropped, ...ids.slice(0, 2).map(linked)]).get('sample-plan')).toEqual(['sample:plan-2', 'sample:plan-6']);
});

it('retires only the request its escalation added, keeping other outstanding requests', () => {
  const reviewer = { email: 'reviewer@example.com' };
  const escalate = data => {
    const request = escalationRequest(data, owner, 'decide how to proceed');
    const next = { ...data, requestedFrom: request.requestedFrom, waitingOn: request.waitingOn };
    next.nextAction = { ...data.nextAction, escalation: { ...data.nextAction.escalation, escalated: { key: 'k', at: T0, why: 'reminder_limit', decision: 'x', ...request.escalated } } };
    expect(() => validateNextAction(next.nextAction)).not.toThrow();
    return next;
  };
  // Nothing else outstanding: the escalation's request is the only one, and it goes.
  const plain = escalate(record({ policy: human }));
  expect(plain).toMatchObject({ requestedFrom: [owner.principal], waitingOn: 'Sample owner: decide how to proceed' });
  expect(retireEscalation(plain)).toEqual({ requestedFrom: [], waitingOn: null, outstanding: false });
  // Another principal's question stays.
  const other = escalate({ ...record({ policy: human }), requestedFrom: [reviewer], waitingOn: 'Sample reviewer: confirm the budget' });
  expect(other).toMatchObject({ requestedFrom: [reviewer, owner.principal], waitingOn: 'Sample reviewer: confirm the budget; Sample owner: decide how to proceed' });
  expect(retireEscalation(other)).toEqual({ requestedFrom: [reviewer], waitingOn: 'Sample reviewer: confirm the budget', outstanding: true });
  // The same principal with a different question: still asked afterwards.
  const same = escalate({ ...record({ policy: human }), requestedFrom: [{ email: 'OWNER@example.com' }], waitingOn: 'Sample owner: approve the window' });
  expect(same.nextAction.escalation.escalated.requested).toBeNull();
  expect(retireEscalation(same)).toEqual({ requestedFrom: [owner.principal], waitingOn: 'Sample owner: approve the window', outstanding: true });
  // A waitingOn rewritten after the escalation is left alone; a subject principal is not an email principal.
  expect(retireEscalation({ ...plain, waitingOn: 'Sample owner: a newer question' }).waitingOn).toBe('Sample owner: a newer question');
  const subject = { issuer: 'https://access.example.com', sub: 'owner', email: 'owner@example.com' };
  expect(retireEscalation({ ...plain, requestedFrom: [subject, owner.principal] }).requestedFrom).toEqual([subject]);
  // Without an escalation nothing is retired.
  expect(retireEscalation({ ...record({ policy: human }), requestedFrom: [reviewer], waitingOn: 'q' })).toEqual({ requestedFrom: [reviewer], waitingOn: 'q', outstanding: true });
});

it('retires the replacement plan’s user decision recorded on the anchor, keeping unrelated requests', () => {
  const user = { label: 'User', principal: { email: 'user@example.com' } };
  const reviewer = { email: 'reviewer@example.com' };
  const base = { state: 'waiting', requestedFrom: [reviewer], waitingOn: 'Sample reviewer: confirm the sample budget' };
  const request = escalationRequest(base, user, 'choose the sample window');
  const decided = { ...base, requestedFrom: request.requestedFrom, waitingOn: request.waitingOn, nextAction: { label: 'Choose the sample window', responsible: 'User', request: request.escalated, escalation: { commitment: 'sample-plan' } } };
  expect(() => validateNextAction(decided.nextAction)).not.toThrow();
  expect(decisionOf(decided)).toEqual({ requested: user.principal, waitingOn: 'Sample reviewer: confirm the sample budget; User: choose the sample window', priorWaitingOn: 'Sample reviewer: confirm the sample budget' });
  expect(retireEscalation(decided)).toEqual({ requestedFrom: [reviewer], waitingOn: 'Sample reviewer: confirm the sample budget', outstanding: true });
  // The user was already asked something else: that request stays after the decision is retired.
  const asked = { ...base, requestedFrom: [reviewer, user.principal] };
  const again = escalationRequest(asked, user, 'choose the sample window');
  expect(retireEscalation({ ...asked, waitingOn: again.waitingOn, nextAction: { label: 'x', request: again.escalated } }).requestedFrom).toEqual([reviewer, user.principal]);
  // Nothing recorded, or an invalid record, retires nothing.
  expect(decisionOf({ ...decided, nextAction: { ...decided.nextAction, request: { requested: null } } })).toBeNull();
  expect(retireEscalation({ ...decided, nextAction: { label: 'x' } })).toEqual({ requestedFrom: decided.requestedFrom, waitingOn: decided.waitingOn, outstanding: true });
});
