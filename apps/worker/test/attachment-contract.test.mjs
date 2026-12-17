import { readFileSync } from 'node:fs';
import { beforeAll, afterAll, expect, it } from 'vitest';
import { fixture } from './fixture.mjs';
import { runtime, upgradeHeaders } from './runtime.mjs';
const baseline = JSON.parse(readFileSync(new URL('./s4-baseline.json',import.meta.url)));
let mf,base,d,m;
beforeAll(async()=>{
  const keys=await fixture(); d=await keys.token({aud:'baseline-d'});m=await keys.token({aud:'baseline-m'});
  mf=await runtime(keys.jwks,{audiences:{'127.0.0.1':{dashboard:['baseline-d'],mcp:['baseline-m']}},extraBindings:{ATTACHMENTS_ENABLED:'false'}});base=await mf.ready;
});
afterAll(async()=>{await mf?.dispose();});
it('flag-off routes match captured S4 status, body and complete sorted headers',async()=>{
  for(const record of baseline.records.filter(r=>r.path.includes('/files'))) {
    const r=await mf.dispatchFetch(new URL(record.path,base),{method:record.method,headers:{'Cf-Access-Jwt-Assertion':d}});
    expect(r.status).toBe(record.status);expect([...r.headers].sort()).toEqual(record.headers);expect(await r.text()).toBe(record.body);
  }
});
it('flag-off HTML, data, assets and WS upgrade preserve the captured S4 header set',async()=>{
  for(const record of baseline.records) {
    if(record.path==='/api/ws'){expect(await upgradeHeaders(base,d)).toEqual({status:record.status,headers:record.headers});continue;}
    const r=await mf.dispatchFetch(new URL(record.path,base),{method:record.method,headers:{'Cf-Access-Jwt-Assertion':d}});
    expect(r.status).toBe(record.status);expect([...r.headers].sort()).toEqual(record.headers);
    expect(r.headers.has('Content-Security-Policy')).toBe(false);
    if(r.webSocket){r.webSocket.accept();r.webSocket.close();}else await r.text();
  }
});
it('flag-off preserves captured S4 tools and schemas alongside delete_record, list_supervision_items, the source tools and match_request',async()=>{
  const r=await mf.dispatchFetch(new URL('/mcp',base),{method:'POST',headers:{'Cf-Access-Jwt-Assertion':m,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})});
  const body = await r.json();
  const added = ['delete_record', 'list_supervision_items', 'list_sources', 'record_source_check', 'start_source_handoff', 'create_source', 'update_source', 'match_request'];
  for (const name of added) expect(body.result.tools.filter(t => t.name === name)).toHaveLength(1);
  // list_records gained only the optional source, open, waitingOnYou and
  // updatedSince filters and their description; every captured S4 property,
  // constraint and annotation is kept unchanged.
  const listRecords = body.result.tools.find(t => t.name === 'list_records');
  const captured = baseline.tools.result.tools.find(t => t.name === 'list_records');
  const { sourceId, withoutSource, open, waitingOnYou, updatedSince, ...properties } = listRecords.inputSchema.properties;
  expect(sourceId).toEqual({ type: 'string', format: 'uuid' });
  expect(withoutSource).toEqual({ type: 'boolean' });
  expect(open).toEqual({ type: 'boolean' });
  expect(waitingOnYou).toEqual({ type: 'boolean' });
  expect(updatedSince).toEqual({ type: 'string', maxLength: 100 });
  expect(listRecords.description.startsWith(captured.description + ' Optional sourceId lists the tasks linked to one registry source')).toBe(true);
  const restored = { ...listRecords, description: captured.description, inputSchema: { ...listRecords.inputSchema, properties } };
  expect({ ...body, result: { ...body.result, tools: body.result.tools.filter(t => !added.includes(t.name)).map(t => t.name === 'list_records' ? restored : t) } }).toEqual(baseline.tools);
});
it('flag-on adds document CSP only to dashboard HTML and preserves locale injection',async()=>{
  const keys=await fixture(); const enabled=await runtime(keys.jwks,{audiences:{'127.0.0.1':{dashboard:['baseline-d'],mcp:['baseline-m']}},extraBindings:{ATTACHMENTS_ENABLED:'true'}});
  try {
    const base=await enabled.ready,token=await keys.token({aud:'baseline-d'});
    for(const path of ['/','/index.html','/app.js','/style.css','/api/data.json']) {
      const r=await enabled.dispatchFetch(new URL(path,base),{headers:{'Cf-Access-Jwt-Assertion':token,'Accept-Language':'cs'}});
      const csp=r.headers.get('Content-Security-Policy');
      if(path==='/'||path==='/index.html') {expect(csp).toBe("default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; font-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");expect(await r.text()).toContain('<head><meta name="supervisor-locale" content="cs">');}
      else {expect(csp).toBe(null);await r.text();}
    }
  }finally{await enabled.dispose();}
});

async function call(runtime, origin, token, name, args) {
  const r = await runtime.dispatchFetch(new URL('/mcp', origin), { method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': token, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }) });
  return (await r.json()).result;
}
it('flag-off attachmentCount extension upserts and round-trips exactly like S4', async () => {
  const result = await call(mf, base, m, 'upsert_record', { id: 'baseline:extension', expectedRev: 0, patch: { name: 'Legacy extension', attachmentCount: 917 } });
  expect(result.isError).not.toBe(true);
  const value = JSON.parse(result.content[0].text);
  expect({ ...value, updatedAt: baseline.extension.updatedAt }).toEqual(baseline.extension);
  const read = await call(mf, base, m, 'get_record', { id: 'baseline:extension' });
  expect(JSON.parse(read.content[0].text)).toEqual(value);
});
it('flag-off data.json deep-equals S4 shape and preserves the legacy extension without attachmentsEnabled', async () => {
  const data = await (await mf.dispatchFetch(new URL('/api/data.json', base), { headers: { 'Cf-Access-Jwt-Assertion': d } })).json();
  expect(Object.hasOwn(data, 'attachmentsEnabled')).toBe(false);
  // Only build identity and wall-clock timestamps vary between checkouts/runs.
  expect({ ...data, build: baseline.extensionData.build, generatedAt: baseline.extensionData.generatedAt,
    records: data.records.map(r => ({ ...r, updatedAt: baseline.extensionData.records[0].updatedAt })) }).toEqual(baseline.extensionData);
  expect(data.records[0].attachmentCount).toBe(917);
});
it('flag-on projection overrides stored attachmentCount and rejects attachmentCount patches', async () => {
  const keys = await fixture(), token = await keys.token({ aud: 'baseline-m' }), dashboard = await keys.token({ aud: 'baseline-d' });
  const enabled = await runtime(keys.jwks, { audiences: { '127.0.0.1': { dashboard: ['baseline-d'], mcp: ['baseline-m'] } }, extraBindings: { ATTACHMENTS_ENABLED: 'true' } });
  try {
    const origin = await enabled.ready;
    const ns = await enabled.getDurableObjectNamespace('STORE'), id = ns.idFromName('supervisor-store-v1');
    // Simulate a legacy field already stored before enabling attachments.
    await ns.get(id).call('upsert_record', { id: 'baseline:stored', expectedRev: 0, patch: { name: 'Stored' } }, { email: 'owner@example.invalid', capabilities: ['supervisor:write'] });
    const storage = await enabled.unsafeGetDurableObjectStorage('', 'SupervisorStore', { name: 'supervisor-store-v1' });
    await storage.exec(`UPDATE records SET data='{"name":"Stored","attachmentCount":917}' WHERE id='baseline:stored'`);
    const data = await (await enabled.dispatchFetch(new URL('/api/data.json', origin), { headers: { 'Cf-Access-Jwt-Assertion': dashboard } })).json();
    expect(data.attachmentsEnabled).toBe(true); expect(data.records[0].attachmentCount).toBe(0);
    const rejected = await call(enabled, origin, token, 'upsert_record', { id: 'baseline:stored', expectedRev: 1, patch: { attachmentCount: 99 } });
    expect(rejected.isError).toBe(true);
    const tools = await enabled.dispatchFetch(new URL('/mcp', origin), { method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': token, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    expect((await tools.json()).result.tools.find(t => t.name === 'upsert_record').inputSchema.properties.patch.properties.attachmentCount).toEqual({ not: {} });
  } finally { await enabled.dispose(); }
});
it('flag-off empty data.json body deep-equals the captured S4 shape', async () => {
  const keys = await fixture(), token = await keys.token({ aud: 'baseline-d' });
  const empty = await runtime(keys.jwks, { audiences: { '127.0.0.1': { dashboard: ['baseline-d'], mcp: ['baseline-m'] } }, extraBindings: { ATTACHMENTS_ENABLED: 'false' } });
  try {
    const data = await (await empty.dispatchFetch(new URL('/api/data.json', await empty.ready), { headers: { 'Cf-Access-Jwt-Assertion': token } })).json();
    const expected = baseline.records.find(r => r.path === '/api/data.json').json;
    expect({ ...data, build: expected.build, generatedAt: expected.generatedAt }).toEqual(expected);
    expect(Object.hasOwn(data, 'attachmentsEnabled')).toBe(false);
  } finally { await empty.dispose(); }
});
