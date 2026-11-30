import { test, expect } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { stepRunner, parseOptions, assertPermissionResponse, assertSignedOut } from '../e2e-remote-dashboard.mjs';
import { issuer } from '../../apps/worker/test/fixture.mjs';

test('failed step preserves assertion, stack, response, console and full-page screenshot with private output', async () => {
  const out = await mkdtemp(join(tmpdir(), 'dashboard-runner-'));
  try {
    const page = new EventEmitter();
    page.url = () => '/synthetic';
    page.screenshot = async options => { expect(options.fullPage).toBe(true); await writeFile(options.path, 'synthetic screenshot'); };
    const runner = await stepRunner(out, page);
    await expect(runner.step('preview-eml', async () => {
      page.emit('response', { url: () => '/preview', status: () => 502, headers: () => ({
        'Cf-Access-Jwt-Assertion': 'secret', 'cf-access-authenticated-user-email': 'secret',
        Cookie: 'secret', 'Set-Cookie': 'secret', AUTHORIZATION: 'secret', 'proxy-authorization': 'secret', 'content-type': 'text/plain',
      }) });
      page.emit('console', { type: () => 'error', text: () => 'Synthetic console failure' });
      assert.equal('actual', 'expected', 'Readable assertion failure');
    })).rejects.toThrow('Readable assertion failure');
    const failure = JSON.parse(await readFile(join(out, 'preview-eml.json')));
    expect(failure.message).toContain('Readable assertion failure');
    expect(failure.stack).toContain('AssertionError');
    expect(failure.url).toBe('/synthetic'); expect(failure.lastResponse.status).toBe(502);
    expect(failure.consoleErrors).toEqual(['Synthetic console failure']);
    expect(failure.screenshot).toBe(join(out, 'preview-eml.png'));
    expect(await readFile(failure.screenshot, 'utf8')).toBe('synthetic screenshot');
    expect(JSON.stringify(failure.lastResponse.headers)).not.toContain('secret');
    expect(failure.lastResponse.headers['content-type']).toBe('text/plain');
    expect((await stat(out)).mode & 0o777).toBe(0o700);
    await runner.step('next-step', async () => {});
    expect(JSON.parse(await readFile(join(out, 'summary.json'))).map(step => step.status)).toEqual(['fail', 'pass']);
  } finally { await rm(out, { recursive: true }); }
});

test('missing explicit base URL or storageState fails before starting a browser', async () => {
  await expect(parseOptions([], {})).rejects.toThrow('Provide --base-url');
  await expect(parseOptions(['--base-url', 'https:'], {})).rejects.toThrow('Provide --storage-state');
});

test('operator arguments require HTTPS and valid state/manifest and support explicit environment input', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dashboard-options-'));
  try {
    const storageState = join(directory, 'state.json'), manifest = join(directory, 'fixtures.json');
    await writeFile(storageState, JSON.stringify({ cookies: [], origins: [] }));
    await writeFile(manifest, JSON.stringify({ taskId: 'synthetic:acceptance', files: [
      { kind: 'png', fileId: 'synthetic-png', name: 'Synthetic.png', sha256: '0'.repeat(64) },
      { kind: 'eml', fileId: 'synthetic-eml', name: 'Synthetic.eml', sha256: '0'.repeat(64), headers: { subject: 'Synthetic' }, body: 'Readable' },
    ] }));
    const env = { DASHBOARD_BASE_URL: issuer, DASHBOARD_STORAGE_STATE: storageState };
    const args = ['--manifest', manifest, '--out', join(directory, 'evidence')];
    expect((await parseOptions(args, env)).storageState).toBe(storageState);
    await expect(parseOptions([...args, '--base-url', issuer.replace('https:', 'http:')], env)).rejects.toThrow('must be HTTPS');
    await expect(parseOptions([...args, '--shared-unlink'], env)).rejects.toThrow('Shared unlink requires');
    await writeFile(storageState, '{}');
    await expect(parseOptions(args, env)).rejects.toThrow('Invalid Playwright storageState');
  } finally { await rm(directory, { recursive: true }); }
});

test('anonymous 200 with file bytes fails, including a successful login HTML response', async () => {
  for (const bytes of [Buffer.from([137, 80, 78, 71]), Buffer.from('<html>login</html>'), Buffer.alloc(0)]) {
    await expect(assertPermissionResponse({ status: () => 200, headers: () => ({}), body: async () => bytes })).rejects.toThrow('got 200');
  }
  for (const status of [401, 403]) await assertPermissionResponse({ status: () => status, headers: () => ({}) });
  await expect(assertPermissionResponse({ status: () => 404, headers: () => ({}), body: async () => Buffer.alloc(0) })).rejects.toThrow('got 404');
});

test('Access-shaped URL cannot hide dashboard HTML after logout', async () => {
  const response = { status: () => 200, text: async () => '<table id="rows"></table>' };
  await expect(assertSignedOut({ goto: async () => response }, undefined, { observe() {} })).rejects.toThrow('dashboard HTML');
});

test('permission redirects and signed-out dashboard must lead to Access paths', async () => {
  const response = location => ({ status: () => 302, headers: () => ({ location }) });
  await assertPermissionResponse(response('/cdn-cgi/access/login'), issuer);
  await expect(assertPermissionResponse(response('/unrelated'), issuer)).rejects.toThrow('must lead to Access');
  const login = { status: () => 200, text: async () => '<html>Authentication required</html>' };
  const page = path => ({ goto: async () => login, url: () => new URL(path, issuer).href });
  await assertSignedOut(page('/cdn-cgi/access/login'), issuer, { observe() {} });
  await expect(assertSignedOut(page('/'), issuer, { observe() {} })).rejects.toThrow('must require Access');
});
