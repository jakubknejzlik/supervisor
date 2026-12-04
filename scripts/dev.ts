import { watch } from 'node:fs';
import { readFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildAssets } from './build';
import { fixture } from '../apps/worker/test/fixture.mjs';
import { runtime } from '../apps/worker/test/runtime.mjs';
import { schemas } from '@supervisor/core/schema';

const smoke = process.argv.includes('--smoke');
const portValue = process.env.SUPERVISOR_DEV_PORT ?? '8787';
const port = smoke ? 0 : Number(portValue);
if (!smoke && (!/^\d+$/.test(portValue) || !Number.isInteger(port) || port > 65535)) {
  throw new Error('SUPERVISOR_DEV_PORT must be an integer from 0 to 65535');
}
const keys = await fixture();
const audiences = { dashboard: ['local-dashboard'], mcp: ['local-mcp'] };
const assertions = Object.fromEntries(await Promise.all(Object.entries(audiences).map(async ([kind, aud]) => [
  kind, await keys.token({ aud, exp: Math.floor(Date.now() / 1000) + 86400 }),
])));
const persist = smoke ? await mkdtemp(join(tmpdir(), 'supervisor-dev-smoke-')) : resolve('.local/dev');
let mf!: Awaited<ReturnType<typeof runtime>>;
const signals = ['SIGINT', 'SIGTERM'] as const;
if (!smoke) for (const signal of signals) process.on(signal, async () => { await mf?.dispose(); process.exit(0); });
async function start() {
  await buildAssets();
  const listeners = new Map(signals.map(signal => [signal, new Set(process.listeners(signal))]));
  mf = await runtime(keys.jwks, { port, persist, audiences: { '127.0.0.1': audiences, localhost: audiences }, extraBindings: { TEST_LOCAL_ASSERTION: JSON.stringify(assertions), ...(process.argv.includes('--attachments') ? { ATTACHMENTS_ENABLED: 'true' } : {}) } });
  // Miniflare's synchronous signal hooks exit before async disposal can finish.
  // Keep the dev server's handlers and let dispose() stop workerd before cleanup.
  if (!smoke) for (const signal of signals) for (const listener of process.listeners(signal)) {
    if (!listeners.get(signal)!.has(listener)) process.removeListener(signal, listener);
  }
  return await mf.ready;
}
try {
  await mkdir(persist, { recursive: true });
  const url = await start();
  if (process.argv.includes('--sample')) {
    const records = JSON.parse(await readFile('examples/sample-records.json', 'utf8'));
    for (const record of records) {
      const args = schemas.upsert_record.parse(record);
      const response = await mf.dispatchFetch(new URL('/mcp', url), { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'upsert_record', arguments: args } }) });
      const result = await response.json() as { result?: { isError?: boolean; content?: { type: string; text?: string }[] }; error?: unknown };
      const toolError = result.result?.isError ? JSON.parse(result.result.content?.find(item => item.type === 'text')?.text ?? '{}') : undefined;
      // Samples are create-only: preserve any existing record, including local edits.
      if (response.status === 200 && !result.error && args.expectedRev === 0 && toolError?.error === 'rev_conflict' && toolError.currentRev > 0) continue;
      if (response.status !== 200 || result.error || !result.result || result.result.isError) throw new Error(`Local sample seed failed (HTTP ${response.status}): ${JSON.stringify(result.error ?? toolError ?? result)}`);
    }
  }
  if (smoke) {
    for (const path of ['/', '/app.js', '/api/data.json']) {
      const response = await mf.dispatchFetch(new URL(path, url));
      if (response.status !== 200) throw new Error(`Local smoke failed: ${path} ${response.status}`);
    }
    const ws = await mf.dispatchFetch(new URL('/api/ws', url), { headers: { Upgrade: 'websocket' } });
    if (ws.status !== 101) throw new Error('Local WebSocket smoke failed');
    ws.webSocket!.accept(); ws.webSocket!.close();
    console.log('Local dev smoke OK: UI, authenticated data and WebSocket');
  } else {
    let pending: ReturnType<typeof setTimeout>;
    let restarting = false;
    for (const dir of ['apps/dashboard', 'apps/dashboard/src', 'apps/dashboard/public', 'apps/worker/src', 'packages/core/src', 'packages/core/src/locales']) {
      watch(dir, (_event, name) => {
        if (name?.startsWith('generated') || (dir === 'apps/dashboard' && name !== 'index.html')) return;
        clearTimeout(pending);
        pending = setTimeout(async () => {
          if (restarting) return;
          restarting = true;
          try { await mf.dispose(); await start(); console.log('Reloaded local sources; refresh the browser'); }
          catch { console.error('Local rebuild failed'); }
          finally { restarting = false; }
        }, 150);
      });
    }
  }
  // Watch setup can block in Bun; announce readiness only once it is complete.
  console.log(`Local dashboard: ${url} (synthetic identity, local SQLite only)`);
} catch (error) {
  if (!smoke) await mf?.dispose();
  throw error;
} finally {
  if (smoke) {
    try { await mf?.dispose(); }
    finally { await rm(persist, { recursive: true, force: true }); }
  }
}
