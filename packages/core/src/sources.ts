import { z } from 'zod';

// Central source registry: one row per inbox (each Slack workspace, email
// account, Jira instance, ...). Rows are generic; no integration-specific schema.
export const SOURCE_ATTEMPTS_SHOWN = 15;
export const SOURCE_RESULTS = ['success', 'incomplete', 'failed'] as const;
export const SOURCE_REASONS = ['auth', 'permission', 'rate_limit', 'network', 'no_access', 'timeout', 'other'] as const;
export const SOURCE_NAME_MAX = 120;
export const SOURCE_NOTE_MAX = 200;
export const SOURCE_CHECKPOINT_MAX = 200;
// Per-source check interval in minutes, honoured by the existing check; there is
// no separate scheduler. 0 means every check run: the effective frequency every
// source had before intervals existed, kept for migrated rows and the explicit
// default for new sources.
export const SOURCE_CHECK_INTERVALS = [0, 60, 180, 360, 720, 1440, 10080] as const;
export const SOURCE_DEFAULT_CHECK_INTERVAL = 0;
// The attempt time is stored when a scan finishes, after the check listed the
// source. A run starting this many minutes before the due time already selects
// the source, so an hourly source on an hourly check does not drift to every
// second run. It is far below the shortest non-zero interval.
export const SOURCE_DUE_TOLERANCE_MINUTES = 10;
export type SourceCheckInterval = typeof SOURCE_CHECK_INTERVALS[number];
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

export const sourceCheckInterval = z.number().int()
  .refine((value): value is SourceCheckInterval => (SOURCE_CHECK_INTERVALS as readonly number[]).includes(value), 'Expected a supported check interval in minutes');
export const listSourcesArguments = z.object({ includeDisabled: z.boolean().optional(), includeNotDue: z.boolean().optional() }).strict();
export const recordSourceCheckArguments = z.object({
  sourceId,
  result: z.enum(SOURCE_RESULTS),
  reason: z.enum(SOURCE_REASONS).optional(),
  note: sourceNote.optional(),
  checkpoint: sourceCheckpoint.optional(),
}).strict();
export type RecordSourceCheck = z.infer<typeof recordSourceCheckArguments>;
export const createSourceArguments = z.object({ type: sourceType, name: sourceName, checkIntervalMinutes: sourceCheckInterval.optional() }).strict();
export const updateSourceArguments = z.object({ enabled: z.boolean().optional(), checkIntervalMinutes: sourceCheckInterval.optional() }).strict()
  .refine(value => value.enabled !== undefined || value.checkIntervalMinutes !== undefined, 'Expected enabled or checkIntervalMinutes');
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
  id: string; type: string; name: string; enabled: boolean; createdAt: string; updatedAt: string;
  lastAttempt: SourceAttempt | null; lastCompleteSuccessAt: string | null; checkpoint: string | null;
  checkIntervalMinutes: number; nextDueAt: string | null;
};

/**
 * When the interval next elapses since the last attempt (any result). Null when
 * the source is checked on every run or has never been attempted: it is due now.
 */
export function sourceNextDueAt(lastAttemptAt: string | null, checkIntervalMinutes: number): string | null {
  if (!lastAttemptAt || checkIntervalMinutes <= 0) return null;
  return new Date(Date.parse(lastAttemptAt) + checkIntervalMinutes * 60000).toISOString();
}
/** Whether a check run starting at `now` selects the source. */
export function sourceDue(nextDueAt: string | null, now: number): boolean {
  return nextDueAt === null || now >= Date.parse(nextDueAt) - SOURCE_DUE_TOLERANCE_MINUTES * 60000;
}
// A task's link to the registry, resolved at read time. A deleted source keeps
// its last known name; the task and its stored `sourceId` are never rewritten.
export type SourceLink = { id: string; type: string; name: string; state: 'enabled' | 'disabled' | 'deleted' };
