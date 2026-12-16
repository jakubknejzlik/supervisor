import { describe, expect, it } from 'vitest';
import { findHandled, handledKeys, lookupProblem, originStatus, parseOriginPatch, storedHandledRequests, storedOrigin, taskOrigin } from '@supervisor/core/origins';
import { schemas, isWrite } from '@supervisor/core/schema';

// Synthetic references only (`example:` IDs, `example.invalid` hosts).
const slack = { type: 'slack', name: 'Example workspace', account: 'example:workspace', item: 'example:message-1', thread: 'example:thread-1', url: 'https://chat.example.invalid/archives/example/p1' };
const note = { type: 'meeting', name: 'Weekly notes', account: 'example:notes', item: 'example:note-1', thread: 'example:meeting-1', links: [{ label: 'Meeting note', url: 'https://notes.example.invalid/note-1' }], context: 'Summarize the decisions' };
const task = (id, data, rev = 1) => ({ id, rev, data: { name: id, state: 'running', ...data } });

describe('origin schema', () => {
  it('accepts verified and unresolved origins and rejects unsafe or incomplete ones', () => {
    for (const origin of [slack, note, { ...note, action: 'example:action-2' }, { type: 'email', name: 'Support inbox' }]) expect(taskOrigin.safeParse(origin).success, JSON.stringify(origin)).toBe(true);
    for (const origin of [
      { ...slack, account: undefined }, { type: 'slack', name: 'x', account: 'a', action: 'b' }, { type: 'slack', name: 'x', url: 'https://chat.example.invalid/p' },
      { ...slack, url: 'http://chat.example.invalid/p1' }, { ...slack, url: 'https://user:pass@chat.example.invalid/p1' }, { ...slack, item: 'has space' },
      { ...slack, name: '' }, { ...slack, name: 'Bad\nname' }, { ...slack, type: 'Slack' }, { ...slack, extra: true },
      { ...note, links: [{ label: 'Note', url: 'javascript:alert(1)' }] }, { ...note, context: 'x'.repeat(2001) }, null, 'slack',
    ]) expect(taskOrigin.safeParse(origin).success, JSON.stringify(origin)).toBe(false);
  });

  it('is verified only with a scoped item ID, and for meeting notes the specific action', () => {
    expect(originStatus(storedOrigin(slack))).toBe('verified');
    expect(originStatus(storedOrigin(note))).toBe('unresolved');
    expect(originStatus(storedOrigin({ ...note, action: 'example:action-1' }))).toBe('verified');
    expect(originStatus(storedOrigin({ type: 'email', name: 'Support inbox' }))).toBe('unresolved');
    expect(originStatus(null)).toBe('unresolved');
    // Legacy or malformed stored values are ignored, never thrown on.
    expect(storedOrigin({ legacy: true })).toBe(null);
    expect(storedHandledRequests([null, { type: 'slack' }, { type: 'slack', account: 'a', item: 'b' }, { type: 'meeting', account: 'a', item: 'b' }])).toEqual([{ type: 'slack', account: 'a', item: 'b' }]);
    expect(storedHandledRequests('oops')).toEqual([]);
  });

  it('parses patch fields, keeps omission and null, and rejects invalid values', () => {
    expect(parseOriginPatch({ name: 'x' })).toEqual({});
    expect(parseOriginPatch({ origin: null, handledRequests: null })).toEqual({ origin: null, handledRequests: null });
    expect(parseOriginPatch({ origin: { ...slack, name: '  Example workspace  ' } }).origin.name).toBe('Example workspace');
    expect(parseOriginPatch({ origin: { ...slack, url: 'http://x.example.invalid' } })).toBe(null);
    expect(parseOriginPatch({ handledRequests: [{ type: 'meeting', account: 'a', item: 'b' }] })).toBe(null);
    expect(parseOriginPatch({ handledRequests: Array.from({ length: 101 }, (_, n) => ({ type: 'slack', account: 'a', item: `m${n}` })) })).toBe(null);
  });

  it('exposes a strict read-only lookup and validates its cross-field rules', () => {
    expect(isWrite('find_handled_request')).toBe(false);
    expect(Object.keys(schemas.find_handled_request.shape).sort()).toEqual(['account', 'action', 'item', 'thread', 'type']);
    expect(schemas.find_handled_request.safeParse({ type: 'slack', account: 'a', item: 'b', extra: 1 }).success).toBe(false);
    expect(lookupProblem({ type: 'slack', account: 'a' })).toBe('item_or_thread_required');
    expect(lookupProblem({ type: 'slack', account: 'a', thread: 't', action: 'x' })).toBe('action_requires_item');
    expect(lookupProblem({ type: 'slack', account: 'a', thread: 't' })).toBe(null);
  });
});

describe('handled request lookup', () => {
  const lookup = (tasks, query) => findHandled(tasks, { type: 'slack', account: 'example:workspace', ...query });

  it('matches the same request on open and completed tasks', () => {
    const open = [task('a', { origin: slack })], done = [task('a', { origin: slack, state: 'done' }, 4)];
    expect(lookup(open, { item: 'example:message-1' })).toEqual({ matches: [{ id: 'a', rev: 1, name: 'a', state: 'running', completed: false, via: 'origin' }], candidates: [] });
    expect(lookup(done, { item: 'example:message-1', thread: 'example:thread-1' }).matches).toEqual([{ id: 'a', rev: 4, name: 'a', state: 'done', completed: true, via: 'origin' }]);
  });

  it('matches references recorded later in handledRequests', () => {
    const tasks = [task('a', { origin: slack, state: 'done', handledRequests: [{ type: 'slack', account: 'example:workspace', item: 'example:reminder', thread: 'example:thread-1' }] })];
    expect(lookup(tasks, { item: 'example:reminder' }).matches.map(m => [m.id, m.via])).toEqual([['a', 'handledRequests']]);
  });

  it('returns a distinct request in the same thread only as a candidate, never as a match', () => {
    const result = lookup([task('a', { origin: slack })], { item: 'example:message-2', thread: 'example:thread-1' });
    expect(result.matches).toEqual([]);
    expect(result.candidates.map(c => [c.id, c.reason])).toEqual([['a', 'same_thread']]);
  });

  it('keeps the account, type and action scope of every reference', () => {
    const tasks = [task('a', { origin: slack })];
    expect(findHandled(tasks, { type: 'slack', account: 'example:other', item: 'example:message-1' })).toEqual({ matches: [], candidates: [] });
    expect(findHandled(tasks, { type: 'email', account: 'example:workspace', item: 'example:message-1' })).toEqual({ matches: [], candidates: [] });
    expect(lookup(tasks, { item: 'example:message-1', action: 'example:action-1' })).toEqual({ matches: [], candidates: [{ id: 'a', rev: 1, name: 'a', state: 'running', completed: false, reason: 'same_item' }] });
  });

  it('returns context-only similarity from meeting notes as candidates', () => {
    const unresolved = task('notes', { origin: note });
    const verified = task('action-1', { origin: { ...note, action: 'example:action-1' } });
    const query = { type: 'meeting', account: 'example:notes' };
    // The note alone, or an unresolved origin, can never prove the same action.
    expect(findHandled([unresolved, verified], { ...query, item: 'example:note-1' })).toMatchObject({ matches: [], candidates: [{ id: 'notes', reason: 'same_item' }, { id: 'action-1', reason: 'same_item' }] });
    expect(findHandled([unresolved, verified], { ...query, item: 'example:note-1', action: 'example:action-1' })).toMatchObject({ matches: [{ id: 'action-1', via: 'origin' }], candidates: [{ id: 'notes', reason: 'same_item' }] });
    expect(findHandled([unresolved], { ...query, thread: 'example:meeting-1' })).toMatchObject({ matches: [], candidates: [{ id: 'notes', reason: 'same_thread' }] });
  });

  it('ignores records without or with malformed origins', () => {
    const tasks = [task('legacy', { links: { other: [{ label: 'List', url: 'https://example.invalid/list' }] } }), task('bad', { origin: 'slack', handledRequests: {} })];
    expect(lookup(tasks, { item: 'example:message-1', thread: 'example:thread-1' })).toEqual({ matches: [], candidates: [] });
    expect([...handledKeys(tasks[1].data)]).toEqual([]);
  });
});
