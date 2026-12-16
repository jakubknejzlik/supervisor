import { test, expect, newContext, screenshot, observeReconnect, calibrateClock, dashboardSocketProbe } from './proof.mjs';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createServer } from 'node:http';
import { fixture, issuer } from '../../../worker/test/fixture.mjs';
import { runtime } from '../../../worker/test/runtime.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const ciEvidence = process.env.GITHUB_RUN_ID ? {
  run: `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`,
  headSha: (process.env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')).pull_request?.head?.sha : null) ?? process.env.GITHUB_SHA,
} : null;
function staticHtml() {
  return readFileSync(new URL('../../index.html', import.meta.url), 'utf8')
    .replace(/  <meta name="supervisor-(?:data|ws)-url"[^>]+>\n/g, '')
    .replace('  <script src="./app.js"', '  <script src="./data.js" defer></script>\n  <script src="./app.js"');
}
let mf, base, keys, assertion, client;
test.beforeAll(async () => {
  keys = await fixture(); assertion = await keys.token();
  mf = await runtime(keys.jwks, {}); base = await mf.ready;
  client = new Client({ name: 'playwright-seed', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), { requestInit: { headers: { 'Cf-Access-Jwt-Assertion': assertion } } }));
  for (let i = 0; i < 35; i++) await client.callTool({ name: 'upsert_record', arguments: { id: `sample:browser-${i}`, expectedRev: 0, patch: { name: `Browser ${String(i).padStart(2, '0')}`, status: 'Before update', agent: 'Agent A', state: 'running', stateLabel: 'Rozpracováno' } } });
});
test.afterAll(async () => { await client?.close(); await mf?.dispose(); });
test('legacy names render ID fallbacks in sorted rows and task details', async ({ browser }) => {
  const category = 'Legacy projection';
  const fixtures = [
    ['null', { name: null, state: null }],
    ['number', { name: 42, state: 17 }],
    ['missing', {}],
    ['empty', { name: '', state: '' }],
    ['normal', { name: 'Alpha normal', state: 'review' }],
  ];
  for (const [suffix, data] of fixtures) {
    const result = await client.callTool({ name: 'upsert_record', arguments: { id: `legacy-projection:${suffix}`, expectedRev: 0, patch: { ...data, category } } });
    expect(result.isError).not.toBe(true);
  }
  await withDashboard(browser, async page => {
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(new URL('/?category=Legacy+projection&sort=name', base).href);
    const titles = ['Alpha normal', 'legacy-projection:empty', 'legacy-projection:missing', 'legacy-projection:null', 'legacy-projection:number'];
    await expect(page.locator('#rows .record-title-button')).toHaveText(titles);
    for (const [locale, review, verification] of [['en', 'Review', 'Verification'], ['cs', 'Ke kontrole', 'K ověření']]) {
      await page.locator('#locale').selectOption(locale);
      for (const sort of ['checked-asc', 'checked-desc', 'due-asc', 'name']) {
        await page.locator('#sort').selectOption(sort);
        await expect(page.locator('#rows .record-title-button')).toHaveText(titles);
      }
      for (const [suffix] of fixtures) {
        const title = suffix === 'normal' ? 'Alpha normal' : `legacy-projection:${suffix}`;
        const row = page.locator(`[data-record-id="legacy-projection:${suffix}"]`);
        await expect(row.locator('.status-cell')).toHaveText(suffix === 'normal' ? review : verification);
        await row.getByRole('button', { name: title, exact: true }).click();
        await expect(page.getByRole('dialog').getByRole('heading', { name: title, exact: true })).toBeVisible();
        await page.keyboard.press('Escape');
      }
    }
    await page.reload();
    await expect(page.locator('#rows .record-title-button')).toHaveText(titles);
    expect(errors).toEqual([]);
  });
});

test('two pages: MCP write pushes without reload, preserving filters, open modal and scroll', async ({ browser }) => {
  const project = test.info().project.use;
  const authContext = await newContext(browser, { ...project, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': assertion } });
  try {
    const pageA = await authContext.newPage(), pageB = await authContext.newPage();
    const errors = []; pageB.on('pageerror', e => errors.push(e.message));
    let navigations = 0; pageB.on('request', request => { if (request.resourceType() === 'document') navigations++; });
    await Promise.all([pageA.goto(String(base)), pageB.goto(String(base))]);
    await expect(pageB.locator('#connection-status')).toHaveText(/^(Live|Živě)$/);
    await pageB.locator('#search').fill('Browser');
    await pageB.locator('#state').selectOption('running');
    await pageB.locator('#sort').selectOption('name');
    const target = pageB.locator('[data-record-id="sample:browser-0"]');
    await target.getByRole('button', { name: 'Browser 00', exact: true }).click();
    const dialog = pageB.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(pageB.locator('#rows .detail-row, #rows tr:not(.summary-row)')).toHaveCount(0);
    await pageB.evaluate(() => { window.__noReload = 'same-document'; window.scrollTo(0, 600); });
    const before = await pageB.evaluate(() => ({ scroll: scrollY, query: location.search }));
    expect(before.scroll).toBeGreaterThan(200);
    const response = await pageA.evaluate(async () => {
      // MCP JSON-RPC over Streamable HTTP, issued by context A. Auth headers are
      // test-only assertions, installed by Playwright at the network boundary.
      return fetch('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'upsert_record', arguments: { id: 'sample:browser-0', expectedRev: 1, patch: { status: 'Pushed by MCP context A' } } } }) }).then(r => r.json());
    });
    expect(response.result.isError).not.toBe(true);
    await expect(dialog).toContainText('Pushed by MCP context A', { timeout: 5000 });
    expect(await pageB.locator('#search').inputValue()).toBe('Browser');
    expect(await pageB.locator('#state').inputValue()).toBe('running');
    expect(await pageB.locator('#sort').inputValue()).toBe('name');
    await expect(dialog).toBeVisible();
    expect(await pageB.evaluate(() => window.__noReload)).toBe('same-document');
    expect(await pageB.evaluate(() => location.search)).toBe(before.query);
    expect(Math.abs(await pageB.evaluate(() => scrollY) - before.scroll)).toBeLessThanOrEqual(2);
    expect(navigations).toBe(1); expect(errors).toEqual([]);
    await screenshot(pageB, { path: test.info().outputPath("dashboard.png"), fullPage: false });
  } finally { await authContext.close(); }
});
test('static build renders and polls without attempting a websocket', async ({ page }) => {
  const html = staticHtml();
  const app = readFileSync(new URL('../../dist/app.js', import.meta.url), 'utf8');
  const row = { id: 'static:1', recordId: '1', name: 'Static row', project: 'sample-a', agent: 'Agent A', kind: 'Úkol', state: 'running', stateLabel: 'Rozpracováno', status: 'Static status', links: { slack: [], changes: [], preview: [], issues: [], other: [] } };
  const doc = { schemaVersion: 1, records: [row], generatedAt: '2026-11-23T00:00:00Z' };
  const server = createServer((request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    if (path === '/style.css') { response.setHeader('Content-Type', 'text/css'); response.end(readFileSync(new URL('../../src/style.css', import.meta.url))); }
    else if (path === '/app.js') { response.setHeader('Content-Type', 'text/javascript'); response.end(app); }
    else if (path === '/data.js') { response.setHeader('Content-Type', 'text/javascript'); response.end(`window.SUPERVISOR_DATA=${JSON.stringify(doc)}`); }
    else if (path === '/data.json') { response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ ...doc, generatedAt: new Date().toISOString(), records: [{ ...row, status: 'Polled static update' }] })); }
    else if (path === '/') response.end(html);
    else { response.statusCode = 404; response.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let connections = 0; page.on('websocket', () => connections++);
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await expect(page.locator('[data-record-id="static:1"]')).toContainText('Static row');
    await page.getByRole('button', { name: 'Static row', exact: true }).click();
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(page.getByRole('dialog')).toContainText('Polled static update');
    expect(connections).toBe(0); await expect(page.locator('#connection-status')).toHaveCount(0);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

async function filterFixture(page, records, timezone = 'UTC', query = '') {
  const doc = { schemaVersion: 1, generatedAt: '2026-11-23T00:00:00Z', records, timezone };
  await page.route('http://filters.test/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: staticHtml() });
    if (path === '/data.js') return route.fulfill({ contentType: 'text/javascript', body: `window.SUPERVISOR_DATA=${JSON.stringify(doc)}` });
    if (path === '/app.js') return route.fulfill({ contentType: 'text/javascript', body: readFileSync(new URL('../../dist/app.js', import.meta.url), 'utf8') });
    return route.fulfill({ body: '' });
  });
  await page.goto('http://filters.test/' + query);
}

const categoryFilterRecords = [
  { id: 'tabs:alpha', name: 'First task', category: 'Alpha', state: 'running' },
  { id: 'tabs:beta', name: 'Matched task', category: 'Beta', state: 'review', waitingOnYou: true },
  { id: 'tabs:completed', name: 'Completed task', category: 'Completed', state: 'done', waitingOnYou: true },
];
for (const filter of ['search', 'status', 'waiting', 'completed']) test(`${filter}: zero-count category hides and returns while All stays selected`, async ({ page }) => {
  const completed = filter === 'completed';
  await filterFixture(page, categoryFilterRecords, 'UTC', completed ? '?done=1' : '');
  const tabs = page.locator('.agent-tabs button');
  const all = page.locator('[data-category=""]');
  const selected = page.locator(`[data-category="${completed ? 'Completed' : 'Alpha'}"]`);
  await expect(tabs).toHaveText(completed ? ['All 3', 'Alpha 1', 'Beta 1', 'Completed 1'] : ['All 2', 'Alpha 1', 'Beta 1']);
  await selected.click();
  await expect(selected).toHaveAttribute('aria-pressed', 'true');
  const historyLength = await page.evaluate(() => history.length);
  if (filter === 'search') await page.locator('#search').fill('Matched');
  if (filter === 'status') await page.locator('#state').selectOption('review');
  if (filter === 'waiting') await page.locator('#waiting-you').check();
  if (completed) await page.locator('#include-done').uncheck();
  await expect(tabs).toHaveText(completed ? ['All 2', 'Alpha 1', 'Beta 1'] : ['All 1', 'Beta 1']);
  await expect(selected).toHaveCount(0);
  await expect(all).toHaveAttribute('aria-pressed', 'true');
  expect(new URL(page.url()).searchParams.has('category')).toBe(false);
  expect(await page.evaluate(() => history.length)).toBe(historyLength);
  if (filter === 'search') await page.locator('#search').fill('');
  if (filter === 'status') await page.locator('#state').selectOption('');
  if (filter === 'waiting') await page.locator('#waiting-you').uncheck();
  if (completed) await page.locator('#include-done').check();
  await expect(selected).toHaveText(completed ? 'Completed 1' : 'Alpha 1');
  await expect(all).toHaveAttribute('aria-pressed', 'true');
  await expect(selected).toHaveAttribute('aria-pressed', 'false');
  expect(new URL(page.url()).searchParams.has('category')).toBe(false);
  expect(await page.evaluate(() => history.length)).toBe(historyLength);
});

for (const query of ['category=Alpha&q=Matched', 'category=Alpha&state=review', 'category=Alpha&you=1', 'category=Completed', 'category=Missing']) {
  test(`empty category URL falls back to All: ${query}`, async ({ page }) => {
    await filterFixture(page, categoryFilterRecords, 'UTC', '?' + query);
    await expect(page.locator('[data-category=""]')).toHaveAttribute('aria-pressed', 'true');
    const expected = new URLSearchParams(query);
    const category = expected.get('category'); expected.delete('category');
    await expect(page.locator(`[data-category="${category}"]`)).toHaveCount(0);
    await expect(page).toHaveURL('http://filters.test/' + (expected.size ? '?' + expected : ''));
    await expect(page.locator('#rows .summary-row')).toHaveCount(expected.size ? 1 : 2);
  });
}

test('literal agent all has distinct tab labels, counts, filtering and exact URL round-trip', async ({ page }) => {
  const row = { kind: 'Task', state: 'running', stateLabel: 'Running', links: {} };
  await filterFixture(page, [
    { ...row, id: 'filter:literal-agent', name: 'Literal agent', agent: 'all' },
    { ...row, id: 'filter:other-agent', name: 'Other agent', agent: 'Agent Z' },
  ]);
  const tabs = page.locator('.agent-tabs button');
  await expect(tabs).toHaveText(['All 2', 'Agent Z 1', 'all 1']);
  await expect(page.locator('#rows .summary-row')).toHaveCount(2);
  const literal = page.locator('[data-category="all"]');
  await literal.click();
  await expect(literal).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.agent-tabs [aria-pressed="true"]')).toHaveCount(1);
  await expect(page.locator('#rows .summary-row')).toHaveCount(1);
  await expect(page.locator('#rows [data-record-id="filter:literal-agent"]')).toBeVisible();
  await expect(page).toHaveURL('http://filters.test/?category=all');
  await page.reload();
  await expect(literal).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#rows .summary-row')).toHaveCount(1);
  await expect(page.locator('#rows [data-record-id="filter:literal-agent"]')).toBeVisible();
  await expect(page).toHaveURL('http://filters.test/?category=all');
  await tabs.first().click();
  await expect(page.locator('#rows .summary-row')).toHaveCount(2);
  await expect(page).toHaveURL('http://filters.test/');
  await literal.click();
  await expect(page.locator('#reset')).toBeHidden();
  await page.locator('#search').fill('no match');
  await expect(tabs).toHaveText(['All 0']);
  await expect(tabs.first()).toHaveAttribute('aria-pressed', 'true');
  expect(new URL(page.url()).searchParams.has('category')).toBe(false);
  await page.locator('#reset').click();
  await expect(tabs).toHaveText(['All 2', 'Agent Z 1', 'all 1']);
  await expect(tabs.first()).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#rows .summary-row')).toHaveCount(2);
  await expect(page).toHaveURL('http://filters.test/');
});

test('literal state all has its own option, filtering and exact URL round-trip', async ({ page }) => {
  const row = { kind: 'Task', agent: 'Agent Z', links: {} };
  await filterFixture(page, [
    { ...row, id: 'filter:literal-state', name: 'Literal state', state: 'all', stateLabel: 'all' },
    { ...row, id: 'filter:other-state', name: 'Other state', state: 'running', stateLabel: 'Running' },
  ]);
  const state = page.locator('#state');
  await expect(state.locator('option')).toHaveText(['All states', 'All', 'Running']);
  await expect(state.locator('option[value="all"]')).toHaveCount(1);
  await expect(page.locator('#rows .summary-row')).toHaveCount(2);
  await state.selectOption('all');
  await expect(page.locator('#rows .summary-row')).toHaveCount(1);
  await expect(page.locator('#rows [data-record-id="filter:literal-state"]')).toBeVisible();
  await expect(page).toHaveURL('http://filters.test/?state=all');
  await page.reload();
  await expect(state).toHaveValue('all');
  await expect(page.locator('#rows .summary-row')).toHaveCount(1);
  await expect(page.locator('#rows [data-record-id="filter:literal-state"]')).toBeVisible();
  await expect(page).toHaveURL('http://filters.test/?state=all');
  await state.selectOption({ index: 0 });
  await expect(page.locator('#rows .summary-row')).toHaveCount(2);
  await expect(page).toHaveURL('http://filters.test/');
  await state.selectOption('all');
  await page.locator('#reset').click();
  expect(await state.evaluate(select => select.selectedIndex)).toBe(0);
  await expect(page.locator('#rows .summary-row')).toHaveCount(2);
  await expect(page).toHaveURL('http://filters.test/');
});

async function withDashboard(browser, run, options = {}) {
  const context = await newContext(browser, { ...test.info().project.use, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': assertion }, ...options });
  try { const page = await context.newPage(); await page.addInitScript(() => localStorage.setItem('supervisor.locale', 'cs')); await run(page, context); } finally { await context.close(); }
}
const directUrl = id => `${new URL(base).origin}/?record=${encodeURIComponent(id)}`;
const taskRow = page => page.locator('[data-record-id="sample:browser-1"]');

test('row and modal copy canonical links; fresh page opens exact record even with filters', async ({ browser }) => {
  await withDashboard(browser, async (page, context) => {
    await page.goto(`${base}?q=Browser&state=running&sort=name`);
    const copy = taskRow(page).getByRole('button', { name: 'Kopírovat odkaz: Browser 01', exact: true });
    await expect(copy).toHaveText('');
    await expect(copy.locator('svg')).toHaveAttribute('aria-hidden', 'true');
    await expect(copy).toHaveAttribute('title', 'Kopírovat odkaz');
    await copy.click();
    await expect(page.getByRole('dialog')).not.toBeVisible();
    const expected = directUrl('sample:browser-1');
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(expected);
    await expect(page.locator('#link-status')).toHaveText('Odkaz zkopírován');
    const fresh = await context.newPage(); await fresh.goto(expected);
    const dialog = fresh.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('heading', { level: 2 })).toHaveText('Browser 01');
    await expect(dialog.locator('#record-modal-id')).toHaveText('sample:browser-1');
    await dialog.getByRole('button', { name: 'Kopírovat odkaz', exact: true }).click();
    await expect.poll(() => fresh.evaluate(() => navigator.clipboard.readText())).toBe(expected);
    await expect(dialog.getByRole('status')).toHaveText('Odkaz zkopírován');
    await expect(dialog.getByRole('status')).toHaveText('', { timeout: 4000 });
    await fresh.goto(`${expected}&q=does-not-match`);
    await expect(fresh.getByRole('dialog')).toContainText('Browser 01');
    expect(new URL(fresh.url()).searchParams.get('record')).toBe('sample:browser-1');
    await fresh.getByRole('button', { name: 'Zavřít detail' }).click();
    expect(new URL(fresh.url()).searchParams.get('q')).toBe('does-not-match');
    expect(new URL(fresh.url()).searchParams.has('record')).toBe(false);
  }, { permissions: browser.browserType().name() === 'webkit' ? ['clipboard-read'] : ['clipboard-read', 'clipboard-write'] });
});

test('modal fits viewport, scrolls under reachable close button, traps and returns focus', async ({ browser }) => {
  await withDashboard(browser, async page => {
    await page.goto(String(base));
    const trigger = taskRow(page).getByRole('button', { name: 'Browser 01', exact: true });
    await expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');
    await expect(page.locator('#rows .detail-row, #rows tr:not(.summary-row)')).toHaveCount(0);
    await expect(taskRow(page).getByRole('button')).toHaveCount(2);
    const historyLength = await page.evaluate(() => history.length);
    await trigger.click();
    const dialog = page.getByRole('dialog'), close = dialog.getByRole('button', { name: 'Zavřít detail' });
    await expect(dialog).toBeVisible();
    await expect(close).toHaveAccessibleName('Zavřít detail');
    await expect(close).toHaveAttribute('title', 'Zavřít');
    await expect(close).toHaveText('×');
    await expect(close.locator('span')).toHaveAttribute('aria-hidden', 'true');
    expect(new URL(page.url()).searchParams.get('record')).toBe('sample:browser-1');
    expect(await page.evaluate(() => history.length)).toBe(historyLength);
    const bounds = await dialog.boundingBox(), viewport = page.viewportSize();
    expect(bounds.x).toBeGreaterThanOrEqual(0); expect(bounds.y).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(viewport.height);
    await dialog.locator('.record-modal-content').evaluate(node => { node.scrollTop = node.scrollHeight; });
    await expect(close).toBeInViewport();
    const closeBounds = await close.boundingBox();
    expect(closeBounds.width).toBeGreaterThanOrEqual(40); expect(closeBounds.height).toBeGreaterThanOrEqual(40);
    expect(closeBounds.x + closeBounds.width).toBeLessThanOrEqual(viewport.width);
    expect(closeBounds.y + closeBounds.height).toBeLessThanOrEqual(viewport.height);
    expect(await page.evaluate(() => document.scrollingElement.scrollWidth <= innerWidth)).toBe(true);
    await screenshot(page, { path: test.info().outputPath("record-modal.png") });
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press('Tab');
      expect(await page.evaluate(() => document.activeElement === document.body || !!document.activeElement.closest('dialog'))).toBe(true);
    }
    await close.click();
    await expect(dialog).not.toBeVisible();
    expect(new URL(page.url()).searchParams.has('record')).toBe(false);
    await expect(trigger).toBeFocused();
    await trigger.click(); await page.keyboard.press('Escape');
    await expect(dialog).not.toBeVisible(); await expect(trigger).toBeFocused();
    expect(new URL(page.url()).searchParams.has('record')).toBe(false);
    await trigger.press('Enter'); await expect(dialog).toBeVisible();
    await close.click(); await expect(trigger).toBeFocused();
    await taskRow(page).locator('.status-cell').click();
    await expect(dialog).toBeVisible(); await close.click();
    await expect(trigger).toBeFocused();
    if (test.info().project.name === 'desktop') {
      await trigger.click(); await page.mouse.click(1, 1);
      await expect(dialog).not.toBeVisible();
      expect(new URL(page.url()).searchParams.has('record')).toBe(false);
    }
  });
});

test('mobile sheet and rows fit 375px with reachable touch controls', async ({ browser }) => {
  test.skip(test.info().project.name !== 'mobile', 'Mobile sheet only');
  const id = 'sample:mobile-' + 'long-id-'.repeat(18);
  const name = 'Mobilní úkol s dlouhým názvem pro ověření zalamování na malém displeji';
  const result = await client.callTool({ name: 'upsert_record', arguments: { id, expectedRev: 0, patch: {
    name, goal: 'Delší kontext pro skutečné posouvání obsahu. '.repeat(100),
    links: { slack: [], changes: [], preview: [], issues: [], other: [{ label: 'Dlouhý zdroj '.repeat(10), url: 'https://example.com/evidence' }] },
  } } });
  expect(result.isError).not.toBe(true);
  await withDashboard(browser, async page => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`${base}?q=Mobilní`);
    expect(await page.evaluate(() => document.scrollingElement.scrollWidth <= innerWidth)).toBe(true);
    const row = page.locator(`[data-record-id="${id}"]`), copy = row.getByRole('button', { name: 'Kopírovat odkaz: ' + name, exact: true });
    // The initial WebSocket refresh can replace the row; scroll a freshly resolved
    // node in one page-side step instead of holding a handle that may detach.
    await page.locator(`[data-record-id="${id}"]`).evaluate(node => node.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
    await expect(copy).toBeInViewport();
    const copyBounds = await copy.boundingBox();
    expect(copyBounds.width).toBeGreaterThanOrEqual(44); expect(copyBounds.height).toBeGreaterThanOrEqual(44);
    const title = row.getByRole('button', { name, exact: true });
    expect(await title.evaluate(node => node.scrollHeight <= node.clientHeight)).toBe(true);
    await title.click();
    const dialog = page.getByRole('dialog'), close = dialog.getByRole('button', { name: 'Zavřít detail' });
    await expect(dialog).toBeVisible();
    const bounds = await dialog.boundingBox(); expect(bounds.width).toBe(375); expect(bounds.height).toBe(812);
    const content = dialog.locator('.record-modal-content');
    expect(await content.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true);
    await content.evaluate(node => { node.scrollTop = node.scrollHeight; });
    await expect(close).toBeInViewport();
    expect(await page.evaluate(() => document.scrollingElement.scrollWidth <= innerWidth)).toBe(true);
    expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await close.click(); await expect(dialog).not.toBeVisible();
  });
});

test('native share uses the canonical link when available', async ({ browser }) => {
  await withDashboard(browser, async page => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'share', { configurable: true, value: async data => { window.__shared = data; } }));
    await page.goto(directUrl('sample:browser-1'));
    await page.getByRole('dialog').getByRole('button', { name: 'Sdílet', exact: true }).click();
    expect(await page.evaluate(() => window.__shared)).toEqual({ title: 'Browser 01', url: directUrl('sample:browser-1') });
  });
});

test('untrusted missing id is text; matching record arriving via MCP updates open modal', async ({ browser }) => {
  const id = 'sample:<img src=x onerror=alert(1)> & č';
  await withDashboard(browser, async page => {
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(directUrl(id));
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('Záznam neexistuje v aktuálních datech.');
    await expect(dialog.locator('#record-modal-id')).toHaveText(id);
    await expect(dialog.locator('img, script')).toHaveCount(0);
    await expect(page.locator('#connection-status')).toHaveText(/^(Live|Živě)$/);
    const result = await client.callTool({ name: 'upsert_record', arguments: { id, expectedRev: 0, patch: { name: 'Arrived later' } } });
    expect(result.isError).not.toBe(true);
    await expect(dialog.getByRole('heading', { level: 2 })).toHaveText('Arrived later');
    expect(errors).toEqual([]);
  });
});

test('MCP snapshot updates modal rev and details without losing filters, focus or scroll', async ({ browser }) => {
  await withDashboard(browser, async page => {
    const seed = JSON.parse((await client.callTool({ name: 'get_record', arguments: { id: 'sample:browser-1' } })).content[0].text);
    const seeded = await client.callTool({ name: 'upsert_record', arguments: { id: seed.id, expectedRev: seed.rev, patch: {
      goal: 'Long context for scrolling. '.repeat(160),
      links: { slack: [], changes: [], preview: [], issues: [], other: [
        { label: 'Evidence', url: 'https://example.com/evidence' },
      ] },
    } } });
    expect(seeded.isError).not.toBe(true);
    await page.goto(`${base}?q=Browser&state=running&sort=name`);
    await expect(page.locator('#connection-status')).toHaveText(/^(Live|Živě)$/);
    const row = taskRow(page);
    await row.getByRole('button', { name: 'Browser 01', exact: true }).click();
    const dialog = page.getByRole('dialog'), close = dialog.getByRole('button', { name: 'Zavřít detail' });
    await close.focus(); await page.evaluate(() => { window.__noReload = true; });
    await dialog.locator('.record-modal-content').evaluate(node => { node.scrollTop = 60; });
    const before = await page.evaluate(() => ({ query: location.search, scroll: scrollY, modalScroll: document.querySelector('.record-modal-content').scrollTop }));
    expect(before.modalScroll).toBeGreaterThan(0);
    await expect(dialog.getByRole('link', { name: 'Evidence' })).toHaveAttribute('rel', 'noopener noreferrer');
    const current = JSON.parse((await client.callTool({ name: 'get_record', arguments: { id: 'sample:browser-1' } })).content[0].text);
    const result = await client.callTool({ name: 'upsert_record', arguments: { id: current.id, expectedRev: current.rev, patch: { status: 'Updated inside modal', nextStep: 'Next live action' } } });
    expect(result.isError).not.toBe(true);
    await expect(dialog).toContainText('Updated inside modal'); await expect(dialog).toContainText('Next live action');
    await expect(dialog.locator('[data-field="rev"]')).toHaveText(String(current.rev + 1));
    await expect(close).toBeFocused();
    expect(await page.evaluate(() => window.__noReload)).toBe(true);
    expect(await page.evaluate(() => location.search)).toBe(before.query);
    expect(await page.evaluate(() => scrollY)).toBe(before.scroll);
    expect(await dialog.locator('.record-modal-content').evaluate(node => node.scrollTop)).toBe(before.modalScroll);
    await close.click();
    await expect(page.locator('#rows .detail-row, #rows tr:not(.summary-row)')).toHaveCount(0);
    await expect(row.getByRole('button', { name: 'Browser 01', exact: true })).toBeFocused();
    expect(new URL(page.url()).searchParams.get('q')).toBe('Browser');
  });
});

test('unavailable and denied clipboard exposes selectable link in row and modal', async ({ browser }) => {
  await withDashboard(browser, async page => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined }));
    await page.goto(String(base));
    const row = taskRow(page);
    await row.getByRole('button', { name: 'Kopírovat odkaz: Browser 01', exact: true }).click();
    const fallback = row.getByLabel('Odkaz ke zkopírování');
    await expect(fallback).toBeVisible(); await expect(fallback).toBeFocused();
    await expect(fallback).toHaveValue(directUrl('sample:browser-1'));
    expect(await fallback.evaluate(node => node.selectionEnd - node.selectionStart)).toBe(directUrl('sample:browser-1').length);
    await row.getByRole('button', { name: 'Browser 01', exact: true }).click();
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('Denied'); } } }));
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Kopírovat odkaz', exact: true }).click();
    await expect(dialog.getByLabel('Odkaz ke zkopírování')).toBeFocused();
    await expect(dialog.getByLabel('Odkaz ke zkopírování')).toHaveValue(directUrl('sample:browser-1'));
  });
});

test('file demo opens and closes direct detail without errors or network access', async ({ page }) => {
  const directory = test.info().outputPath('file-demo'); mkdirSync(directory, { recursive: true });
  for (const file of ['index.html', 'app.js', 'style.css', 'favicon.svg', 'favicon-review.svg']) {
    writeFileSync(`${directory}/${file}`, file === 'index.html' ? staticHtml() : readFileSync(new URL(`../../${file.endsWith('.svg') ? 'public' : file === 'app.js' ? 'dist' : 'src'}/${file}`, import.meta.url)));
  }
  const record = { id: 'static:file demo', name: 'File demo', agent: 'Agent A', kind: 'Úkol', state: 'running', stateLabel: 'Rozpracováno', links: { slack: [], changes: [], preview: [], issues: [], other: [] } };
  writeFileSync(`${directory}/data.js`, `window.SUPERVISOR_DATA=${JSON.stringify({ schemaVersion: 1, records: [record], generatedAt: '2026-11-23T00:00:00Z' })}`);
  const errors = [], network = []; page.on('pageerror', e => errors.push(e.message));
  page.on('request', request => { if (/^https?:/.test(request.url())) network.push(request.url()); });
  await page.goto(`${pathToFileURL(`${directory}/index.html`)}?record=${encodeURIComponent(record.id)}`);
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible(); await expect(dialog).toContainText('File demo');
  await dialog.getByRole('button', { name: 'Close details' }).click();
  await expect(dialog).not.toBeVisible();
  await page.locator('.record-title-button').click(); await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();
  expect(errors).toEqual([]); expect(network).toEqual([]);
});

test('attention UI consumes only the server projection', async ({ page }) => {
  const directory = test.info().outputPath('attention'); mkdirSync(directory, { recursive: true });
  for (const file of ['index.html', 'app.js', 'style.css', 'favicon.svg', 'favicon-review.svg']) {
    writeFileSync(`${directory}/${file}`, file === 'index.html' ? staticHtml() : readFileSync(new URL(`../../${file.endsWith('.svg') ? 'public' : file === 'app.js' ? 'dist' : 'src'}/${file}`, import.meta.url)));
  }
  const base = { agent: 'Agent A', kind: 'Task', state: 'decision', stateLabel: 'Decision', links: {} };
  const records = [
    { ...base, id: 'attention:yes', name: 'Requested', waitingOnYou: true, nextAction: { label: 'Review', links: {} } },
    { ...base, id: 'attention:no', name: 'Other', waitingOnYou: false, waitingOn: 'Viewer', nextAction: { isViewer: true, label: 'Legacy text', links: {} } },
    { ...base, id: 'attention:missing', name: 'Missing', waitingOn: 'Viewer' },
  ];
  writeFileSync(`${directory}/data.js`, `window.SUPERVISOR_DATA=${JSON.stringify({ schemaVersion: 1, records, generatedAt: '2026-11-23T00:00:00Z' })}`);
  await page.goto(String(pathToFileURL(`${directory}/index.html`)));
  await expect(page.locator('[data-record-id="attention:yes"]')).toHaveClass(/needs-you/);
  await expect(page.locator('.attention-tag')).toHaveCount(1);
  await expect(page.locator('.badge.waiting-you')).toHaveCount(1);
  await expect(page).toHaveTitle('(1) Supervisor Dashboard');
  await page.locator('#waiting-you').check();
  await expect(page.locator('#rows .summary-row')).toHaveCount(1);
  await expect(page.locator('[data-record-id="attention:yes"]')).toBeVisible();
});
test('partial MCP links (production Agent C shapes) render in every agent tab and modal without errors', async ({ browser }) => {
  const shapes = {
    'sample-c:partial-two-slots': { slack: [{ label: 'Slack', url: 'https://slack.example.invalid/a' }], changes: [{ label: 'PR 18', url: 'https://github.com/o/r/pull/18' }] },
    'sample-c:partial-empty': { slack: [], changes: [] },
    'sample-c:partial-one-slot': { slack: [] },
    'sample-c:partial-four-slots': { slack: [], changes: [], preview: [], issues: [] },
  };
  for (const [id, links] of Object.entries(shapes)) await client.callTool({ name: 'upsert_record', arguments: { id, expectedRev: 0, patch: { name: id, agent: 'Agent C', project: 'sample-c', state: 'running', stateLabel: 'Rozpracováno', links } } });
  await client.callTool({ name: 'upsert_record', arguments: { id: 'agent-b:full-links', expectedRev: 0, patch: { name: 'agent-b:full-links', agent: 'Agent B', state: 'running', stateLabel: 'Rozpracováno', links: { slack: [], changes: [], preview: [], issues: [], other: [] } } } });
  const project = test.info().project.use;
  const context = await newContext(browser, { ...project, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': assertion } });
  try {
    const page = await context.newPage();
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(String(base));
    for (const agent of ['', 'Agent A', 'Agent B', 'Agent C']) {
      await page.locator(`[data-category="${agent}"]`).click();
      await expect(page.locator(`[data-category="${agent}"]`)).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator('#rows tr.summary-row').first()).toBeVisible();
    }
    await expect(page.locator('#rows tr.summary-row')).toHaveCount(Object.keys(shapes).length);
    for (const id of Object.keys(shapes)) {
      await page.locator(`[data-record-id="${id}"]`).getByRole('button', { name: id, exact: true }).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText('Next step');
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
    }
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

test('two authenticated viewers refetch their own attention after WS invalidation', async ({ browser }) => {
  const id = 'identity:live-browser';
  await client.callTool({ name: 'upsert_record', arguments: { id, expectedRev: 0, patch: {
    name: 'Viewer request', agent: 'Initial actor', state: 'review',
    requestedFrom: [{ issuer, sub: 'test-subject' }],
  } } });
  const tokens = [assertion, await keys.token({ sub: 'second-subject', email: 'reader@example.invalid' })];
  const contexts = await Promise.all(tokens.map(token => newContext(browser, { ...test.info().project.use, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': token } })));
  try {
    const pages = await Promise.all(contexts.map(context => context.newPage()));
    for (const page of pages) {
      await page.addInitScript(() => localStorage.setItem('supervisor.identity', JSON.stringify({ sub: 'test-subject' })));
      await page.goto(`${base}?q=Viewer&sub=test-subject&email=owner%40example.invalid`);
      await expect(page.locator('#connection-status')).toHaveText(/^(Live|Živě)$/);
      await expect(page.locator('[data-category="Initial actor"]')).toBeVisible();
    }
    const row = page => page.locator(`[data-record-id="${id}"]`);
    await expect(row(pages[0])).toHaveClass(/needs-you/);
    await expect(row(pages[1])).not.toHaveClass(/needs-you/);
    for (const page of pages) await page.locator('#waiting-you').check();
    await expect(row(pages[0])).toBeVisible();
    await expect(row(pages[1])).toHaveCount(0);
    await client.callTool({ name: 'upsert_record', arguments: { id, expectedRev: 1, patch: {
      agent: 'New actor', requestedFrom: [{ issuer, sub: 'second-subject' }],
    } } });
    await expect(row(pages[0])).toHaveCount(0);
    await expect(row(pages[1])).toBeVisible();
    await expect(row(pages[1])).toHaveClass(/needs-you/);
    await expect(pages[0].locator('.agent-tabs button')).toHaveText(['All 0']);
    await expect(pages[1].locator('.agent-tabs button')).toHaveText(['All 1', 'New actor 1']);
    for (const page of pages) {
      await expect(page.locator('#waiting-you')).toBeChecked();
      await expect(page.locator('#search')).toHaveValue('Viewer');
      await expect(page.locator('[data-category="Initial actor"]')).toHaveCount(0);
    }
  } finally { await Promise.all(contexts.map(context => context.close())); }
});
test('empty store displays only the All actor tab', async ({ browser }) => {
  const empty = await runtime(keys.jwks);
  const context = await newContext(browser, { ...test.info().project.use, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': assertion } });
  try {
    const page = await context.newPage();
    await page.goto(String(await empty.ready));
    await expect(page.locator('[data-category]')).toHaveCount(1);
    await expect(page.locator('[data-category=""]')).toBeVisible();
    await expect(page.locator('#empty')).toBeVisible();
    await expect(page).toHaveTitle('Supervisor Dashboard');
  } finally { await context.close(); await empty.dispose(); }
});

test('mixed data uses category before agent/project in tabs, tags and search', async ({ page }) => {
  await filterFixture(page, [
    { id: 'category:distinct', name: 'Categorized task', agent: 'Agent A', project: 'sample-a', owner: 'Operator', category: 'Operations', state: 'running' },
    { id: 'category:same', name: 'Same label', agent: 'Agent B', category: 'Agent B', state: 'running' },
    { id: 'category:agent', name: 'Agent fallback', agent: 'Agent C', project: 'sample-c', state: 'running' },
    { id: 'category:project', name: 'Project fallback', project: 'sample-d', state: 'running' },
  ]);
  await expect(page.getByRole('group', { name: 'Filter by category' })).toBeVisible();
  await expect(page.locator('.agent-tabs button')).toHaveText(['All 4', 'Agent B 1', 'Agent C 1', 'Operations 1', 'sample-d 1']);
  await page.locator('[data-category="Operations"]').click();
  await expect(page.locator('#rows .summary-row')).toHaveCount(1);
  await expect(page.locator('[data-record-id="category:distinct"]')).toBeVisible();
  await page.locator('[data-category=""]').click();
  const row = page.locator('[data-record-id="category:distinct"]');
  await expect(row.locator('.agent-tag:not(.category-tag)')).toHaveText('Agent A');
  await expect(row.locator('.category-tag')).toHaveText('Operations');
  await expect(page.locator('[data-record-id="category:same"] .category-tag')).toHaveCount(0);
  await page.locator('#search').fill('operations');
  await expect(page.locator('#rows .summary-row')).toHaveCount(1);
  await row.getByRole('button', { name: 'Categorized task', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.locator('.agent-tag:not(.category-tag)')).toHaveText('Agent A');
  await expect(dialog.locator('.category-tag')).toHaveText('Operations');
  await expect(dialog).toContainText('Operator');
  await page.keyboard.press('Escape');
  await page.locator('#locale').selectOption('cs');
  await expect(page.getByRole('group', { name: 'Filtrovat podle kategorie' })).toBeVisible();
});

test('fallback name variants share one category tab, count, filter and tag while explicit categories win', async ({ page }) => {
  await filterFixture(page, [
    ...['Q.R.S.', 'Q.R.S', 'Qrs'].map((agent, index) => ({ id: `folded:${index}`, name: `Variant ${index}`, agent, state: 'running' })),
    { id: 'folded:explicit', name: 'Explicit task', agent: 'Qrs', category: 'Operations', state: 'running' },
  ]);
  await expect(page.locator('.agent-tabs button')).toHaveText(['All 4', 'Operations 1', 'Q.R.S 3']);
  await page.locator('[data-category="Q.R.S"]').click();
  await expect(page.locator('#rows .summary-row')).toHaveCount(3);
  const row = page.locator('[data-record-id="folded:0"]');
  await expect(row.locator('.category-tag')).toHaveText('Q.R.S');
  await expect(row.locator('.agent-tag:not(.category-tag)')).toHaveText('Q.R.S.');
  await row.getByRole('button', { name: 'Variant 0', exact: true }).click();
  await expect(page.getByRole('dialog').locator('.category-tag')).toHaveText('Q.R.S');
  await page.keyboard.press('Escape');
  await page.locator('#search').fill('Q.R.S');
  await expect(page.locator('#rows .summary-row')).toHaveCount(3);
  await page.locator('#search').fill('Q.R.S.');
  await expect(page.locator('#rows .summary-row')).toHaveCount(1);
  await expect(row).toBeVisible();
  await expect(page.locator('[data-category="Q.R.S"]')).toHaveText('Q.R.S 1');
  await page.locator('#search').fill('');
  await page.locator('[data-category="Operations"]').click();
  await expect(page.locator('#rows .summary-row')).toHaveCount(1);
  await expect(page.locator('[data-record-id="folded:explicit"] .category-tag')).toHaveText('Operations');
});

test('category selection survives reload and live additions, resetting only after its final record leaves', async ({ browser }) => {
  const prefix = 'category:live-';
  const write = async (suffix, expectedRev, patch) => {
    const result = await client.callTool({ name: 'upsert_record', arguments: { id: prefix + suffix, expectedRev, patch } });
    expect(result.isError).not.toBe(true);
  };
  await write('first', 0, { name: 'Category live first', category: 'Live category', agent: 'Live agent', owner: 'Operator', state: 'running' });
  await withDashboard(browser, async page => {
    await page.goto(String(base));
    const selected = page.locator('[data-category="Live category"]');
    await selected.click();
    await expect(selected).toHaveAttribute('aria-pressed', 'true');
    expect(new URL(page.url()).searchParams.get('category')).toBe('Live category');
    await page.reload();
    await expect(selected).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#rows .summary-row')).toHaveCount(1);
    await expect(page.locator('#connection-status')).toHaveText(/^(Live|Živě)$/);
    await page.evaluate(() => { window.__categoryNoReload = true; });
    const historyLength = await page.evaluate(() => history.length);
    await write('first', 1, { state: 'done' });
    await expect(selected).toHaveCount(0);
    await expect(page.locator('[data-category=""]')).toHaveAttribute('aria-pressed', 'true');
    expect(new URL(page.url()).searchParams.has('category')).toBe(false);
    expect(await page.evaluate(() => history.length)).toBe(historyLength);
    await write('first', 2, { state: 'running' });
    await expect(selected).toHaveText('Live category 1');
    await expect(selected).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('[data-category=""]')).toHaveAttribute('aria-pressed', 'true');
    expect(new URL(page.url()).searchParams.has('category')).toBe(false);
    await selected.click();
    await write('second', 0, { name: 'Category live second', category: 'Live category', agent: 'Other live agent', state: 'running' });
    await expect(selected.locator('span')).toHaveText('2');
    await expect(selected).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#rows .summary-row')).toHaveCount(2);
    await write('other', 0, { name: 'Category live other', category: 'Other live category', state: 'running' });
    await expect(page.locator('[data-category="Other live category"]')).toBeVisible();
    await expect(selected).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#rows .summary-row')).toHaveCount(2);
    await write('first', 3, { category: null });
    await expect(selected.locator('span')).toHaveText('1');
    await expect(selected).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#rows .summary-row')).toHaveCount(1);
    await write('second', 1, { category: null });
    await expect(selected).toHaveCount(0);
    await expect(page.locator('[data-category=""]')).toHaveAttribute('aria-pressed', 'true');
    expect(new URL(page.url()).searchParams.has('category')).toBe(false);
    expect(await page.evaluate(() => window.__categoryNoReload)).toBe(true);
    await expect(page.locator('[data-category="Live agent"]')).toBeVisible();
    await expect(page.locator('[data-category="Other live agent"]')).toBeVisible();
  });
});

for (const timezone of ['Pacific/Auckland', 'America/Los_Angeles']) test(`due date rows, indicators, sorting and localization use ${timezone}`, async ({ page }) => {
  await page.clock.install({ time: new Date('2026-03-10T23:30:00Z') });
  const row = { state: 'running', checkedAt: '2026-03-10T12:00:00Z' };
  await filterFixture(page, [
    { ...row, id: 'due:early', name: 'Early', dueDate: '2026-03-09' },
    { ...row, id: 'due:today', name: 'Today', dueDate: '2026-03-10' },
    { ...row, id: 'due:soon', name: 'Soon', dueDate: '2026-03-13' },
    { ...row, id: 'due:later', name: 'Later', dueDate: '2026-03-14' },
    { ...row, id: 'due:pinned', name: 'Pinned', waitingOnYou: true },
    { ...row, id: 'due:invalid', name: 'Invalid', dueDate: '2026-02-30' },
    { ...row, id: 'due:done', name: 'Done', state: 'done', dueDate: '2026-03-08' },
  ], timezone, '?sort=due-asc&done=1');
  await expect(page.locator('#sort')).toHaveValue('due-asc');
  await expect(page.locator('#rows .record-title-button')).toHaveText(['Pinned', 'Done', 'Early', 'Today', 'Soon', 'Later', 'Invalid']);
  const today = page.locator('[data-record-id="due:today"]');
  await expect(today.locator('.due-date')).toContainText('Due date:');
  await expect(today.locator('.due-date time')).toHaveText('3/10/2026');
  await expect(today.locator('.due-date time')).toHaveAttribute('datetime', '2026-03-10');
  await expect(today.locator('.checked-cell time')).toBeVisible();
  await expect(page.locator('[data-record-id="due:early"] .deadline-overdue')).toHaveText('Overdue');
  await expect(page.locator('[data-record-id="due:soon"] .deadline-due-soon')).toHaveCount(timezone === 'Pacific/Auckland' ? 1 : 0);
  await expect(today.locator('.badge[class*="deadline-"]')).toHaveText(timezone === 'Pacific/Auckland' ? 'Overdue' : 'Due soon');
  for (const id of ['done', 'invalid', 'pinned', 'later']) await expect(page.locator(`[data-record-id="due:${id}"] .badge[class*="deadline-"]`)).toHaveCount(0);
  await page.locator('#locale').selectOption('cs');
  await expect(page.locator('#sort option[value="due-asc"]')).toHaveText('Termín');
  await expect(today.locator('.due-date')).toContainText('Termín:');
  await expect(today.locator('.due-date time')).toHaveText('10. 3. 2026');
  await expect(today.locator('.badge[class*="deadline-"]')).toHaveText(timezone === 'Pacific/Auckland' ? 'Po termínu' : 'Brzy termín');
  await today.getByRole('button', { name: 'Today', exact: true }).click();
  await expect(page.getByRole('dialog').locator('.record-metadata')).toContainText('Termín');
  await expect(page.getByRole('dialog').locator('.record-metadata')).toContainText('10. 3. 2026');
  await page.keyboard.press('Escape');
  await page.locator('#sort').selectOption('name');
  await expect(page.locator('#rows .record-title-button')).toHaveText(['Pinned', 'Done', 'Early', 'Invalid', 'Later', 'Soon', 'Today']);
  await page.locator('#sort').selectOption('due-asc');
  expect(new URL(page.url()).searchParams.get('sort')).toBe('due-asc');
  await page.reload();
  await expect(page.locator('#sort')).toHaveValue('due-asc');
  await expect(page.locator('#rows .record-title-button')).toHaveText(['Pinned', 'Done', 'Early', 'Today', 'Soon', 'Later', 'Invalid']);
});

for (const completeClose of [false, true]) test(`WebSocket close transport timing: ${completeClose ? 'TCP FIN control' : 'runtime'}`, async ({ browser }) => {
  const instance = await runtime(keys.jwks);
  const probe = await dashboardSocketProbe(await instance.ready, { completeClose });
  const context = await newContext(browser, { ...test.info().project.use, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': assertion } });
  const page = await context.newPage();
  const namespace = await instance.getDurableObjectNamespace('STORE');
  const stub = namespace.get(namespace.idFromName('supervisor-store-v1'));
  let t0, pageClock, serverClock, serverClose = [];
  try {
    await observeReconnect(page, 'synthetic:close');
    await page.goto(probe.origin);
    await expect(page.locator('#connection-status')).toHaveText('Live');
    pageClock = await calibrateClock(() => page.evaluate(() => performance.now()));
    serverClock = await calibrateClock(() => stub.dashboardClock());
    await stub.holdDashboardUpgrades();
    t0 = performance.now();
    serverClose = await stub.closeDashboardSockets();
    expect(serverClose).toHaveLength(1);
    await expect.poll(() => probe.connections[0]?.clientCloseFrame, { timeout: 2000 }).toBeTruthy();
    expect(probe.connections[0].serverCloseFrame.code).toBe(1011);
    expect(probe.connections[0].clientCloseFrame.code).toBe(1011);
    expect(probe.connections[0].serverCloseFrame.time - t0, 'server close frame arrives within 2s').toBeLessThan(2000);
    expect(probe.connections[0].clientCloseFrame.time - t0, 'browser replies within 2s').toBeLessThan(2000);
    await expect.poll(async () => (await stub.dashboardCloseEvents()).map(event => event.code), { timeout: 2000 }).toEqual([1011]);
    await expect.poll(() => page.evaluate(() => window.__reconnectTiming.clientClose), { timeout: 15000 }).not.toBeNull();
    const timing = await page.evaluate(() => window.__readReconnectTiming());
    expect(timing.readyStates[0]).toBe(3);
    expect(timing.clientOpen).toBeNull();
    if (completeClose) expect(timing.clientClose + pageClock.offset - t0, 'FIN completes native close within 2s').toBeLessThan(2000);
  } finally {
    try {
      if (t0 != null) {
        const timing = await page.evaluate(() => window.__readReconnectTiming());
        const callbacks = await stub.dashboardCloseEvents();
        const relative = value => value == null ? null : Math.round((value - t0) * 1000) / 1000;
        const wire = probe.connections[0];
        const description = JSON.stringify({
          project: test.info().project.name, browserVersion: browser.version(), platform: process.platform, ci: ciEvidence,
          scenario: completeClose ? 'close-tcp-fin-control' : 'close-runtime', unit: 'ms', t0: 'closeDashboardSockets call',
          clockUncertainty: { server: serverClock.uncertainty, page: pageClock.uncertainty },
          serverClose: relative(serverClose[0] + serverClock.offset),
          serverCloseEvents: callbacks.map(event => ({ time: relative(event.time + serverClock.offset), code: event.code })),
          serverCloseFrame: relative(wire?.serverCloseFrame?.time), clientCloseFrame: relative(wire?.clientCloseFrame?.time),
          serverEnd: relative(wire?.serverEnd), clientEnd: relative(wire?.clientEnd), injectedFin: relative(wire?.injectedFin),
          clientClose: relative(timing.clientClose == null ? null : timing.clientClose + pageClock.offset),
        });
        test.info().annotations.push({ type: 'phase-timing', description });
        console.log('PHASE_TIMING ' + description);
      }
    } finally {
      await stub.releaseDashboardUpgrades();
      await context.close();
      await probe.dispose();
      await instance.dispose();
    }
  }
});

test('prefixed unchanged service binding: live updates, reconnect resync and two viewer identities', async ({ browser }) => {
  // Same close budget as the attachments forced-reconnect proof (45s close + resync headroom).
  test.setTimeout(90000);
  const mount = '/supervisor';
  const relay = await runtime(keys.jwks, {
    relay: true,
    audiences: {
      '127.0.0.1': { dashboard: ['relay-dashboard'] },
      'writer.example.invalid': { dashboard: ['writer-dashboard'], mcp: ['relay-writer'] },
    },
    extraBindings: { BASE_PATHS: JSON.stringify({ '127.0.0.1': mount }) },
  });
  const origin = await relay.ready;
  const writer = await keys.token({ aud: 'relay-writer' });
  async function tool(name, args) {
    const response = await relay.dispatchFetch('https://writer.example.invalid/mcp', {
      method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': writer, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    expect(response.status).toBe(200);
    const result = (await response.json()).result;
    expect(result.isError).not.toBe(true);
    return JSON.parse(result.content[0].text);
  }
  const patch = (expectedRev, data) => tool('upsert_record', { id: 'relay:identity', expectedRev, patch: data });
  const tokens = await Promise.all([
    keys.token({ aud: 'relay-dashboard' }),
    keys.token({ aud: 'relay-dashboard', sub: 'relay-reader', email: 'reader@example.invalid' }),
  ]);
  const contexts = [];
  const namespace = await relay.getDurableObjectNamespace('STORE', 'supervisor');
  const stub = namespace.get(namespace.idFromName('supervisor-store-v1'));
  const pages = [], observations = [], checkpoints = {}, pageClocks = [];
  let held = false, serverClose = [], committedVersion = null, writeCommittedHeld = false, closeTiming = null, closeStart, serverClock;
  async function readSockets() {
    return Promise.all(pages.map(async (page, index) => ({
      page: index,
      native: await page.evaluate(async () => {
        const timing = await window.__readReconnectTiming();
        return { opened: timing.opened, closed: timing.closed, readyStates: timing.readyStates, clientClose: timing.clientClose, clientOpen: timing.clientOpen };
      }).catch(error => ({ error: error.message })),
      playwright: { sockets: observations[index].sockets.length, closed: observations[index].closed },
    })));
  }
  const disconnected = values => values.length === tokens.length && values.every(({ native }) =>
    native.clientClose != null && native.readyStates[0] === 3 && native.opened >= 1 &&
    native.closed >= native.opened && !native.readyStates.includes(1) && native.clientOpen === null);
  try {
    await patch(0, { name: 'Relay request', state: 'review', status: 'Initial', requestedFrom: [{ issuer, sub: 'test-subject' }] });
    for (const token of tokens) {
      const context = await newContext(browser, { ...test.info().project.use, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': token } });
      contexts.push(context);
      const page = await context.newPage(); pages.push(page);
      const observation = { documents: 0, requests: [], sockets: [], closed: 0, errors: [] }; observations.push(observation);
      await observeReconnect(page, 'relay:identity', mount);
      page.on('pageerror', error => observation.errors.push(error.message));
      page.on('request', request => {
        if (request.resourceType() === 'document') observation.documents++;
        observation.requests.push(new URL(request.url()).pathname);
      });
      page.on('websocket', socket => {
        observation.sockets.push(socket.url());
        socket.on('close', () => observation.closed++);
      });
      await page.goto(new URL(mount + '/', origin).href);
      await expect(page.locator('meta[name="supervisor-base"]')).toHaveAttribute('content', mount + '/');
      await expect(page.locator('#connection-status')).toHaveText('Live');
      expect(await page.evaluate(() => window.__reconnectTiming.opened)).toBe(1);
      pageClocks.push(await calibrateClock(() => page.evaluate(() => performance.now())));
      await page.evaluate(() => { window.__relayDocument = 'preserved'; });
    }
    const row = page => page.locator('[data-record-id="relay:identity"]');
    await expect(row(pages[0])).toHaveClass(/needs-you/);
    await expect(row(pages[1])).not.toHaveClass(/needs-you/);
    await patch(1, { name: 'Live update', requestedFrom: [{ email: 'reader@example.invalid' }] });
    for (const page of pages) await expect(row(page)).toContainText('Live update');
    await expect(row(pages[0])).not.toHaveClass(/needs-you/);
    await expect(row(pages[1])).toHaveClass(/needs-you/);
    // Keep upgrades blocked until a write has committed with no live sockets.
    await stub.holdDashboardUpgrades(); held = true;
    serverClock = await calibrateClock(() => stub.dashboardClock());
    closeStart = performance.now();
    serverClose = await stub.closeDashboardSockets();
    expect(serverClose).toHaveLength(tokens.length);
    // Observe native browser close rather than relying on Playwright's transport
    // notification, including CLOSED for each old socket as an independent check.
    // Diagnostic: record when each client natively reaches CLOSED, measured from the
    // server close call, within the same 45s close budget as the attachments proof.
    closeTiming = { budgetMs: 45000, perPage: tokens.map(() => null), playwrightPerPage: tokens.map(() => null), allClosedMs: null };
    await expect.poll(async () => {
      checkpoints.beforeWrite = await readSockets();
      const elapsed = Math.round(performance.now() - closeStart);
      checkpoints.beforeWrite.forEach((value, index) => {
        if (closeTiming.perPage[index] == null && value.native?.clientClose != null && value.native.readyStates?.[0] === 3) closeTiming.perPage[index] = elapsed;
        if (closeTiming.playwrightPerPage[index] == null && value.playwright.closed > 0) closeTiming.playwrightPerPage[index] = elapsed;
      });
      const done = disconnected(checkpoints.beforeWrite);
      if (done && closeTiming.allClosedMs == null) closeTiming.allClosedMs = elapsed;
      return done;
    }, { timeout: closeTiming.budgetMs }).toBe(true);
    await patch(2, { name: 'Recovered after disconnect', requestedFrom: [{ issuer, sub: 'test-subject' }] });
    const updated = await stub.dashboard();
    committedVersion = updated.version; writeCommittedHeld = held;
    expect(updated.records.find(record => record.id === 'relay:identity').data.name).toBe('Recovered after disconnect');
    checkpoints.afterWrite = await readSockets();
    expect(disconnected(checkpoints.afterWrite), 'both clients stay disconnected through the committed write').toBe(true);
    await stub.releaseDashboardUpgrades(); held = false;
    for (const [index, page] of pages.entries()) {
      await expect(row(page)).toContainText('Recovered after disconnect');
      await expect(page.locator('#connection-status')).toHaveText('Live');
      // Reconnect resync uses the existing changed/empty-ids protocol.
      await expect.poll(() => page.evaluate(version => window.__reconnectTiming.frames.some(frame => frame.socket > 0 && frame.ids.length === 0 && frame.version >= version), updated.version)).toBe(true);
      expect(await page.evaluate(() => window.__relayDocument)).toBe('preserved');
      expect(observations[index].documents).toBe(1);
      expect(observations[index].errors).toEqual([]);
      expect(observations[index].sockets.length).toBeGreaterThanOrEqual(2);
      for (const socket of observations[index].sockets) {
        const url = new URL(socket);
        expect(url.host).toBe(new URL(origin).host);
        expect(url.pathname).toBe(mount + '/api/ws');
      }
      expect(observations[index].requests).toEqual(expect.arrayContaining([mount + '/app.js', mount + '/api/data.json', mount + '/api/release.json']));
      expect(observations[index].requests.every(path => path.startsWith(mount + '/'))).toBe(true);
      expect(await row(page).locator('.copy-link-fallback input').inputValue()).toBe(new URL(mount + '/?record=relay%3Aidentity', origin).href);
      await page.locator('#waiting-you').check();
    }
    await expect(row(pages[0])).toBeVisible();
    await expect(row(pages[1])).toHaveCount(0);
    if (process.env.SUPERVISOR_TEST_ATTACHMENTS === 'true') {
      const { png } = await import('../../../worker/test/preview-fixtures.mjs');
      const { createHash, randomUUID } = await import('node:crypto');
      const { file } = await tool('upload_file', {
        taskId: 'relay:identity', name: 'Synthetic relay.png', contentType: 'image/png',
        size: png.length, sha256: createHash('sha256').update(png).digest('hex'),
        idempotencyKey: randomUUID(), dataBase64: png.toString('base64'),
      });
      const page = pages[0];
      await row(page).getByRole('button', { name: 'Recovered after disconnect', exact: true }).click();
      const attachment = page.locator(`.attachment-row[data-file-id="${file.id}"]`);
      await expect(attachment).toBeVisible();
      const filePath = mount + '/api/tasks/relay%3Aidentity/files/' + file.id;
      await expect(attachment.getByRole('link', { name: 'Download', exact: true })).toHaveAttribute('href', filePath + '/download');
      await attachment.getByRole('button', { name: 'Preview', exact: true }).click();
      await expect(attachment.locator('img')).toHaveAttribute('src', filePath + '/preview');
      await expect.poll(() => attachment.locator('img').evaluate(img => img.naturalWidth)).toBeGreaterThan(0);
      const downloaded = await contexts[0].request.get(new URL(filePath + '/download', origin).href);
      expect(downloaded.status()).toBe(200);
      expect((await downloaded.body()).equals(png)).toBe(true);
      expect(observations[0].requests).toEqual(expect.arrayContaining([mount + '/api/tasks/relay%3Aidentity/files', filePath + '/preview']));
      expect(observations[0].requests.every(path => path.startsWith(mount + '/'))).toBe(true);
    }
    const mcp = await contexts[0].request.get(new URL(mount + '/mcp', origin).href);
    expect(mcp.status()).toBe(404);
  } finally {
    checkpoints.final = await readSockets();
    const relative = value => value == null || closeStart == null ? null : Math.round((value - closeStart) * 1000) / 1000;
    const description = JSON.stringify({
      project: test.info().project.name, browserVersion: browser.version(), platform: process.platform, ci: ciEvidence, scenario: 'prefixed-reconnect',
      unit: 'ms', t0: 'closeDashboardSockets call',
      clockUncertainty: { server: serverClock?.uncertainty, pages: pageClocks.map(clock => clock.uncertainty) },
      serverClose: serverClose.map(time => relative(time + serverClock.offset)),
      clientClose: checkpoints.final.map(({ native }, index) => relative(native.clientClose == null ? null : native.clientClose + pageClocks[index].offset)),
      serverCloseCount: serverClose.length, closeTiming, committedVersion, writeCommittedHeld, upgradesHeld: held, checkpoints,
    });
    test.info().annotations.push({ type: 'phase-timing', description });
    console.log('PHASE_TIMING ' + description);
    if (held) await stub.releaseDashboardUpgrades();
    await Promise.all(contexts.map(context => context.close()));
    await relay.dispose();
  }
});
