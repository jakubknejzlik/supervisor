import { z } from 'zod';
import { deadlineStatus } from './due-date';
import { followUpStatus } from './next-action';
import { waitingOnYou } from './identity';
import { linkLabel, requestedFrom, type Identity, type RecordValue } from './schema';

export const SUPERVISION_PAGE_DEFAULT = 50;
export const SUPERVISION_PAGE_MAX = 100;
/** Records examined per call, matching or not, so every page does bounded work. */
export const SUPERVISION_SCAN_MAX = 500;

// Same request suppression as the dashboard's waitingOnYou projection.
const SUPPRESSED_REQUESTS = ['done', 'paused', 'deferred', 'backlog'];

export type SupervisionReason =
  | { code: 'check_overdue'; nextCheckAt: string; lastReminderAt: string | null }
  | { code: 'handoff_unacknowledged'; sentAt: string; nextCheckAt: string | null; lastReminderAt: string | null }
  | { code: 'commitment_missed'; dueDate: string }
  | { code: 'next_step_missing' };

export type SupervisionItem = {
  id: string;
  rev: number;
  updatedAt: string;
  checkedAt: string | null;
  owner: string | null;
  responsible: string | null;
  /** `user_decision` when the record currently requests a decision from verified principals. */
  kind: 'user_decision' | 'owner_follow_up';
  waitingOnYou: boolean;
  reasons: SupervisionReason[];
};

/** Every record except a completed one is open; a missing or other state counts as open. */
export const isOpen = (data: Record<string, unknown>) => data.state !== 'done';

const nonblank = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
const usableLabel = (value: unknown) => { const parsed = linkLabel.safeParse(value); return parsed.success ? parsed.data : null; };
const due = (value: string | null, now: number) => value !== null && Date.parse(value) <= now;

/**
 * Pure read-time selection at a fixed instant (milliseconds). Never rewrites
 * stored data. Returns null for completed records and records needing nothing.
 * A future `nextCheckAt` is a scheduled wait (including a rescheduled reminder)
 * and is never selected until that instant.
 */
export function supervisionItem(record: RecordValue, now: number, timezone = 'UTC', viewer?: Identity): SupervisionItem | null {
  const data = record.data;
  if (!isOpen(data)) return null;
  const follow = followUpStatus(data);
  const reasons: SupervisionReason[] = [];
  const nextCheckAt = follow?.nextCheckAt ?? null, lastReminderAt = follow?.lastReminderAt ?? null;
  if (nextCheckAt !== null && due(nextCheckAt, now)) reasons.push({ code: 'check_overdue', nextCheckAt, lastReminderAt });
  // An acknowledged (confirmed) handoff needs no review; an unscheduled one is reviewed now.
  if (follow?.handoff.status === 'sent' && follow.acceptance.status !== 'confirmed' && (nextCheckAt === null || due(nextCheckAt, now))) {
    reasons.push({ code: 'handoff_unacknowledged', sentAt: follow.handoff.sentAt, nextCheckAt, lastReminderAt });
  }
  if (deadlineStatus(data.dueDate, data.state, new Date(now), timezone) === 'overdue') reasons.push({ code: 'commitment_missed', dueDate: data.dueDate as string });
  // Legacy string nextAction and nextStep still count as a recorded next step.
  if (!follow?.action && !nonblank(data.nextAction) && !nonblank(data.nextStep)) reasons.push({ code: 'next_step_missing' });
  if (!reasons.length) return null;
  const requests = requestedFrom.safeParse(data.requestedFrom);
  const decision = requests.success && requests.data.length > 0 && !SUPPRESSED_REQUESTS.includes(String(data.state));
  return {
    id: record.id, rev: record.rev, updatedAt: record.updatedAt, checkedAt: record.checkedAt,
    owner: usableLabel(data.owner), responsible: follow?.responsible ?? null,
    kind: decision ? 'user_decision' : 'owner_follow_up',
    waitingOnYou: waitingOnYou(data, viewer),
    reasons,
  };
}

const cursorValue = z.tuple([z.literal(1), z.string().min(1).max(200), z.number().int().nonnegative().max(8.64e15)]);

/** Opaque keyset cursor: position after `after` (binary ID order), evaluated at `asOf`. */
export function encodeSupervisionCursor(after: string, asOf: number) {
  const bytes = new TextEncoder().encode(JSON.stringify([1, after, asOf]));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Returns null for any malformed or foreign cursor. */
export function decodeSupervisionCursor(cursor: string): { after: string; asOf: number } | null {
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
    const binary = atob(cursor.replace(/-/g, '+').replace(/_/g, '/'));
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(Uint8Array.from(binary, char => char.charCodeAt(0)));
    const parsed = cursorValue.safeParse(JSON.parse(text));
    return parsed.success ? { after: parsed.data[1], asOf: parsed.data[2] } : null;
  } catch { return null; }
}
