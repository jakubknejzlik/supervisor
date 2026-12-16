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
  expect(Object.keys(list.inputSchema.properties)).toEqual(['includeDisabled']);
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

it('creates, edits, clears and reads back per-source retrieval hints through the dashboard API and MCP', async () => {
  await at(40);
  const hints = 'Inspect every pinned message in #sample-updates and follow its thread,\nincluding replies to older roots. Žluťoučký ✅';
  const html = '<b>bold</b> <script>alert(1)</script> &amp;';
  const create = await api('POST', '/api/sources', { type: 'slack', name: 'Hinted workspace', hints });
  expect(create.status).toBe(201);
  const hinted = (await create.json()).source;
  expect(hinted.hints).toBe(hints);
  const other = (await (await api('POST', '/api/sources', { type: 'slack', name: 'Other hinted workspace' })).json()).source;
  expect(other.hints).toBe(null);
  const { tools } = await client.listTools();
  expect(tools.find(t => t.name === 'list_sources').description).toContain('hints');
  const listed = async id => (await tool('list_sources', { includeDisabled: true })).value.sources.find(source => source.id === id);
  expect((await listed(hinted.id)).hints).toBe(hints);
  expect((await listed(other.id)).hints).toBe(null);

  await tool('record_source_check', { sourceId: hinted.id, result: 'success', checkpoint: 'ts-40' });
  await at(41);
  // A stale edit is rejected without a write; the current base succeeds.
  expect((await api('PATCH', `/api/sources/${hinted.id}`, { hints: html, expectedHints: null })).status).toBe(409);
  expect(await (await api('PATCH', `/api/sources/${hinted.id}`, { hints: html, expectedHints: 'stale' })).json()).toEqual({ error: 'source_conflict' });
  expect((await api('PATCH', `/api/sources/${hinted.id}`, { hints: html })).status).toBe(400);
  const edited = await api('PATCH', `/api/sources/${hinted.id}`, { hints: html, expectedHints: hints });
  expect(edited.status).toBe(200);
  expect((await edited.json()).source).toMatchObject({ hints: html, checkpoint: 'ts-40', lastCompleteSuccessAt: minutes(40), updatedAt: minutes(41) });
  // Toggling enabled with hints omitted keeps them; the disabled source leaves the default list.
  expect((await (await api('PATCH', `/api/sources/${hinted.id}`, { enabled: false })).json()).source.hints).toBe(html);
  expect((await tool('list_sources', {})).value.sources.map(source => source.id)).not.toContain(hinted.id);
  expect((await (await api('PATCH', `/api/sources/${hinted.id}`, { enabled: true })).json()).source.hints).toBe(html);
  expect((await listed(hinted.id)).hints).toBe(html);
  expect((await listed(other.id)).hints).toBe(null);
  const coverage = (await data()).sourceCoverage.find(source => source.id === hinted.id);
  expect(coverage).toMatchObject({ hints: html, checkpoint: 'ts-40', attempts: [{ result: 'success' }] });

  const cleared = await api('PATCH', `/api/sources/${hinted.id}`, { hints: null, expectedHints: html });
  expect((await cleared.json()).source.hints).toBe(null);
  expect((await listed(hinted.id)).hints).toBe(null);
  expect((await data()).sourceCoverage.find(source => source.id === hinted.id).hints).toBe(null);
  const audit = (await tool('get_audit', { recordId: `source:${hinted.id}` })).value;
  expect(audit.filter(row => row.tool === 'update_source_hints')).toHaveLength(2);
  expect(JSON.stringify(audit)).not.toContain('sample-updates');
});
