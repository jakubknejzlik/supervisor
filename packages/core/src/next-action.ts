import { z } from 'zod';
import { linkItem, linkLabel } from './schema';

const timestamp = z.string().datetime({ offset: true });
const evidence = z.array(linkItem).max(50);
// Strict nested objects: an extra key such as `accepted` can never ride along on a handoff.
const handoff = z.object({ sentAt: timestamp, evidence: evidence.optional() }).strict();
const acceptance = z.object({ confirmedAt: timestamp, evidence: evidence.min(1) }).strict();

type Evidence = z.infer<typeof evidence>;
type Handoff = z.infer<typeof handoff>;
type Acceptance = z.infer<typeof acceptance>;

const sameUrl = (url: string) => { try { return new URL(url).href; } catch { return url; } };

/**
 * Why an acceptance does not prove takeover of this handoff, or null when it does.
 * The handoff message itself is never acceptance evidence, and acceptance cannot
 * precede the handoff. Instants are compared, so differing offsets are handled.
 */
function acceptanceProblem(sent: Handoff | null, accepted: Acceptance): string | null {
  if (!sent) return null;
  const message = new Set((sent.evidence ?? []).map(item => sameUrl(item.url)));
  if (!accepted.evidence.some(item => !message.has(sameUrl(item.url)))) return 'Acceptance evidence must include a link other than the handoff evidence';
  const sentAt = Date.parse(sent.sentAt), confirmedAt = Date.parse(accepted.confirmedAt);
  if (!Number.isFinite(sentAt) || !Number.isFinite(confirmedAt) || confirmedAt < sentAt) return 'Acceptance cannot be confirmed before the handoff was sent';
  return null;
}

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
}).catchall(z.unknown()).superRefine((value, ctx) => {
  const problem = value.acceptance ? acceptanceProblem(value.handoff ?? null, value.acceptance) : null;
  if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['acceptance'], message: problem });
});

/** Write-boundary check. Non-object values (null clears, legacy values) are left to existing semantics. */
export function validateNextAction(value: unknown) {
  if (value && typeof value === 'object' && !Array.isArray(value)) nextActionFollowUp.parse(value);
}

export type FollowUp = {
  action: string | null;
  responsible: string | null;
  handoff: { status: 'sent'; sentAt: string; evidence: Evidence } | { status: 'unknown' };
  acceptance: { status: 'confirmed'; confirmedAt: string; evidence: Evidence } | { status: 'unknown' };
  lastReminderAt: string | null;
  nextCheckAt: string | null;
};

const concrete = (value: unknown) => typeof value === 'string' && value.trim() ? value : null;
const label = (value: unknown) => { const parsed = linkLabel.safeParse(value); return parsed.success ? parsed.data : null; };

/**
 * Read-time interpretation; never rewrites stored data. Missing or invalid
 * values are unknown. Only an acceptance with its own evidence, not before a
 * recorded handoff, confirms acceptance; a sent handoff never implies it. An
 * unreadable handoff leaves acceptance unknown because it cannot be checked.
 * Legacy `text` and `who` are display fallbacks only. Completed records carry
 * no follow-up timing.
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
  const handoffUnreadable = value.handoff != null && !sent;
  const confirmed = accepted && !handoffUnreadable && !acceptanceProblem(sent, accepted) ? accepted : null;
  return {
    action: concrete(value.label) ?? concrete(value.text),
    responsible: label(value.responsible) ?? label(value.who),
    handoff: sent ? { status: 'sent', sentAt: sent.sentAt, evidence: sent.evidence ?? [] } : { status: 'unknown' },
    acceptance: confirmed ? { status: 'confirmed', confirmedAt: confirmed.confirmedAt, evidence: confirmed.evidence } : { status: 'unknown' },
    lastReminderAt: field(timestamp, 'lastReminderAt'),
    nextCheckAt: field(timestamp, 'nextCheckAt'),
  };
}
