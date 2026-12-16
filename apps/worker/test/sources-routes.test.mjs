import { afterAll, beforeAll, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { fixture } from './fixture.mjs';
import { runtime } from './runtime.mjs';

// Synthetic sources only, with the DO clock fixed through the test entrypoint.
const T0 = Date.parse('2026-12-01T08:00:00.000Z');
const minutes = n => new Date(T0 + n * 60000).toISOString();
let keys, mf, base, token, readerToken, client, stub;
beforeAll(async () => {
  keys = await fixture(); token = await keys.token(); readerToken = await keys.token({ email: 'reader@example.invalid' });
  mf = await runtime(keys.jwks); base = await mf.ready;
  const ns = await mf.getDurableObjectNamespace('STORE');
  stub = ns.get(ns.idFromName('supervisor-store-v1'));
  client = new Client({ name: 'sources-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), { requestInit: { headers: { 'Cf-Access-Jwt-Assertion': token } } }));
});
afterAll(async () => { await client?.close(); await mf?.dispose(); });
const at = n => stub.setSourceNow(T0 + n * 60000);
async function tool(name, args) {
  const result = await client.callTool({ name, arguments: args });
  return { failed: !!result.isError, value: JSON.parse(result.content[0].text) };
}
function api(method, path, body, { assertion = token, headers = {} } = {}) {
  return mf.dispatchFetch(new URL(path, base), {
    method, headers: { 'Cf-Access-Jwt-Assertion': assertion, 'Content-Type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}
const data = () => mf.dispatchFetch(new URL('/api/data.json', base), { headers: { 'Cf-Access-Jwt-Assertion': token } }).then(r => r.json());

it('lists the source tools with read-only and non-idempotent write annotations', async () => {
  const { tools } = await client.listTools();
  const list = tools.find(t => t.name === 'list_sources'), record = tools.find(t => t.name === 'record_source_check');
  expect(list.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  expect(record.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  expect(Object.keys(list.inputSchema.properties)).toEqual(['includeDisabled', 'includeNotDue']);
  expect(list.description).toContain('checkIntervalMinutes');
  expect(record.inputSchema.required.sort()).toEqual(['result', 'sourceId']);
  expect(record.inputSchema.properties.reason.enum).toEqual(['auth', 'permission', 'rate_limit', 'network', 'no_access', 'timeout', 'other']);
  expect(record.inputSchema.properties.note.maxLength).toBe(200);
  expect(record.description).toContain('supervisor:write');
});

it('adds, disables, re-enables and deletes sources through the dashboard API and records checks through MCP', async () => {
  await at(0);
  const created = [];
  for (const [type, name] of [['slack', 'Acme workspace'], ['slack', 'Partner workspace'], ['email', 'Support inbox'], ['jira', 'Acme Jira']]) {
    const response = await api('POST', '/api/sources', { type, name });
    expect(response.status).toBe(201);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    created.push((await response.json()).source);
  }
  const [slack, partner, email] = created;
  expect((await data()).sourceCoverage.map(source => source.name).sort()).toEqual(['Acme Jira', 'Acme workspace', 'Partner workspace', 'Support inbox']);

  await at(10);
  expect((await tool('record_source_check', { sourceId: slack.id, result: 'success', checkpoint: 'ts-10' })).value.source.lastCompleteSuccessAt).toBe(minutes(10));
  await at(20);
  const partial = await tool('record_source_check', { sourceId: slack.id, result: 'incomplete', reason: 'timeout' });
  expect(partial.value.source).toMatchObject({ lastAttempt: { at: minutes(20), result: 'incomplete', reason: 'timeout' }, lastCompleteSuccessAt: minutes(10), checkpoint: 'ts-10' });
  expect((await tool('record_source_check', { sourceId: slack.id, result: 'incomplete', reason: 'timeout', checkpoint: 'ts-20' })).value).toEqual({ error: 'invalid_arguments' });
  // Schema validation rejects an oversized note before the store; nothing is recorded.
  expect((await client.callTool({ name: 'record_source_check', arguments: { sourceId: slack.id, result: 'failed', reason: 'other', note: 'n'.repeat(201) } })).isError).toBe(true);
  expect((await tool('list_sources', {})).value.sources.find(source => source.id === slack.id).lastAttempt.at).toBe(minutes(20));

  await at(30);
  const disabled = await api('PATCH', `/api/sources/${partner.id}`, { enabled: false });
  expect(disabled.status).toBe(200);
  expect((await disabled.json()).source.enabled).toBe(false);
  expect((await tool('list_sources', {})).value.sources.map(source => source.id)).not.toContain(partner.id);
  expect((await tool('list_sources', { includeDisabled: true })).value.sources.map(source => source.id)).toContain(partner.id);
  expect((await tool('record_source_check', { sourceId: partner.id, result: 'failed', reason: 'auth' })).value.source.enabled).toBe(false);
  expect((await (await api('PATCH', `/api/sources/${partner.id}`, { enabled: true })).json()).source).toMatchObject({ enabled: true, lastAttempt: { result: 'failed', reason: 'auth' } });

  const task = (await tool('upsert_record', { id: 'sources:task', expectedRev: 0, patch: { name: 'From email', sourceId: email.id } })).value;
  expect((await api('DELETE', `/api/sources/${email.id}`, {})).status).toBe(400);
  const deleted = await api('DELETE', `/api/sources/${email.id}`, { confirm: true });
  expect(deleted.status).toBe(200);
  expect(await deleted.json()).toEqual({ deleted: true, id: email.id });
  expect((await api('DELETE', `/api/sources/${email.id}`, { confirm: true })).status).toBe(410);
  expect((await tool('record_source_check', { sourceId: email.id, result: 'success' })).value).toEqual({ error: 'source_deleted' });
  expect((await tool('list_sources', { includeDisabled: true })).value.sources.map(source => source.id)).not.toContain(email.id);
  expect((await tool('get_record', { id: task.id })).value).toEqual(task);
  const snapshot = await data();
  expect(snapshot.records.find(record => record.id === task.id).sourceLink).toEqual({ id: email.id, type: 'email', name: 'Support inbox', state: 'deleted' });
  expect(snapshot.sourceCoverage.find(source => source.id === slack.id).attempts.map(attempt => attempt.result)).toEqual(['incomplete', 'success']);
  expect((await tool('get_audit', { recordId: `source:${email.id}` })).value.map(row => row.tool)).toEqual(['delete_source', 'create_source']);
});

it('sets a check interval in the dashboard API and lists a source for the check only when it is due', async () => {
  await at(0);
  const created = await api('POST', '/api/sources', { type: 'jira', name: 'Daily Jira', checkIntervalMinutes: 1440 });
  expect(created.status).toBe(201);
  const daily = (await created.json()).source;
  expect(daily).toMatchObject({ checkIntervalMinutes: 1440, nextCheckAt: null, due: true });
  expect((await api('POST', '/api/sources', { type: 'jira', name: 'Bad', checkIntervalMinutes: 45 })).status).toBe(400);
  const due = async () => (await tool('list_sources', {})).value.sources.map(source => source.id);
  expect(await due()).toContain(daily.id);
  expect((await tool('record_source_check', { sourceId: daily.id, result: 'success' })).value.source).toMatchObject({ nextCheckAt: minutes(1440), due: false });
  await at(60);
  expect(await due()).not.toContain(daily.id);
  expect((await tool('list_sources', { includeNotDue: true })).value.sources.find(source => source.id === daily.id)).toMatchObject({ due: false, nextCheckAt: minutes(1440) });
  expect((await data()).sourceCoverage.find(source => source.id === daily.id)).toMatchObject({ checkIntervalMinutes: 1440, nextCheckAt: minutes(1440), due: false });

  const hourly = await api('PATCH', `/api/sources/${daily.id}`, { checkIntervalMinutes: 60 });
  expect(hourly.status).toBe(200);
  expect((await hourly.json()).source).toMatchObject({ checkIntervalMinutes: 60, nextCheckAt: minutes(60), due: true, lastAttempt: { at: minutes(0) } });
  expect(await due()).toContain(daily.id);
  expect((await api('PATCH', `/api/sources/${daily.id}`, { checkIntervalMinutes: 61 })).status).toBe(400);
  expect((await api('PATCH', `/api/sources/${daily.id}`, {})).status).toBe(400);
  expect((await api('DELETE', `/api/sources/${daily.id}`, { confirm: true })).status).toBe(200);
});

it('marks a source for webhook handoff in the dashboard API and runs one handoff through MCP', async () => {
  const { tools } = await client.listTools();
  const start = tools.find(t => t.name === 'start_source_handoff'), record = tools.find(t => t.name === 'record_source_check');
  expect(start.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  expect(start.inputSchema.required).toEqual(['sourceId']);
  expect(Object.keys(start.inputSchema.properties)).toEqual(['sourceId']);
  expect(start.description).toContain('supervisor:write');
  expect(Object.keys(record.inputSchema.properties)).toContain('handoffId');

  await at(0);
  const created = await api('POST', '/api/sources', { type: 'slack', name: 'Handoff workspace' });
  const id = (await created.json()).source.id;
  expect((await api('PATCH', `/api/sources/${id}`, { checkMode: 'webhook' })).status).toBe(400);
  const marked = await api('PATCH', `/api/sources/${id}`, { checkMode: 'handoff' });
  expect(marked.status).toBe(200);
  expect((await marked.json()).source).toMatchObject({ checkMode: 'handoff', handoff: null, due: true });
  expect((await tool('record_source_check', { sourceId: id, result: 'success' })).value).toEqual({ error: 'handoff_required' });

  const started = (await tool('start_source_handoff', { sourceId: id })).value;
  expect(started).toMatchObject({ created: true, handoff: { startedAt: minutes(0), answerBy: minutes(60) } });
  await at(5);
  expect((await tool('list_sources', {})).value.sources.map(source => source.id)).not.toContain(id);
  expect((await tool('start_source_handoff', { sourceId: id })).value).toMatchObject({ created: false, handoff: started.handoff });
  await at(10);
  const answer = { sourceId: id, handoffId: started.handoff.id, result: 'success', checkpoint: 'ts-10' };
  const first = (await tool('record_source_check', answer)).value;
  expect(first.source).toMatchObject({ lastAttempt: { at: minutes(10), result: 'success' }, lastCompleteSuccessAt: minutes(10), handoff: null });
  expect((await tool('record_source_check', answer)).value).toMatchObject({ duplicate: true, attempt: first.attempt });
  expect((await tool('record_source_check', { ...answer, checkpoint: 'ts-11' })).value).toEqual({ error: 'handoff_closed' });
  expect((await data()).sourceCoverage.find(source => source.id === id)).toMatchObject({ checkMode: 'handoff', handoff: null, attempts: [first.attempt] });
  expect((await api('DELETE', `/api/sources/${id}`, { confirm: true })).status).toBe(200);
});

it('rejects reader writes, cross-site requests, non-JSON bodies, malformed IDs and other methods without mutation', async () => {
  const before = (await data()).sourceCoverage;
  expect((await api('POST', '/api/sources', { type: 'slack', name: 'Reader' }, { assertion: readerToken })).status).toBe(403);
  expect((await api('POST', '/api/sources', { type: 'slack', name: 'Cross' }, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403);
  expect((await api('POST', '/api/sources', { type: 'slack', name: 'Foreign' }, { headers: { Origin: 'https://attacker.example' } })).status).toBe(403);
  expect((await api('POST', '/api/sources', 'type=slack&name=Form', { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })).status).toBe(415);
  expect((await api('POST', '/api/sources', '{', {})).status).toBe(400);
  expect((await api('POST', '/api/sources', { type: 'Slack!', name: 'Bad' })).status).toBe(400);
  expect((await api('PATCH', '/api/sources/not-a-uuid', { enabled: false })).status).toBe(400);
  expect((await api('PATCH', '/api/sources/00000000-0000-4000-8000-000000000001', { enabled: false })).status).toBe(404);
  expect((await api('GET', '/api/sources')).status).toBe(405);
  expect((await api('PUT', '/api/sources/00000000-0000-4000-8000-000000000001', { enabled: true })).status).toBe(405);
  expect((await data()).sourceCoverage).toEqual(before);
});

// Synthetic hint texts only; no real workspace, channel or person.
const HINTS = 'In the Example workspace, inspect every pinned message in #project-updates\nand follow its thread, including replies to older roots.';
const UNICODE = 'Projdi připnuté zprávy v #novinky 🐎\n\t— včetně odpovědí ve „starých“ vláknech.';
const HTML_LIKE = '<img src=x onerror="alert(1)"><b>bold</b> & <script>x()</script>';
const source = async id => (await tool('list_sources', { includeDisabled: true, includeNotDue: true })).value.sources.find(row => row.id === id);
const coverage = async id => (await data()).sourceCoverage.find(row => row.id === id);

it('creates, edits, toggles, rejects stale edits and clears hints through the dashboard API with readback through data.json and MCP', async () => {
  await at(100);
  const created = await api('POST', '/api/sources', { type: 'slack', name: 'Hints workspace', hints: HINTS });
  expect(created.status).toBe(201);
  const { source: a } = await created.json();
  expect(a.hints).toBe(HINTS);
  const b = (await (await api('POST', '/api/sources', { type: 'email', name: 'Hints inbox' })).json()).source;
  expect(b.hints).toBe(null);
  await at(101); await tool('record_source_check', { sourceId: a.id, result: 'success', checkpoint: 'ts-101' });
  const before = await coverage(a.id);

  await at(110);
  const edited = await api('PATCH', `/api/sources/${a.id}`, { hints: UNICODE, expectedHints: HINTS });
  expect(edited.status).toBe(200);
  expect((await edited.json()).source).toEqual({ ...(await source(a.id)), hints: UNICODE });
  // A second editor still based on the old text is rejected and changes nothing.
  const stale = await api('PATCH', `/api/sources/${a.id}`, { hints: 'Stale editor', expectedHints: HINTS });
  expect(stale.status).toBe(409);
  expect(await stale.json()).toEqual({ error: 'source_conflict' });
  expect((await api('PATCH', `/api/sources/${a.id}`, { hints: 'No base' })).status).toBe(400);
  expect((await source(a.id)).hints).toBe(UNICODE);

  // Toggling enabled keeps the hints; omission preserves them.
  expect((await (await api('PATCH', `/api/sources/${a.id}`, { enabled: false })).json()).source).toMatchObject({ enabled: false, hints: UNICODE });
  expect((await (await api('PATCH', `/api/sources/${a.id}`, { enabled: true })).json()).source).toMatchObject({ enabled: true, hints: UNICODE });
  await api('PATCH', `/api/sources/${b.id}`, { hints: HTML_LIKE, expectedHints: null });

  // Readback after reload: a fresh data.json and MCP list show the same text.
  expect((await coverage(a.id)).hints).toBe(UNICODE);
  expect((await coverage(b.id)).hints).toBe(HTML_LIKE);
  expect((await tool('list_sources', {})).value.sources.filter(row => [a.id, b.id].includes(row.id)).map(row => row.hints)).toEqual([HTML_LIKE, UNICODE]);

  await at(120);
  const cleared = await api('PATCH', `/api/sources/${a.id}`, { hints: null, expectedHints: UNICODE });
  expect((await cleared.json()).source.hints).toBe(null);
  expect((await source(b.id)).hints).toBe(HTML_LIKE);
  // Editing hints never moved the check history, last complete success or checkpoint.
  expect(await coverage(a.id)).toEqual({ ...before, hints: null, rev: 5, updatedAt: minutes(120) });
  expect((await tool('get_audit', { recordId: `source:${a.id}` })).value.map(row => row.tool)).toEqual([
    'update_source_hints', 'enable_source', 'disable_source', 'update_source_hints', 'record_source_check', 'create_source',
  ]);
});

// Synthetic check drill. The agent's reading of the hints is stood in for by
// planFor: with these hints it inspects pinned roots and their whole threads;
// without hints it keeps the existing behaviour (top-level messages after the
// checkpoint). Everything else goes through the real MCP read and write path.
const planFor = hints => (hints && /pinned/i.test(hints) && /thread/i.test(hints) ? 'pinned-threads' : 'new-messages');
function scan(channel, plan, checkpoint, inaccessible) {
  const after = Number(checkpoint ?? 0), found = [], missing = [];
  let position = after;
  for (const message of channel) {
    position = Math.max(position, Number(message.ts), ...message.replies.map(reply => Number(reply.ts)));
    if (plan === 'new-messages') { if (Number(message.ts) > after) found.push(message.ts); continue; }
    if (!message.pinned) continue;
    found.push(message.ts);
    if (inaccessible.has(message.ts)) { missing.push(message.ts); continue; }
    for (const reply of message.replies) if (Number(reply.ts) > after) found.push(reply.ts);
  }
  return { found, missing, position: String(position) };
}
async function syntheticCheck(channels, inaccessible = new Set()) {
  const queried = [];
  // The check reads the default list: enabled sources only.
  for (const row of (await tool('list_sources', {})).value.sources) {
    if (!channels[row.id]) continue; // sources outside this drill
    const plan = planFor(row.hints);
    queried.push({ id: row.id, hints: row.hints, plan });
    const result = scan(channels[row.id], plan, row.checkpoint, inaccessible);
    queried.at(-1).found = result.found;
    const recorded = result.missing.length
      ? await tool('record_source_check', { sourceId: row.id, result: 'incomplete', reason: 'no_access', note: `Thread unavailable for ${result.missing.length} pinned root` })
      : await tool('record_source_check', { sourceId: row.id, result: 'success', checkpoint: result.position });
    expect(recorded.failed).toBe(false);
  }
  return queried;
}

it('drill: a check applies each source\'s own hints, finds both pinned roots and the new reply, skips a disabled source and records incomplete coverage for an inaccessible thread', async () => {
  // An old pinned root (ts 100) with a new reply (ts 300), a second pinned item and unpinned chatter.
  const channel = () => [
    { ts: '100', pinned: true, replies: [{ ts: '150' }, { ts: '300' }] },
    { ts: '250', pinned: true, replies: [] },
    { ts: '260', pinned: false, replies: [] },
  ];
  await at(200);
  const create = async (name, hints) => (await (await api('POST', '/api/sources', { type: 'slack', name, ...(hints ? { hints } : {}) })).json()).source;
  const hinted = await create('Drill example workspace', HINTS), plain = await create('Drill plain workspace'), paused = await create('Drill paused workspace', 'Inspect every pinned message and follow its thread.');
  for (const row of [hinted, plain, paused]) await tool('record_source_check', { sourceId: row.id, result: 'success', checkpoint: '200' });
  await api('PATCH', `/api/sources/${paused.id}`, { enabled: false });
  const channels = { [hinted.id]: channel(), [plain.id]: channel(), [paused.id]: channel() };

  await at(210);
  const first = await syntheticCheck(channels);
  expect(first.map(({ id, hints, plan }) => ({ id, hints, plan }))).toEqual([
    { id: hinted.id, hints: HINTS, plan: 'pinned-threads' },
    { id: plain.id, hints: null, plan: 'new-messages' },
  ]);
  // Both pinned roots and the reply to the old root; no hints keeps the existing behaviour.
  expect(first[0].found).toEqual(['100', '300', '250']);
  expect(first[1].found).toEqual(['250', '260']);
  expect(await source(hinted.id)).toMatchObject({ lastCompleteSuccessAt: minutes(210), checkpoint: '300', lastAttempt: { result: 'success' } });
  // The disabled source was skipped: its last attempt is still the earlier one.
  expect(await source(paused.id)).toMatchObject({ enabled: false, checkpoint: '200', lastCompleteSuccessAt: minutes(200) });

  // A new reply arrives, but the old root's thread is now inaccessible.
  channels[hinted.id][0].replies.push({ ts: '400' });
  await at(220);
  const second = await syntheticCheck(channels, new Set(['100']));
  expect(second[0].found).toEqual(['100', '250']);
  const partial = await source(hinted.id);
  expect(partial).toMatchObject({ lastAttempt: { at: minutes(220), result: 'incomplete', reason: 'no_access' }, lastCompleteSuccessAt: minutes(210), checkpoint: '300' });

  // Editing hints alone moves neither the checkpoint nor the history.
  const history = await coverage(hinted.id);
  await at(230);
  expect((await api('PATCH', `/api/sources/${hinted.id}`, { hints: UNICODE, expectedHints: HINTS })).status).toBe(200);
  expect(await coverage(hinted.id)).toEqual({ ...history, hints: UNICODE, rev: 2, updatedAt: minutes(230) });
  expect((await source(paused.id)).lastAttempt.at).toBe(minutes(200));
});

it('lists create_source and update_source in MCP discovery with write annotations and no MCP delete', async () => {
  const { tools } = await client.listTools();
  const create = tools.find(t => t.name === 'create_source'), update = tools.find(t => t.name === 'update_source');
  expect(tools.map(t => t.name).filter(name => /source/.test(name) && /delete/.test(name))).toEqual([]);
  expect(create.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  expect(update.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  expect(create.inputSchema.required.sort()).toEqual(['key', 'name', 'type']);
  expect(update.inputSchema.required.sort()).toEqual(['expectedRev', 'sourceId']);
  for (const t of [create, update]) {
    expect(t.inputSchema.additionalProperties).toBe(false);
    expect(t.description).toContain('supervisor:write');
  }
  expect(Object.keys(update.inputSchema.properties).sort()).toEqual(['checkIntervalMinutes', 'checkMode', 'enabled', 'expectedRev', 'hints', 'key', 'sourceId']);
  expect(create.description).toContain('created: false');
  expect(update.description).toContain('source_conflict');
});

it('maintains a synthetic source from an MCP client: create, retry, edit hints and interval, disable, re-enable, with Settings readback', async () => {
  await at(200);
  const args = { type: 'slack', name: 'Agent workspace', key: 'agent-workspace-key' };
  const created = await tool('create_source', args);
  expect(created).toMatchObject({ failed: false, value: { created: true, source: { ...args, rev: 1, enabled: true, hints: null, checkIntervalMinutes: 0 } } });
  const id = created.value.source.id;
  // A retry and concurrent creates of the same identity return the same row.
  const retries = await Promise.all([tool('create_source', args), tool('create_source', { ...args, name: 'Renamed' })]);
  for (const retry of retries) expect(retry.value).toEqual({ created: false, source: created.value.source });
  expect((await data()).sourceCoverage.filter(row => row.key === 'agent-workspace-key').map(row => row.id)).toEqual([id]);
  // The dashboard route shares the identity: the same key answers 200 with the existing row.
  const viaSettings = await api('POST', '/api/sources', { ...args, name: 'Typed in Settings' });
  expect(viaSettings.status).toBe(200);
  expect((await viaSettings.json()).created).toBe(false);
  await at(210);
  expect((await tool('record_source_check', { sourceId: id, result: 'success', checkpoint: 'ts-210' })).failed).toBe(false);
  const task = (await tool('upsert_record', { id: 'sources:mcp-maintained', expectedRev: 0, patch: { name: 'Agent task', sourceId: id } })).value;

  await at(220);
  const edited = await tool('update_source', { sourceId: id, expectedRev: 1, hints: HINTS, checkIntervalMinutes: 1440 });
  expect(edited.value.source).toMatchObject({ id, rev: 2, hints: HINTS, checkIntervalMinutes: 1440, checkpoint: 'ts-210', lastCompleteSuccessAt: minutes(210), due: false });
  expect(await source(id)).toEqual(edited.value.source);
  expect(await coverage(id)).toMatchObject({ rev: 2, hints: HINTS, checkIntervalMinutes: 1440, attempts: [{ at: minutes(210), result: 'success' }] });

  const disabled = await tool('update_source', { sourceId: id, expectedRev: 2, enabled: false });
  expect(disabled.value.source).toMatchObject({ id, rev: 3, enabled: false });
  expect((await tool('list_sources', { includeNotDue: true })).value.sources.map(row => row.id)).not.toContain(id);
  expect(await coverage(id)).toMatchObject({ enabled: false, rev: 3 });
  const enabled = await tool('update_source', { sourceId: id, expectedRev: 3, enabled: true });
  expect(enabled.value.source).toMatchObject({ id, rev: 4, enabled: true, hints: HINTS, checkIntervalMinutes: 1440, checkpoint: 'ts-210' });
  expect(await coverage(id)).toMatchObject({ enabled: true, rev: 4, hints: HINTS });

  // A Settings edit after the agent's read makes the agent's write stale; the newer edit survives.
  const settingsEdit = await api('PATCH', `/api/sources/${id}`, { checkIntervalMinutes: 60, expectedRev: 4 });
  expect((await settingsEdit.json()).source).toMatchObject({ rev: 5, checkIntervalMinutes: 60 });
  expect(await tool('update_source', { sourceId: id, expectedRev: 4, checkIntervalMinutes: 10080 })).toEqual({ failed: true, value: { error: 'source_conflict' } });
  expect(await source(id)).toMatchObject({ rev: 5, checkIntervalMinutes: 60 });
  // ...and a delayed Settings PATCH after a newer MCP edit is refused the same way.
  expect((await tool('update_source', { sourceId: id, expectedRev: 5, checkIntervalMinutes: 360 })).value.source).toMatchObject({ rev: 6, checkIntervalMinutes: 360 });
  const stale = await api('PATCH', `/api/sources/${id}`, { enabled: false, checkIntervalMinutes: 60, expectedRev: 5 });
  expect(stale.status).toBe(409);
  expect(await stale.json()).toEqual({ error: 'source_conflict' });
  expect(await source(id)).toMatchObject({ rev: 6, checkIntervalMinutes: 360, enabled: true });
  expect(await coverage(id)).toMatchObject({ rev: 6, checkIntervalMinutes: 360, enabled: true });
  // Existing callers without expectedRev keep their contract.
  expect((await api('PATCH', `/api/sources/${id}`, { checkIntervalMinutes: 60 })).status).toBe(200);
  expect(await source(id)).toMatchObject({ rev: 7, checkIntervalMinutes: 60 });

  // Read-only MCP credentials cannot mutate the registry.
  const reader = new Client({ name: 'sources-reader', version: '1' });
  await reader.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), { requestInit: { headers: { 'Cf-Access-Jwt-Assertion': readerToken } } }));
  try {
    const before = await coverage(id);
    for (const [name, call] of [['create_source', { type: 'slack', name: 'Reader', key: 'reader-workspace-key' }], ['update_source', { sourceId: id, expectedRev: 5, enabled: false }]]) {
      const result = await reader.callTool({ name, arguments: call });
      expect(result.isError, name).toBe(true);
      expect(JSON.parse(result.content[0].text)).toEqual({ error: 'insufficient_scope' });
    }
    expect(await coverage(id)).toEqual(before);
    expect((await data()).sourceCoverage.map(row => row.key)).not.toContain('reader-workspace-key');
  } finally { await reader.close(); }

  expect((await tool('get_record', { id: task.id })).value).toEqual(task);
  expect((await data()).records.find(record => record.id === task.id).sourceLink).toEqual({ id, type: 'slack', name: 'Agent workspace', state: 'enabled' });
  expect((await tool('get_audit', { recordId: `source:${id}` })).value.map(row => row.tool)).toEqual(['set_source_interval', 'set_source_interval', 'set_source_interval', 'enable_source', 'disable_source', 'set_source_interval', 'update_source_hints', 'record_source_check', 'create_source']);
  expect((await api('DELETE', `/api/sources/${id}`, { confirm: true })).status).toBe(200);
});
