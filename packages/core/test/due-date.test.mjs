import { expect, it } from 'vitest';
import { parseDueDate, deadlineStatus } from '@supervisor/core/due-date';
import { nextAction, nextActionTiming, recordPatch, schemas } from '@supervisor/core/schema';

const invalid = [undefined, null, '', '2026-02-30', '2026-02-29', '1900-02-29', '2026-04-31', '2026-13-01', '2026-00-01', '2026-01-00', '2026-1-5', '2026-01-5', '2026-01-01T00:00:00Z', ' 2026-01-01', '2026-01-01\n', '0000-01-01', 20260310, {}, []];
it('parses strict real calendar dates and rejects invalid legacy values', () => {
  for (const date of ['2026-03-10', '2024-02-29', '2000-02-29', '0001-01-01', '9999-12-31']) expect(parseDueDate(date)).toBe(date);
  for (const value of invalid) expect(parseDueDate(value)).toBeNull();
});
it('validates due dates on upsert and permits null clearing or omission', () => {
  for (const dueDate of ['2026-03-10', '2024-02-29', null]) {
    expect(schemas.upsert_record.parse({ id: 'sample:due', expectedRev: 0, patch: { dueDate } }).patch).toEqual({ dueDate });
  }
  expect(recordPatch.parse({ name: 'Legacy' })).toEqual({ name: 'Legacy' });
  for (const dueDate of invalid.filter(value => value !== undefined && value !== null)) expect(recordPatch.safeParse({ dueDate }).success).toBe(false);
});
it.each([
  ['2026-03-13', null], // Day before the window.
  ['2026-03-12', 'due-soon'], // First day of the window.
  ['2026-03-11', 'due-soon'],
  ['2026-03-10', 'due-soon'], // Due date.
  ['2026-03-09', 'overdue'], // Day after the deadline.
])('classifies %s at the calendar boundary', (due, status) => {
  expect(deadlineStatus(due, 'running', new Date('2026-03-10T23:30:00Z'), 'UTC')).toBe(status);
});
it('uses the deployment calendar date, defaulting to UTC', () => {
  const now = new Date('2026-03-10T23:30:00Z');
  expect(deadlineStatus('2026-03-13', 'running', now)).toBeNull();
  expect(deadlineStatus('2026-03-13', 'running', now, 'Pacific/Auckland')).toBe('due-soon');
  expect(deadlineStatus('2026-03-10', 'running', now, 'UTC')).toBe('due-soon');
  expect(deadlineStatus('2026-03-10', 'running', now, 'Pacific/Auckland')).toBe('overdue');
  expect(deadlineStatus('2026-03-10', 'running', now, 'invalid')).toBe('due-soon');
});
it.each([
  ['2026-03-01T12:00:00Z', '2026-02-28', 'overdue'],
  ['2024-02-28T12:00:00Z', '2024-03-01', 'due-soon'],
  ['2026-12-30T12:00:00Z', '2027-01-01', 'due-soon'],
  ['2026-03-07T17:00:00Z', '2026-03-09', 'due-soon'],
])('compares calendar days across month, year and daylight-saving boundaries: %s', (now, due, status) => {
  expect(deadlineStatus(due, 'running', new Date(now), 'America/New_York')).toBe(status);
});
it('suppresses indicators for completed tasks and missing or invalid stored dates', () => {
  const now = new Date('2026-03-10T23:30:00Z');
  for (const due of ['2026-03-09', '2026-03-10', '2026-03-12']) expect(deadlineStatus(due, 'done', now)).toBeNull();
  for (const due of invalid) expect(deadlineStatus(due, 'running', now)).toBeNull();
  expect(deadlineStatus('2026-03-10', 'running', new Date(NaN))).toBeNull();
});

// nextAction handoff/acceptance/follow-up timing is separate from the task due date.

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
