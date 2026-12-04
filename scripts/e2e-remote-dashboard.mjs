import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { chromium, webkit, expect } from '@playwright/test';
import config from '../playwright.config.mjs';

export function redactHeaders(headers) {
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [name,
    /^(cf-access-|cookie$|set-cookie$|authorization$|proxy-authorization$)/i.test(name) ? '[REDACTED]' : value]));
}

export async function stepRunner(out, page, { prefix = '', summary = [], project } = {}) {
  await mkdir(out, { recursive: true, mode: 0o700 });
  await chmod(out, 0o700);
  const errors = [];
  let lastResponse = null;
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  page.on('pageerror', error => errors.push(error.message));
  // Playwright's synchronous headers() excludes cookies but redact again for API responses.
  const observe = response => { lastResponse = { url: response.url(), status: response.status(), headers: redactHeaders(response.headers()) }; };
  page.on('response', observe);
  const save = () => writeFile(join(out, 'summary.json'), JSON.stringify(summary, null, 2), { mode: 0o600 });
  await save();
  return {
    summary, observe,
    async step(name, action) {
      name = prefix + name;
      assert.match(name, /^[a-z0-9-]+$/, 'Step names must be safe filenames');
      errors.length = 0; lastResponse = null;
      try {
        await action(); summary.push({ step: name, status: 'pass', ...(project ? { project } : {}) });
      } catch (error) {
        const cause = error instanceof Error ? error : new Error(String(error));
        const screenshot = join(out, name + '.png');
        let screenshotError;
        try { await page.screenshot({ path: screenshot, fullPage: true, timeout: 10000 }); }
        catch (failure) { screenshotError = String(failure); }
        const failure = { step: name, status: 'fail', ...(project ? { project } : {}), message: cause.message, stack: cause.stack,
          url: page.url(), lastResponse, consoleErrors: [...errors], screenshot, ...(screenshotError ? { screenshotError } : {}) };
        await writeFile(join(out, name + '.json'), JSON.stringify(failure, null, 2), { mode: 0o600 });
        summary.push(failure); throw error;
      } finally { await save(); }
    },
  };
}

export async function parseOptions(argv = process.argv.slice(2), env = process.env) {
  const flags = new Set(['--shared-unlink', '--sign-out']);
  const values = new Set(['--base-url', '--storage-state', '--manifest', '--out']);
  const input = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    assert.ok(flags.has(key) || values.has(key), `Unknown argument: ${key}`);
    assert.ok(!(key in input), `Duplicate argument: ${key}`);
    if (flags.has(key)) input[key] = true;
    else { assert.ok(argv[i + 1] && !argv[i + 1].startsWith('--'), `Missing value for ${key}`); input[key] = argv[++i]; }
  }
  const baseUrl = input['--base-url'] ?? env.DASHBOARD_BASE_URL;
  const storageState = input['--storage-state'] ?? env.DASHBOARD_STORAGE_STATE;
  assert.ok(baseUrl, 'Provide --base-url or DASHBOARD_BASE_URL explicitly (HTTPS)');
  assert.ok(storageState, 'Provide --storage-state or DASHBOARD_STORAGE_STATE (operator-provided Playwright state file)');
  const base = new URL(baseUrl);
  assert.ok(base.protocol === 'https:' && !base.username && !base.password && !base.search && !base.hash,
    'Base URL must be HTTPS without credentials, query or fragment');
  assert.ok(input['--manifest'], 'Provide --manifest with synthetic fixture IDs and SHA-256 values');
  assert.ok(input['--out'], 'Provide --out for private acceptance evidence');
  const state = JSON.parse(await readFile(storageState, 'utf8'));
  assert.ok(Array.isArray(state.cookies) && Array.isArray(state.origins), 'Invalid Playwright storageState file');
  const manifest = JSON.parse(await readFile(input['--manifest'], 'utf8'));
  assert.ok(typeof manifest.taskId === 'string' && manifest.taskId.length, 'Manifest requires taskId');
  assert.ok(Array.isArray(manifest.files), 'Manifest requires files');
  for (const kind of ['png', 'eml']) assert.ok(manifest.files.some(file => file.kind === kind), `Manifest requires a ${kind} fixture`);
  for (const file of manifest.files) {
    assert.ok(['png', 'eml'].includes(file.kind) && typeof file.fileId === 'string' && file.fileId.length && typeof file.name === 'string' && file.name.length, 'Invalid fixture identity');
    assert.match(file.sha256, /^[a-f0-9]{64}$/, 'Fixture requires lowercase SHA-256');
    if (file.kind === 'eml') {
      assert.ok(file.headers && Object.keys(file.headers).length && Object.values(file.headers).every(value => typeof value === 'string' && value.length), 'EML requires readable expected headers');
      assert.ok(typeof file.body === 'string' && file.body.length, 'EML requires expected body text');
    }
  }
  if (input['--shared-unlink']) {
    assert.ok(manifest.shared?.otherTaskId && manifest.files.some(file => file.fileId === manifest.shared.fileId), 'Shared unlink requires shared.otherTaskId and shared.fileId from files');
  }
  return { baseUrl: base.href.replace(/\/?$/, '/'), storageState: resolve(storageState), manifest,
    out: resolve(input['--out']), sharedUnlink: !!input['--shared-unlink'], signOut: !!input['--sign-out'] };
}

export function assertDownloadBytes(bytes, file) {
  assert.ok(bytes.length > 0, 'Download is empty');
  assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256, `SHA-256 mismatch: ${file.name}`);
}

export async function assertPermissionResponse(response, baseUrl, file, fixtureBytes) {
  const status = response.status(), headers = response.headers();
  const bytes = await response.body();
  assert.ok(createHash('sha256').update(bytes).digest('hex') !== file.sha256 && !bytes.includes(fixtureBytes),
    'Unauthenticated response contains fixture bytes');
  if ([401, 403].includes(status)) return;
  if (status < 300 || status >= 400) assert.fail(`Unauthenticated file URL must deny access, got ${status} (${bytes.length} bytes)`);
  assert.ok(headers.location, 'Access redirect must include Location');
  const location = new URL(headers.location, baseUrl);
  assert.ok(location.protocol === 'https:' && location.pathname.startsWith('/cdn-cgi/access/'),
    'Unauthenticated redirect must lead to Access');
}

async function confirmUnlink({ taskId, fileId }) {
  assert.ok(process.stdin.isTTY, 'Shared unlink requires an interactive terminal for operator confirmation');
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await prompt.question(`Unlink file ${fileId} from task ${taskId} through MCP, then type UNLINKED: `);
    assert.equal(answer, 'UNLINKED', 'Operator did not confirm shared unlink');
  } finally { prompt.close(); }
}

export async function assertSignedOut(page, baseUrl, runner) {
  const response = await page.context().request.get(baseUrl, { maxRedirects: 0 });
  assert.ok(response, 'Dashboard reopen must return a response'); runner.observe(response);
  const html = await response.text();
  assert.ok(!/supervisor-data-url|id=["'](?:rows|records|record-dialog)["']/i.test(html), 'Sign-out still serves dashboard HTML');
  const status = response.status();
  if ([401, 403].includes(status)) return;
  assert.ok(status >= 300 && status < 400, `Unexpected Access response after sign-out: ${status}`);
  assert.ok(response.headers().location, 'Sign-out redirect must include Location');
  const location = new URL(response.headers().location, baseUrl), dashboard = new URL(baseUrl);
  assert.ok(location.protocol === 'https:' && (location.origin !== dashboard.origin || location.pathname !== dashboard.pathname),
    'Sign-out redirect must lead away from the dashboard to authentication');
}

// Test dependencies allow the local server to verify native logout navigation only.
// The CLI always uses strict HTTPS and the complete Access assertion above.
export async function runDashboard(options, { afterUnlink = confirmUnlink, verifySignOut = assertSignedOut } = {}) {
  const { baseUrl, storageState, manifest, out } = options;
  const filePath = (taskId, fileId, action) => new URL(`api/tasks/${encodeURIComponent(taskId)}/files/${encodeURIComponent(fileId)}/${action}`, baseUrl).href;
  const taskUrl = id => { const url = new URL(baseUrl); url.searchParams.set('record', id); return url.href; };
  await mkdir(out, { recursive: true, mode: 0o700 }); await chmod(out, 0o700);
  const results = [];
  for (const project of config.projects) {
    const { defaultBrowserType, browserName, ...use } = project.use;
    const type = browserName ?? defaultBrowserType ?? 'chromium';
    assert.ok(['chromium', 'webkit'].includes(type), 'Unsupported configured browser');
    const browser = await (type === 'webkit' ? webkit : chromium).launch();
    let context;
    try {
      context = await browser.newContext({ ...use, storageState, serviceWorkers: 'block' });
      const page = await context.newPage();
      page.setDefaultTimeout(15000); page.setDefaultNavigationTimeout(30000);
      const runner = await stepRunner(out, page, { prefix: project.name + '-', summary: results, project: project.name });
      const fixtureBytes = new Map();
      let previewRequests = null;
      // Observe and abort remote loads before any fixture can request them.
      await context.route('**/*', async route => {
        const request = route.request(), url = new URL(request.url());
        if (previewRequests && request.url() !== previewRequests.expected) {
          previewRequests.unexpected.push(request.url()); await route.abort();
        } else if (url.origin !== new URL(baseUrl).origin && !request.isNavigationRequest()) {
          if (previewRequests) previewRequests.unexpected.push(request.url());
          await route.abort();
        } else if (url.origin === new URL(baseUrl).origin && url.pathname.endsWith('/download')) {
          const response = await route.fetch({ maxRedirects: 0 });
          runner.observe(response);
          await route.fulfill({ response });
        } else await route.continue();
      });
      async function openTask(id) {
        await page.goto(taskUrl(id));
        await page.locator('#locale').selectOption('en');
        await expect(page.locator('#connection-status')).toHaveText('Live');
        await expect(page.locator('#record-modal-id')).toHaveText(id);
        await expect(page.locator('.attachments')).toBeVisible();
      }
      async function preview(taskId, file) {
        const node = page.locator('.attachment-row').filter({ has: page.getByText(file.name, { exact: true }) });
        await expect(node).toHaveCount(1);
        await expect(node).toHaveAttribute('data-file-id', file.fileId);
        await expect(node.locator('.attachment-name')).toHaveAttribute('title', file.name);
        previewRequests = { expected: filePath(taskId, file.fileId, 'preview'), unexpected: [] };
        await page.evaluate(() => { window.__attachmentScriptExecuted = false; });
        try {
          await node.getByRole('button', { name: 'Preview', exact: true }).click();
          if (file.kind === 'png') {
            await expect(node.locator('img')).toBeVisible();
            await expect.poll(() => node.locator('img').evaluate(img => img.naturalWidth)).toBeGreaterThan(0);
          } else {
            for (const value of Object.values(file.headers)) await expect(node.locator('dl')).toContainText(value);
            await expect(node.locator('pre')).toContainText(file.body);
            await expect(node.locator('.attachment-preview script, .attachment-preview iframe, .attachment-preview img, .attachment-preview a, .attachment-preview [onclick], .attachment-preview [onerror]')).toHaveCount(0);
          }
          await page.waitForTimeout(300);
          assert.equal(await page.evaluate(() => window.__attachmentScriptExecuted), false, 'EML executed a script');
          assert.deepEqual(previewRequests.unexpected, [], 'Preview attempted unexpected/remote loads');
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), 'Preview overflows viewport');
        } finally { previewRequests = null; }
      }
      async function download(file) {
        const node = page.locator('.attachment-row').filter({ has: page.getByText(file.name, { exact: true }) });
        const [item] = await Promise.all([page.waitForEvent('download'), node.getByRole('link', { name: 'Download', exact: true }).click()]);
        assert.equal(await item.failure(), null, 'Download failed');
        const bytes = await readFile(await item.path());
        assertDownloadBytes(bytes, file);
        fixtureBytes.set(file.fileId, bytes);
      }
      await runner.step('dashboard-connected', async () => {
        await page.goto(baseUrl); await page.locator('#locale').selectOption('en');
        await expect(page.locator('#connection-status')).toHaveText('Live');
        await expect.poll(() => page.locator('#rows .summary-row').evaluateAll((nodes, id) => nodes.some(node => node.dataset.recordId === id), manifest.taskId), { message: 'Synthetic task missing from task list' }).toBe(true);
        await openTask(manifest.taskId);
      });
      for (const [index, file] of manifest.files.entries()) {
        await runner.step(`preview-${file.kind}-${index}`, () => preview(manifest.taskId, file));
        await runner.step(`download-${file.kind}-${index}`, () => download(file));
      }
      await runner.step('permissions', async () => {
        const anonymous = await browser.newContext({ ...use, serviceWorkers: 'block' });
        try {
          for (const file of manifest.files) for (const action of ['preview', 'download']) {
            const response = await anonymous.request.get(filePath(manifest.taskId, file.fileId, action), { maxRedirects: 0 });
            runner.observe(response); await assertPermissionResponse(response, baseUrl, file, fixtureBytes.get(file.fileId));
          }
        } finally { await anonymous.close(); }
      });
      if (options.sharedUnlink && project === config.projects.at(-1)) {
        await runner.step('shared-before-unlink', async () => {
          await openTask(manifest.shared.otherTaskId);
          await preview(manifest.shared.otherTaskId, manifest.files.find(file => file.fileId === manifest.shared.fileId));
        });
        await runner.step('shared-unlink', async () => {
          await afterUnlink({ taskId: manifest.taskId, fileId: manifest.shared.fileId });
          const removed = await context.request.get(filePath(manifest.taskId, manifest.shared.fileId, 'download'), { maxRedirects: 0 });
          runner.observe(removed); assert.equal(removed.status(), 404, 'Original association must be gone');
          await openTask(manifest.shared.otherTaskId);
          const file = manifest.files.find(file => file.fileId === manifest.shared.fileId);
          await preview(manifest.shared.otherTaskId, file); await download(file);
        });
      }
      if (options.signOut) await runner.step('sign-out-link', async () => {
        await page.goto(baseUrl);
        for (const locale of ['en', 'cs']) {
          await page.locator('#locale').selectOption(locale);
          const link = page.locator('footer a[data-i18n="signOut"]');
          await expect(link).toBeVisible(); await expect(link).toHaveText(locale === 'en' ? 'Sign out' : 'Odhlásit se');
          await expect(link).toHaveAttribute('href', '/cdn-cgi/access/logout');
          await page.locator('#records').focus();
          for (let i = 0; i < 15 && !await link.evaluate(node => node === document.activeElement); i++) await page.keyboard.press(type === 'webkit' ? 'Alt+Tab' : 'Tab');
          await expect(link).toBeFocused();
        }
      });
      if (options.signOut && project === config.projects.at(-1)) await runner.step('sign-out', async () => {
        await page.goto(baseUrl); await page.locator('#locale').selectOption('en');
        const link = page.locator('footer').getByRole('link', { name: 'Sign out', exact: true });
        await expect(link).toBeVisible(); await expect(link).toHaveAttribute('href', '/cdn-cgi/access/logout');
        await link.focus(); await expect(link).toBeFocused();
        await Promise.all([page.waitForURL(url => url.pathname === '/cdn-cgi/access/logout' || url.origin !== new URL(baseUrl).origin), link.click()]);
        await verifySignOut(page, baseUrl, runner);
      });
    } finally {
      try { await context?.close(); } finally {
        await browser.close();
        await mkdir(out, { recursive: true, mode: 0o700 }); await chmod(out, 0o700);
        await writeFile(join(out, 'summary.json'), JSON.stringify(results, null, 2), { mode: 0o600 });
      }
    }
  }
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await runDashboard(await parseOptions()); }
  catch (error) { console.error(error.stack || error); process.exitCode = 1; }
}
