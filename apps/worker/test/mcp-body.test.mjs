import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fixture } from './fixture.mjs';
import { runtime } from './runtime.mjs';

let worker, endpoint, token;
const validAccept = 'application/json, text/event-stream';
const sdkLimit = 4 * 1024 * 1024;
beforeAll(async () => {
  const keys = await fixture();
  token = await keys.token();
  worker = await runtime(keys.jwks, { outboundService: () => new Response(null, { status: 503 }) });
  endpoint = new URL('/mcp', await worker.ready);
});
afterAll(async () => { await worker?.dispose(); });

async function post(body, { accept = validAccept, contentType = 'application/json', stream = false } = {}) {
  const headers = { accept, 'content-type': contentType, 'Cf-Access-Jwt-Assertion': token };
  // Fetch supplies Content-Length for strings, and chunked encoding for streams.
  const response = await fetch(endpoint, {
    method: 'POST', body, headers, ...(stream ? { duplex: 'half' } : {}),
  });
  expect(response.headers.get('content-type')).toContain('application/json');
  return { status: response.status, value: await response.json() };
}

function expectTools({ status, value }, ids = [1]) {
  expect(status).toBe(200);
  expect(Array.isArray(value)).toBe(ids.length > 1);
  const entries = Array.isArray(value) ? value : [value];
  expect(entries.map(entry => entry.id)).toEqual(ids);
  for (const entry of entries) {
    expect(Object.keys(entry).sort()).toEqual(['id', 'jsonrpc', 'result']);
    expect(entry.jsonrpc).toBe('2.0');
    expect(entry.result.tools).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'list_records' })]));
  }
}

function ordinarySized(size) {
  const input = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: { 'example.invalid/fixture': '' } } };
  input.params._meta['example.invalid/fixture'] = 'a'.repeat(size - Buffer.byteLength(JSON.stringify(input)));
  return JSON.stringify(input);
}

describe('MCP request body compatibility through the Worker', () => {
  it.each([
    ['bad Accept before invalid JSON', 'application/json', 'application/json', '{', 406, -32000, 'Not Acceptable: Client must accept both application/json and text/event-stream'],
    ['bad Content-Type before invalid JSON', validAccept, 'text/plain', '{', 415, -32000, 'Unsupported Media Type: Content-Type must be application/json'],
    ['invalid JSON', validAccept, 'application/json', '{', 400, -32700, 'Parse error: Invalid JSON'],
    ['empty body', validAccept, 'application/json', '', 400, -32700, 'Parse error: Invalid JSON'],
  ])('%s preserves the SDK error envelope', async (_label, accept, contentType, body, status, code, message) => {
    expect(await post(body, { accept, contentType })).toEqual({
      status, value: { jsonrpc: '2.0', id: null, error: { code, message } },
    });
  });

  it('accepts tools/list with method after params (58 bytes)', async () => {
    const body = JSON.stringify({ params: {}, id: 1, jsonrpc: '2.0', method: 'tools/list' });
    expect(Buffer.byteLength(body)).toBe(58);
    expectTools(await post(body));
  });

  it('accepts ordinary tools/list with 3 MiB of metadata (3,145,824 bytes)', async () => {
    const body = JSON.stringify({ params: { _meta: { 'example.invalid/fixture': 'a'.repeat(3 * 1024 * 1024) } }, id: 1, jsonrpc: '2.0', method: 'tools/list' });
    expect(Buffer.byteLength(body)).toBe(3145824);
    expectTools(await post(body));
  });

  it('accepts a batch of two tools/list requests (95 bytes)', async () => {
    const body = JSON.stringify([{ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { jsonrpc: '2.0', id: 3, method: 'tools/list' }]);
    expect(Buffer.byteLength(body)).toBe(95);
    expectTools(await post(body), [2, 3]);
  });

  it.each(['length', 'stream'].flatMap(mode => [sdkLimit, sdkLimit + 1].map(size => ({ mode, size }))))(
    'preserves the SDK byte cap for $mode at $size bytes', async ({ mode, size }) => {
      const serialized = ordinarySized(size);
      expect(Buffer.byteLength(serialized)).toBe(size);
      const bytes = Buffer.from(serialized);
      let offset = 0;
      const stream = mode === 'stream';
      const body = stream ? new ReadableStream({
        pull(controller) {
          if (offset >= bytes.length) return controller.close();
          controller.enqueue(bytes.subarray(offset, offset + 65536));
          offset += 65536;
        },
      }) : serialized;
      const result = await post(body, { stream });
      if (size === sdkLimit) expectTools(result);
      else expect(result).toEqual({
        status: 413,
        value: { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Payload Too Large: Request body must not exceed 4194304 bytes' } },
      });
    },
  );
});
