import { z } from 'zod';
import { CATEGORY_CHARACTERS } from './category';
import { usableLink } from './links';
import { sourceName, sourceType } from './sources';

// A task's origin: the request that created it. `type` is the kind of source
// (slack, email, meeting, ...) with the registry's type rule. A verified origin
// names the exact item by an ID scoped to its source account or workspace
// (`account` + `item`); several actions from one thread or meeting add the
// action's own reference (`action`), which a meeting note always needs. An
// origin without `item`, or a meeting note without `action`, is unresolved: it
// keeps only the available context (`thread`, `context`, supporting `links`, and
// for a note its `url`) until a verified source is attached.

// Opaque reference text, compared exactly: never trimmed or case-folded.
export const ORIGIN_REF_MAX = 500;
export const ORIGIN_CONTEXT_MAX = 4000;
export const ORIGIN_LINKS_MAX = 20;
export const ORIGIN_REPEATS_MAX = 100;
export const originRef = z.string().min(1).max(ORIGIN_REF_MAX).regex(/^[^\x00-\x1f\x7f]*$/)
  .refine(value => value.trim() === value, 'Expected a reference without surrounding whitespace');
const httpsUrl = z.string().url().refine(url => usableLink({ label: 'url', url }), 'Expected an HTTPS URL without credentials');
// Supporting links use the task link label rule (defined here so the tool
// schemas can import this module without a cycle).
const supportingLink = z.object({
  label: z.string().min(1).max(200).regex(CATEGORY_CHARACTERS).refine(value => value.trim().length > 0, 'Expected a nonblank label'),
  url: httpsUrl,
}).strict();
// Multiline text without other control characters.
const context = z.string().max(ORIGIN_CONTEXT_MAX).regex(/^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*$/)
  .refine(value => value.trim().length > 0, 'Expected nonblank context');
// Another verified reference of the same request, such as a reminder or a
// repeated message. `type` defaults to the origin's type.
export const requestReference = z.object({ type: sourceType.optional(), account: originRef, item: originRef, action: originRef.optional() }).strict();
export const taskOrigin = z.object({
  type: sourceType,
  name: sourceName.optional(),
  account: originRef.optional(),
  thread: originRef.optional(),
  item: originRef.optional(),
  action: originRef.optional(),
  url: httpsUrl.optional(),
  context: context.optional(),
  links: z.array(supportingLink).max(ORIGIN_LINKS_MAX).optional(),
  repeats: z.array(requestReference).max(ORIGIN_REPEATS_MAX).optional(),
}).strict()
  .refine(origin => origin.item === undefined || origin.account !== undefined, { message: 'A verified item is scoped to its account', path: ['account'] })
  .refine(origin => origin.action === undefined || origin.item !== undefined, { message: 'An action reference needs its verified item', path: ['item'] })
  .refine(origin => origin.url === undefined || origin.item !== undefined, { message: 'A direct link needs the verified item; keep other links in links', path: ['url'] })
  .refine(origin => origin.repeats === undefined || origin.item !== undefined, { message: 'Handled repeats need the verified item', path: ['repeats'] });
export type TaskOrigin = z.infer<typeof taskOrigin>;

/** Write-boundary check: null clears the origin; omission keeps it. */
export function validateOrigin(value: unknown) {
  if (value !== null) taskOrigin.parse(value);
}

// One incoming request to look up before a task is created from it.
export const matchRequestArguments = z.object({
  type: sourceType, account: originRef,
  item: originRef.optional(), action: originRef.optional(), thread: originRef.optional(),
}).strict();
export type MatchRequest = z.infer<typeof matchRequestArguments>;
// Cross-field rule, kept out of the advertised object schema.
export function matchRequestProblem(request: MatchRequest): string | null {
  if (request.item === undefined && request.thread === undefined) return 'item_or_thread_required';
  if (request.action !== undefined && request.item === undefined) return 'action_requires_item';
  return null;
}

// A meeting note holds several actions, so its item ID alone does not identify
// one request: a meeting reference is verified only with its `action`. A
// note-only reference stays unresolved and is never more than a candidate.
export const MEETING_TYPE = 'meeting';
type Reference = { type: string; account?: string; item?: string; action?: string };
/** Whether a reference identifies exactly one request. */
export function verifiedReference(ref: Reference): boolean {
  return ref.account !== undefined && ref.item !== undefined && (ref.type !== MEETING_TYPE || ref.action !== undefined);
}
const requestKey = (ref: Reference) => JSON.stringify([ref.type, ref.account, ref.item, ref.action ?? null]);
// The origin's own reference and its repeats, with the repeat type defaulted.
function references(origin: TaskOrigin): Reference[] {
  return [origin, ...(origin.repeats ?? []).map(ref => ({ ...ref, type: ref.type ?? origin.type }))];
}
/**
 * The verified request identities a stored origin has handled: its own verified
 * reference and every verified repeat. Unreadable origins have none.
 */
export function requestKeys(stored: unknown): string[] {
  const parsed = taskOrigin.safeParse(stored);
  return parsed.success ? [...new Set(references(parsed.data).filter(verifiedReference).map(requestKey))] : [];
}

export type RequestRelation =
  | { kind: 'match'; via: 'origin' | 'repeat' }
  | { kind: 'candidate'; reason: 'same_item' | 'same_thread' | 'context_only' };

/**
 * How a stored origin relates to an incoming request. Only a verified request
 * equal in type, account, item and action (absent equals absent) to a verified
 * stored reference is a match; a meeting reference needs its action to be
 * verified. Everything else that only suggests the same request is a candidate
 * for review: the same item with another action (`same_item`), a shared thread
 * or meeting (`same_thread`), or an unresolved origin, such as one without an
 * item or a meeting note without an action, sharing the item, thread or meeting
 * (`context_only`). A verified repeat carries its own type and account, so it
 * matches in the request's scope even when the primary origin has another type
 * or account, like the write guard that keeps one task per verified request.
 * Unrelated or unreadable origins return null.
 */
export function requestRelation(stored: unknown, request: MatchRequest): RequestRelation | null {
  const parsed = taskOrigin.safeParse(stored);
  if (!parsed.success) return null;
  const origin = parsed.data;
  const verified = verifiedReference(origin);
  const [own, ...repeats] = references(origin);
  if (verifiedReference(request)) {
    const key = requestKey(request);
    if (verified && requestKey(own) === key) return { kind: 'match', via: 'origin' };
    if (repeats.some(ref => verifiedReference(ref) && requestKey(ref) === key)) return { kind: 'match', via: 'repeat' };
  }
  // Candidates only come from the primary origin's own type and account.
  if (origin.type !== request.type) return null;
  if (origin.account !== undefined && origin.account !== request.account) return null;
  if (request.item !== undefined) {
    const scoped = (ref: Reference) => ref.type === request.type && ref.account === request.account && ref.item === request.item;
    if (scoped(own) || repeats.some(scoped)) return { kind: 'candidate', reason: verified ? 'same_item' : 'context_only' };
  }
  const incoming = [request.thread, request.item].filter(value => value !== undefined);
  const known = [origin.thread, origin.item].filter(value => value !== undefined);
  if (incoming.some(value => known.includes(value))) return { kind: 'candidate', reason: verified ? 'same_thread' : 'context_only' };
  return null;
}
