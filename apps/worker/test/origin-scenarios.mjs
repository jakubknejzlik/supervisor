import { describe, expect, it } from 'vitest';
import { originView } from '../../dashboard/src/app.js';

// Shared by the in-memory store test and the real MCP runtime test.
// Synthetic references only: `example:` IDs and `example.invalid` links.
// `tool(name, args, who?)` returns `{failed, value}`; `snapshot()` the dashboard data.
export const message = (prefix, item, extra = {}) => ({ type: 'slack', account: `example:${prefix}`, item: `example:${item}`, thread: 'example:thread-1', ...extra });
export const originOf = ref => ({ ...ref, name: 'Example workspace', url: `https://chat.example.invalid/archives/${ref.item.slice(8)}` });

export function originScenarios(tool, snapshot) {
  const tasks = async prefix => (await tool('list_records', { prefix })).value;
  /**
   * The skill's documented step before creating a task: look the request up,
   * keep matched requests closed, reopen only on an explicit reopening and record
   * the decision for candidates. Returns what happened.
   */
  async function scan(prefix, request, { reopen = false, sameWorkAs = null } = {}) {
    const { type, account, item, action, thread } = request;
    const lookup = await tool('find_handled_request', { type, account, item, ...(action ? { action } : {}), ...(thread ? { thread } : {}) });
    expect(lookup.failed, JSON.stringify(lookup.value)).toBe(false);
    const { matches, candidates } = lookup.value;
    const known = matches.length > 0;
    const target = matches[0] ?? (reopen || sameWorkAs ? candidates.find(c => reopen || c.id === sameWorkAs) : undefined);
    if (target) {
      if (known && !reopen) return { outcome: 'matched', id: target.id, completed: target.completed };
      const record = (await tool('get_record', { id: target.id })).value;
      const handled = Array.isArray(record.data.handledRequests) ? record.data.handledRequests : [];
      const patch = { ...(known ? {} : { handledRequests: [...handled, request] }), ...(reopen && record.data.state === 'done' ? { state: 'running' } : {}) };
      const write = await tool('upsert_record', { id: target.id, expectedRev: record.rev, patch });
      expect(write.failed, JSON.stringify(write.value)).toBe(false);
      return { outcome: reopen ? 'reopened' : 'recorded', id: target.id, candidates };
    }
    const id = `${prefix}:task-${(await tasks(`${prefix}:`)).length + 1}`;
    const write = await tool('upsert_record', { id, expectedRev: 0, patch: { name: `Request ${item}`, state: 'running', origin: originOf(request) } });
    expect(write.failed, JSON.stringify(write.value)).toBe(false);
    return { outcome: 'created', id, candidates };
  }
  async function complete(id) {
    const record = (await tool('get_record', { id })).value;
    expect((await tool('upsert_record', { id, expectedRev: record.rev, patch: { state: 'done' } })).failed).toBe(false);
  }
  const states = async prefix => (await tasks(prefix)).map(task => [task.id, task.data.state]);

  describe('handled request lookup', () => {
    it('scanning the same request twice, then after completion, leaves a single task', async () => {
      const request = message('same', 'message-1');
      expect(await scan('same', request)).toMatchObject({ outcome: 'created', id: 'same:task-1', candidates: [] });
      expect(await scan('same', request)).toEqual({ outcome: 'matched', id: 'same:task-1', completed: false });
      await complete('same:task-1');
      expect(await scan('same', request)).toEqual({ outcome: 'matched', id: 'same:task-1', completed: true });
      expect(await states('same:')).toEqual([['same:task-1', 'done']]);
    });

    it('a reminder recorded on the completed task keeps the request closed on later scans', async () => {
      await scan('remind', message('remind', 'message-1'));
      await complete('remind:task-1');
      const reminder = message('remind', 'reminder-1');
      expect(await scan('remind', reminder, { sameWorkAs: 'remind:task-1' })).toMatchObject({ outcome: 'recorded', id: 'remind:task-1', candidates: [{ id: 'remind:task-1', reason: 'same_thread', completed: true }] });
      expect(await scan('remind', reminder)).toEqual({ outcome: 'matched', id: 'remind:task-1', completed: true });
      expect(await states('remind:')).toEqual([['remind:task-1', 'done']]);
    });

    it('tracks a distinct request in the same thread independently', async () => {
      await scan('distinct', message('distinct', 'message-1'));
      await complete('distinct:task-1');
      // The same thread is only context: a candidate for review, not a match.
      expect(await scan('distinct', message('distinct', 'message-2'))).toMatchObject({ outcome: 'created', id: 'distinct:task-2', candidates: [{ id: 'distinct:task-1', reason: 'same_thread' }] });
      expect(await scan('distinct', message('distinct', 'message-2'))).toEqual({ outcome: 'matched', id: 'distinct:task-2', completed: false });
      expect(await scan('distinct', message('distinct', 'message-1'))).toEqual({ outcome: 'matched', id: 'distinct:task-1', completed: true });
      expect(await states('distinct:')).toEqual([['distinct:task-1', 'done'], ['distinct:task-2', 'running']]);
    });

    it('returns context-only similarity as a candidate, not a match', async () => {
      const note = { type: 'meeting', account: 'example:notes', item: 'example:note-1', thread: 'example:meeting-1' };
      expect((await tool('upsert_record', { id: 'candidate:inferred', expectedRev: 0, patch: { name: 'Inferred from notes', origin: { ...note, name: 'Weekly notes', context: 'Someone should send the summary' } } })).failed).toBe(false);
      expect((await tool('find_handled_request', { ...note, action: 'example:action-7' })).value).toEqual({ matches: [], candidates: [{ id: 'candidate:inferred', rev: 1, name: 'Inferred from notes', state: 'verification', completed: false, reason: 'same_item' }] });
      expect((await tool('find_handled_request', { type: 'meeting', account: 'example:notes', thread: 'example:meeting-1' })).value).toMatchObject({ matches: [], candidates: [{ id: 'candidate:inferred', reason: 'same_thread' }] });
    });

    it('an explicit reopening reopens the existing task rather than creating a duplicate', async () => {
      await scan('reopen', message('reopen', 'message-1'));
      await complete('reopen:task-1');
      const reopening = message('reopen', 'message-9');
      expect(await scan('reopen', reopening, { reopen: true })).toMatchObject({ outcome: 'reopened', id: 'reopen:task-1' });
      const stored = await tasks('reopen:');
      expect(stored.map(task => [task.id, task.data.state])).toEqual([['reopen:task-1', 'running']]);
      expect(stored[0].data.handledRequests).toEqual([reopening]);
      // A direct duplicate of either handled reference is refused without mutation.
      for (const ref of [message('reopen', 'message-1'), reopening]) {
        expect(await tool('upsert_record', { id: 'reopen:duplicate', expectedRev: 0, patch: { name: 'Duplicate', origin: originOf(ref) } })).toEqual({ failed: true, value: { error: 'request_already_handled' } });
      }
      expect(await states('reopen:')).toEqual([['reopen:task-1', 'running']]);
    });
  });

  describe('origin fields', () => {
    it('are revision-checked, audited and readable like other task fields', async () => {
      const origin = originOf(message('audit', 'message-1'));
      expect((await tool('upsert_record', { id: 'audit:task', expectedRev: 0, patch: { name: 'Audited' } })).failed).toBe(false);
      expect(await tool('upsert_record', { id: 'audit:task', expectedRev: 0, patch: { origin } })).toEqual({ failed: true, value: { error: 'rev_conflict', currentRev: 1 } });
      const written = await tool('upsert_record', { id: 'audit:task', expectedRev: 1, patch: { origin: { ...origin, name: '  Example workspace  ' } } });
      expect(written.value).toMatchObject({ rev: 2, data: { origin } });
      expect((await tool('get_record', { id: 'audit:task' })).value.data.origin).toEqual(origin);
      const [latest] = (await tool('get_audit', { recordId: 'audit:task', limit: 1 })).value;
      expect(latest).toMatchObject({ tool: 'upsert_record', fromRev: 1, toRev: 2, changedFields: ['data.origin', 'rev', 'updatedAt'] });
      const cleared = await tool('upsert_record', { id: 'audit:task', expectedRev: 2, patch: { origin: null, handledRequests: null } });
      expect(cleared.value.data).toMatchObject({ origin: null, handledRequests: null });
      // Clearing frees the reference for another task.
      expect((await tool('upsert_record', { id: 'audit:moved', expectedRev: 0, patch: { origin } })).failed).toBe(false);
    });

    it('rejects invalid origins and lookups without mutation and requires write scope', async () => {
      for (const patch of [
        { origin: { type: 'slack', name: 'x', url: 'https://chat.example.invalid/p' } },
        { origin: { ...originOf(message('invalid', 'm')), url: 'http://chat.example.invalid/p' } },
        { origin: { type: 'slack' } }, { origin: 'slack' },
        { handledRequests: [{ type: 'meeting', account: 'example:notes', item: 'example:note-1' }] }, { handledRequests: 'x' },
      ]) expect(await tool('upsert_record', { id: 'invalid:task', expectedRev: 0, patch }), JSON.stringify(patch)).toEqual({ failed: true, value: { error: 'invalid_arguments' } });
      expect(await tasks('invalid:')).toEqual([]);
      for (const args of [{ type: 'slack', account: 'example:x' }, { type: 'slack', account: 'example:x', thread: 't', action: 'a' }]) {
        expect(await tool('find_handled_request', args)).toEqual({ failed: true, value: { error: 'invalid_arguments' } });
      }
      expect((await tool('find_handled_request', message('reader', 'm'), 'reader')).failed).toBe(false);
      expect(await tool('upsert_record', { id: 'reader:task', expectedRev: 0, patch: { origin: originOf(message('reader', 'm')) } }, 'reader')).toEqual({ failed: true, value: { error: 'insufficient_scope' } });
    });

    it('existing records without an origin keep working and project no origin', async () => {
      expect((await tool('upsert_record', { id: 'legacy:list-link', expectedRev: 0, patch: { name: 'Legacy', links: { other: [{ label: 'List', url: 'https://example.invalid/list' }] } } })).failed).toBe(false);
      expect((await tool('upsert_record', { id: 'legacy:list-link', expectedRev: 1, patch: { state: 'done' } })).value.rev).toBe(2);
      const records = (await snapshot()).records;
      const legacy = records.find(record => record.id === 'legacy:list-link');
      expect(legacy).not.toHaveProperty('origin');
      expect(legacy).not.toHaveProperty('handledRequests');
      expect(originView(legacy)).toMatchObject({ verified: false, url: null, name: null });
      expect(records.find(record => record.id === 'audit:task')).not.toHaveProperty('origin');
    });

    it('projects verified and unresolved origins for the dashboard', async () => {
      const records = (await snapshot()).records;
      const verified = records.find(record => record.id === 'same:task-1');
      expect(verified.origin).toMatchObject({ status: 'verified', type: 'slack', item: 'example:message-1' });
      expect(originView(verified)).toMatchObject({ verified: true, url: 'https://chat.example.invalid/archives/message-1', name: 'Example workspace' });
      const inferred = records.find(record => record.id === 'candidate:inferred');
      expect(inferred.origin.status).toBe('unresolved');
      expect(originView(inferred)).toMatchObject({ verified: false, url: null, context: 'Someone should send the summary' });
      expect(records.find(record => record.id === 'reopen:task-1').handledRequests).toEqual([message('reopen', 'message-9')]);
    });
  });
}
