import { test, expect } from 'vitest';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { stepRunner, parseOptions, assertPermissionResponse, assertSignedOut, assertDownloadBytes } from '../e2e-remote-dashboard.mjs';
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

const fixtureBytes = Buffer.from([137, 80, 78, 71]);
const file = { name: 'Synthetic.png', sha256: createHash('sha256').update(fixtureBytes).digest('hex') };
const permissionResponse = (status, bytes, location) => ({ status: () => status, headers: () => ({ location }), body: async () => bytes });

test('anonymous success and unexpected statuses fail even without fixture bytes', async () => {
  for (const bytes of [Buffer.from('<html>login</html>'), Buffer.alloc(0)]) {
    await expect(assertPermissionResponse(permissionResponse(200, bytes), issuer, file, fixtureBytes)).rejects.toThrow('got 200');
  }
  await expect(assertPermissionResponse(permissionResponse(404, Buffer.alloc(0)), issuer, file, fixtureBytes)).rejects.toThrow('got 404');
});

test.each([200, 401, 403, 302])('anonymous %i with fixture bytes is rejected independently of status', async status => {
  for (const bytes of [fixtureBytes, Buffer.concat([Buffer.from('prefix'), fixtureBytes, Buffer.from('suffix')])]) {
    await expect(assertPermissionResponse(permissionResponse(status, bytes, '/cdn-cgi/access/login'), issuer, file, fixtureBytes))
      .rejects.toThrow('contains fixture bytes');
  }
});

test.each([401, 403])('anonymous %i without fixture bytes is accepted after reading the body', async status => {
  let read = false;
  const response = permissionResponse(status, Buffer.from('Access denied'));
  const body = response.body;
  response.body = async () => { read = true; return body(); };
  await assertPermissionResponse(response, issuer, file, fixtureBytes);
  expect(read).toBe(true);
});

test('anonymous redirects read their body and must lead to Access', async () => {
  await assertPermissionResponse(permissionResponse(302, Buffer.alloc(0), '/cdn-cgi/access/login'), issuer, file, fixtureBytes);
  await expect(assertPermissionResponse(permissionResponse(302, Buffer.alloc(0), '/unrelated'), issuer, file, fixtureBytes))
    .rejects.toThrow('must lead to Access');
});

function signedOutPage(status, html = 'Authentication required', location) {
  return { context: () => ({ request: { get: async (url, options) => {
    expect(url).toBe(issuer);
    expect(options).toEqual({ maxRedirects: 0 });
    return { status: () => status, text: async () => html, headers: () => ({ location }) };
  } } }) };
}

test.each([401, 403])('sign-out %i at the original dashboard URL is accepted', async status => {
  let observed;
  await assertSignedOut(signedOutPage(status), issuer, { observe(response) { observed = response; } });
  expect(observed.status()).toBe(status);
});

test('sign-out accepts initial Access and identity-provider login redirects', async () => {
  const identity = new URL('/login', issuer);
  identity.hostname = 'identity.' + identity.hostname;
  for (const location of ['/cdn-cgi/access/login', identity.href]) {
    await assertSignedOut(signedOutPage(302, '', location), issuer, { observe() {} });
  }
});

test.each([200, 401, 403, 302])('sign-out %i cannot hide dashboard HTML', async status => {
  await expect(assertSignedOut(signedOutPage(status, '<table id="rows"></table>', '/cdn-cgi/access/login'), issuer, { observe() {} }))
    .rejects.toThrow('dashboard HTML');
});

test('sign-out rejects successful login HTML, invalid redirects and unexpected statuses', async () => {
  for (const status of [200, 404, 500]) {
    await expect(assertSignedOut(signedOutPage(status), issuer, { observe() {} })).rejects.toThrow('Unexpected Access response');
  }
  await expect(assertSignedOut(signedOutPage(302), issuer, { observe() {} })).rejects.toThrow('must include Location');
  for (const location of [issuer, '#login', issuer.replace('https:', 'http:') + '/login']) {
    await expect(assertSignedOut(signedOutPage(302, '', location), issuer, { observe() {} })).rejects.toThrow('must lead away');
  }
});

test('download validates manifest SHA-256 and rejects mismatched or empty bytes', () => {
  expect(() => assertDownloadBytes(fixtureBytes, file)).not.toThrow();
  expect(() => assertDownloadBytes(Buffer.from('different bytes'), file)).toThrow('SHA-256 mismatch: Synthetic.png');
  expect(() => assertDownloadBytes(Buffer.alloc(0), file)).toThrow('Download is empty');
});
