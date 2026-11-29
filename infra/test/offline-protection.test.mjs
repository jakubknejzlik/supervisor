import { expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
it('real SST local deploy: protect rejects deletion, guard also preserves the Worker binding', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ['scripts/attachment-offline-proof.mjs'], { timeout: 240000, maxBuffer: 4 * 1024 * 1024 });
  const proof = JSON.parse(stdout);
  expect(proof).toMatchObject({ sstVersion: 'sst 4.17.1', pulumiVersion: 'v3.215.0', resourceStateIdenticalAfterGuard: true, guardedWorkerReference: 'synthetic-bucket', controlWorkerReference: 'unbound' });
  console.log(`Offline SST protection proof: ${proof.directory}`);
}, 250000);
