import { test, expect, newContext, screenshot } from './proof.mjs';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixture } from '../../../worker/test/fixture.mjs';
import { runtime } from '../../../worker/test/runtime.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

// Synthetic origins only: example.invalid hosts and example: IDs; nothing external is opened.
const ITEM_URL = 'https://example.invalid/archives/C0001/p1764576000000200';
const NOTE_URL = 'https://example.invalid/notes/2026-12-01';
const verified = { type: 'slack', name: 'Example workspace', account: 'example:T0001', thread: 'example:C0001/1764576000.000100', item: 'example:C0001/1764576000.000200', url: ITEM_URL };
const meeting = { type: 'meeting', name: 'Weekly sync notes', account: 'example:workspace', thread: 'example:meeting-2026-12-01', context: 'Alex will send the rollout plan.', links: [{ label: 'Meeting note', url: NOTE_URL }] };
let mf, base, token, client;
test.beforeAll(async () => {
  const keys = await fixture(); token = await keys.token();
  mf = await runtime(keys.jwks); base = String(await mf.ready);
  client = new Client({ name: 'origin-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), { requestInit: { headers: { 'Cf-Access-Jwt-Assertion': token } } }));
  for (const [id, patch] of [
    ['verified', { name: 'Verified origin', origin: verified }],
    // An older task with only a link to a list, written before origins existed.
    ['legacy', { name: 'Legacy list task', links: { other: [{ label: 'Task list', url: 'https://example.invalid/lists/1' }] } }],
    ['meeting', { name: 'Meeting note action', origin: meeting }],
  ]) {
    const write = await client.callTool({ name: 'upsert_record', arguments: { id: `origin:${id}`, expectedRev: 0, patch: { agent: 'Agent A', state: 'running', ...patch } } });
    expect(write.isError, id).toBeFalsy();
  }
});
test.afterAll(async () => { await client?.close(); await mf?.dispose(); });

for (const locale of ['en', 'cs']) test(`${locale}: verified origins open the exact item; unresolved ones show Add source and open the source section`, async ({ browser }) => {
  const context = await newContext(browser, { ...test.info().project.use, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': token, 'Accept-Language': locale } });
  const external = [];
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === new URL(base).origin) return route.continue();
    external.push(route.request().url()); return route.abort();
  });
  try {
    const page = await context.newPage();
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(base);
    await page.locator('#locale').selectOption(locale);
    const add = locale === 'en' ? 'Add source' : 'Zdroj k doplnění';
    const heading = locale === 'en' ? 'Source' : 'Zdroj';

    // Verified origin: the source name links to the exact item in a new tab.
    const verifiedRow = page.locator('[data-record-id="origin:verified"]');
    const itemLink = verifiedRow.getByRole('link', { name: 'Example workspace', exact: true });
    await expect(itemLink).toBeVisible();
    await expect(itemLink).toHaveAttribute('href', ITEM_URL);
    await expect(itemLink).toHaveAttribute('target', '_blank');
    await expect(itemLink).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(verifiedRow.getByRole('link', { name: add, exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no horizontal overflow').toBe(true);

    const dialog = page.getByRole('dialog');
    const screenshots = join(tmpdir(), 'supervisor-origins');
    mkdirSync(screenshots, { recursive: true });
    const prefix = join(screenshots, `${locale}-${test.info().project.name}`);
    await screenshot(page, { path: `${prefix}-table.png`, fullPage: true });
    for (const [id, name] of [['legacy', 'Legacy list task'], ['meeting', 'Meeting note action']]) {
      const row = page.locator(`[data-record-id="origin:${id}"]`);
      const link = row.getByRole('link', { name: add, exact: true });
      await expect(link).toBeVisible();
      await link.click();
      await expect(dialog).toBeVisible();
      await expect(page.locator('#record-modal-title')).toHaveText(name);
      const section = dialog.locator('#record-origin');
      await expect(section).toBeFocused();
      await expect(section).toBeInViewport();
      await expect(section.getByRole('heading', { level: 3 })).toHaveText(heading);
      await expect(section.locator('.origin-missing-badge')).toHaveText(add);
      expect(new URL(page.url()).searchParams.get('record')).toBe(`origin:${id}`);
      if (id === 'meeting') {
        // The available context and the whole note stay visible until a verified source is attached.
        await expect(section).toContainText('Alex will send the rollout plan.');
        await expect(section).toContainText('example:meeting-2026-12-01');
        await expect(section.getByRole('link', { name: 'Meeting note', exact: true })).toHaveAttribute('href', NOTE_URL);
        await expect(section.locator('.origin-open')).toHaveCount(0);
        await screenshot(dialog, { path: `${prefix}-meeting-source.png` });
      }
      await page.locator('#record-modal-close').click();
      await expect(dialog).toBeHidden();
    }

    // The verified task's detail opens the same exact item from its source section.
    await verifiedRow.locator('.record-title-button').click();
    const section = dialog.locator('#record-origin');
    await expect(section.locator('.origin-missing-badge')).toHaveCount(0);
    await expect(section.locator('.origin-open')).toHaveAttribute('href', ITEM_URL);
    await expect(section).toContainText('example:C0001/1764576000.000200');
    await page.locator('#record-modal-close').click();

    // A copied "Add source" address opens the same source section.
    await page.goto(new URL('?record=' + encodeURIComponent('origin:legacy') + '#record-origin', base).href);
    await expect(dialog.locator('#record-origin')).toBeFocused();
    expect(errors).toEqual([]);
    expect(external).toEqual([]);
  } finally { await context.close(); }
});
