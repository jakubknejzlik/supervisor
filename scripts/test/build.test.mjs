import { expect, it } from 'vitest';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { schemas } from '@supervisor/core/schema';
import { checkBundle } from '../check-bundle.mjs';
it('ships a UI-only shell and schema-valid optional sample writes', async () => {
  const files = readdirSync('apps/dashboard/dist').sort();
  expect(files).toEqual(['app.js', 'chevron.svg', 'favicon-review.svg', 'favicon.svg', 'index.html', 'style.css']);
  const html = readFileSync('apps/dashboard/dist/index.html', 'utf8');
  expect(html).toContain('content="/api/data.json"');
  expect(html).toContain('content="/api/ws"');
  expect(html).not.toContain('./data.js');
  expect(html).not.toContain('href="https://github.com/');
  const sample = JSON.parse(readFileSync('examples/sample-records.json', 'utf8'));
  for (const item of sample) expect(schemas.upsert_record.parse(item)).toEqual(item);
  await checkBundle();
  const worker = readFileSync('dist/worker.mjs', 'utf8');
  expect(worker).toContain(JSON.stringify(JSON.parse(readFileSync('package.json', 'utf8')).version));
  expect(worker).not.toContain('__SUPERVISOR_VERSION__');
});
it('fails the deployed-bundle gate when test authentication enters an embedded asset', async () => {
  const file = 'apps/worker/src/generated/assets.ts';
  const original = readFileSync(file, 'utf8');
  try {
    writeFileSync(file, original.replace('Supervisor', 'TEST_JWKS'));
    await expect(checkBundle()).rejects.toThrow('Forbidden bundle marker: TEST_JWKS');
  } finally { writeFileSync(file, original); }
});
it('serves the select chevron locally with no data, blob or inline style sources in dashboard assets', () => {
  const css = readFileSync('apps/dashboard/dist/style.css', 'utf8');
  expect(css).toContain('background-image:url("./chevron.svg")');
  for (const file of ['app.js', 'style.css', 'index.html']) {
    const asset = readFileSync(`apps/dashboard/dist/${file}`, 'utf8');
    expect(asset).not.toMatch(/(?:data|blob):/i);
    expect(asset).not.toMatch(/\bstyle\s*=/i);
  }
  expect(readFileSync('apps/dashboard/dist/chevron.svg', 'utf8')).toBe(readFileSync('apps/dashboard/public/chevron.svg', 'utf8'));
});

it('repeats sample smoke without touching dev state and preserves existing non-smoke samples', async () => {
  const { mkdtemp, mkdir, symlink, copyFile, writeFile, readdir, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const { createHash } = await import('node:crypto');
  const { spawn, spawnSync } = await import('node:child_process');
  const root = process.cwd();
  const dir = await mkdtemp(join(tmpdir(), 'supervisor-dev-test-'));
  const env = { ...process.env, TMPDIR: join(dir, 'tmp') };
  const script = resolve('scripts/dev.ts');
  async function hashes(path) {
    const result = {};
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const file = join(path, entry.name);
      result[entry.name] = entry.isDirectory() ? await hashes(file) : createHash('sha256').update(await readFile(file)).digest('hex');
    }
    return result;
  }
  async function withDev(action) {
    const child = spawn('bun', [script, '--sample'], { cwd: dir, env: { ...env, SUPERVISOR_DEV_PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const finished = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
    try {
      const url = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Dev startup timed out: ${output}`)), 15000);
        child.once('error', error => { clearTimeout(timer); reject(error); });
        finished.then(result => { clearTimeout(timer); reject(new Error(`Dev exited ${JSON.stringify(result)}: ${output}`)); });
        child.stderr.on('data', chunk => { output += chunk; });
        child.stdout.on('data', chunk => {
          output += chunk;
          const match = output.match(/Local dashboard: (http:\/\/\S+)/);
          if (match) { clearTimeout(timer); resolve(match[1]); }
        });
      });
      await action(async (name, args) => {
        const response = await fetch(new URL('/mcp', url), { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
        const { result } = await response.json();
        expect(response.status).toBe(200);
        expect(result.isError).not.toBe(true);
        return JSON.parse(result.content[0].text);
      });
    } finally {
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      try {
        expect(await finished, output).toEqual({ code: 0, signal: null });
        expect(await readdir(env.TMPDIR)).toEqual([]);
      } finally { clearTimeout(timer); }
    }
  }
  try {
    for (const path of ['apps', 'packages']) await symlink(join(root, path), join(dir, path), 'dir');
    await copyFile('package.json', join(dir, 'package.json'));
    await mkdir(join(dir, 'examples'));
    await mkdir(env.TMPDIR);
    await copyFile('examples/sample-records.json', join(dir, 'examples/sample-records.json'));
    let before;
    await withDev(async tool => {
      await tool('upsert_record', { id: 'sample:welcome', expectedRev: 1, patch: { status: 'Keep my local edit' } });
      before = await tool('get_record', { id: 'sample:welcome' });
      expect(before.rev).toBe(2);
    });
    await withDev(async tool => {
      expect(await tool('get_record', { id: 'sample:welcome' })).toEqual(before);
      expect((await tool('get_record', { id: 'sample:legacy' })).rev).toBe(1);
    });
    await writeFile(join(dir, '.local/dev/sentinel'), 'Preserve developer state\n');
    const state = await hashes(join(dir, '.local/dev'));
    for (let run = 0; run < 2; run++) {
      const result = spawnSync('bun', [script, '--smoke', '--sample'], { cwd: dir, env, encoding: 'utf8', timeout: 20000 });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(await hashes(join(dir, '.local/dev'))).toEqual(state);
      expect(await readdir(env.TMPDIR)).toEqual([]);
    }
    for (const [record, code] of [
      [{ id: 'sample:invalid', expectedRev: 0, patch: { checkedAt: null } }, 'checkedAt_requires_check_tool'],
      [{ id: 'sample:missing', expectedRev: 1, patch: {} }, 'rev_conflict'],
    ]) {
      await writeFile(join(dir, 'examples/sample-records.json'), JSON.stringify([record]));
      const result = spawnSync('bun', [script, '--smoke', '--sample'], { cwd: dir, env, encoding: 'utf8', timeout: 20000 });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`Local sample seed failed (HTTP 200): {"error":"${code}"`);
      expect(await readdir(env.TMPDIR)).toEqual([]);
      expect(await hashes(join(dir, '.local/dev'))).toEqual(state);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 60000);
