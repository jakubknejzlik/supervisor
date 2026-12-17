import { z } from 'zod';
import { parseDueDate } from './due-date';
import { usableLink } from './links';
import { CATEGORY_CHARACTERS, CATEGORY_MAX_LENGTH } from './category';
import { sourceId, listSourcesArguments, recordSourceCheckArguments, startSourceHandoffArguments, createSourceToolArguments, updateSourceToolArguments } from './sources';
import { matchRequestArguments } from './origin';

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
export const linkLabel = z.string().min(1).max(200).regex(CATEGORY_CHARACTERS).refine(value => value.trim().length > 0, 'Expected a nonblank label');
export const linkItem = z.object({ label: linkLabel, url: z.string().url() }).catchall(z.unknown()).refine(usableLink, 'Expected an HTTPS URL without credentials');
export const linkGroups = z.record(linkName, z.array(linkItem));
// Other record fields remain extensible; known fields are validated on writes.
export const recordPatch = z.object({ links: linkGroups.optional(), category: category.nullable().optional(), dueDate: z.string().refine(value => parseDueDate(value) !== null, 'Expected a real calendar date in YYYY-MM-DD format').nullable().optional(), requestedFrom: requestedFrom.optional(), waitingOnYou: z.never().optional(), relationships: z.never().optional() }).catchall(z.unknown());
const relationship = z.object({ type: z.enum(['relates_to', 'blocks']), fromTaskId: id, toTaskId: id }).strict();
export const schemas = {
  list_task_relationships: z.object({ taskId: id }).strict(),
  add_task_relationship: relationship,
  remove_task_relationship: relationship,
  // `sourceId` lists the tasks linked to one registry source (enabled, disabled
  // or deleted); `withoutSource: true` lists tasks without a registry link. Both
  // include open and completed tasks and cannot be combined. `open` and
  // `waitingOnYou` narrow to open records and records requested from the
  // verified caller; `updatedSince` (an ISO 8601 instant, checked by the store
  // so it fails as `invalid_arguments`) keeps records updated at or after it.
  list_records: z.object({ prefix: z.string().max(200).optional(), category: category.optional(), sourceId: sourceId.optional(), withoutSource: z.boolean().optional(), open: z.boolean().optional(), waitingOnYou: z.boolean().optional(), updatedSince: z.string().max(100).optional(), limit }).strict(),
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
  list_supervision_items: z.object({ limit: z.number().int().min(1).max(100).optional(), cursor: z.string().min(1).max(2048).optional() }).strict(),
  list_sources: listSourcesArguments,
  record_source_check: recordSourceCheckArguments,
  start_source_handoff: startSourceHandoffArguments,
  create_source: createSourceToolArguments,
  update_source: updateSourceToolArguments,
  match_request: matchRequestArguments,
};
export type Tool = keyof typeof schemas;
export type Capability = 'supervisor:read' | 'supervisor:write';
export type Identity = { issuer: string; sub: string; email: string; clientId: string | null; capabilities: Capability[] };
export const isWrite = (tool: Tool) => tool === 'upsert_record' || tool === 'delete_record' || tool === 'check_record' || tool === 'add_task_relationship' || tool === 'remove_task_relationship' || tool === 'record_source_check' || tool === 'start_source_handoff' || tool === 'create_source' || tool === 'update_source';
export type StoreErrorCode = 'unknown_tool' | 'insufficient_scope' | 'invalid_arguments'
  | 'record_not_found' | 'rev_conflict' | 'checkedAt_requires_check_tool'
  | 'self_relationship' | 'record_has_relationships'
  | 'record_has_attachments' | 'record_has_pending_uploads'
  | 'source_not_found' | 'source_deleted' | 'source_conflict' | 'source_key_conflict'
  | 'handoff_not_configured' | 'handoff_required' | 'handoff_outstanding' | 'handoff_not_found' | 'handoff_closed'
  | 'request_already_tracked';
export class StoreError extends Error {
  // taskId names the task that already tracks a verified request.
  constructor(public code: StoreErrorCode, public currentRev?: number, public taskId?: string) { super(code); }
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
