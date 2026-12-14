import { expect, it } from 'vitest';
import { nextAction, nextActionTiming, recordPatch } from '@supervisor/core/schema';

const message = { label: 'Handoff message', url: 'https://example.com/thread/1' };
const reply = { label: 'Accepted in thread', url: 'https://example.com/thread/2' };
const handoff = { sentAt: '2026-03-01T09:00:00Z', evidence: [message] };
const confirmed = { state: 'confirmed', confirmedAt: '2026-03-01T10:00:00+01:00', by: 'Synthetic reviewer', evidence: [reply] };
const full = {
  label: 'Review results', responsible: 'Synthetic reviewer', links: { Slack: { state: 'missing' } },
  handoff, acceptance: confirmed, lastReminderAt: '2026-03-02T09:00:00Z', nextCheckAt: '2026-03-03T09:00:00Z',
};
const unknownTiming = { action: null, responsible: null, handoff: null, acceptance: { state: 'unknown' }, lastReminderAt: null, nextCheckAt: null };

it('accepts the full timing contract, null clears and legacy free-form action fields', () => {
  expect(nextAction.parse(full)).toEqual(full);
  expect(nextAction.parse(null)).toBeNull();
  expect(nextAction.parse({ label: 'Legacy', isViewer: true, links: { preview: { state: 'linked', items: [] } } }))
    .toEqual({ label: 'Legacy', isViewer: true, links: { preview: { state: 'linked', items: [] } } });
  expect(nextAction.parse({ label: 'Cleared', handoff: null, acceptance: null, lastReminderAt: null, nextCheckAt: null })).toBeTruthy();
  expect(nextAction.parse({ label: 'Explicitly unknown', handoff, acceptance: { state: 'unknown' } })).toBeTruthy();
});

it.each([
  ['non-object action', 'text'],
  ['blank responsible party', { responsible: ' ' }],
  ['control character in responsible party', { responsible: 'A\nB' }],
  ['handoff without timestamp', { handoff: { evidence: [message] } }],
  ['date-only handoff', { handoff: { sentAt: '2026-03-01' } }],
  ['unsafe handoff evidence', { handoff: { sentAt: '2026-03-01T09:00:00Z', evidence: [{ label: 'x', url: 'http://example.com' }] } }],
  ['unknown handoff key', { handoff: { ...handoff, accepted: true } }],
  ['confirmed acceptance without evidence', { acceptance: { state: 'confirmed', confirmedAt: '2026-03-01T10:00:00Z', evidence: [] } }],
  ['confirmed acceptance with missing evidence', { acceptance: { state: 'confirmed', confirmedAt: '2026-03-01T10:00:00Z' } }],
  ['confirmed acceptance without timestamp', { acceptance: { state: 'confirmed', evidence: [reply] } }],
  ['acceptance implied by sent flag', { acceptance: { state: 'sent' } }],
  ['unknown acceptance with confirmation data', { acceptance: { state: 'unknown', confirmedAt: '2026-03-01T10:00:00Z' } }],
  ['acceptance evidence that is only the handoff message', { handoff, acceptance: { ...confirmed, evidence: [message] } }],
  ['invalid reminder timestamp', { lastReminderAt: 'yesterday' }],
  ['invalid next check timestamp', { nextCheckAt: '2026-03-03' }],
])('rejects %s', (_label, value) => {
  expect(nextAction.safeParse(value).success).toBe(false);
});

it('keeps the advertised record patch schema unchanged so nextAction stays free-form there', () => {
  expect(Object.keys(recordPatch.shape)).not.toContain('nextAction');
  expect(recordPatch.safeParse({ nextAction: { acceptance: { state: 'sent' } } }).success).toBe(true);
});

it('reads timing without inferring acceptance from a sent handoff', () => {
  expect(nextActionTiming(full)).toEqual({
    action: 'Review results', responsible: 'Synthetic reviewer', handoff, acceptance: confirmed,
    lastReminderAt: '2026-03-02T09:00:00Z', nextCheckAt: '2026-03-03T09:00:00Z',
  });
  // Handoff sent, no acceptance evidence: unknown.
  expect(nextActionTiming({ label: 'Review', handoff }).acceptance).toEqual({ state: 'unknown' });
  expect(nextActionTiming({ label: 'Review', handoff }).handoff).toEqual(handoff);
  // Stored by an older or careless writer: still never accepted.
  expect(nextActionTiming({ handoff, acceptance: { ...confirmed, evidence: [message] } }).acceptance).toEqual({ state: 'unknown' });
  expect(nextActionTiming({ handoff, acceptance: { state: 'confirmed', confirmedAt: '2026-03-01T10:00:00Z', evidence: [] } }).acceptance).toEqual({ state: 'unknown' });
  expect(nextActionTiming({ acceptance: true, accepted: true, sent: true }).acceptance).toEqual({ state: 'unknown' });
});

it('reads older records and malformed values as unknown without rewriting them', () => {
  for (const legacy of [undefined, null, 'text', [], {}, { label: 'Legacy', isViewer: true, links: {} }]) {
    const copy = structuredClone(legacy);
    expect(nextActionTiming(legacy)).toEqual({ ...unknownTiming, action: legacy?.label ?? null });
    expect(legacy).toEqual(copy);
  }
  expect(nextActionTiming({ label: ' ', responsible: 42, handoff: { sentAt: 'soon' }, lastReminderAt: 1, nextCheckAt: '2026-03-03' })).toEqual(unknownTiming);
});
