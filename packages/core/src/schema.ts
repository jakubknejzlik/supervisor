import { z } from 'zod';
import { parseDueDate } from './due-date';
import { usableLink } from './links';
import { CATEGORY_CHARACTERS, CATEGORY_MAX_LENGTH } from './category';

const id = z.string().min(1).max(200);
const expectedRev = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER - 1);
const limit = z.number().int().min(1).max(500).optional();
export const emailAddress = z.string().email().transform(value => value.toLowerCase());
export const requestedPrincipal = z.union([
  z.object({ issuer: z.string().url(), sub: z.string().min(1), email: emailAddress.optional() }).strict(),
  z.object({ email: emailAddress }).strict(),
]);
export const requestedFrom = z.array(requestedPrincipal).max(100);
export type RequestedPrincipal = z.infer<typeof requestedPrincipal>;
// Check controls before trimming so leading/trailing control characters cannot disappear.
export const category = z.string().regex(CATEGORY_CHARACTERS).trim().min(1).max(CATEGORY_MAX_LENGTH);
const linkName = z.string().min(1).max(CATEGORY_MAX_LENGTH).regex(CATEGORY_CHARACTERS).refine(value => value.trim().length > 0, 'Expected a nonblank name');
const linkLabel = z.string().min(1).max(200).regex(CATEGORY_CHARACTERS).refine(value => value.trim().length > 0, 'Expected a nonblank label');
const linkItem = z.object({ label: linkLabel, url: z.string().url() }).catchall(z.unknown()).refine(usableLink, 'Expected an HTTPS URL without credentials');
export const linkGroups = z.record(linkName, z.array(linkItem));
// nextAction follow-up timing. Validated by the store on writes (not advertised in the
// pinned MCP input schema). Legacy keys such as label, links and isViewer stay free-form.
const timestamp = z.string().datetime({ offset: true });
const actionEvidence = z.array(linkItem).max(50);
export const nextActionHandoff = z.object({ sentAt: timestamp, evidence: actionEvidence.optional() }).strict();
const confirmedAcceptance = z.object({ state: z.literal('confirmed'), confirmedAt: timestamp, by: linkLabel.optional(), evidence: actionEvidence.min(1) }).strict();
export const nextActionAcceptance = z.discriminatedUnion('state', [z.object({ state: z.literal('unknown') }).strict(), confirmedAcceptance]);
// A sent handoff message alone never proves acceptance.
const onlyHandoffEvidence = (acceptance: z.infer<typeof confirmedAcceptance>, handoff: unknown) => {
  const parsed = nextActionHandoff.safeParse(handoff);
  const sent = new Set(parsed.success ? (parsed.data.evidence ?? []).map(item => item.url) : []);
  return acceptance.evidence.every(item => sent.has(item.url));
};
export const nextAction = z.object({
  responsible: linkLabel.optional(),
  handoff: nextActionHandoff.nullable().optional(),
  acceptance: nextActionAcceptance.nullable().optional(),
  lastReminderAt: timestamp.nullable().optional(),
  nextCheckAt: timestamp.nullable().optional(),
}).catchall(z.unknown()).superRefine((action, ctx) => {
  if (action.acceptance?.state === 'confirmed' && onlyHandoffEvidence(action.acceptance, action.handoff)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['acceptance', 'evidence'], message: 'Acceptance evidence must not be only the handoff message' });
  }
}).nullable();
const valid = <T>(schema: z.ZodType<T>, value: unknown): T | null => {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : null;
};
export type NextActionTiming = {
  action: string | null; responsible: string | null;
  handoff: z.infer<typeof nextActionHandoff> | null;
  acceptance: { state: 'unknown' } | z.infer<typeof confirmedAcceptance>;
  lastReminderAt: string | null; nextCheckAt: string | null;
};
// Read projection only: never rewrites stored data. Missing, legacy or invalid
// values read as null; acceptance is unknown unless confirmed with its own evidence.
export function nextActionTiming(value: unknown): NextActionTiming {
  const action = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const accepted = valid(confirmedAcceptance, action.acceptance);
  return {
    action: typeof action.label === 'string' && action.label.trim() ? action.label : null,
    responsible: valid(linkLabel, action.responsible),
    handoff: valid(nextActionHandoff, action.handoff),
    acceptance: accepted && !onlyHandoffEvidence(accepted, action.handoff) ? accepted : { state: 'unknown' },
    lastReminderAt: valid(timestamp, action.lastReminderAt),
    nextCheckAt: valid(timestamp, action.nextCheckAt),
  };
}
// Other record fields remain extensible; known fields are validated on writes.
export const recordPatch = z.object({ links: linkGroups.optional(), category: category.nullable().optional(), dueDate: z.string().refine(value => parseDueDate(value) !== null, 'Expected a real calendar date in YYYY-MM-DD format').nullable().optional(), requestedFrom: requestedFrom.optional(), waitingOnYou: z.never().optional(), relationships: z.never().optional() }).catchall(z.unknown());
const relationship = z.object({ type: z.enum(['relates_to', 'blocks']), fromTaskId: id, toTaskId: id }).strict();
export const schemas = {
  list_task_relationships: z.object({ taskId: id }).strict(),
  add_task_relationship: relationship,
  remove_task_relationship: relationship,
  list_records: z.object({ prefix: z.string().max(200).optional(), category: category.optional(), limit }).strict(),
  get_record: z.object({ id }).strict(),
  upsert_record: z.object({ id, expectedRev, patch: recordPatch }).strict(),
  delete_record: z.object({ id, expectedRev }).strict(),
  check_record: z.object({
    id, expectedRev, result: z.string().min(1).max(4000),
    source: z.enum(['slack', 'github', 'api', 'manual']),
    sourceRef: z.string().min(1).max(2000).optional(),
    claimedAt: z.string().datetime({ offset: true }).optional(),
    evidence: z.array(z.string().max(2000)).max(50).optional(),
  }).strict(),
  get_audit: z.object({ recordId: id.optional(), limit }).strict(),
};
export type Tool = keyof typeof schemas;
export type Capability = 'supervisor:read' | 'supervisor:write';
export type Identity = { issuer: string; sub: string; email: string; clientId: string | null; capabilities: Capability[] };
export const isWrite = (tool: Tool) => tool === 'upsert_record' || tool === 'delete_record' || tool === 'check_record' || tool === 'add_task_relationship' || tool === 'remove_task_relationship';
export type StoreErrorCode = 'unknown_tool' | 'insufficient_scope' | 'invalid_arguments'
  | 'record_not_found' | 'rev_conflict' | 'checkedAt_requires_check_tool'
  | 'self_relationship' | 'record_has_relationships'
  | 'record_has_attachments' | 'record_has_pending_uploads';
export class StoreError extends Error {
  constructor(public code: StoreErrorCode, public currentRev?: number) { super(code); }
}
export type RecordValue = { id: string; data: Record<string, unknown>; rev: number; checkedAt: string | null; updatedAt: string };
// Display defaults only; never rewrite the stored data returned by MCP.
export function taskSummary(record: Pick<RecordValue, 'id' | 'data'>) {
  const { name, state } = record.data;
  return {
    id: record.id,
    name: typeof name === 'string' && name.length > 0 ? name : record.id,
    state: typeof state === 'string' && state.length > 0 ? state : 'verification',
  };
}
export type RelationshipView = { type: 'relates_to' | 'blocks'; perspective: 'relates_to' | 'blocks' | 'is_blocked_by'; otherTask: ReturnType<typeof taskSummary> };
