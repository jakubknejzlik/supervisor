import { expect, it } from 'vitest';
import { supervisionItem, encodeSupervisionCursor, decodeSupervisionCursor } from '@supervisor/core/supervision';

const NOW = Date.parse('2026-03-10T12:00:00Z');
const viewer = { issuer: 'https://synthetic.example', sub: 'viewer', email: 'viewer@example.invalid', clientId: null, capabilities: ['supervisor:read'] };
const record = (data, extra = {}) => ({ id: 'synthetic:item', rev: 3, updatedAt: '2026-03-01T00:00:00Z', checkedAt: null, data, ...extra });
const codes = (data, now = NOW, timezone) => supervisionItem(record(data), now, timezone)?.reasons.map(reason => reason.code) ?? null;
const action = (fields = {}) => ({ label: 'Review results', responsible: 'Sample reviewer', ...fields });
const handoff = { sentAt: '2026-03-09T09:00:00Z', evidence: [{ label: 'Message', url: 'https://example.com/message' }] };
const acceptance = { confirmedAt: '2026-03-09T10:00:00Z', evidence: [{ label: 'Reply', url: 'https://example.com/reply' }] };

it('selects an overdue check at the exact instant, honoring offsets, and never a future wait', () => {
  expect(codes({ nextAction: action({ nextCheckAt: '2026-03-10T12:00:00Z' }) })).toEqual(['check_overdue']);
  expect(codes({ nextAction: action({ nextCheckAt: '2026-03-10T13:00:00+01:00' }) })).toEqual(['check_overdue']);
  expect(codes({ nextAction: action({ nextCheckAt: '2026-03-10T12:00:00.001Z' }) })).toBeNull();
  expect(codes({ nextAction: action({ nextCheckAt: '2026-03-10T12:00:00Z' }) }, NOW - 1)).toBeNull();
  expect(supervisionItem(record({ owner: 'Sample operator', nextAction: action({ nextCheckAt: '2026-03-10T11:00:00Z', lastReminderAt: '2026-03-09T11:00:00Z' }) }), NOW)).toEqual({
    id: 'synthetic:item', rev: 3, updatedAt: '2026-03-01T00:00:00Z', checkedAt: null, owner: 'Sample operator', responsible: 'Sample reviewer',
    kind: 'owner_follow_up', waitingOnYou: false,
    reasons: [{ code: 'check_overdue', nextCheckAt: '2026-03-10T11:00:00Z', lastReminderAt: '2026-03-09T11:00:00Z' }],
  });
});

it('reviews unacknowledged handoffs only when due, and skips already scheduled retries and acknowledged handoffs', () => {
  const due = action({ handoff, lastReminderAt: '2026-03-10T09:00:00Z', nextCheckAt: '2026-03-10T12:00:00Z' });
  expect(supervisionItem(record({ nextAction: due }), NOW).reasons).toEqual([
    { code: 'check_overdue', nextCheckAt: '2026-03-10T12:00:00Z', lastReminderAt: '2026-03-10T09:00:00Z' },
    { code: 'handoff_unacknowledged', sentAt: handoff.sentAt, nextCheckAt: '2026-03-10T12:00:00Z', lastReminderAt: '2026-03-10T09:00:00Z' },
  ]);
  // A reminder was sent and the retry is already scheduled for later.
  expect(codes({ nextAction: { ...due, nextCheckAt: '2026-03-10T12:00:01Z' } })).toBeNull();
  // A handoff without any scheduled review is reviewed now.
  expect(supervisionItem(record({ nextAction: action({ handoff }) }), NOW).reasons).toEqual([
    { code: 'handoff_unacknowledged', sentAt: handoff.sentAt, nextCheckAt: null, lastReminderAt: null },
  ]);
  expect(codes({ nextAction: action({ handoff, acceptance }) })).toBeNull();
  expect(codes({ nextAction: action({ handoff, acceptance, nextCheckAt: '2026-03-10T11:00:00Z' }) })).toEqual(['check_overdue']);
  // Acceptance that only repeats the handoff message is not an acknowledgement.
  expect(codes({ nextAction: action({ handoff, acceptance: { ...acceptance, evidence: handoff.evidence } }) })).toEqual(['handoff_unacknowledged']);
});

it('selects missed commitments from the day after the due date in the display timezone', () => {
  const data = { dueDate: '2026-03-09', nextAction: action() };
  expect(codes(data, Date.parse('2026-03-09T23:59:59.999Z'))).toBeNull();
  expect(supervisionItem(record(data), Date.parse('2026-03-10T00:00:00Z')).reasons).toEqual([{ code: 'commitment_missed', dueDate: '2026-03-09' }]);
  // 23:30Z is already the next calendar day in Prague.
  expect(codes(data, Date.parse('2026-03-09T23:30:00Z'), 'Europe/Prague')).toEqual(['commitment_missed']);
  expect(codes({ ...data, dueDate: '2026-03-10' })).toBeNull();
  for (const dueDate of ['2026-02-30', '2026-03-09T00:00:00Z', 20260309, null]) expect(codes({ ...data, dueDate })).toBeNull();
});

it('reads missing next steps from current and legacy shapes without rewriting stored data', () => {
  for (const data of [{}, { nextAction: null }, { nextAction: { label: ' ' } }, { nextAction: '' }, { nextStep: '  ' }, { nextAction: [] }]) {
    expect(codes(data)).toEqual(['next_step_missing']);
  }
  const legacy = [
    { nextStep: 'Inspect live updates' }, { nextAction: 'Inspect the plan' },
    { nextAction: { text: 'Inspect the plan', who: 'Operator', isViewer: true } },
    // Unreadable legacy timing is unknown and never selected.
    { nextAction: { label: 'Legacy', nextCheckAt: 'tomorrow', handoff: { sentAt: 'yesterday' }, lastReminderAt: 7 } },
  ];
  for (const data of legacy) {
    const before = structuredClone(data);
    expect(codes(data)).toBeNull();
    expect(data).toEqual(before);
  }
  expect(supervisionItem(record({ nextAction: { text: 'Inspect', who: 'Operator', nextCheckAt: '2026-03-01T00:00:00Z' } }), NOW)).toMatchObject({ responsible: 'Operator', reasons: [{ code: 'check_overdue' }] });
});

it('never selects completed records', () => {
  expect(codes({ state: 'done', dueDate: '2000-01-01', nextAction: action({ handoff, nextCheckAt: '2000-01-01T00:00:00Z' }) })).toBeNull();
  expect(codes({ state: 'done' })).toBeNull();
  expect(codes({ state: 'paused' })).toEqual(['next_step_missing']);
});

it('keeps user decisions distinct from owner follow-ups using verified principals only', () => {
  const overdue = { dueDate: '2026-03-01', nextAction: action(), owner: 'Sample operator' };
  const item = (data, who) => supervisionItem(record(data), NOW, 'UTC', who);
  expect(item(overdue, viewer)).toMatchObject({ kind: 'owner_follow_up', waitingOnYou: false });
  expect(item({ ...overdue, requestedFrom: [{ email: 'someone@example.invalid' }] }, viewer)).toMatchObject({ kind: 'user_decision', waitingOnYou: false });
  expect(item({ ...overdue, requestedFrom: [{ issuer: viewer.issuer, sub: viewer.sub }] }, viewer)).toMatchObject({ kind: 'user_decision', waitingOnYou: true });
  expect(item({ ...overdue, requestedFrom: [{ email: 'viewer@example.invalid' }] }, undefined)).toMatchObject({ kind: 'user_decision', waitingOnYou: false });
  for (const data of [
    { ...overdue, requestedFrom: [] }, { ...overdue, requestedFrom: 'viewer@example.invalid' },
    { ...overdue, waitingOn: 'viewer', waitingOnYou: true, nextAction: action({ isViewer: true }) },
    { ...overdue, state: 'paused', requestedFrom: [{ email: 'viewer@example.invalid' }] },
  ]) expect(item(data, viewer)).toMatchObject({ kind: 'owner_follow_up', waitingOnYou: false });
  expect(item({ ...overdue, owner: 42 }, viewer).owner).toBeNull();
  expect(item({ ...overdue, owner: 'Bad\nowner' }, viewer).owner).toBeNull();
});

it('round-trips opaque cursors and rejects malformed ones', () => {
  for (const id of ['a', 'synthetic:💡-unicode', 'x'.repeat(200), 'quote"\\\u0001']) {
    const cursor = encodeSupervisionCursor(id, NOW);
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeSupervisionCursor(cursor)).toEqual({ after: id, asOf: NOW });
  }
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  for (const cursor of ['', '!!', 'a', encode([2, 'a', NOW]), encode([1, '', NOW]), encode([1, 'a', -1]), encode([1, 'a', 1.5]), encode({ after: 'a' }), encode([1, 'a', NOW, 'x']), Buffer.from([0xff, 0xfe]).toString('base64url')]) {
    expect(decodeSupervisionCursor(cursor)).toBeNull();
  }
});
