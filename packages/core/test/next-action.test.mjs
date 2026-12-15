import { expect, it } from 'vitest';
import { nextActionFollowUp, validateNextAction, followUpStatus } from '@supervisor/core/next-action';

const proof = [{ label: 'Reply', url: 'https://example.com/reply', extra: true }];
const full = {
  label: 'Review results', responsible: 'Sample reviewer',
  handoff: { sentAt: '2026-03-10T09:00:00Z', evidence: [{ label: 'Message', url: 'https://example.com/message' }] },
  acceptance: { confirmedAt: '2026-03-10T10:00:00+01:00', evidence: proof },
  lastReminderAt: '2026-03-11T09:00:00Z', nextCheckAt: '2026-03-12T09:00:00Z',
  links: { Slack: { state: 'missing' } }, isViewer: true,
};

it('accepts the full contract and every older nextAction shape unchanged', () => {
  expect(nextActionFollowUp.parse(full)).toEqual(full);
  for (const legacy of [
    { label: 'Legacy' }, { label: 'Legacy', links: { preview: { state: 'not_relevant' } }, isViewer: true }, {},
    { handoff: null, acceptance: null, lastReminderAt: null, nextCheckAt: null },
  ]) expect(nextActionFollowUp.parse(legacy)).toEqual(legacy);
  // Non-object values keep their existing write semantics (null clears).
  for (const value of [undefined, null, 'text', 42, []]) expect(() => validateNextAction(value)).not.toThrow();
});

it('rejects acceptance without evidence and anything implying acceptance from a handoff', () => {
  const invalid = [
    { acceptance: { confirmedAt: '2026-03-10T10:00:00Z' } },
    { acceptance: { confirmedAt: '2026-03-10T10:00:00Z', evidence: [] } },
    { acceptance: { evidence: proof } },
    { acceptance: { confirmedAt: '2026-03-10T10:00:00Z', evidence: [{ label: 'Reply', url: 'http://example.com' }] } },
    { acceptance: { confirmedAt: '2026-03-10T10:00:00Z', evidence: [{ label: '', url: 'https://example.com' }] } },
    { acceptance: { confirmedAt: '2026-03-10T10:00:00Z', evidence: proof, accepted: true } },
    { acceptance: true }, { acceptance: 'accepted' },
    { handoff: { sentAt: '2026-03-10T09:00:00Z', accepted: true } },
    { handoff: {} }, { handoff: { sentAt: '2026-03-10' } }, { handoff: true },
    { lastReminderAt: '2026-03-10' }, { lastReminderAt: 'tomorrow' }, { nextCheckAt: 1773133200000 }, { nextCheckAt: '2026-03-10 09:00' },
    { responsible: '' }, { responsible: ' ' }, { responsible: 'a'.repeat(201) }, { responsible: 'Bad\nname' }, { responsible: null },
  ];
  for (const value of invalid) {
    expect(nextActionFollowUp.safeParse(value).success, JSON.stringify(value)).toBe(false);
    expect(() => validateNextAction(value)).toThrow();
  }
});

it('interprets follow-up state without implying acceptance or rewriting the record', () => {
  expect(followUpStatus({ nextAction: full })).toEqual({
    action: 'Review results', responsible: 'Sample reviewer',
    handoff: { status: 'sent', sentAt: full.handoff.sentAt, evidence: full.handoff.evidence },
    acceptance: { status: 'confirmed', confirmedAt: full.acceptance.confirmedAt, evidence: proof },
    lastReminderAt: full.lastReminderAt, nextCheckAt: full.nextCheckAt,
  });
  const unknown = { action: null, responsible: null, handoff: { status: 'unknown' }, acceptance: { status: 'unknown' }, lastReminderAt: null, nextCheckAt: null };
  // Older records: missing evidence means unknown.
  expect(followUpStatus({ nextAction: {} })).toEqual(unknown);
  expect(followUpStatus({ nextAction: { label: 'Legacy', isViewer: true } })).toEqual({ ...unknown, action: 'Legacy' });
  // A sent message alone never implies acceptance, even with legacy acceptance-like keys.
  const sentOnly = { label: 'Review', handoff: { sentAt: '2026-03-10T09:00:00Z' }, accepted: true, acceptedAt: '2026-03-10T10:00:00Z' };
  expect(followUpStatus({ nextAction: sentOnly })).toEqual({ ...unknown, action: 'Review', handoff: { status: 'sent', sentAt: '2026-03-10T09:00:00Z', evidence: [] } });
  // Invalid stored values (for example written before validation) stay unknown.
  const stored = { nextAction: { acceptance: { confirmedAt: '2026-03-10T10:00:00Z', evidence: [] }, handoff: { sentAt: 'yesterday' }, nextCheckAt: 'soon', responsible: 7 } };
  const before = structuredClone(stored);
  expect(followUpStatus(stored)).toEqual(unknown);
  expect(stored).toEqual(before);
  // No nextAction, or a completed record, carries no follow-up timing forward.
  for (const data of [{}, { nextAction: null }, { nextAction: 'text' }, { nextAction: [] }, { state: 'done', nextAction: full }]) expect(followUpStatus(data)).toBeNull();
  expect(followUpStatus({ state: 'review', dueDate: '2026-03-01', nextAction: { nextCheckAt: full.nextCheckAt } })).toEqual({ ...unknown, nextCheckAt: full.nextCheckAt });
});

const message = [{ label: 'Message', url: 'https://example.com/message' }];
const sentAt = '2026-03-10T09:00:00+01:00'; // 08:00Z
const handedOff = { label: 'Review', handoff: { sentAt, evidence: message } };
// Acceptances that would let the handoff message alone, or a reply before it, prove takeover.
const insufficient = [
  { confirmedAt: '2026-03-10T10:00:00Z', evidence: [{ label: 'Accepted in thread', url: 'https://example.com/message' }] },
  { confirmedAt: '2026-03-10T10:00:00Z', evidence: [{ label: 'Reply', url: 'https://EXAMPLE.com:443/message' }] },
  { confirmedAt: '2026-03-10T10:00:00Z', evidence: [...message, { label: 'Again', url: 'https://example.com/message' }] },
  { confirmedAt: '2026-03-10T07:59:59Z', evidence: [{ label: 'Reply', url: 'https://example.com/reply' }] },
  // Lexically later than sentAt, but an earlier instant.
  { confirmedAt: '2026-03-10T09:30:00+02:00', evidence: [{ label: 'Reply', url: 'https://example.com/reply' }] },
];

it('rejects acceptance proven only by the handoff message or dated before the handoff', () => {
  for (const acceptance of insufficient) {
    const value = { ...handedOff, acceptance };
    expect(nextActionFollowUp.safeParse(value).success, JSON.stringify(acceptance)).toBe(false);
    expect(() => validateNextAction(value)).toThrow();
  }
});

it('accepts a separate reply at or after the handoff instant, comparing offsets', () => {
  const valid = [
    // Lexically earlier than sentAt, but a later instant.
    { confirmedAt: '2026-03-10T08:30:00Z', evidence: [{ label: 'Reply', url: 'https://example.com/reply' }] },
    { confirmedAt: '2026-03-10T08:00:00Z', evidence: [...message, { label: 'Reply', url: 'https://example.com/message#reply' }] },
    { confirmedAt: '2026-03-10T08:00:00.000-00:00', evidence: [{ label: 'Reply', url: 'https://example.com/reply' }] },
  ];
  for (const acceptance of valid) {
    const value = { ...handedOff, acceptance };
    expect(nextActionFollowUp.parse(value)).toEqual(value);
    expect(followUpStatus({ nextAction: value }).acceptance).toEqual({ status: 'confirmed', ...acceptance });
  }
  // Without a recorded handoff there is nothing to compare against.
  const alone = { label: 'Review', acceptance: { confirmedAt: '2026-03-10T08:00:00Z', evidence: message } };
  expect(nextActionFollowUp.parse(alone)).toEqual(alone);
  expect(followUpStatus({ nextAction: alone }).acceptance.status).toBe('confirmed');
});

it('never reads stored insufficient acceptance as confirmed', () => {
  for (const acceptance of insufficient) {
    const stored = { nextAction: { ...handedOff, acceptance } };
    const before = structuredClone(stored);
    expect(followUpStatus(stored)).toMatchObject({ handoff: { status: 'sent', sentAt, evidence: message }, acceptance: { status: 'unknown' } });
    expect(stored).toEqual(before);
  }
  // An unreadable handoff cannot be checked, so acceptance stays unknown.
  const reply = { confirmedAt: '2026-03-10T10:00:00Z', evidence: [{ label: 'Reply', url: 'https://example.com/reply' }] };
  for (const handoff of [{ sentAt: 'yesterday', evidence: message }, { sentAt, evidence: message, accepted: true }, 'sent']) {
    expect(followUpStatus({ nextAction: { label: 'Review', handoff, acceptance: reply } })).toMatchObject({ handoff: { status: 'unknown' }, acceptance: { status: 'unknown' } });
  }
});

it('keeps concrete legacy text and who as fallbacks without inferring identity or acceptance', () => {
  const unknown = { handoff: { status: 'unknown' }, acceptance: { status: 'unknown' }, lastReminderAt: null, nextCheckAt: null };
  for (const isViewer of [false, true]) {
    const stored = { nextAction: { text: 'Inspect the plan', who: 'Operator', isViewer } };
    const before = structuredClone(stored);
    expect(followUpStatus(stored)).toEqual({ action: 'Inspect the plan', responsible: 'Operator', ...unknown });
    expect(stored).toEqual(before);
  }
  // Current keys win; unsafe or blank legacy values are not used.
  expect(followUpStatus({ nextAction: { label: 'Current', text: 'Old', responsible: 'Reviewer', who: 'Operator' } })).toMatchObject({ action: 'Current', responsible: 'Reviewer' });
  expect(followUpStatus({ nextAction: { text: ' ', who: 'Bad\nname' } })).toMatchObject({ action: null, responsible: null });
  expect(followUpStatus({ nextAction: { text: 7, who: { name: 'Operator' } } })).toMatchObject({ action: null, responsible: null });
  // Legacy keys stay unvalidated on writes.
  expect(() => validateNextAction({ text: 'Inspect the plan', who: 'Operator', isViewer: false })).not.toThrow();
});
