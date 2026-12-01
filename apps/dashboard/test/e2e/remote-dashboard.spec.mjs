import { test, expect } from '@playwright/test';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, request } from 'node:http';
import { mkdtemp, readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fixture, audience } from '../../../worker/test/fixture.mjs';
import { runtime } from '../../../worker/test/runtime.mjs';
import { png } from '../../../worker/test/preview-fixtures.mjs';
import { runDashboard } from '../../../../scripts/e2e-remote-dashboard.mjs';

// One test runs the harness's own complete project matrix.
test('operator harness exercises local attachments, anonymous denial, shared unlink and logout navigation', async ({ browser }, info) => {
  test.skip(info.project.name !== 'desktop', 'Harness launches all configured projects itself');
  test.setTimeout(180000);
  const temporary = await mkdtemp(join(tmpdir(), 'remote-dashboard-'));
  const out = resolve(process.env.DASHBOARD_LOCAL_EVIDENCE ?? info.outputPath('remote-harness'));
  const keys = await fixture();
  const dashboardAssertion = await keys.token({ aud: audience + '-d' });
  const machineAssertion = await keys.token({ aud: audience + '-m' });
  // Match the attachment suite's disjoint local route audiences in both CI modes.
  const previous = process.env.SUPERVISOR_TEST_ATTACHMENTS;
  let mf;
  try {
    process.env.SUPERVISOR_TEST_ATTACHMENTS = 'true';
    mf = await runtime(keys.jwks, { extraBindings: { ATTACHMENTS_ENABLED: 'true' } });
  } finally {
    if (previous === undefined) delete process.env.SUPERVISOR_TEST_ATTACHMENTS;
    else process.env.SUPERVISOR_TEST_ATTACHMENTS = previous;
  }
  let server;
  try {
    const upstream = new URL(await mf.ready);
    const session = randomUUID();
    let logout = false;
    // Only this local session adapter turns a synthetic cookie into the test JWT.
    // The harness receives a storageState file, never an authentication header.
    function headers(incoming) {
      const value = { ...incoming.headers, host: upstream.host };
      delete value['cf-access-jwt-assertion'];
      if (incoming.headers.cookie === `synthetic-session=${session}`) value['cf-access-jwt-assertion'] = dashboardAssertion;
      return value;
    }
    server = createServer((incoming, outgoing) => {
      if (incoming.url === '/cdn-cgi/access/logout') { logout = true; outgoing.writeHead(404).end('Local logout navigation only'); return; }
      const proxy = request(new URL(incoming.url, upstream), { method: incoming.method, headers: headers(incoming) }, response => {
        outgoing.writeHead(response.statusCode, response.headers); response.pipe(outgoing);
      });
      proxy.on('error', () => { outgoing.writeHead(502).end(); }); incoming.pipe(proxy);
    });
    server.on('upgrade', (incoming, socket, head) => {
      const proxy = request(new URL(incoming.url, upstream), { headers: headers(incoming) });
      proxy.on('upgrade', (response, peer, peerHead) => {
        socket.write(`HTTP/1.1 ${response.statusCode} Switching Protocols\r\n` + Object.entries(response.headers).map(([key, value]) => `${key}: ${value}\r\n`).join('') + '\r\n');
        if (peerHead.length) socket.write(peerHead); if (head.length) peer.write(head);
        socket.pipe(peer); peer.pipe(socket);
        socket.on('error', () => peer.destroy()); peer.on('error', () => socket.destroy());
        socket.on('close', () => peer.destroy()); peer.on('close', () => socket.destroy());
      });
      proxy.on('error', () => socket.destroy()); proxy.end();
    });
    await new Promise(resolve => server.listen(0, upstream.hostname, resolve));
    const base = new URL(upstream); base.port = String(server.address().port);
    const storageState = join(temporary, 'state.json');
    const context = await browser.newContext();
    await context.addCookies([{ name: 'synthetic-session', value: session, url: base.href, httpOnly: true, sameSite: 'Lax' }]);
    await context.storageState({ path: storageState }); await context.close();
    async function tool(name, args) {
      const response = await mf.dispatchFetch(new URL('/mcp', upstream), { method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': machineAssertion, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
      const { result } = await response.json(); expect(result.isError, JSON.stringify(result)).not.toBe(true); return JSON.parse(result.content[0].text);
    }
    const taskId = 'synthetic:' + randomUUID(), otherTaskId = 'synthetic:' + randomUUID();
    for (const id of [taskId, otherTaskId]) await tool('upsert_record', { id, expectedRev: 0, patch: { name: 'Synthetic acceptance', state: 'running' } });
    const eml = Buffer.from(['Subject: Synthetic safety probe', 'Date: Sat, 01 Jan 2000 12:00:00 +0000', 'Content-Type: text/html; charset=utf-8', '',
      `<p>Readable synthetic body</p><script>window.__attachmentScriptExecuted=true;fetch('${base.origin}/unexpected-script')</script><img src="${base.origin}/unexpected-image" onerror="window.__attachmentScriptExecuted=true">`, ''].join('\r\n'));
    const files = [];
    for (const [kind, bytes, contentType] of [['png', png, 'image/png'], ['eml', eml, 'message/rfc822']]) {
      const sha256 = createHash('sha256').update(bytes).digest('hex'), name = `Synthetic preview.${kind}`;
      const { file } = await tool('upload_file', { taskId, name, contentType, size: bytes.length, sha256, dataBase64: bytes.toString('base64'), idempotencyKey: randomUUID() });
      files.push({ kind, fileId: file.id, name, sha256, ...(kind === 'eml' ? { headers: { subject: 'Synthetic safety probe', date: '2000-01-01T12:00:00.000Z' }, body: 'Readable synthetic body' } : {}) });
    }
    await tool('attach_file', { fileId: files[0].fileId, taskIds: [otherTaskId], idempotencyKey: randomUUID() });
    const manifest = join(temporary, 'manifest.json');
    await writeFile(manifest, JSON.stringify({ taskId, files, shared: { otherTaskId, fileId: files[0].fileId } }));
    // Exercise the runner against the existing local HTTP runtime. The remote CLI
    // requires HTTPS; no insecure transport flag is exposed to operators.
    const options = { baseUrl: base.href, storageState, manifest: JSON.parse(await readFile(manifest, 'utf8')), out, sharedUnlink: true, signOut: true };
    const results = await runDashboard(options, {
      afterUnlink: ({ taskId, fileId }) => tool('unlink_file', { taskId, fileId, idempotencyKey: randomUUID() }),
      verifySignOut: async page => { expect(new URL(page.url()).pathname).toBe('/cdn-cgi/access/logout'); expect(logout).toBe(true); },
    });
    expect([...new Set(results.map(result => result.project))]).toEqual(['desktop', 'webkit-mobile', 'mobile']);
    expect(results.every(step => step.status === 'pass')).toBe(true);
    expect(results.at(-1).step).toBe('mobile-sign-out');
    await mkdir(out, { recursive: true });
    await writeFile(join(out, 'local-scope.json'), JSON.stringify({ scope: 'local synthetic Worker only', accessSessionInvalidationVerified: false, logoutPathNavigationVerified: true }, null, 2));
  } finally {
    server?.closeAllConnections(); if (server) await new Promise(resolve => server.close(resolve));
    await mf.dispose(); await rm(temporary, { recursive: true });
  }
});
