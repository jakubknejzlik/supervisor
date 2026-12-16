import { test, expect, newContext, screenshot } from './proof.mjs';
import { fixture } from '../../../worker/test/fixture.mjs';
import { runtime } from '../../../worker/test/runtime.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

// Synthetic sources and a fixed DO clock; no external hosts are contacted.
const T0 = Date.parse('2026-12-01T08:00:00.000Z');
const minutes = n => new Date(T0 + n * 60000).toISOString();

test('sources: manual add, coverage, 15-attempt detail, check interval, disable and confirmed delete with linked tasks', async ({ browser }) => {
  const keys = await fixture(), token = await keys.token(), external = [];
  const mf = await runtime(keys.jwks, { extraBindings: { TEST_LOCAL_ASSERTION: JSON.stringify({ dashboard: token, mcp: token }) }, outboundService: request => {
    external.push(request.url); return new Response(null, { status: 503 });
  } });
  const base = String(await mf.ready);
  const ns = await mf.getDurableObjectNamespace('STORE'), stub = ns.get(ns.idFromName('supervisor-store-v1'));
  const client = new Client({ name: 'sources-browser-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), { requestInit: { headers: { 'Cf-Access-Jwt-Assertion': token } } }));
  const tool = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError, JSON.stringify(args)).not.toBe(true);
    return JSON.parse(result.content[0].text);
  };
  const context = await newContext(browser, { ...test.info().project.use, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': token, 'Accept-Language': 'en' } });
  const errors = [];
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === new URL(base).origin) return route.continue();
    external.push(route.request().url()); return route.abort();
  });
  try {
    await stub.setSourceNow(T0);
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => localStorage.setItem('supervisor.locale', 'en'));
    await page.goto(base);
    const section = page.getByRole('region', { name: 'Sources', exact: true });
    await expect(section).toContainText('No sources yet.');

    // A new source gets an explicit, visible default interval.
    await expect(section.getByLabel('Check interval', { exact: true })).toHaveValue('0');
    await expect(section.getByLabel('Check interval', { exact: true }).locator('option:checked')).toHaveText('Every check');
    // Manual add in the dashboard settings: each workspace, account and instance is its own row.
    for (const [type, name] of [['slack', 'Acme workspace'], ['slack', 'Partner workspace'], ['email', 'Support inbox'], ['jira', 'Acme Jira']]) {
      await section.getByLabel('Type', { exact: true }).fill(type);
      await section.getByLabel('Name', { exact: true }).fill(name);
      await section.getByRole('button', { name: 'Add source' }).click();
      await expect(section.locator('.source-item').filter({ hasText: name })).toHaveCount(1);
      await expect(section.getByRole('status')).toHaveText('Source added');
    }
    await expect(section.locator('.source-item')).toHaveCount(4);
    const { sources } = await tool('list_sources', {});
    const id = name => sources.find(source => source.name === name).id;
    const item = name => section.locator('.source-item').filter({ has: page.getByRole('button', { name, exact: true }) });

    // Success, then 16 incomplete/failed attempts through the existing check's MCP write path.
    await stub.setSourceNow(T0 + 60000);
    await tool('record_source_check', { sourceId: id('Acme workspace'), result: 'success', checkpoint: 'ts-1' });
    for (let n = 2; n <= 17; n++) {
      await stub.setSourceNow(T0 + n * 60000);
      await tool('record_source_check', n % 2 ? { sourceId: id('Acme workspace'), result: 'failed', reason: 'auth' } : { sourceId: id('Acme workspace'), result: 'incomplete', reason: 'rate_limit', note: 'Stopped after 3 of 5 channels' });
    }
    const acme = item('Acme workspace');
    await expect(acme.locator('.source-last-attempt time')).toHaveAttribute('datetime', minutes(17));
    await expect(acme.locator('.source-last-attempt')).toContainText('Failed');
    await expect(acme.locator('.source-last-attempt')).toContainText('Authentication');
    await expect(acme.locator('.source-coverage .source-last-success time')).toHaveAttribute('datetime', minutes(1));
    await expect(item('Acme Jira').locator('.source-last-success')).toContainText('Never');

    const toggle = acme.getByRole('button', { name: 'Acme workspace', exact: true });
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const detail = page.getByRole('region', { name: 'Check history: Acme workspace' });
    await expect(detail.locator('.source-attempts > li')).toHaveCount(15);
    await expect(detail.locator('.source-attempts > li').first().locator('time')).toHaveAttribute('datetime', minutes(17));
    await expect(detail.locator('.source-attempts > li').last().locator('time')).toHaveAttribute('datetime', minutes(3));
    await expect(detail.locator('.source-attempts')).toContainText('Rate limit');
    await expect(detail.locator('.source-attempts')).toContainText('Stopped after 3 of 5 channels');
    await expect(detail.locator('.source-last-success time')).toHaveAttribute('datetime', minutes(1));
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no horizontal overflow').toBe(true);
    await screenshot(page, { path: test.info().outputPath('sources.png'), fullPage: true });

    // Check interval: shown in the list, edited in settings and honoured by the check's default list.
    for (const name of ['Acme workspace', 'Acme Jira']) await expect(item(name).locator('.source-interval dd')).toHaveText('Every check');
    await item('Acme Jira').getByLabel('Check interval: Acme Jira').selectOption({ label: 'Daily' });
    await expect(section.getByRole('status')).toHaveText('Check interval saved');
    await expect(item('Acme Jira').locator('.source-interval dd')).toHaveText('Daily');
    await expect(item('Acme Jira').getByLabel('Check interval: Acme Jira')).toHaveValue('1440');
    await expect(item('Acme Jira').locator('.source-next-check dd')).toHaveText('On the next check run');
    await stub.setSourceNow(T0 + 20 * 60000);
    await tool('record_source_check', { sourceId: id('Acme Jira'), result: 'success' });
    await expect(item('Acme Jira').locator('.source-next-check time')).toHaveAttribute('datetime', minutes(20 + 1440));
    expect((await tool('list_sources', {})).sources.map(source => source.name)).not.toContain('Acme Jira');
    expect((await tool('list_sources', { includeNotDue: true })).sources.find(source => source.name === 'Acme Jira')).toMatchObject({ checkIntervalMinutes: 1440, due: false });

    // Disable: hidden by default, findable with history, skipped by the check; re-enable restores it intact.
    await acme.getByRole('button', { name: 'Disable: Acme workspace' }).click();
    await expect(section.getByRole('status')).toHaveText('Source disabled');
    await expect(item('Acme workspace')).toHaveCount(0);
    expect((await tool('list_sources', {})).sources.map(source => source.name)).not.toContain('Acme workspace');
    await section.getByLabel('Show disabled sources').check();
    await expect(item('Acme workspace').locator('.source-disabled')).toHaveText('Disabled');
    await expect(item('Acme workspace').locator('.source-next-check dd')).toHaveText('Disabled');
    await expect(page.getByRole('region', { name: 'Check history: Acme workspace' }).locator('.source-attempts > li')).toHaveCount(15);
    await item('Acme workspace').getByRole('button', { name: 'Enable: Acme workspace' }).click();
    await expect(item('Acme workspace').locator('.source-disabled')).toHaveCount(0);
    await section.getByLabel('Show disabled sources').uncheck();
    await expect(item('Acme workspace').locator('.source-coverage .source-last-success time')).toHaveAttribute('datetime', minutes(1));

    // Delete needs confirmation; linked tasks survive and show a deleted source.
    const email = id('Support inbox');
    for (const taskId of ['sources:task-a', 'sources:task-b']) await tool('upsert_record', { id: taskId, expectedRev: 0, patch: { name: taskId, sourceId: email, links: { other: [{ label: 'Thread', url: 'https://example.com/thread' }] } } });
    await expect(page.locator('[data-record-id="sources:task-a"]')).toHaveCount(1);
    await item('Support inbox').getByRole('button', { name: 'Delete: Support inbox' }).click();
    const confirm = page.getByRole('dialog', { name: 'Delete source?' });
    await expect(confirm).toContainText('Delete “Support inbox”? This removes the source row and its check history shown in the dashboard. The audit trail, existing tasks and their links remain; those tasks will show it as a deleted source.');
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect(confirm).toBeHidden();
    await expect(item('Support inbox')).toHaveCount(1);
    await item('Support inbox').getByRole('button', { name: 'Delete: Support inbox' }).click();
    await confirm.getByRole('button', { name: 'Delete source' }).click();
    await expect(confirm).toBeHidden();
    await expect(section.getByRole('status')).toHaveText('Source deleted');
    await expect(item('Support inbox')).toHaveCount(0);
    await section.getByLabel('Show disabled sources').check();
    await expect(item('Support inbox')).toHaveCount(0);
    expect((await client.callTool({ name: 'record_source_check', arguments: { sourceId: email, result: 'success' } })).isError).toBe(true);

    await page.locator('[data-record-id="sources:task-a"]').getByRole('button', { name: 'sources:task-a', exact: true }).click();
    const modal = page.getByRole('dialog');
    const sourceRow = modal.locator('.record-metadata > div').filter({ has: page.locator('dt', { hasText: /^Source$/ }) });
    await expect(sourceRow.locator('dd')).toHaveText('Deleted source: Support inbox');
    await expect(modal.getByRole('link', { name: 'Thread' })).toBeVisible();
    expect((await tool('get_record', { id: 'sources:task-b' })).data.sourceId).toBe(email);
    expect(errors).toEqual([]);
    expect(external).toEqual([]);
  } finally { await context.close(); await client.close(); await mf.dispose(); }
});
