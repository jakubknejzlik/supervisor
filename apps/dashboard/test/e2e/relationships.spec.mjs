import { test, expect, newContext, screenshot } from './proof.mjs';
import { fixture } from '../../../worker/test/fixture.mjs';
import { runtime } from '../../../worker/test/runtime.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

let mf, base, token, client;
const external = [];
test.beforeAll(async () => {
  const keys = await fixture(); token = await keys.token();
  mf = await runtime(keys.jwks, { extraBindings: { TEST_LOCAL_ASSERTION: JSON.stringify({ dashboard: token, mcp: token }) }, outboundService: request => {
    external.push(request.url); return new Response(null, { status: 503 });
  } });
  base = String(await mf.ready);
  client = new Client({ name: 'relationships-browser-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), { requestInit: { headers: { 'Cf-Access-Jwt-Assertion': token } } }));
});
test.afterAll(async () => { await client?.close(); await mf?.dispose(); });
async function tool(name, args) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError).not.toBe(true);
  return JSON.parse(result.content[0].text);
}

for (const locale of ['en', 'cs']) test(`${locale}: relationship navigation and live snapshot updates in the open modal`, async ({ browser, browserName }) => {
  const id = suffix => `relationships:${locale}:${suffix}`;
  const labels = locale === 'en'
    ? { title: 'Relationships', empty: 'No relationships recorded.', related: 'Related to', blocks: 'Blocks', blocked: 'Is blocked by', running: 'Running', review: 'Review', verification: 'Verification' }
    : { title: 'Vztahy', empty: 'Žádné vztahy nejsou zaznamenány.', related: 'Souvisí s', blocks: 'Blokuje', blocked: 'Je blokováno', running: 'Rozpracováno', review: 'Ke kontrole', verification: 'K ověření' };
  const longTitle = 'LongOtherTaskTitleWithoutSpaces'.repeat(16);
  for (const [suffix, name, state] of [
    ['a', 'Source task', 'running'], ['b', longTitle, 'running'], ['c', 'Outgoing task', 'review'],
    ['d', 'Incoming task', 'running'], ['null', null, null], ['number', 42, 17],
  ]) await tool('upsert_record', { id: id(suffix), expectedRev: 0, patch: { name, state, goal: suffix === 'a' ? 'Sample context. '.repeat(160) : '' } });
  const edges = [
    { type: 'relates_to', fromTaskId: id('a'), toTaskId: id('b') },
    { type: 'blocks', fromTaskId: id('a'), toTaskId: id('c') },
    { type: 'blocks', fromTaskId: id('d'), toTaskId: id('a') },
    { type: 'relates_to', fromTaskId: id('a'), toTaskId: id('null') },
    { type: 'relates_to', fromTaskId: id('a'), toTaskId: id('number') },
  ];
  const context = await newContext(browser, { ...test.info().project.use, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': token, 'Accept-Language': locale } });
  const browserExternal = [], errors = [];
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === new URL(base).origin) return route.continue();
    browserExternal.push(route.request().url()); return route.abort();
  });
  context.on('page', page => {
    page.on('pageerror', error => errors.push(error.message));
    page.on('websocket', socket => {
      if (new URL(socket.url()).host !== new URL(base).host) browserExternal.push(socket.url());
    });
  });
  try {
    const page = await context.newPage();
    await page.addInitScript(language => localStorage.setItem('supervisor.locale', language), locale);
    let navigations = 0;
    page.on('request', request => { if (request.resourceType() === 'document') navigations++; });
    await page.goto(`${base}?record=${encodeURIComponent(id('a'))}`);
    const dialog = page.getByRole('dialog'), panel = dialog.locator('.record-relationships');
    const content = dialog.locator('.record-modal-content');
    const row = name => panel.getByRole('listitem').filter({ has: page.getByRole('link', { name, exact: true }) });
    const title = name => expect(dialog.getByRole('heading', { level: 2 })).toHaveText(name);
    await expect(page.locator('#connection-status')).toHaveText(locale === 'en' ? 'Live' : 'Živě');
    await expect(panel.getByRole('heading', { level: 3 })).toHaveText(labels.title);
    await expect(panel).toContainText(labels.empty);
    await expect(panel.getByRole('link')).toHaveCount(0);
    await page.evaluate(() => { window.__relationshipDialog = document.getElementById('record-dialog'); });

    // Real MCP writes broadcast over the same WS/snapshot path as the existing live e2e.
    await tool('add_task_relationship', edges[0]);
    await expect(panel.getByRole('link')).toHaveCount(1);
    await expect(panel.getByRole('heading', { level: 4 })).toHaveText([labels.related]);
    await expect(row(longTitle)).toContainText(labels.running);
    await expect(panel).not.toContainText(labels.empty);
    const link = () => panel.getByRole('link', { name: longTitle, exact: true });
    await expect(link()).toHaveAttribute('href', `${new URL(base).origin}/?record=${encodeURIComponent(id('b'))}`);

    for (const edge of edges.slice(1)) await tool('add_task_relationship', edge);
    await expect(panel.getByRole('link')).toHaveCount(5);
    await expect(panel.getByRole('heading', { level: 4 })).toHaveText([labels.related, labels.blocks, labels.blocked]);
    await expect(panel.locator('ul').nth(0).getByRole('link')).toHaveCount(3);
    await expect(panel.locator('ul').nth(1)).toHaveText(`Outgoing task ${labels.review}`);
    await expect(panel.locator('ul').nth(2)).toHaveText(`Incoming task ${labels.running}`);
    for (const suffix of ['null', 'number']) {
      await expect(row(id(suffix))).toHaveText(`${id(suffix)} ${labels.verification}`);
    }
    await expect(panel.getByRole('button')).toHaveCount(0);
    await panel.scrollIntoViewIfNeeded();
    expect(await content.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await screenshot(dialog, { path: test.info().outputPath(`${locale}-${test.info().project.name}-relationships.png`) });

    // Ordinary navigation reuses the dialog and creates a history entry; Back and Forward work.
    await panel.getByRole('link', { name: 'Outgoing task', exact: true }).click();
    await title('Outgoing task');
    await expect(panel.getByRole('heading', { level: 4 })).toHaveText([labels.blocked]);
    await expect(row('Source task')).toHaveText(`Source task ${labels.running}`);
    await page.goBack(); await title('Source task');
    await page.goForward(); await title('Outgoing task');
    await page.goBack(); await title('Source task');
    await panel.getByRole('link', { name: 'Incoming task', exact: true }).click();
    await title('Incoming task');
    await expect(panel.getByRole('heading', { level: 4 })).toHaveText([labels.blocks]);
    await page.goBack(); await title('Source task');
    await link().focus(); await page.keyboard.press('Enter');
    await title(longTitle);
    await expect(panel.getByRole('heading', { level: 4 })).toHaveText([labels.related]);
    await page.goBack(); await title('Source task');

    // iPhone WebKit on 0cb00f2 opens no popup for native middle-click.
    // Keep ControlOrMeta and every navigation assertion on all browsers.
    for (const options of (browserName === 'webkit' ? [{ modifiers: ['ControlOrMeta'] }] : [{ modifiers: ['ControlOrMeta'] }, { button: 'middle' }])) {
      const opened = context.waitForEvent('page');
      await link().click(options);
      const other = await opened;
      await expect(other.getByRole('dialog').getByRole('heading', { level: 2 })).toHaveText(longTitle);
      expect(new URL(other.url()).searchParams.get('record')).toBe(id('b'));
      await title('Source task');
      await other.close();
    }

    // A surviving relationship keeps focus and scroll through another task's rename/state change.
    await link().focus();
    const scroll = await content.evaluate(node => node.scrollTop);
    expect(scroll).toBeGreaterThan(0);
    const renamed = longTitle + ' renamed <img src=x onerror=window.__unsafeRelationship=true>';
    await tool('upsert_record', { id: id('b'), expectedRev: 1, patch: { name: renamed, state: 'review' } });
    await expect(row(renamed)).toHaveText(`${renamed} ${labels.review}`);
    await expect(panel.getByRole('link', { name: renamed, exact: true })).toBeFocused();
    expect(Math.abs(await content.evaluate(node => node.scrollTop) - scroll)).toBeLessThanOrEqual(2);
    await expect(dialog.locator('img')).toHaveCount(0);
    expect(await page.evaluate(() => window.__unsafeRelationship)).toBeUndefined();
    await tool('remove_task_relationship', edges[2]);
    await expect(panel.getByRole('link')).toHaveCount(4);
    await expect(panel.getByRole('heading', { level: 4 })).toHaveText([labels.related, labels.blocks]);
    await expect(panel.getByRole('link', { name: renamed, exact: true })).toBeFocused();
    for (const edge of edges.filter((_, index) => index !== 2)) await tool('remove_task_relationship', edge);
    await expect(panel.getByRole('link')).toHaveCount(0);
    await expect(panel).toContainText(labels.empty);
    await expect(panel.getByRole('heading', { level: 4 })).toHaveCount(0);
    await expect(dialog).toBeVisible();
    expect(await page.evaluate(() => window.__relationshipDialog === document.getElementById('record-dialog'))).toBe(true);
    expect(new URL(page.url()).searchParams.get('record')).toBe(id('a'));
    expect(navigations).toBe(1);
    expect(errors).toEqual([]);
    expect(browserExternal).toEqual([]);
    expect(external).toEqual([]);
  } finally { await context.close(); }
});

test('relationship navigation resets reading position and returns focus to the original filtered row', async ({ browser, browserName }) => {
  const a = 'relationships:focus:a', b = 'relationships:focus:b';
  await tool('upsert_record', { id: a, expectedRev: 0, patch: {
    name: 'Focus source', state: 'running', goal: 'Source reading context. '.repeat(300),
  } });
  await tool('upsert_record', { id: b, expectedRev: 0, patch: {
    name: 'Focus target', state: 'running', goal: 'Target reading context. '.repeat(300),
  } });
  await tool('add_task_relationship', { type: 'relates_to', fromTaskId: a, toTaskId: b });
  const context = await newContext(browser, { ...test.info().project.use, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': token } });
  try {
    const page = await context.newPage();
    await page.goto(`${base}?q=${encodeURIComponent('Focus source')}`);
    await expect(page.locator('#connection-status')).toHaveText(/^(Live|Živě)$/);
    const source = page.locator('#rows').getByRole('button', { name: 'Focus source', exact: true });
    const targetRow = page.locator('#rows').getByRole('button', { name: 'Focus target', exact: true });
    const dialog = page.getByRole('dialog'), content = dialog.locator('.record-modal-content');
    const title = name => expect(dialog.getByRole('heading', { level: 2 })).toHaveText(name);
    const navigateToTarget = async () => {
      await dialog.getByRole('link', { name: 'Focus target', exact: true }).focus();
      await content.evaluate(node => { node.scrollTop = 200; });
      expect(await content.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
      await page.keyboard.press('Enter');
      await title('Focus target');
      expect(await content.evaluate(node => node.scrollTop)).toBe(0);
    };
    for (const opener of ['connected', 'replaced', 'missing']) {
      await expect(source).toHaveCount(1);
      await expect(targetRow).toHaveCount(0);
      await source.focus();
      await page.evaluate(() => { window.__originalOpener = document.activeElement; });
      await page.keyboard.press('Enter');
      await title('Focus source');
      await navigateToTarget();
      if (opener === 'connected') {
        // History changes tasks too, so returning to A starts at the top.
        await content.evaluate(node => { node.scrollTop = 200; });
        expect(await content.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
        await page.goBack(); await title('Focus source');
        expect(await content.evaluate(node => node.scrollTop)).toBe(0);
        await navigateToTarget();
      } else {
        await dialog.locator('#record-modal-close').focus();
        await content.evaluate(node => { node.scrollTop = 200; });
        const scroll = await content.evaluate(node => node.scrollTop);
        expect(scroll).toBeGreaterThan(0);
        if (opener === 'replaced') {
          // A real WS snapshot replaces A's row but keeps B open at its reading position.
          await tool('upsert_record', { id: b, expectedRev: 1, patch: { status: 'Live target update' } });
          await expect(dialog).toContainText('Live target update');
        } else {
          await tool('upsert_record', { id: a, expectedRev: 1, patch: { name: 'Outside filter' } });
          await expect(source).toHaveCount(0);
        }
        expect(await content.evaluate(node => node.scrollTop)).toBe(scroll);
        expect(await page.evaluate(() => window.__originalOpener.isConnected)).toBe(false);
      }
      await dialog.locator('#record-modal-close').click();
      await expect(dialog).not.toBeVisible();
      if (opener === 'missing') {
        // With the original record filtered out, the stable list is the existing fallback.
        expect(await page.evaluate(() => document.activeElement === document.getElementById('records'))).toBe(true);
      } else {
        expect(await source.evaluate(node => document.activeElement === node)).toBe(true);
        if (opener === 'connected') expect(await page.evaluate(() => document.activeElement === window.__originalOpener)).toBe(true);
      }
      await expect(targetRow).toHaveCount(0);
    }
  } finally { await context.close(); }
});
