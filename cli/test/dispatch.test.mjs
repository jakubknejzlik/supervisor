import { expect, it } from 'vitest';
import { readFile, mkdtemp, rm, writeFile, mkdir, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { parse } from '../index.mjs';
const baseline = JSON.parse(await readFile(new URL('./setup-baseline.json', import.meta.url), 'utf8'));
it('preserves original setup dispatch and setup modules outside the reviewed preflight and pending-path changes', async () => {
  const old = baseline.bin;
  const current = await readFile('bin/supervisor.mjs', 'utf8');
  expect(current.slice(current.indexOf('try { await setup'), -2)).toBe(old.slice(old.indexOf('try { await setup')));
  // S6 deliberately extracts preflight's client/zone resolver for the deployment
  // guard; its behavior is covered by the setup and guard matrix suites.
  for (const [path, sha256] of Object.entries(baseline.setup).filter(([path]) => path !== 'setup/preflight.mjs')) {
    let source = await readFile(path, 'utf8');
    // Pending approvals have no packaged bytes to copy. Keep the historical
    // hash guard for every other byte of project setup.
    if (path === 'setup/project.mjs') source = source.replace('boundary.files.filter(file => file.pending !== true)', 'boundary.files');
    expect(createHash('sha256').update(source).digest('hex')).toBe(sha256);
  }
});
it('existing invocations produce identical stdout/stderr/exit codes through the old and new executable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'supervisor-dispatch-'));
  try {
    await mkdir(join(root, 'bin')); await cp('setup', join(root, 'setup'), { recursive: true });
    await cp('package.json', join(root, 'package.json')); await mkdir(join(root, 'scripts'));
    await cp('scripts/build-info.mjs', join(root, 'scripts/build-info.mjs'));
    await cp('packages', join(root, 'packages'), { recursive: true });
    await writeFile(join(root, 'bin/supervisor.mjs'), baseline.bin);
    // Explicit release flags make help independent of the root's local manifest.
    for (const args of [[], ['--help'], ['setup', '--help', '--repository', 'example-owner/supervisor', '--tag', 'v0.1.0'], ['login-extra'], ['--server', 'https://example.invalid/mcp'], ['setup', '--bogus']]) {
      const run = path => { const r = spawnSync('node', [path, ...args], { encoding: 'utf8' }); return { status: r.status, stdout: r.stdout, stderr: r.stderr }; };
      expect(run(resolve('bin/supervisor.mjs'))).toEqual(run(join(root, 'bin/supervisor.mjs')));
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
it('new parser validates duplicates and supports server env only after exact command dispatch', () => {
  expect(parse(['upload', 'a.bin', '--task', 'synthetic:a'], { SUPERVISOR_SERVER: 'https://example.invalid/mcp' })).toMatchObject({ command: 'upload', path: 'a.bin', taskId: 'synthetic:a' });
  for (const args of [['login', '--server', 'http://example.invalid/mcp'], ['upload', 'a.bin'], ['login', '--server', 'https://example.invalid/mcp', '--server', 'https://other.invalid/mcp'], ['logout', '--insecure']]) expect(() => parse(args, {})).toThrow();
});
