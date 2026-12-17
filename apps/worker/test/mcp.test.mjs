import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateKeyPair } from 'jose';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { fixture, actor, issuer } from './fixture.mjs';
import { runtime } from './runtime.mjs';
import { readFileSync } from 'node:fs';
import { followUpStatus } from '@supervisor/core/next-action';

let keys, mf, base, token, client, otherKey;
beforeAll(async () => {
  keys = await fixture(); token = await keys.token();
  otherKey = (await generateKeyPair('RS256')).privateKey;
  mf = await runtime(keys.jwks); base = await mf.ready;
  client = await connect(token);
});
afterAll(async () => { await client?.close(); await mf?.dispose(); });
async function connect(assertion) {
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), { requestInit: { headers: { 'Cf-Access-Jwt-Assertion': assertion } } }));
  return c;
}
async function tool(name, args, c = client) {
  const result = await c.callTool({ name, arguments: args });
  return { failed: !!result.isError, value: JSON.parse(result.content[0].text) };
}
async function create(id, patch = {}) {
  const result = await tool('upsert_record', { id, expectedRev: 0, patch });
  expect(result.failed).toBe(false); return result.value;
}
async function audit(id) { return (await tool('get_audit', { recordId: id })).value; }

describe('SQLite DO via real MCP SDK', () => {
  it('keeps stored null and numeric names in raw MCP get/list after dashboard and relationship projection', async () => {
    const prefix = 'synthetic:raw-name-';
    const original = [];
    for (const [suffix, value] of [['null', null], ['number', 42]]) {
      original.push(await create(prefix + suffix, { name: value, state: value }));
    }
    expect((await tool('add_task_relationship', { type: 'relates_to', fromTaskId: original[0].id, toTaskId: original[1].id })).failed).toBe(false);
    const snapshot = await mf.dispatchFetch(new URL('/api/data.json', base), { headers: { 'Cf-Access-Jwt-Assertion': token } }).then(r => r.json());
    for (const record of original) {
      const other = original.find(r => r.id !== record.id);
      expect(snapshot.records.find(r => r.id === record.id)).toMatchObject({ name: record.id, state: 'verification' });
      expect((await tool('list_task_relationships', { taskId: record.id })).value).toEqual([
        { type: 'relates_to', perspective: 'relates_to', otherTask: { id: other.id, name: other.id, state: 'verification' } },
      ]);
      expect((await tool('get_record', { id: record.id })).value).toEqual(record);
    }
    const listed = (await tool('list_records', { prefix })).value;
    expect(listed).toEqual(original);
    expect(listed.map(r => r.data.name)).toEqual([null, 42]);
    expect(listed.map(r => r.data.state)).toEqual([null, 42]);
  });

  it('reports the connected application build version through MCP initialization', () => {
    expect(client.getServerVersion()).toEqual({ name: 'supervisor-live', version: JSON.parse(readFileSync('package.json')).version });
  });

  it('validates named link groups through MCP and preserves existing and custom data on readback', async () => {
    const id = 'synthetic:link-groups';
    const link = { label: 'Source', url: 'https://example.com/source', revisionVerified: true };
    const links = { slack: [link], changes: [], preview: [], issues: [], other: [], 'Test reports': [link], Empty: [] };
    const original = await create(id, { links });
    expect(original.data.links).toEqual(links);
    expect((await tool('get_record', { id })).value).toEqual(original);
    for (const invalid of [
      { Invalid: [{ ...link, url: 'http://example.com' }] },
      { Invalid: [{ ...link, url: 'javascript:alert(1)' }] },
      { Invalid: [{ ...link, url: 'https://example-owner@example.com' }] },
      { Invalid: [{ ...link, url: '/relative' }] },
      { Invalid: [{ ...link, label: 'a'.repeat(201) }] },
      { Invalid: [{ ...link, label: 'Bad\nlabel' }] },
      { Invalid: [null] }, { Invalid: 'text' }, [], null,
      ...['', ' ', 'a'.repeat(65), 'Bad\nname', '\tName', 'A\u007fB'].map(name => ({ [name]: [] })),
    ]) {
      expect((await client.callTool({ name: 'upsert_record', arguments: { id, expectedRev: 1, patch: { links: invalid } } })).isError).toBe(true);
    }
    expect((await tool('get_record', { id })).value).toEqual(original);
    expect(await audit(id)).toHaveLength(1);
    const updated = await tool('upsert_record', { id, expectedRev: 1, patch: { status: 'Updated' } });
    expect(updated.value.data.links).toEqual(links);
    const { tools } = await client.listTools();
    expect(tools.find(t => t.name === 'upsert_record').inputSchema.properties.patch.properties).toHaveProperty('links');
  });

  it('sets, updates, preserves and clears due dates through MCP with durable readback', async () => {
    const id = 'synthetic:due-date';
    const original = await create(id, { name: 'Task', dueDate: '2026-03-10' });
    expect(original.data.dueDate).toBe('2026-03-10');
    const updated = await tool('upsert_record', { id, expectedRev: 1, patch: { dueDate: '2026-03-12' } });
    expect(updated.failed).toBe(false);
    expect((await tool('get_record', { id })).value.data.dueDate).toBe('2026-03-12');
    await tool('upsert_record', { id, expectedRev: 2, patch: { status: 'Updated' } });
    expect((await tool('get_record', { id })).value.data.dueDate).toBe('2026-03-12');
    for (const dueDate of ['2026-02-30', '2026-13-01', '2026-1-5', '2026-03-10T12:00:00Z']) {
      expect((await client.callTool({ name: 'upsert_record', arguments: { id, expectedRev: 3, patch: { dueDate } } })).isError).toBe(true);
    }
    expect((await tool('get_record', { id })).value.rev).toBe(3);
    expect(await audit(id)).toHaveLength(3);
    const cleared = await tool('upsert_record', { id, expectedRev: 3, patch: { dueDate: null } });
    expect(cleared.failed).toBe(false);
    expect((await tool('get_record', { id })).value.data).toEqual({ name: 'Task', status: 'Updated', dueDate: null });
    expect((await tool('list_records', { prefix: id })).value).toEqual([cleared.value]);
    expect((await audit(id))[0].changedFields).toEqual(['data.dueDate', 'rev', 'updatedAt']);
    const { tools } = await client.listTools();
    expect(tools.find(t => t.name === 'upsert_record').inputSchema.properties.patch.properties).toHaveProperty('dueDate');
    expect(tools.find(t => t.name === 'upsert_record').description).toContain('dueDate');
  });

  it('tracks handoff, acceptance and follow-up timing on nextAction with revision-checked readback', async () => {
    const id = 'synthetic:follow-up';
    const message = [{ label: 'Handoff message', url: 'https://example.com/message' }];
    const reply = [{ label: 'Accepted in thread', url: 'https://example.com/reply' }];
    const action = { label: 'Review results', responsible: 'Sample reviewer', links: { Slack: { state: 'missing' } } };
    let current = await create(id, { name: 'Task', state: 'review', dueDate: '2026-03-20', nextAction: action });
    expect(followUpStatus(current.data)).toMatchObject({ handoff: { status: 'unknown' }, acceptance: { status: 'unknown' } });
    current = (await tool('check_record', { id, expectedRev: 1, source: 'manual', result: 'Source checked' })).value;
    const { checkedAt, data: { lastCheck } } = current;
    const transition = async (patch, changedFields = ['data.nextAction']) => {
      const rev = current.rev;
      const result = await tool('upsert_record', { id, expectedRev: rev, patch });
      expect(result.failed).toBe(false);
      expect(result.value.rev).toBe(rev + 1);
      expect((await tool('get_record', { id })).value).toEqual(result.value);
      expect((await tool('list_records', { prefix: id })).value).toEqual([result.value]);
      const history = await audit(id);
      expect(history[0]).toMatchObject({ tool: 'upsert_record', fromRev: rev, toRev: rev + 1, changedFields: [...changedFields, 'rev', 'updatedAt'] });
      // Retrying the same event with its consumed revision conflicts without mutation or audit.
      expect(await tool('upsert_record', { id, expectedRev: rev, patch })).toEqual({ failed: true, value: { error: 'rev_conflict', currentRev: rev + 1 } });
      expect((await tool('get_record', { id })).value).toEqual(result.value);
      expect(await audit(id)).toHaveLength(history.length);
      current = result.value;
      // Follow-up timing never touches the task due date or the last source check.
      expect(current.data.dueDate).toBe('2026-03-20');
      expect(current.checkedAt).toBe(checkedAt);
      expect(current.data.lastCheck).toEqual(lastCheck);
      return current.data.nextAction;
    };
    const rejected = async patch => {
      const before = (await tool('get_record', { id })).value, history = await audit(id);
      expect(await tool('upsert_record', { id, expectedRev: before.rev, patch })).toEqual({ failed: true, value: { error: 'invalid_arguments' } });
      expect((await tool('get_record', { id })).value).toEqual(before);
      expect(await audit(id)).toHaveLength(history.length);
    };

    const handoff = { sentAt: '2026-03-10T09:00:00Z', evidence: message };
    const sent = await transition({ nextAction: { ...action, handoff, nextCheckAt: '2026-03-11T09:00:00Z' } });
    expect(sent).toEqual({ ...action, handoff, nextCheckAt: '2026-03-11T09:00:00Z' });
    // A sent message alone never implies acceptance, and cannot smuggle one in.
    expect(followUpStatus(current.data)).toMatchObject({ handoff: { status: 'sent' }, acceptance: { status: 'unknown' } });
    await rejected({ nextAction: { ...sent, handoff: { ...handoff, accepted: true } } });
    await rejected({ nextAction: { ...sent, acceptance: { confirmedAt: '2026-03-11T08:00:00Z' } } });
    await rejected({ nextAction: { ...sent, acceptance: { confirmedAt: '2026-03-11T08:00:00Z', evidence: [] } } });
    await rejected({ nextAction: { ...sent, nextCheckAt: '2026-03-12' } });

    // Repeated reminders replace the last reminder; rescheduling keeps evidence.
    const reminded = await transition({ nextAction: { ...sent, lastReminderAt: '2026-03-11T09:00:00Z', nextCheckAt: '2026-03-12T09:00:00Z' } });
    const remindedAgain = await transition({ nextAction: { ...reminded, lastReminderAt: '2026-03-12T09:00:00Z', nextCheckAt: '2026-03-13T09:00:00Z' } });
    expect(remindedAgain).toEqual({ ...action, handoff, lastReminderAt: '2026-03-12T09:00:00Z', nextCheckAt: '2026-03-13T09:00:00Z' });
    const rescheduled = await transition({ nextAction: { ...remindedAgain, nextCheckAt: '2026-03-16T09:00:00Z' } });
    expect(rescheduled).toEqual({ ...remindedAgain, nextCheckAt: '2026-03-16T09:00:00Z' });
    expect(followUpStatus(current.data).acceptance).toEqual({ status: 'unknown' });

    const acceptance = { confirmedAt: '2026-03-13T10:00:00Z', evidence: reply };
    const accepted = await transition({ nextAction: { ...rescheduled, acceptance } });
    expect(accepted).toEqual({ ...rescheduled, acceptance });
    expect(followUpStatus(current.data)).toMatchObject({ handoff: { status: 'sent', evidence: message }, acceptance: { status: 'confirmed', evidence: reply } });

    // Replacing the action drops the previous action's handoff, acceptance and reminders.
    const replacement = { label: 'Deploy preview', responsible: 'Sample operator', nextCheckAt: '2026-03-17T09:00:00Z' };
    expect(await transition({ nextAction: replacement })).toEqual(replacement);
    expect(followUpStatus(current.data)).toEqual({ action: 'Deploy preview', responsible: 'Sample operator', handoff: { status: 'unknown' }, acceptance: { status: 'unknown' }, lastReminderAt: null, nextCheckAt: '2026-03-17T09:00:00Z' });

    // Completion clears the action without carrying stale reminders forward.
    expect(await transition({ state: 'done', nextAction: null }, ['data.nextAction', 'data.state'])).toBeNull();
    expect(current.data).toEqual({ name: 'Task', state: 'done', dueDate: '2026-03-20', nextAction: null, lastCheck });
    expect(followUpStatus(current.data)).toBeNull();
  });

  it('keeps older nextAction records and clients working unchanged', async () => {
    const id = 'synthetic:legacy-next-action';
    const legacy = { label: 'Legacy review', isViewer: true, links: { preview: { state: 'not_relevant' } }, custom: { keep: true } };
    const original = await create(id, { name: 'Legacy', nextAction: legacy });
    expect(original.data.nextAction).toEqual(legacy);
    const updated = await tool('upsert_record', { id, expectedRev: 1, patch: { status: 'Updated' } });
    expect(updated.value.data.nextAction).toEqual(legacy);
    expect(followUpStatus(updated.value.data)).toEqual({ action: 'Legacy review', responsible: null, handoff: { status: 'unknown' }, acceptance: { status: 'unknown' }, lastReminderAt: null, nextCheckAt: null });
    const text = await tool('upsert_record', { id, expectedRev: 2, patch: { nextAction: 'Legacy text action' } });
    expect(text.failed).toBe(false);
    expect((await tool('get_record', { id })).value).toEqual(text.value);
    const { tools } = await client.listTools();
    expect(tools.find(t => t.name === 'upsert_record').inputSchema.properties.patch.properties).not.toHaveProperty('nextAction');
  });

  it('never confirms acceptance from the handoff message alone or before the handoff, through MCP', async () => {
    const id = 'synthetic:acceptance-proof';
    const message = [{ label: 'Handoff message', url: 'https://example.com/message' }];
    const handoff = { sentAt: '2026-03-10T09:00:00+01:00', evidence: message }; // 08:00Z
    const sent = { label: 'Review results', responsible: 'Sample reviewer', handoff };
    const original = await create(id, { name: 'Task', dueDate: '2026-03-20', nextAction: sent });
    for (const acceptance of [
      { confirmedAt: '2026-03-10T10:00:00Z', evidence: [{ label: 'Accepted in thread', url: 'https://example.com/message' }] },
      { confirmedAt: '2026-03-10T10:00:00Z', evidence: [{ label: 'Reply', url: 'https://EXAMPLE.com/message' }] },
      { confirmedAt: '2026-03-10T07:30:00Z', evidence: [{ label: 'Reply', url: 'https://example.com/reply' }] },
      { confirmedAt: '2026-03-10T09:30:00+02:00', evidence: [{ label: 'Reply', url: 'https://example.com/reply' }] },
    ]) {
      expect(await tool('upsert_record', { id, expectedRev: 1, patch: { nextAction: { ...sent, acceptance } } })).toEqual({ failed: true, value: { error: 'invalid_arguments' } });
    }
    expect((await tool('get_record', { id })).value).toEqual(original);
    expect(await audit(id)).toHaveLength(1);
    expect(followUpStatus(original.data).acceptance).toEqual({ status: 'unknown' });

    // A separate reply that is lexically earlier but a later instant than the handoff is valid.
    const acceptance = { confirmedAt: '2026-03-10T08:30:00Z', evidence: [{ label: 'Reply', url: 'https://example.com/reply' }] };
    const accepted = await tool('upsert_record', { id, expectedRev: 1, patch: { nextAction: { ...sent, acceptance } } });
    expect(accepted.failed).toBe(false);
    expect((await tool('get_record', { id })).value).toEqual(accepted.value);
    expect(accepted.value.data).toEqual({ name: 'Task', dueDate: '2026-03-20', nextAction: { ...sent, acceptance } });
    expect(followUpStatus(accepted.value.data)).toMatchObject({ handoff: { status: 'sent', evidence: message }, acceptance: { status: 'confirmed', ...acceptance } });
    // A stale retry conflicts; an invalid write on the current revision changes nothing.
    expect(await tool('upsert_record', { id, expectedRev: 1, patch: { nextAction: { ...sent, acceptance } } })).toEqual({ failed: true, value: { error: 'rev_conflict', currentRev: 2 } });
    expect(await tool('upsert_record', { id, expectedRev: 2, patch: { nextAction: { ...sent, acceptance: { ...acceptance, evidence: message } } } })).toEqual({ failed: true, value: { error: 'invalid_arguments' } });
    expect((await tool('get_record', { id })).value).toEqual(accepted.value);
    expect(await audit(id)).toHaveLength(2);
  });

  it('reads legacy text and who as the action and responsible party without implying acceptance', async () => {
    const id = 'synthetic:legacy-text-who';
    const legacy = { text: 'Inspect the plan', who: 'Operator', isViewer: false };
    const original = await create(id, { name: 'Legacy', nextAction: legacy });
    expect(original.data.nextAction).toEqual(legacy);
    const read = (await tool('get_record', { id })).value;
    expect(read).toEqual(original);
    expect(followUpStatus(read.data)).toEqual({ action: 'Inspect the plan', responsible: 'Operator', handoff: { status: 'unknown' }, acceptance: { status: 'unknown' }, lastReminderAt: null, nextCheckAt: null });
    expect(await tool('upsert_record', { id, expectedRev: 0, patch: { status: 'Updated' } })).toEqual({ failed: true, value: { error: 'rev_conflict', currentRev: 1 } });
    const updated = await tool('upsert_record', { id, expectedRev: 1, patch: { status: 'Updated' } });
    expect(updated.value.data.nextAction).toEqual(legacy);
    expect(followUpStatus(updated.value.data)).toEqual(followUpStatus(read.data));
  });

  it('collects the first category match after earlier nonmatching IDs with limit 1', async () => {
    const prefix = 'synthetic:category-limit:';
    await create(prefix + '0', { category: 'Other', agent: 'Operations' });
    await create(prefix + '1', { category: 'Other', project: 'Operations' });
    const first = await create(prefix + '2', { category: 'Operations', agent: 'Agent A', project: 'sample' });
    await create(prefix + '3', { category: 'Operations' });
    expect((await tool('list_records', { prefix, category: 'Operations', limit: 1 })).value).toEqual([first]);
  });
  it('filters all folded fallback variants while matching explicit categories exactly', async () => {
    const prefix = 'synthetic:folded-category:';
    const explicit = await create(prefix + '0', { category: 'Qrs', agent: 'Q.R.S.' });
    const variants = [];
    for (const [index, agent] of ['Q.R.S.', 'Q.R.S', 'Qrs'].entries()) {
      variants.push(await create(prefix + (index + 1), { agent }));
    }
    const project = await create(prefix + '4', { agent: '...', project: 'Q R S' });
    await create(prefix + '5', { agent: '...', project: '...' });
    const otherExplicit = await create(prefix + '6', { category: 'Q.R.S.', project: 'Other project' });
    const fallbacks = [...variants, project];
    expect((await tool('list_records', { prefix, category: 'QRS' })).value).toEqual(fallbacks);
    expect((await tool('list_records', { prefix, category: 'Qrs' })).value).toEqual([explicit, ...fallbacks]);
    expect((await tool('list_records', { prefix, category: 'Q.R.S.' })).value).toEqual([...fallbacks, otherExplicit]);
    expect((await tool('list_records', { prefix, category: 'q r s', limit: 1 })).value).toEqual([variants[0]]);
    expect((await tool('list_records', { prefix, category: '...' })).value).toEqual([]);
    for (const record of [explicit, ...fallbacks, otherExplicit]) {
      expect((await tool('get_record', { id: record.id })).value).toEqual(record);
    }
  });
  it('round-trips category, filters before limit, and clears to the legacy fallback without changing attribution', async () => {
    const prefix = 'synthetic:category:';
    const legacy = { agent: 'Agent A', project: 'sample', owner: 'Operator', extra: { keep: true } };
    const skipped = await create(prefix + '0', { ...legacy, category: 'Other' });
    const original = await create(prefix + '1', legacy);
    const fallback = await create(prefix + '2', { project: 'sample', owner: 'Operator' });
    expect(original.data).not.toHaveProperty('category');
    expect((await tool('list_records', { prefix, category: 'Agent A' })).value).toEqual([original]);
    const updated = (await tool('upsert_record', { id: original.id, expectedRev: original.rev, patch: { category: ' Operations ' } })).value;
    expect(updated.data).toEqual({ ...legacy, category: 'Operations' });
    expect((await tool('get_record', { id: original.id })).value).toEqual(updated);
    expect((await tool('list_records', { prefix })).value).toEqual([skipped, updated, fallback]);
    expect((await tool('list_records', { prefix, category: ' Operations ', limit: 1 })).value).toEqual([updated]);
    expect((await tool('list_records', { prefix, category: 'operations' })).value).toEqual([]);
    const cleared = (await tool('upsert_record', { id: original.id, expectedRev: updated.rev, patch: { category: null } })).value;
    expect(cleared.data).toEqual({ ...legacy, category: null });
    expect((await tool('get_record', { id: original.id })).value).toEqual(cleared);
    expect((await tool('list_records', { prefix, category: 'Operations' })).value).toEqual([]);
    expect((await tool('list_records', { prefix, category: 'Agent A' })).value).toEqual([cleared]);
    expect((await tool('list_records', { prefix, category: 'sample' })).value).toEqual([fallback]);
    const projectCategory = (await tool('upsert_record', { id: fallback.id, expectedRev: 1, patch: { category: 'Operations' } })).value;
    expect(projectCategory.data).toEqual({ ...fallback.data, category: 'Operations' });
    const projectCleared = (await tool('upsert_record', { id: fallback.id, expectedRev: 2, patch: { category: null } })).value;
    expect((await tool('list_records', { prefix, category: 'sample' })).value).toEqual([projectCleared]);
    const preserved = (await tool('upsert_record', { id: original.id, expectedRev: cleared.rev, patch: { status: 'Updated' } })).value;
    expect(preserved.data).toEqual({ ...legacy, category: null, status: 'Updated' });
    expect((await audit(original.id))[1].changedFields).toEqual(['data.category', 'rev', 'updatedAt']);
  });
  it('rejects invalid category writes and list filters at the MCP boundary without mutation', async () => {
    const id = 'synthetic:category-validation';
    const original = await create(id, { agent: 'Agent A', owner: 'Operator', category: 'a'.repeat(64) });
    for (const category of ['', '   ', 'a'.repeat(65), '\tCategory', 'Category\n', 'A\u0000B', 'A\u007fB', 42, false, {}, []]) {
      expect((await client.callTool({ name: 'upsert_record', arguments: { id, expectedRev: 1, patch: { category } } })).isError).toBe(true);
      expect((await client.callTool({ name: 'list_records', arguments: { category } })).isError).toBe(true);
    }
    expect((await client.callTool({ name: 'list_records', arguments: { category: null } })).isError).toBe(true);
    expect((await tool('get_record', { id })).value).toEqual(original);
    expect(await audit(id)).toHaveLength(1);
    const { tools } = await client.listTools();
    expect(tools.find(t => t.name === 'list_records').inputSchema.properties).toHaveProperty('category');
    expect(tools.find(t => t.name === 'upsert_record').inputSchema.properties.patch.properties).toHaveProperty('category');
  });
  it('requires expectedRev 0 for a new record and reports current rev without writing', async () => {
    const id = 'synthetic:new';
    expect(await tool('upsert_record', { id, expectedRev: 4, patch: {} })).toEqual({ failed: true, value: { error: 'rev_conflict', currentRev: 0 } });
    expect(await audit(id)).toEqual([]);
    expect(await create(id, { name: 'New' })).toMatchObject({ id, data: { name: 'New' }, rev: 1, checkedAt: null });
  });
  it('rejects stale revisions, preserves data and appends no failure audit', async () => {
    const id = 'synthetic:conflict'; await create(id, { keep: true });
    expect(await tool('upsert_record', { id, expectedRev: 0, patch: { keep: false } })).toEqual({ failed: true, value: { error: 'rev_conflict', currentRev: 1 } });
    expect((await tool('get_record', { id })).value.data.keep).toBe(true);
    expect(await audit(id)).toHaveLength(1);
  });
  it('serializes concurrent updates: exactly one winner and one audit', async () => {
    const id = 'synthetic:race'; await create(id);
    const results = await Promise.all([1, 2].map(n => tool('upsert_record', { id, expectedRev: 1, patch: { n } })));
    expect(results.filter(r => !r.failed)).toHaveLength(1);
    expect(results.find(r => r.failed).value).toEqual({ error: 'rev_conflict', currentRev: 2 });
    expect(await audit(id)).toHaveLength(2);
  });
  it('explicit check sets checkedAt, lastCheck and rev; upsert preserves checkedAt and shallow merges', async () => {
    const id = 'synthetic:check'; await create(id, { preserved: 1, nested: { a: 1, b: 2 } });
    const checked = (await tool('check_record', { id, expectedRev: 1, result: 'passed', source: 'slack', sourceRef: 'https://example.invalid/thread', claimedAt: '2026-01-01T12:00:00+01:00', evidence: ['test evidence'] })).value;
    expect(checked.rev).toBe(2); expect(Date.parse(checked.checkedAt)).not.toBeNaN();
    expect(checked.data.lastCheck).toEqual({ result: 'passed', source: 'slack', sourceRef: 'https://example.invalid/thread', claimedAt: '2026-01-01T12:00:00+01:00', evidence: ['test evidence'], recordedAt: checked.checkedAt, actor, clientId: null });
    const updated = (await tool('upsert_record', { id, expectedRev: 2, patch: { nested: { a: 3 } } })).value;
    expect(updated.checkedAt).toBe(checked.checkedAt); expect(updated.rev).toBe(3);
    expect(updated.data.lastCheck).toEqual(checked.data.lastCheck);
    expect(updated.data).toMatchObject({ preserved: 1, nested: { a: 3 } });
    expect(updated.data.nested.b).toBeUndefined();
    expect(await tool('check_record', { id, expectedRev: 1, result: 'stale', source: 'manual' })).toEqual({ failed: true, value: { error: 'rev_conflict', currentRev: 3 } });
    const rows = await audit(id);
    expect(rows).toHaveLength(3);
    expect(rows.every(row => row.actor === actor)).toBe(true);
    expect(rows.map(r => [r.fromRev, r.toRev])).toEqual([[2, 3], [1, 2], [0, 1]]);
    expect(rows[1]).toMatchObject({ source: 'slack', actor, clientId: null, at: checked.checkedAt });
    expect(rows[1].changedFields).toContain('checkedAt');
    expect(rows[0].changedFields).not.toContain('checkedAt');
  });
  it('rejects checkedAt in any upsert, including null and new records', async () => {
    for (const checkedAt of [null, '2026-01-01T00:00:00Z']) {
      expect((await tool('upsert_record', { id: 'synthetic:forbidden-check', expectedRev: 0, patch: { checkedAt } })).value.error).toBe('checkedAt_requires_check_tool');
    }
    expect(await audit('synthetic:forbidden-check')).toEqual([]);
  });
  it.each(['checkedAt', 'lastCheck'])('rejects upsert patch %s and preserves checkedAt, lastCheck, revision and audit', async field => {
    const id = `synthetic:protected-${field}`; await create(id);
    const checked = (await tool('check_record', { id, expectedRev: 1, result: 'claimed', source: 'api' })).value;
    for (const value of [null, 'spoofed', { actor: 'spoofed', recordedAt: '2000-01-01T00:00:00Z' }]) {
      expect(await tool('upsert_record', { id, expectedRev: 2, patch: { [field]: value } })).toEqual({ failed: true, value: { error: 'checkedAt_requires_check_tool' } });
      expect((await tool('get_record', { id })).value).toEqual(checked);
      expect(await audit(id)).toHaveLength(2);
    }
    expect((await tool('upsert_record', { id: `${id}-new`, expectedRev: 0, patch: { [field]: null } })).value.error).toBe('checkedAt_requires_check_tool');
    expect(await audit(`${id}-new`)).toEqual([]);
  });
  it('rejects client-supplied clientId in tool args; verified identity audit records null', async () => {
    const id = 'synthetic:client-id'; await create(id);
    const args = { id, expectedRev: 1, result: 'claimed', source: 'github' };
    const rejected = await client.callTool({ name: 'check_record', arguments: { ...args, clientId: 'spoofed-client' } });
    expect(rejected.isError).toBe(true);
    expect(await audit(id)).toHaveLength(1);
    // Even unrecognized signed claim names and other headers cannot substitute
    // for a documented Managed OAuth client-id claim.
    const c = new Client({ name: 'spoofed-client', version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), { requestInit: { headers: {
      'Cf-Access-Jwt-Assertion': await keys.token({ client_id: 'unproven-claim', azp: 'unproven-claim' }),
      'X-Client-Id': 'spoofed-header', 'CF-Access-Client-Id': 'spoofed-service-token',
    } } }));
    try {
      const checked = (await tool('check_record', args, c)).value;
      expect(checked.data.lastCheck).toMatchObject({ actor, source: 'github', clientId: null });
      expect(await audit(id)).toHaveLength(2);
      expect((await audit(id))[0]).toMatchObject({ actor, source: 'github', clientId: null });
    } finally { await c.close(); }
  });
  it('requires a source enum and ISO claimedAt; invalid claims do not write', async () => {
    const id = 'synthetic:invalid-claim'; await create(id);
    for (const extra of [{}, { source: 'browser' }, { source: 'api', claimedAt: 'yesterday' }]) {
      const result = await client.callTool({ name: 'check_record', arguments: { id, expectedRev: 1, result: 'claimed', ...extra } });
      expect(result.isError).toBe(true);
    }
    expect(await audit(id)).toHaveLength(1);
    expect((await tool('get_record', { id })).value.checkedAt).toBeNull();
  });
  it('check cannot create a record', async () => {
    expect((await tool('check_record', { id: 'synthetic:missing', expectedRev: 0, result: 'x', source: 'manual' })).value.error).toBe('record_not_found');
  });
  it('enforces read-only identity capabilities; JWT scope claims cannot escalate', async () => {
    const reader = await connect(await keys.token({ email: 'reader@example.invalid', scope: 'supervisor:read supervisor:write' }));
    try {
      expect((await tool('list_records', {}, reader)).failed).toBe(false);
      for (const [name, extra] of [['upsert_record', { patch: {} }], ['check_record', { result: 'x', source: 'manual' }]]) {
        expect((await tool(name, { id: 'synthetic:reader', expectedRev: 0, ...extra }, reader)).value.error).toBe('insufficient_scope');
      }
      await create('synthetic:reader-endpoint');
      expect((await tool('list_task_relationships', { taskId: 'synthetic:reader-endpoint' }, reader)).value).toEqual([]);
      for (const name of ['add_task_relationship', 'remove_task_relationship']) {
        expect((await tool(name, { type: 'blocks', fromTaskId: 'synthetic:reader-endpoint', toTaskId: 'synthetic:reader' }, reader)).value.error).toBe('insufficient_scope');
      }
      expect(await audit('synthetic:reader')).toEqual([]);
    } finally { await reader.close(); }
  });
  it('discovers strict JSON Schemas and annotations for all sixteen tools including destructive delete', async () => {
    const { tools } = await client.listTools();
    expect(tools.map(t => t.name).sort()).toEqual(['add_task_relationship', 'check_record', 'delete_record', 'get_audit', 'get_record', 'list_records', 'list_sources', 'list_supervision_items', 'list_task_relationships', 'record_source_check', 'remove_task_relationship', 'start_source_handoff', 'upsert_record', 'create_source', 'update_source', 'match_request'].sort());
    for (const t of tools) {
      const relationshipWrite = ['add_task_relationship', 'remove_task_relationship'].includes(t.name);
      const recordWrite = ['upsert_record', 'check_record', 'delete_record'].includes(t.name);
      const sourceWrite = ['record_source_check', 'start_source_handoff', 'create_source', 'update_source'].includes(t.name);
      const write = recordWrite || relationshipWrite || sourceWrite;
      // Starting a handoff returns the outstanding one again; recording a direct result does not.
      expect(t.annotations).toMatchObject({ readOnlyHint: !write, destructiveHint: t.name === 'delete_record', idempotentHint: !recordWrite && t.name !== 'record_source_check' && t.name !== 'update_source', openWorldHint: false });
      expect(t.inputSchema.type).toBe('object');
      expect(t.inputSchema.additionalProperties).toBe(false);
      if (recordWrite) expect(t.inputSchema.required).toContain('expectedRev');
      if (t.name === 'delete_record') {
        expect(t.inputSchema.required).toEqual(['id', 'expectedRev']);
        expect(Object.keys(t.inputSchema.properties).sort()).toEqual(['expectedRev', 'id']);
        expect(t.inputSchema.properties).toEqual({
          id: tools.find(tool => tool.name === 'upsert_record').inputSchema.properties.id,
          expectedRev: tools.find(tool => tool.name === 'upsert_record').inputSchema.properties.expectedRev,
        });
        expect(t.description).toContain('Permanently removes the record');
        expect(t.description).toContain('supervisor:write');
      }
      if (relationshipWrite) {
        expect(t.inputSchema.required).toEqual(['type', 'fromTaskId', 'toTaskId']);
        expect(t.inputSchema.properties.type.enum).toEqual(['relates_to', 'blocks']);
      }
    }
  });
  it('write-only identity can mutate relationships but cannot list them', async () => {
    const instance = await runtime(keys.jwks, { permissions: ['supervisor:write'] });
    const c = new Client({ name: 'writer', version: '1' });
    try {
      await c.connect(new StreamableHTTPClientTransport(new URL('/mcp', await instance.ready), { requestInit: { headers: { 'Cf-Access-Jwt-Assertion': token } } }));
      for (const id of ['synthetic:writer-a', 'synthetic:writer-b']) expect((await tool('upsert_record', { id, expectedRev: 0, patch: {} }, c)).failed).toBe(false);
      const args = { type: 'blocks', fromTaskId: 'synthetic:writer-a', toTaskId: 'synthetic:writer-b' };
      expect((await tool('add_task_relationship', args, c)).value.created).toBe(true);
      expect((await tool('list_task_relationships', { taskId: args.fromTaskId }, c)).value.error).toBe('insufficient_scope');
      expect((await tool('remove_task_relationship', args, c)).value).toEqual({ removed: true });
    } finally { await c.close(); await instance.dispose(); }
  });
  it('lists records needing supervisory action through MCP, paginated, scoped and without side effects', async () => {
    const instance = await runtime(keys.jwks);
    const origin = await instance.ready;
    const open = async assertion => {
      const c = new Client({ name: 'supervision', version: '1' });
      await c.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin), { requestInit: { headers: { 'Cf-Access-Jwt-Assertion': assertion } } }));
      return c;
    };
    const c = await open(token);
    const reader = await open(await keys.token({ email: 'reader@example.invalid' }));
    const writeOnly = await runtime(keys.jwks, { permissions: ['supervisor:write'] });
    let w;
    try {
      const listed = (await c.listTools()).tools.find(t => t.name === 'list_supervision_items');
      expect(listed.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      expect(Object.keys(listed.inputSchema.properties).sort()).toEqual(['cursor', 'limit']);
      expect(listed.description).toContain('supervisor:read');
      const handoff = { sentAt: '2000-01-01T00:00:00Z', evidence: [{ label: 'Message', url: 'https://example.com/message' }] };
      const label = fields => ({ label: 'Review results', responsible: 'Sample reviewer', ...fields });
      const seed = {
        'synthetic:sv-1-check': { owner: 'Sample operator', nextAction: label({ nextCheckAt: '2000-01-02T00:00:00Z' }) },
        'synthetic:sv-2-future': { nextAction: label({ handoff, lastReminderAt: '2000-01-03T00:00:00Z', nextCheckAt: '2999-01-01T00:00:00Z' }) },
        'synthetic:sv-3-done': { state: 'done', dueDate: '2000-01-01', nextAction: label({ handoff }) },
        'synthetic:sv-4-handoff': { nextAction: label({ handoff }) },
        'synthetic:sv-5-legacy': { name: 'Legacy', nextStep: 'Inspect live updates' },
        'synthetic:sv-6-missing': { name: 'No next step' },
        'synthetic:sv-7-decision': { dueDate: '2000-01-01', requestedFrom: [{ email: actor }], nextAction: label() },
      };
      for (const [id, patch] of Object.entries(seed)) expect((await tool('upsert_record', { id, expectedRev: 0, patch }, c)).failed).toBe(false);
      const snapshot = () => instance.dispatchFetch(new URL('/api/data.json', origin), { headers: { 'Cf-Access-Jwt-Assertion': token } }).then(r => r.json());
      const before = await snapshot();
      const audits = (await tool('get_audit', {}, c)).value;
      const read = async (client, limit) => {
        const items = [];
        let cursor;
        do {
          const page = await tool('list_supervision_items', { limit, ...(cursor ? { cursor } : {}) }, client);
          expect(page.failed).toBe(false);
          expect(page.value.items.length).toBeLessThanOrEqual(limit);
          items.push(...page.value.items); cursor = page.value.nextCursor;
        } while (cursor);
        return items;
      };
      const expected = [
        ['synthetic:sv-1-check', ['check_overdue'], 'owner_follow_up'],
        ['synthetic:sv-4-handoff', ['handoff_unacknowledged'], 'owner_follow_up'],
        ['synthetic:sv-6-missing', ['next_step_missing'], 'owner_follow_up'],
        ['synthetic:sv-7-decision', ['commitment_missed'], 'user_decision'],
      ];
      const first = await read(c, 2);
      expect(first.map(item => [item.id, item.reasons.map(reason => reason.code), item.kind])).toEqual(expected);
      expect(first[0]).toEqual({ id: 'synthetic:sv-1-check', rev: 1, updatedAt: before.records[0].updatedAt, checkedAt: null, owner: 'Sample operator', responsible: 'Sample reviewer', kind: 'owner_follow_up', waitingOnYou: false, reasons: [{ code: 'check_overdue', nextCheckAt: '2000-01-02T00:00:00Z', lastReminderAt: null }] });
      expect(first[3]).toMatchObject({ waitingOnYou: true });
      expect(first.every(item => !('data' in item) && !('name' in item))).toBe(true);
      expect(await read(c, 1)).toEqual(first);
      expect(await read(reader, 100)).toEqual(first.map(item => ({ ...item, waitingOnYou: false })));
      expect(await tool('list_supervision_items', { cursor: 'bad cursor' }, c)).toEqual({ failed: true, value: { error: 'invalid_arguments' } });
      // Repeated reads change no record, audit row or store version.
      const after = await snapshot();
      expect(after.version).toBe(before.version);
      expect(after.records.map(r => [r.id, r.rev, r.updatedAt])).toEqual(before.records.map(r => [r.id, r.rev, r.updatedAt]));
      expect((await tool('get_audit', {}, c)).value).toEqual(audits);
      w = new Client({ name: 'writer', version: '1' });
      await w.connect(new StreamableHTTPClientTransport(new URL('/mcp', await writeOnly.ready), { requestInit: { headers: { 'Cf-Access-Jwt-Assertion': token } } }));
      expect(await tool('list_supervision_items', {}, w)).toEqual({ failed: true, value: { error: 'insufficient_scope' } });
      const stranger = await fetch(new URL('/mcp', origin), { method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': await keys.token({ email: 'stranger@example.invalid' }), 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_supervision_items', arguments: {} } }) });
      expect(stranger.status).toBe(403);
      expect(await stranger.json()).toEqual({ error: 'forbidden' });
    } finally { await w?.close(); await c.close(); await reader.close(); await writeOnly.dispose(); await instance.dispose(); }
  });
  it('filters list_records to open records and records waiting on the verified caller, matching the dashboard', async () => {
    const instance = await runtime(keys.jwks);
    const origin = await instance.ready;
    const subject = crypto.randomUUID(), other = crypto.randomUUID();
    const assertion = await keys.token({ sub: subject });
    const open = async jwt => {
      const c = new Client({ name: 'list-filters', version: '1' });
      await c.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin), { requestInit: { headers: { 'Cf-Access-Jwt-Assertion': jwt } } }));
      return c;
    };
    const c = await open(assertion);
    const readerJwt = await keys.token({ email: 'reader@example.invalid', sub: subject });
    const reader = await open(readerJwt), emailOnly = await open(token);
    try {
      const listed = (await c.listTools()).tools.find(t => t.name === 'list_records');
      expect(Object.keys(listed.inputSchema.properties)).toEqual(expect.arrayContaining(['open', 'waitingOnYou', 'updatedSince']));
      expect(listed.description).toContain('waitingOnYou');
      const bySubject = [{ issuer, sub: subject }], byEmail = [{ email: actor }];
      const seed = {
        'synthetic:lf-a-stateless': {},
        'synthetic:lf-b-subject': { state: 'in_progress', requestedFrom: bySubject },
        'synthetic:lf-c-email': { state: 'in_progress', requestedFrom: byEmail },
        'synthetic:lf-d-other': { state: 'in_progress', requestedFrom: [{ issuer, sub: other }, { email: 'other@example.invalid' }] },
        'synthetic:lf-e-paused': { state: 'paused', requestedFrom: bySubject },
        'synthetic:lf-f-backlog': { state: 'backlog', requestedFrom: byEmail },
        'synthetic:lf-g-deferred': { state: 'deferred', requestedFrom: bySubject },
        'synthetic:lf-h-done': { state: 'done', requestedFrom: bySubject },
        'synthetic:lf-i-free-text': { state: 'in_progress', waitingOn: actor, nextAction: { text: 'Answer', who: actor, isViewer: true } },
      };
      const created = [];
      for (const [id, patch] of Object.entries(seed)) {
        const result = await tool('upsert_record', { id, expectedRev: 0, patch }, c);
        expect(result.failed).toBe(false); created.push(result.value);
      }
      const snapshot = jwt => instance.dispatchFetch(new URL('/api/data.json', origin), { headers: { 'Cf-Access-Jwt-Assertion': jwt } }).then(r => r.json());
      const before = await snapshot(assertion);
      const audits = (await tool('get_audit', {}, c)).value;
      const ids = async (args, client = c) => { const result = await tool('list_records', args, client); expect(result.failed).toBe(false); return result.value.map(r => r.id); };

      expect(await ids({ open: true })).toEqual(created.filter(r => r.data.state !== 'done').map(r => r.id));
      expect(await ids({ waitingOnYou: true })).toEqual(['synthetic:lf-b-subject', 'synthetic:lf-c-email']);
      // Subject principal only, email-only principal only, and both: MCP equals the dashboard "On you" set.
      for (const [viewer, jwt] of [[c, assertion], [reader, readerJwt], [emailOnly, token]]) {
        const onYou = (await snapshot(jwt)).records.filter(r => r.waitingOnYou).map(r => r.id);
        expect(await ids({ waitingOnYou: true }, viewer)).toEqual(onYou);
        expect(await ids({ open: true, waitingOnYou: true }, viewer)).toEqual(onYou);
      }
      expect(await ids({ waitingOnYou: true }, reader)).toEqual(['synthetic:lf-b-subject']);
      expect(await ids({ waitingOnYou: true }, emailOnly)).toEqual(['synthetic:lf-c-email']);
      expect(await ids({ open: true, waitingOnYou: true, prefix: 'synthetic:lf-c', limit: 1 })).toEqual(['synthetic:lf-c-email']);
      expect(await ids({ waitingOnYou: true, withoutSource: true, limit: 1 })).toEqual(['synthetic:lf-b-subject']);

      const last = created.at(-1);
      expect(await ids({ updatedSince: last.updatedAt })).toEqual(created.filter(r => r.updatedAt >= last.updatedAt).map(r => r.id));
      expect(await ids({ updatedSince: last.updatedAt })).toContain(last.id);
      expect(await ids({ updatedSince: new Date(Date.parse(last.updatedAt) + 1).toISOString() })).toEqual([]);
      expect(await ids({ updatedSince: '2000-01-01T01:00:00+01:00' })).toEqual(created.map(r => r.id));
      for (const updatedSince of ['yesterday', '2026-03-10', '2026-02-30T00:00:00Z']) {
        expect(await tool('list_records', { updatedSince }, c)).toEqual({ failed: true, value: { error: 'invalid_arguments' } });
      }
      expect(await ids({})).toEqual(created.map(r => r.id));

      // Read-only: no record, audit row or store version changes.
      const after = await snapshot(assertion);
      expect(after.version).toBe(before.version);
      expect(after.records.map(r => [r.id, r.rev, r.updatedAt])).toEqual(before.records.map(r => [r.id, r.rev, r.updatedAt]));
      expect((await tool('get_audit', {}, c)).value).toEqual(audits);
    } finally { await c.close(); await reader.close(); await emailOnly.close(); await instance.dispose(); }
  });
  it('literal prefix + limit filtering and dashboard data show synthetic rows live', async () => {
    await create('synthetic:percent%'); await create('synthetic:percent-other');
    const listed = (await tool('list_records', { prefix: 'synthetic:percent%', limit: 1 })).value;
    expect(listed.map(r => r.id)).toEqual(['synthetic:percent%']);
    await create('synthetic:💡-unicode');
    expect((await tool('list_records', { prefix: 'synthetic:💡' })).value.map(r => r.id)).toEqual(['synthetic:💡-unicode']);
    const data = await fetch(new URL('/api/data.json', base), { headers: { 'Cf-Access-Jwt-Assertion': token } }).then(r => r.json());
    expect(data.schemaVersion).toBe(1);
    expect(data.records.find(r => r.id === 'synthetic:check')).toMatchObject({ rev: 3, evidenceType: 'client_claim', independentFunctionalTest: false, stateLabel: 'Verification', lastCheck: { actor, source: 'slack', clientId: null } });
    expect(data.records.every(r => r.id.startsWith('synthetic:'))).toBe(true);
    const html = await fetch(base, { headers: { 'Cf-Access-Jwt-Assertion': token } }).then(r => r.text());
    expect(html).toContain('name="supervisor-data-url" content="/api/data.json"');
    expect(html).not.toContain('src="./data.js"');
  });
});

describe.each(['/mcp', '/api/data.json'])('Access JWT validation on %s', path => {
  async function request(assertion, rpc) {
    return fetch(new URL(path, base), { method: path === '/mcp' ? 'POST' : 'GET', headers: {
      ...(assertion ? { 'Cf-Access-Jwt-Assertion': assertion } : {}),
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
    }, ...(path === '/mcp' ? { body: JSON.stringify(rpc ?? { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'jwt-test', version: '1' } } }) } : {}) });
  }
  it('accepts a valid assertion', async () => { expect((await request(token)).status).toBe(200); });
  it('rejects unauthenticated and non-allowlisted identity on read tools, write tools and data API', async () => {
    for (const assertion of [undefined, await keys.token({ email: 'stranger@example.invalid' })]) {
      for (const [name, args] of [
        ['list_records', {}], ['get_record', { id: 'synthetic:check' }], ['get_audit', {}],
        ['upsert_record', { id: 'synthetic:stranger', expectedRev: 0, patch: {} }],
        ['check_record', { id: 'synthetic:check', expectedRev: 3, result: 'spoofed', source: 'manual' }],
      ]) {
        const response = await request(assertion, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } });
        expect(response.status).toBe(assertion ? 403 : 401);
        expect(await response.json()).toEqual({ error: 'forbidden' });
      }
    }
    expect(await audit('synthetic:stranger')).toEqual([]);
    expect((await tool('get_record', { id: 'synthetic:check' })).value.rev).toBe(3);
  });

  for (const [name, overrides] of [
    ['wrong aud', { aud: 'wrong' }], ['wrong issuer', { iss: 'https://wrong.cloudflareaccess.com' }],
    ['expired', { exp: 1 }], ['not yet valid', { nbf: 9999999999 }],
    ['missing subject', { sub: undefined }], ['empty subject', { sub: '' }], ['blank subject', { sub: ' ' }],
    ['service assertion', { common_name: 'synthetic-service.access', sub: '', email: undefined }],
    ['invalid email', { email: 'invalid' }],
    ['allow-list miss', { email: 'stranger@example.invalid' }], ['missing exp', { exp: undefined }],
  ]) {
    it(`rejects ${name} without OAuth headers`, async () => {
      const response = await request(await keys.token(overrides));
      expect(response.status).toBe(403); expect(response.headers.has('WWW-Authenticate')).toBe(false);
      expect(await response.json()).toEqual({ error: 'forbidden' });
    });
  }
  it('rejects a bad signature', async () => { expect((await request(await keys.token({}, otherKey))).status).toBe(403); });
  it('rejects unknown kid', async () => { expect((await request(await keys.token({}, undefined, 'unknown'))).status).toBe(403); });
  it('rejects missing assertion', async () => { expect((await request()).status).toBe(401); });
});

it('authenticates every asset and does not implement discovery or static data bypasses', async () => {
  for (const path of ['/', '/app.js', '/style.css', '/data.js', '/data.json', '/.well-known/oauth-authorization-server']) {
    const response = await fetch(new URL(path, base)); expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'forbidden' });
  }
});
