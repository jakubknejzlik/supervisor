import { request } from 'node:http';
import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
const captured = vi.hoisted(() => ({ calls: [], failure: false }));
vi.mock('node:child_process', () => ({ spawn(command, args, options) {
  captured.calls.push({ command, args, options });
  const child = new EventEmitter(); child.kill = () => {};
  queueMicrotask(() => captured.failure ? child.emit('error', new Error('synthetic-token-CANARY')) : child.emit('exit', 0));
  return child;
} }));
import { openBrowser, authorization } from '../oauth.mjs';
it('browser fallback prints only the authorize URL and never provider errors', async () => {
  captured.failure = true; const printed = [], url = 'https://example.invalid/authorize?state=synthetic';
  await openBrowser(url, value => printed.push(value));
  expect(printed).toEqual([url]); expect(captured.calls.at(-1).options.stdio).toBe('ignore');
});
it('browser process receives only authorize URL, with no code, verifier, bearer or base64', async () => {
  captured.failure = false;
  let opening;
  const result = await authorization({ authorization_endpoint: 'https://example.invalid/authorize', resource: 'https://example.invalid/mcp' }, { client_id: 'synthetic-public' }, { opener: value => (opening = (async () => {
    await openBrowser(value);
    const url = new URL(value), callback = new URL('http://127.0.0.1:8791/callback');
    callback.searchParams.set('state', url.searchParams.get('state')); callback.searchParams.set('code', 'synthetic-code-CANARY');
    await new Promise((resolve, reject) => {
      const req = request(callback, { agent: false }, res => { res.resume(); res.on('end', resolve); });
      req.on('error', reject); req.end();
    });
  })()), deadline: 1000 }).finally(async () => { await opening; });
  const args = JSON.stringify(captured.calls.at(-1));
  expect(args).not.toContain(result.verifier); expect(args).not.toContain(result.code);
  for (const canary of ['synthetic-access-CANARY', 'synthetic-refresh-CANARY', Buffer.from('synthetic-file-CANARY').toString('base64')]) expect(args).not.toContain(canary);
});
