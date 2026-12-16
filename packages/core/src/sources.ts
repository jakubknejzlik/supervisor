import { z } from 'zod';

// Central source registry: one row per inbox (each Slack workspace, email
// account, Jira instance, ...). Rows are generic; no integration-specific schema.
export const SOURCE_ATTEMPTS_SHOWN = 15;
export const SOURCE_RESULTS = ['success', 'incomplete', 'failed'] as const;
export const SOURCE_REASONS = ['auth', 'permission', 'rate_limit', 'network', 'no_access', 'timeout', 'other'] as const;
export const SOURCE_NAME_MAX = 120;
export const SOURCE_NOTE_MAX = 200;
export const SOURCE_CHECKPOINT_MAX = 200;
export const SOURCE_HINTS_MAX = 2000;
export type SourceResult = typeof SOURCE_RESULTS[number];
export type SourceReason = typeof SOURCE_REASONS[number];

const noControls = /^[^\x00-\x1f\x7f]*$/;
export const sourceId = z.string().uuid();
export const sourceType = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/, 'Expected a lowercase type such as slack, email or jira');
export const sourceName = z.string().regex(noControls).trim().min(1).max(SOURCE_NAME_MAX);
// A short safe note only: no line breaks, links or addresses. Raw logs, API error
// bodies, secrets and message content do not belong in the registry.
export const sourceNote = z.string().regex(noControls).trim().min(1).max(SOURCE_NOTE_MAX)
  .refine(value => !/@|:\/\//.test(value), 'Expected a short note without addresses or links');
// Opaque resume position of a complete scan (for example a timestamp or cursor).
export const sourceCheckpoint = z.string().regex(/^[\x21-\x7e]+$/).max(SOURCE_CHECKPOINT_MAX);

// Operator guidance on where and how a check should look in this source: plain
// multiline text, retrieval guidance only. Never credentials or secrets; it
// grants no permission and is never executed.
export const sourceHints = z.string().regex(/^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*$/).trim().min(1).max(SOURCE_HINTS_MAX);

// Check interval per source, in minutes. 0 means "every check": the source is
// due on every run of the existing check, which is how every source behaved
// before intervals existed. Existing rows migrate to 0 and a new source gets 0
// unless another interval is chosen. There is no scheduler: the existing check
// asks for due sources and scans only those.
export const SOURCE_CHECK_INTERVALS = [0, 60, 180, 360, 720, 1440, 10080] as const;
export const SOURCE_CHECK_INTERVAL_DEFAULT = 0;
export const sourceCheckInterval = z.number().int()
  .refine(value => (SOURCE_CHECK_INTERVALS as readonly number[]).includes(value), 'Expected a supported check interval in minutes');

// How the existing check covers a source. `direct`: the check scans it itself.
// `handoff`: only another agent can read it, so when the source is due the check
// starts one handoff, delivers it to that agent's webhook and never scans the
// source itself; the agent returns the result with the handoff ID. Existing rows
// and new sources default to `direct`.
export const SOURCE_CHECK_MODES = ['direct', 'handoff'] as const;
export const SOURCE_CHECK_MODE_DEFAULT = 'direct';
export type SourceCheckMode = typeof SOURCE_CHECK_MODES[number];
export const sourceCheckMode = z.enum(SOURCE_CHECK_MODES);
// A handoff not answered within this window is recorded as a failed attempt
// (reason `timeout`) the next time the check acts on that source.
export const SOURCE_HANDOFF_ANSWER_MINUTES = 60;
export const SOURCE_HANDOFF_UNANSWERED_NOTE = 'Handoff not answered';
export const handoffId = z.string().uuid();

export const listSourcesArguments = z.object({ includeDisabled: z.boolean().optional(), includeNotDue: z.boolean().optional() }).strict();
export const recordSourceCheckArguments = z.object({
  sourceId,
  result: z.enum(SOURCE_RESULTS),
  reason: z.enum(SOURCE_REASONS).optional(),
  note: sourceNote.optional(),
  checkpoint: sourceCheckpoint.optional(),
  // Set only by the agent answering a handoff (or by the check when delivery failed).
  handoffId: handoffId.optional(),
}).strict();
export const startSourceHandoffArguments = z.object({ sourceId }).strict();
export type RecordSourceCheck = z.infer<typeof recordSourceCheckArguments>;
export const createSourceArguments = z.object({ type: sourceType, name: sourceName, hints: sourceHints.optional(), checkIntervalMinutes: sourceCheckInterval.optional(), checkMode: sourceCheckMode.optional() }).strict();
// `hints: null` clears; an omitted `hints` keeps the stored value. A hints edit
// names the value it was based on (`expectedHints`, null for none), so a stale
// edit is rejected instead of overwriting a newer one; a rejected edit changes
// nothing, including an interval sent with it.
export const updateSourceArguments = z.object({
  enabled: z.boolean().optional(),
  hints: sourceHints.nullable().optional(),
  expectedHints: z.string().max(SOURCE_HINTS_MAX).nullable().optional(),
  checkIntervalMinutes: sourceCheckInterval.optional(),
  checkMode: sourceCheckMode.optional(),
}).strict()
  .refine(update => update.enabled !== undefined || update.hints !== undefined || update.checkIntervalMinutes !== undefined || update.checkMode !== undefined, 'Expected enabled, hints, checkIntervalMinutes or checkMode')
  .refine(update => (update.hints === undefined) === (update.expectedHints === undefined), 'hints and expectedHints go together');
export const deleteSourceArguments = z.object({ confirm: z.literal(true) }).strict();

/**
 * Cross-field rule for a check result. A success carries no reason; incomplete
 * and failed attempts require a reason category. Only a complete success may
 * move the checkpoint, so a partial scan never skips unprocessed data.
 */
export function sourceCheckProblem(check: RecordSourceCheck): string | null {
  if (check.result === 'success') return check.reason !== undefined || check.note !== undefined ? 'success_has_reason' : null;
  if (check.reason === undefined) return 'reason_required';
  if (check.checkpoint !== undefined) return 'checkpoint_requires_success';
  return null;
}

export type SourceAttempt = { at: string; result: SourceResult; reason: SourceReason | null; note: string | null };
export type SourceView = {
  id: string; type: string; name: string; enabled: boolean; hints: string | null; createdAt: string; updatedAt: string;
  lastAttempt: SourceAttempt | null; lastCompleteSuccessAt: string | null; checkpoint: string | null;
  checkIntervalMinutes: number; nextCheckAt: string | null; due: boolean;
  checkMode: SourceCheckMode; handoff: SourceHandoff | null;
};
// The outstanding handoff of a source, if any. `answerBy` ends the answer window.
export type SourceHandoff = { id: string; startedAt: string; answerBy: string };

/**
 * When a source is next due, measured from its stored last attempt of any
 * result. A source with interval 0 ("every check") or without any attempt has
 * no next time and is due now. Otherwise it is due only once the full interval
 * has elapsed: `now >= lastAttemptAt + interval`, with no early tolerance. A
 * disabled source is never due, whatever its interval.
 *
 * An outstanding handoff counts as an attempt that ends unanswered at its
 * `answerBy` at the latest: the source is not due before then, and afterwards
 * the interval runs from `answerBy`.
 */
export function sourceSchedule(source: { enabled: boolean; checkIntervalMinutes: number; lastAttemptAt: string | null; handoffAnswerBy?: string | null }, now: number) {
  const answerBy = source.handoffAnswerBy == null ? NaN : Date.parse(source.handoffAnswerBy);
  const last = Number.isFinite(answerBy) ? answerBy : source.lastAttemptAt === null ? NaN : Date.parse(source.lastAttemptAt);
  const next = source.checkIntervalMinutes > 0 && Number.isFinite(last) ? last + source.checkIntervalMinutes * 60000
    : Number.isFinite(answerBy) ? answerBy : null;
  const due = source.enabled && (next === null || now >= next);
  return { nextCheckAt: next === null ? null : new Date(next).toISOString(), due };
}
// A task's link to the registry, resolved at read time. A deleted source keeps
// its last known name; the task and its stored `sourceId` are never rewritten.
export type SourceLink = { id: string; type: string; name: string; state: 'enabled' | 'disabled' | 'deleted' };
