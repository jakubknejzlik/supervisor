import { z } from 'zod';
import { linkItem, linkLabel } from './schema';

const timestamp = z.string().datetime({ offset: true });
const evidence = z.array(linkItem).max(50);
// Strict nested objects: an extra key such as `accepted` can never ride along on a handoff.
const handoff = z.object({ sentAt: timestamp, evidence: evidence.optional() }).strict();
const acceptance = z.object({ confirmedAt: timestamp, evidence: evidence.min(1) }).strict();

/**
 * Follow-up keys of `nextAction`. Every other nextAction key (label, links and
 * legacy extensions) stays extensible and unvalidated, as before.
 */
export const nextActionFollowUp = z.object({
  responsible: linkLabel.optional(),
  handoff: handoff.nullable().optional(),
  acceptance: acceptance.nullable().optional(),
  lastReminderAt: timestamp.nullable().optional(),
  nextCheckAt: timestamp.nullable().optional(),
}).catchall(z.unknown());

/** Write-boundary check. Non-object values (null clears, legacy values) are left to existing semantics. */
export function validateNextAction(value: unknown) {
  if (value && typeof value === 'object' && !Array.isArray(value)) nextActionFollowUp.parse(value);
}

type Evidence = z.infer<typeof evidence>;
export type FollowUp = {
  action: string | null;
  responsible: string | null;
  handoff: { status: 'sent'; sentAt: string; evidence: Evidence } | { status: 'unknown' };
  acceptance: { status: 'confirmed'; confirmedAt: string; evidence: Evidence } | { status: 'unknown' };
  lastReminderAt: string | null;
  nextCheckAt: string | null;
};

/**
 * Read-time interpretation; never rewrites stored data. Missing or invalid
 * values are unknown. Only an acceptance with evidence confirms acceptance; a
 * sent handoff never implies it. Completed records carry no follow-up timing.
 */
export function followUpStatus(data: Record<string, unknown>): FollowUp | null {
  const action = data.nextAction;
  if (data.state === 'done' || !action || typeof action !== 'object' || Array.isArray(action)) return null;
  const value = action as Record<string, unknown>;
  const field = <T>(schema: z.ZodType<T>, key: string) => {
    const parsed = schema.safeParse(value[key]);
    return parsed.success ? parsed.data : null;
  };
  const sent = field(handoff, 'handoff'), accepted = field(acceptance, 'acceptance');
  return {
    action: typeof value.label === 'string' && value.label.trim() ? value.label : null,
    responsible: field(linkLabel, 'responsible'),
    handoff: sent ? { status: 'sent', sentAt: sent.sentAt, evidence: sent.evidence ?? [] } : { status: 'unknown' },
    acceptance: accepted ? { status: 'confirmed', confirmedAt: accepted.confirmedAt, evidence: accepted.evidence } : { status: 'unknown' },
    lastReminderAt: field(timestamp, 'lastReminderAt'),
    nextCheckAt: field(timestamp, 'nextCheckAt'),
  };
}
