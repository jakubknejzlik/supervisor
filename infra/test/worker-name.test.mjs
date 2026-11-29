import { afterAll, expect, it, vi } from 'vitest';
import { supervisorScriptName, supervisorWorkerName } from '../worker-name.ts';
// Execute the actual SST Worker constructor. Replace provider constructors and
// the component's registration wrapper; build RPC is local, no HTTP is allowed.
vi.mock('../../.sst/platform/src/components/component.ts', () => ({
  Component: class { registerOutputs() {} },
  transform: (fn, name, args, opts) => { if (typeof fn === 'function') fn(args, opts, name); return [name, args, opts]; },
}));
vi.mock('../../.sst/platform/node_modules/@pulumi/cloudflare/index.js', () => ({
  WorkersScript: class { constructor(_name, args) { Object.assign(this, args); } },
}));
vi.mock('../../.sst/platform/src/components/cloudflare/providers/worker-url.ts', () => ({ WorkerUrl: class {} }));
vi.mock('../../.sst/platform/src/components/rpc/rpc.js', () => ({ rpc: { call: async name => {
  if (name !== 'Runtime.Build') throw new Error('Unexpected RPC');
  return { out: process.cwd(), handler: 'package.json', errors: [] };
} } }));
vi.stubGlobal('$app', { name: 'fixture', stage: 'test', providers: {} });
vi.stubGlobal('$dev', false);
vi.stubGlobal('$cli', { paths: { root: process.cwd() } });
vi.stubGlobal('fetch', () => { throw new Error('Network forbidden'); });
const { Worker } = await import('../../.sst/platform/src/components/cloudflare/worker.ts');
afterAll(() => vi.unstubAllGlobals());
it.each([
  ['supervisor', 'test'],
  ['a'.repeat(20), 'b'.repeat(20)],
  ['a'.repeat(80), 'b'.repeat(20)],
  ['a'.repeat(80), 'b'.repeat(80)],
])('matches actual nodes.worker.scriptName for app/stage lengths %s / %s', (name, stage) => {
  vi.stubGlobal('$app', { name, stage, providers: {} });
  const worker = new Worker(supervisorWorkerName, { accountId: '0'.repeat(32), handler: 'package.json', url: false, dev: false });
  expect(worker.nodes.worker.scriptName).toBe(supervisorScriptName());
  expect(supervisorScriptName().length).toBeLessThanOrEqual(54);
});
