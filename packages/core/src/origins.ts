import { z } from 'zod';
import { usableLink } from './links';
import { CATEGORY_CHARACTERS } from './category';
import { sourceType } from './sources';

// A task's origin: the request that created it. Agents supply references
// through MCP; Supervisor never reads mailboxes, Slack or meeting notes itself.
// `type` uses registry type names (slack, email, jira, ...); `meeting` marks
// meeting notes, where one note can hold several actions.
export const MEETING_TYPE = 'meeting';
export const ORIGIN_NAME_MAX = 120;
export const ORIGIN_CONTEXT_MAX = 2000;
export const ORIGIN_LINKS_MAX = 20;
export const HANDLED_REQUESTS_MAX = 100;
export const HANDLED_RESULTS_MAX = 50;

const noControls = /^[^\x00-\x1f\x7f]*$/;
// Opaque provider IDs (message, thread, note or action), scoped by `account`.
export const referencePart = z.string().regex(/^[\x21-\x7e]+$/, 'Expected a printable ID without spaces').max(500);
const originLink = z.object({
  label: z.string().min(1).max(200).regex(CATEGORY_CHARACTERS).refine(value => value.trim().length > 0, 'Expected a nonblank label'),
  url: z.string().url(),
}).strict().refine(usableLink, 'Expected an HTTPS URL without credentials');
const directUrl = z.string().url().refine(url => usableLink({ label: 'x', url }), 'Expected an HTTPS URL without credentials');

/**
 * `account` scopes every ID to one workspace or mailbox. `item` is a verified
 * item ID (message, email or meeting note) and `action` the specific action in
 * a thread or note. `url` is the direct link to that exact item.
 */
export const taskOrigin = z.object({
  type: sourceType,
  name: z.string().regex(noControls).trim().min(1).max(ORIGIN_NAME_MAX),
  account: referencePart.optional(),
  item: referencePart.optional(),
  action: referencePart.optional(),
  thread: referencePart.optional(),
  url: directUrl.optional(),
  context: z.string().trim().min(1).max(ORIGIN_CONTEXT_MAX).optional(),
  links: z.array(originLink).max(ORIGIN_LINKS_MAX).optional(),
}).strict().superRefine((origin, ctx) => {
  if (origin.item !== undefined && origin.account === undefined) ctx.addIssue({ code: 'custom', path: ['account'], message: 'An item ID is scoped to its account' });
  if (origin.action !== undefined && origin.item === undefined) ctx.addIssue({ code: 'custom', path: ['item'], message: 'An action belongs to an item' });
  if (origin.url !== undefined && origin.item === undefined) ctx.addIssue({ code: 'custom', path: ['url'], message: 'A direct link needs the verified item ID' });
});
export type TaskOrigin = z.infer<typeof taskOrigin>;

// A handled request recorded on a task by its verified reference. A meeting
// note reference must name the action: the note alone covers several requests.
export const requestRef = z.object({
  type: sourceType, account: referencePart, item: referencePart,
  action: referencePart.optional(), thread: referencePart.optional(),
}).strict().refine(ref => ref.type !== MEETING_TYPE || ref.action !== undefined, { path: ['action'], message: 'A meeting note reference names the action' });
export type RequestRef = z.infer<typeof requestRef>;
export const handledRequests = z.array(requestRef).max(HANDLED_REQUESTS_MAX);

// Advertised as a plain object schema; cross-field rules are checked by lookupProblem.
export const findHandledRequestArguments = z.object({
  type: sourceType, account: referencePart,
  item: referencePart.optional(), action: referencePart.optional(), thread: referencePart.optional(),
}).strict();
export type HandledLookup = z.infer<typeof findHandledRequestArguments>;
export function lookupProblem(query: HandledLookup): string | null {
  if (query.item === undefined && query.thread === undefined) return 'item_or_thread_required';
  if (query.action !== undefined && query.item === undefined) return 'action_requires_item';
  return null;
}

/** Validates the origin fields of an `upsert_record` patch; null clears either field. */
export function parseOriginPatch(patch: Record<string, unknown>) {
  const result: { origin?: TaskOrigin | null; handledRequests?: RequestRef[] | null } = {};
  if (Object.hasOwn(patch, 'origin') && patch.origin !== undefined) {
    if (patch.origin === null) result.origin = null;
    else {
      const parsed = taskOrigin.safeParse(patch.origin);
      if (!parsed.success) return null;
      result.origin = parsed.data;
    }
  }
  if (Object.hasOwn(patch, 'handledRequests') && patch.handledRequests !== undefined) {
    if (patch.handledRequests === null) result.handledRequests = null;
    else {
      const parsed = handledRequests.safeParse(patch.handledRequests);
      if (!parsed.success) return null;
      result.handledRequests = parsed.data;
    }
  }
  return result;
}

// Stored data stays extensible: malformed values from older writes are ignored, never rewritten.
export function storedOrigin(value: unknown): TaskOrigin | null {
  const parsed = taskOrigin.safeParse(value);
  return parsed.success ? parsed.data : null;
}
export function storedHandledRequests(value: unknown): RequestRef[] {
  return Array.isArray(value) ? value.flatMap(item => { const parsed = requestRef.safeParse(item); return parsed.success ? [parsed.data] : []; }) : [];
}

/**
 * Verified: the origin names a scoped item ID, and for a meeting note also the
 * specific action. Anything less, including no origin, still needs a source.
 */
export function originStatus(origin: TaskOrigin | null): 'verified' | 'unresolved' {
  if (!origin || origin.account === undefined || origin.item === undefined) return 'unresolved';
  return origin.type === MEETING_TYPE && origin.action === undefined ? 'unresolved' : 'verified';
}

const requestKey = (ref: { type: string; account: string; item: string; action?: string }) => JSON.stringify([ref.type, ref.account, ref.item, ref.action ?? null]);
type KeyedRef = { type: string; account: string; item: string; action?: string; thread?: string; via: 'origin' | 'handledRequests' };
/** Every verified request reference held by a task's stored data. */
export function handledRefs(data: Record<string, unknown>): KeyedRef[] {
  const origin = storedOrigin(data.origin);
  const refs: KeyedRef[] = [];
  if (origin && originStatus(origin) === 'verified') refs.push({ type: origin.type, account: origin.account!, item: origin.item!, action: origin.action, thread: origin.thread, via: 'origin' });
  for (const ref of storedHandledRequests(data.handledRequests)) refs.push({ ...ref, via: 'handledRequests' });
  return refs;
}
export const handledKeys = (data: Record<string, unknown>) => new Set(handledRefs(data).map(requestKey));

type Task = { id: string; rev: number; data: Record<string, unknown> };
export type HandledTask = { id: string; rev: number; name: string; state: string; completed: boolean };
export type HandledMatch = HandledTask & { via: KeyedRef['via'] };
export type HandledCandidate = HandledTask & { reason: 'same_item' | 'same_thread' };

/**
 * Exact matches share the verified type, account, item and action, across open
 * and completed tasks. Context alone (the same thread, or the same item without
 * a matching action) only yields a candidate for review, never a match.
 */
export function findHandled(tasks: Iterable<Task>, query: HandledLookup) {
  const key = query.item !== undefined && (query.type !== MEETING_TYPE || query.action !== undefined)
    ? requestKey({ type: query.type, account: query.account, item: query.item, action: query.action }) : null;
  const matches: HandledMatch[] = [], candidates: HandledCandidate[] = [];
  for (const task of tasks) {
    const name = typeof task.data.name === 'string' && task.data.name ? task.data.name : task.id;
    const state = typeof task.data.state === 'string' && task.data.state ? task.data.state : 'verification';
    const summary = { id: task.id, rev: task.rev, name, state, completed: state === 'done' };
    const refs = handledRefs(task.data);
    const match = key === null ? undefined : refs.find(ref => requestKey(ref) === key);
    if (match) { if (matches.length < HANDLED_RESULTS_MAX) matches.push({ ...summary, via: match.via }); continue; }
    // Context includes an unresolved origin's partial reference.
    const origin = storedOrigin(task.data.origin);
    const context = [...refs, ...(origin && origin.account !== undefined ? [{ type: origin.type, account: origin.account, item: origin.item, thread: origin.thread }] : [])]
      .filter(ref => ref.type === query.type && ref.account === query.account);
    const reason = query.item !== undefined && context.some(ref => ref.item === query.item) ? 'same_item'
      : query.thread !== undefined && context.some(ref => ref.thread === query.thread) ? 'same_thread' : null;
    if (reason && candidates.length < HANDLED_RESULTS_MAX) candidates.push({ ...summary, reason });
  }
  return { matches, candidates };
}
