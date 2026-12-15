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
