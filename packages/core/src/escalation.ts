import { escalationState, followUpStatus, type EscalationPolicy, type EscalationState } from './next-action';
import type { RequestedPrincipal } from './schema';

/** One item found in the authoritative source of the commitment, reread in this check. */
export type Found = { at: string; url: string };
export type EscalationEvidence = {
  /** False when the deciding source cannot be read; nothing is sent or escalated. */
  readable: boolean;
  /** The intended change or result is already in place. */
  completed?: Found;
  acknowledgement?: Found;
  blocker?: Found & { reason: string; nextStep?: string; decision?: string };
  /** Progress or result reported for the agreed checkpoint. */
  progress?: Found;
  /** A message of an earlier unconfirmed attempt that did arrive. */
  delivered?: Found;
};
/** Whether contact with the responsible party through the policy channel is allowed now. */
export type ContactAccess = { authorized: boolean; available: boolean; quietUntil?: string | null };

export type SendKind = 'handoff' | 'reminder' | 'replan' | 'checkpoint';
export type EscalationWhy = 'reminder_limit' | 'time_limit' | 'blocker';
export type EscalationStep =
  | { type: 'none'; reason: 'done' | 'no_action' }
  | { type: 'hold'; reason: 'paused' }
  | { type: 'hold'; reason: 'no_contact'; until: string }
  | { type: 'policy_missing' }
  | { type: 'review'; reason: 'evidence_unavailable' | 'not_authorized' | 'channel_unavailable'; nextCheckAt: string }
  | { type: 'reconcile'; evidence: Found }
  | { type: 'confirm_attempt'; kind: SendKind; delivered: Found }
  | { type: 'record_acknowledgement'; acknowledgement: Found }
  | { type: 'record_blocker'; blocker: NonNullable<EscalationEvidence['blocker']> }
  | { type: 'send'; kind: SendKind; to: string; channel: string; limitAt: string | null }
  | { type: 'escalate'; key: string; why: EscalationWhy; owner: { label: string; principal: RequestedPrincipal }; responsible: string; decision: string; tried: { kind: SendKind; sentAt: string; url: string }[]; blocker?: NonNullable<EscalationEvidence['blocker']> }
  | { type: 'wait'; until: string | null; reason: 'scheduled' | 'escalated' | 'response_window' | 'checkpoint' | 'responded' };

const MINUTE = 60 * 1000, HOUR = 60 * MINUTE;
const time = (value: string) => Date.parse(value);
const iso = (value: number) => new Date(value).toISOString().replace('.000Z', 'Z');

/** Read-time escalation state; invalid stored values count as not recorded. */
export function escalationOf(data: Record<string, unknown>): EscalationState | null {
  const action = data.nextAction;
  if (!action || typeof action !== 'object' || Array.isArray(action)) return null;
  const parsed = escalationState.safeParse((action as Record<string, unknown>).escalation);
  return parsed.success ? parsed.data : null;
}

/**
 * Correlation key of the current commitment and action. Linked records share it
 * through `escalation.commitment`; a replaced action, responsible party or
 * renewed plan gets a new key, so its own policy applies and stale escalations
 * never match it.
 */
export function escalationKey(id: string, data: Record<string, unknown>): string {
  const follow = followUpStatus(data);
  const state = escalationOf(data);
  return JSON.stringify([state?.commitment ?? id, follow?.action ?? null, follow?.responsible ?? null, state?.planExpiresAt ?? null]);
}

/** Next check after a confirmed send: the end of its response window, or the limit if that comes first. */
export function responseCheckAt(policy: EscalationPolicy, sentAt: string, limitAt: string | null) {
  const end = time(sentAt) + policy.responseMinutes * MINUTE;
  return iso(limitAt === null ? end : Math.min(end, time(limitAt)));
}

/**
 * Pure decision for one check of a supervised next action at `asOf`
 * (milliseconds). It never sends, writes, reassigns, approves or executes; the
 * caller performs the returned step. Evidence is reread before any reminder or
 * escalation, and contact is decided only from the action's own policy.
 */
export function escalationStep(input: { id: string; data: Record<string, unknown>; asOf: number; evidence: EscalationEvidence; contact: ContactAccess }): EscalationStep {
  const { id, data, asOf, evidence, contact } = input;
  const follow = followUpStatus(data);
  if (data.state === 'done') return { type: 'none', reason: 'done' };
  if (!follow?.action) return { type: 'none', reason: 'no_action' };
  if (data.state === 'paused') return { type: 'hold', reason: 'paused' };
  if (!evidence.readable) return { type: 'review', reason: 'evidence_unavailable', nextCheckAt: iso(asOf + HOUR) };
  if (evidence.completed) return { type: 'reconcile', evidence: evidence.completed };
  const state: EscalationState = escalationOf(data) ?? {};
  const policy = state.policy;
  // Without a policy nothing is sent, scheduled or escalated; the gap is reported.
  if (!policy || !follow.responsible) return { type: 'policy_missing' };

  const key = escalationKey(id, data);
  const responsible = follow.responsible, action = follow.action;
  const sent = follow.handoff.status === 'sent' ? follow.handoff : null;
  const respondedAt = follow.acceptance.status === 'confirmed' ? follow.acceptance.confirmedAt : state.blocker?.reportedAt ?? null;
  const reminders = state.reminders ?? [];
  const checkpoint = state.checkpoint;
  const after = <T extends Found>(found: T | undefined, since: string) => found && time(found.at) >= time(since) ? found : undefined;
  const minutesAfter = (start: string, value: number) => time(start) + value * MINUTE;
  const limitAt = (start: string) => policy.timeLimitMinutes === undefined ? null : iso(minutesAfter(start, policy.timeLimitMinutes));
  const escalated = state.escalated?.key === key;

  const escalate = (why: EscalationWhy, count: number, blocker?: NonNullable<EscalationEvidence['blocker']>): EscalationStep => {
    const tried = [
      ...(sent ? [{ kind: 'handoff' as const, sentAt: sent.sentAt, url: sent.evidence[0]?.url ?? '' }] : []),
      ...reminders.map(item => ({ kind: item.kind, sentAt: item.sentAt, url: item.evidence[0].url })),
    ];
    const subject = `"${action}" (${responsible})`;
    const options = 'Options: keep waiting with a new deadline, change the responsible party, or stop the action.';
    const decision = blocker?.decision ?? (respondedAt && checkpoint
      ? `Decide how to proceed with ${subject}: the ${checkpoint.kind} checkpoint at ${checkpoint.dueAt} was missed; ${count} follow-up(s) sent. ${options}`
      : `Decide how to proceed with ${subject}: no response since the handoff at ${sent?.sentAt}; ${count} reminder(s) sent. ${options}`);
    return { type: 'escalate', key, why, owner: policy.owner, responsible, decision, tried, ...(blocker ? { blocker } : {}) };
  };
  // The reminder limit, the time limit, or whichever is reached first. `windowEnd`
  // is when the current response window ends; before it, nothing more is sent.
  const limit = (start: string, count: number, windowEnd: number): EscalationWhy | 'window' | null => {
    const timeAt = policy.timeLimitMinutes === undefined ? Infinity : minutesAfter(start, policy.timeLimitMinutes);
    const countAt = policy.reminderLimit !== undefined && count >= policy.reminderLimit ? windowEnd : Infinity;
    if (Math.min(timeAt, countAt) <= asOf) return countAt <= timeAt ? 'reminder_limit' : 'time_limit';
    return asOf < windowEnd ? 'window' : null;
  };
  const send = (kind: SendKind, start: string | null): EscalationStep => {
    if (!contact.authorized) return { type: 'review', reason: 'not_authorized', nextCheckAt: iso(asOf + policy.responseMinutes * MINUTE) };
    if (!contact.available) return { type: 'review', reason: 'channel_unavailable', nextCheckAt: iso(asOf + HOUR) };
    return { type: 'send', kind, to: responsible, channel: policy.channel, limitAt: start === null ? null : limitAt(start) };
  };

  if (sent) {
    const blocker = after(evidence.blocker, sent.sentAt);
    if (blocker && (!state.blocker || time(state.blocker.reportedAt) < time(blocker.at))) {
      return blocker.decision && !escalated ? escalate('blocker', reminders.length, blocker) : { type: 'record_blocker', blocker };
    }
    const acknowledgement = after(evidence.acknowledgement, sent.sentAt);
    if (acknowledgement && follow.acceptance.status !== 'confirmed') return { type: 'record_acknowledgement', acknowledgement };
  }
  if (state.attempt?.outcome === 'pending') {
    const delivered = after(evidence.delivered, state.attempt.startedAt);
    if (delivered) return { type: 'confirm_attempt', kind: state.attempt.kind, delivered };
  }
  if (escalated) return { type: 'wait', until: null, reason: 'escalated' };
  if (follow.nextCheckAt && time(follow.nextCheckAt) > asOf) return { type: 'wait', until: follow.nextCheckAt, reason: 'scheduled' };
  if (contact.quietUntil && time(contact.quietUntil) > asOf) return { type: 'hold', reason: 'no_contact', until: contact.quietUntil };

  // Nothing confirmed was sent yet: no response clock has started.
  if (!sent) return send('handoff', null);
  const planExpired = state.planExpiresAt !== undefined && time(state.planExpiresAt) <= asOf;
  if (!respondedAt) {
    const contacts = reminders.filter(item => item.kind !== 'checkpoint');
    const lastContact = contacts.at(-1)?.sentAt ?? sent.sentAt;
    const reached = limit(sent.sentAt, contacts.length, minutesAfter(lastContact, policy.responseMinutes));
    if (reached === 'window') return { type: 'wait', until: responseCheckAt(policy, lastContact, limitAt(sent.sentAt)), reason: 'response_window' };
    // An expired plan is never applied or re-approved; only a fresh plan is requested.
    return reached ? escalate(reached, contacts.length) : send(planExpired ? 'replan' : 'reminder', sent.sentAt);
  }
  // Acknowledged or blocked: non-response reminders stop; a missed agreed checkpoint still counts.
  if (!checkpoint || after(evidence.progress, respondedAt)) return { type: 'wait', until: null, reason: 'responded' };
  if (time(checkpoint.dueAt) > asOf) return { type: 'wait', until: checkpoint.dueAt, reason: 'checkpoint' };
  const followUps = reminders.filter(item => item.kind === 'checkpoint' && time(item.sentAt) >= time(checkpoint.dueAt));
  const last = followUps.at(-1)?.sentAt;
  const reached = limit(checkpoint.dueAt, followUps.length, last ? minutesAfter(last, policy.responseMinutes) : time(checkpoint.dueAt));
  if (reached === 'window' && last) return { type: 'wait', until: responseCheckAt(policy, last, limitAt(checkpoint.dueAt)), reason: 'response_window' };
  return reached && reached !== 'window' ? escalate(reached, followUps.length) : send(planExpired ? 'replan' : 'checkpoint', checkpoint.dueAt);
}
