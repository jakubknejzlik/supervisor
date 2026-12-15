import { afterAll, beforeAll, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { fixture } from './fixture.mjs';
import { runtime } from './runtime.mjs';
import { originScenarios } from './origin-scenarios.mjs';

// The same synthetic scenarios as the store test, through the real Worker and MCP SDK.
let mf, base, token, client, reader;
beforeAll(async () => {
  const keys = await fixture(); token = await keys.token();
  mf = await runtime(keys.jwks); base = await mf.ready;
  const connect = async (assertion, name) => {
    const c = new Client({ name, version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), { requestInit: { headers: { 'Cf-Access-Jwt-Assertion': assertion } } }));
    return c;
  };
  client = await connect(token, 'origins-test');
  reader = await connect(await keys.token({ email: 'reader@example.invalid' }), 'origins-reader');
});
afterAll(async () => { await client?.close(); await reader?.close(); await mf?.dispose(); });
async function tool(name, args, who) {
  const result = await (who === 'reader' ? reader : client).callTool({ name, arguments: args });
  return { failed: !!result.isError, value: JSON.parse(result.content[0].text) };
}
const snapshot = () => mf.dispatchFetch(new URL('/api/data.json', base), { headers: { 'Cf-Access-Jwt-Assertion': token } }).then(r => r.json());

it('lists find_handled_request as a strict read-only tool and keeps the upsert_record schema', async () => {
  const { tools } = await client.listTools();
  const lookup = tools.find(t => t.name === 'find_handled_request');
  expect(lookup.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  expect(lookup.inputSchema.additionalProperties).toBe(false);
  expect(lookup.inputSchema.required.sort()).toEqual(['account', 'type']);
  expect(Object.keys(lookup.inputSchema.properties).sort()).toEqual(['account', 'action', 'item', 'thread', 'type']);
  expect(lookup.description).toContain('supervisor:read');
  expect(lookup.description).toContain('candidates');
  // Origin fields are validated by the store; the captured upsert_record schema is unchanged.
  expect(Object.keys(tools.find(t => t.name === 'upsert_record').inputSchema.properties.patch.properties)).not.toContain('origin');
});

originScenarios(tool, snapshot);
