import { test, expect, newContext, screenshot } from './proof.mjs';
import { fixture, issuer } from '../../../worker/test/fixture.mjs';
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

for (const locale of ['en', 'cs']) test(`${locale}: open blockers show in the task list and at the top of task detail without waiting-on-you leakage`, async ({ browser }) => {
  const tag = `blockers-${locale}`, id = suffix => `blockers:${locale}:${suffix}`;
  const name = label => `${label} (${tag})`;
  const labels = locale === 'en'
    ? { blockedBy: 'Blocked by', more: '+1 more', showAll: '+1 more: show all 2 blocking tasks', list: 'Tasks blocking', attention: 'On you', running: 'Running', review: 'Review', blocked: 'Is blocked by' }
    : { blockedBy: 'Blokováno úkolem', more: '+1 další', showAll: '+1 další: zobrazit všechny blokující úkoly (2)', list: 'Úkoly blokující úkol', attention: 'Na tobě', running: 'Rozpracováno', review: 'Ke kontrole', blocked: 'Je blokováno' };
  const tasks = {
    upgrade: { name: name('Upgrade admin tool'), state: 'running', implementer: 'Sample agent' },
    migration: { name: name('Database migration'), state: 'running', implementer: 'Sample agent', requestedFrom: [{ issuer, sub: 'test-subject' }], nextAction: { label: 'Decide on the first merge request' } },
    release: { name: name('Release notes'), state: 'running' },
    schema: { name: name('Schema review'), state: 'review' },
    archive: { name: name('Archive cleanup'), state: 'done' },
    related: { name: name('Related notes'), state: 'running' },
  };
  for (const [suffix, patch] of Object.entries(tasks)) await tool('upsert_record', { id: id(suffix), expectedRev: 0, patch });
  for (const [type, from, to] of [['blocks', 'migration', 'upgrade'], ['blocks', 'archive', 'upgrade'], ['relates_to', 'related', 'upgrade'],
    ['blocks', 'migration', 'release'], ['blocks', 'schema', 'release'], ['blocks', 'archive', 'release']]) {
    await tool('add_task_relationship', { type, fromTaskId: id(from), toTaskId: id(to) });
  }
  const context = await newContext(browser, { ...test.info().project.use, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': token } });
  const errors = [];
  try {
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(language => localStorage.setItem('supervisor.locale', language), locale);
    await page.goto(`${base}?q=${encodeURIComponent(tag)}`);
    await expect(page.locator('#connection-status')).toHaveText(locale === 'en' ? 'Live' : 'Živě');
    const href = suffix => `${new URL(base).origin}/?record=${encodeURIComponent(id(suffix))}`;
    const row = suffix => page.locator('#rows .summary-row').filter({ has: page.getByRole('button', { name: tasks[suffix].name, exact: true }) });
    const dialog = page.getByRole('dialog'), title = dialog.getByRole('heading', { level: 2 });
    const close = async () => { await dialog.locator('#record-modal-close').click(); await expect(dialog).not.toBeVisible(); };

    // One open blocker: named and linked; the done blocker and relates_to never count.
    const upgrade = row('upgrade').locator('.blocked-by');
    await expect(upgrade).toHaveText(`${labels.blockedBy}: ${tasks.migration.name}`);
    await expect(upgrade.getByRole('link', { name: tasks.migration.name, exact: true })).toHaveAttribute('href', href('migration'));
    await expect(upgrade.getByRole('button')).toHaveCount(0);
    await expect(row('related').locator('.blocked-by')).toHaveCount(0);
    await expect(row('migration').locator('.blocked-by')).toHaveCount(0);
    // The owner request stays on the blocker; the blocked task is not waiting on the owner.
    await expect(row('migration')).toHaveClass(/needs-you/);
    await expect(row('migration').locator('.attention-tag')).toHaveText(labels.attention);
    await expect(row('upgrade')).not.toHaveClass(/needs-you/);
    await expect(row('upgrade').locator('.attention-tag')).toHaveCount(0);
    await expect(row('upgrade')).not.toContainText('Decide on the first merge request');
    await expect(row('upgrade')).toContainText('Sample agent');

    // Several open blockers: the first one plus a count; one step expands every blocker in the row.
    const release = row('release').locator('.blocked-by');
    const toggle = release.getByRole('button', { name: labels.showAll, exact: true });
    const list = release.getByRole('list', { name: `${labels.list} ${tasks.release.name}` });
    await expect(release.locator('.blocked-by-link')).toHaveText(tasks.migration.name);
    await expect(toggle).toHaveText(labels.more);
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(list).toBeHidden();
    await toggle.focus(); await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(list).toBeVisible();
    await expect(dialog).not.toBeVisible();
    await expect(list.getByRole('listitem')).toHaveText([`${tasks.migration.name} ${labels.running}`, `${tasks.schema.name} ${labels.review}`]);
    await expect(list.getByRole('link', { name: tasks.schema.name, exact: true })).toHaveAttribute('href', href('schema'));
    await expect(list).not.toContainText(tasks.archive.name);
    // Escape inside the list collapses it and returns focus to its button.
    await list.getByRole('link').first().focus(); await page.keyboard.press('Escape');
    await expect(list).toBeHidden();
    await expect(toggle).toBeFocused();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.click();
    await expect(list).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await screenshot(row('release'), { path: test.info().outputPath(`${locale}-${test.info().project.name}-blocked-row.png`) });

    // Each blocker link opens that task; closing returns focus to the link.
    await list.getByRole('link', { name: tasks.schema.name, exact: true }).click();
    await expect(title).toHaveText(tasks.schema.name);
    expect(new URL(page.url()).searchParams.get('record')).toBe(id('schema'));
    await close();
    await upgrade.getByRole('link', { name: tasks.migration.name, exact: true }).click();
    await expect(title).toHaveText(tasks.migration.name);
    await close();
    await expect(upgrade.getByRole('link', { name: tasks.migration.name, exact: true })).toBeFocused();
    // The waiting-on-you filter keeps the blocker and leaves out the blocked task.
    await page.locator('#waiting-you').check();
    await expect(row('migration')).toHaveCount(1);
    await expect(row('upgrade')).toHaveCount(0);
    await page.locator('#waiting-you').uncheck();

    // Task detail: open blockers lead the detail, above the kept relationships section.
    await row('release').getByRole('button', { name: tasks.release.name, exact: true }).click();
    await expect(title).toHaveText(tasks.release.name);
    const blockers = dialog.locator('.record-blockers');
    await expect(dialog.locator('.detail-grid > section').first()).toHaveClass('record-blockers');
    await expect(blockers.getByRole('heading', { level: 3 })).toHaveText(labels.blockedBy);
    await expect(blockers.getByRole('listitem')).toHaveText([`${tasks.migration.name} ${labels.running}`, `${tasks.schema.name} ${labels.review}`]);
    await expect(dialog.locator('.record-relationships').getByRole('heading', { level: 4 })).toHaveText([labels.blocked]);
    await expect(dialog.locator('.record-relationships').getByRole('link')).toHaveCount(3);
    expect(await dialog.locator('.record-modal-content').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await screenshot(dialog, { path: test.info().outputPath(`${locale}-${test.info().project.name}-blockers-detail.png`) });
    // A live update keeps focus on the same task link in the same section.
    await dialog.locator('.record-relationships').getByRole('link', { name: tasks.schema.name, exact: true }).focus();
    await tool('upsert_record', { id: id('release'), expectedRev: 1, patch: { status: 'Live blocker update' } });
    await expect(dialog).toContainText('Live blocker update');
    expect(await page.evaluate(() => document.activeElement?.closest('section')?.className)).toBe('record-relationships');
    await blockers.getByRole('link', { name: tasks.schema.name, exact: true }).click();
    await expect(title).toHaveText(tasks.schema.name);
    await page.goBack(); await expect(title).toHaveText(tasks.release.name);

    // A blocker marked done or a removed relationship stops blocking on the next load.
    await tool('upsert_record', { id: id('migration'), expectedRev: 1, patch: { state: 'done' } });
    await expect(blockers.getByRole('listitem')).toHaveText([`${tasks.schema.name} ${labels.review}`]);
    await close();
    await expect(upgrade).toHaveCount(0);
    await expect(release).toHaveText(`${labels.blockedBy}: ${tasks.schema.name}`);
    await expect(release.getByRole('button')).toHaveCount(0);
    await tool('remove_task_relationship', { type: 'blocks', fromTaskId: id('schema'), toTaskId: id('release') });
    await expect(release).toHaveCount(0);
    await row('release').getByRole('button', { name: tasks.release.name, exact: true }).click();
    await expect(dialog.locator('.record-blockers')).toHaveCount(0);
    await expect(dialog.locator('.record-relationships').getByRole('heading', { level: 4 })).toHaveText([labels.blocked]);
    await close();
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});
