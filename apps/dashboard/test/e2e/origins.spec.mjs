import { test, expect, newContext, screenshot } from './proof.mjs';
import { fixture } from '../../../worker/test/fixture.mjs';
import { runtime } from '../../../worker/test/runtime.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

// Synthetic references only (`example:` IDs, `example.invalid` links); no external host is contacted.
let mf, base, token, client;
const itemUrl = 'https://chat.example.invalid/archives/example/p1';
const noteUrl = 'https://notes.example.invalid/note-1';
const records = {
  verified: { name: 'Verified request', state: 'running', origin: { type: 'slack', name: 'Example workspace', account: 'example:workspace', item: 'example:message-1', thread: 'example:thread-1', url: itemUrl } },
  // An older task with only a link in its list links and no origin.
  legacy: { name: 'Legacy list link', state: 'running', links: { other: [{ label: 'List item', url: 'https://example.invalid/list' }] } },
  // Inferred from a meeting note: the individual action has no ID of its own.
  meeting: { name: 'Meeting action', state: 'running', origin: { type: 'meeting', name: 'Weekly notes', account: 'example:notes', item: 'example:note-1', thread: 'example:meeting-1', context: 'Send the summary to the team', links: [{ label: 'Meeting note', url: noteUrl }] } },
};
const text = {
  en: { add: 'Add source', source: 'Source: ', heading: 'Request source', open: 'Open item', help: 'No verified item is linked to this task yet.', context: 'Available context', links: 'Supporting links' },
  cs: { add: 'Zdroj k doplnění', source: 'Zdroj: ', heading: 'Zdroj požadavku', open: 'Otevřít položku', help: 'K úkolu zatím není připojená ověřená položka.', context: 'Dostupný kontext', links: 'Podpůrné odkazy' },
};
test.beforeAll(async () => {
  const keys = await fixture(); token = await keys.token();
  mf = await runtime(keys.jwks); base = String(await mf.ready);
  client = new Client({ name: 'origins-browser-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), { requestInit: { headers: { 'Cf-Access-Jwt-Assertion': token } } }));
  for (const [id, patch] of Object.entries(records)) {
    const result = await client.callTool({ name: 'upsert_record', arguments: { id: `origin:${id}`, expectedRev: 0, patch } });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  }
});
test.afterAll(async () => { await client?.close(); await mf?.dispose(); });

for (const locale of ['en', 'cs']) test(`${locale}: verified origin links the exact item; legacy and meeting-note tasks offer the source section`, async ({ browser }) => {
  const l = text[locale];
  const context = await newContext(browser, { ...test.info().project.use, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': token, 'Accept-Language': locale } });
  const external = [];
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === new URL(base).origin) return route.continue();
    external.push(route.request().url()); return route.abort();
  });
  try {
    const page = await context.newPage();
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(language => localStorage.setItem('supervisor.locale', language), locale);
    await page.goto(`${base}?q=${encodeURIComponent('origin:')}`);
    const row = id => page.locator(`[data-record-id="origin:${id}"]`);
    await expect(page.locator('#rows tr')).toHaveCount(3);

    // Verified origin: the source name links the exact item from the task list.
    const verified = row('verified').locator('.task-origin');
    await expect(verified).toHaveText(l.source + 'Example workspace');
    const link = verified.getByRole('link', { name: 'Example workspace', exact: true });
    await expect(link).toHaveAttribute('href', itemUrl);
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(row('verified').getByRole('link', { name: l.add, exact: true })).toHaveCount(0);

    // Legacy task with only a list link and meeting-note task without an action reference.
    for (const id of ['legacy', 'meeting']) {
      await expect(row(id).locator('.task-origin')).toHaveText(l.add);
      await expect(row(id).locator('.task-origin a')).toHaveCount(1);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no horizontal overflow').toBe(true);
    await screenshot(page, { path: test.info().outputPath(`origins-${locale}.png`), fullPage: true });

    const dialog = page.getByRole('dialog');
    const section = dialog.getByRole('region', { name: l.heading, exact: true });
    await row('legacy').getByRole('link', { name: l.add, exact: true }).click();
    await expect(dialog).toBeVisible();
    await expect(page).toHaveURL(/[?&]record=origin%3Alegacy(?:&|$)/);
    await expect(section).toBeFocused();
    await expect(section).toContainText(l.help);
    await expect(section.locator('.origin-missing-badge')).toHaveText(l.add);
    await expect(section.getByRole('link')).toHaveCount(0);
    // The task's own links stay visible in the detail.
    await expect(dialog.getByRole('link', { name: 'List item' })).toHaveAttribute('href', 'https://example.invalid/list');
    await dialog.getByRole('button', { name: locale === 'en' ? 'Close details' : 'Zavřít detail' }).click();
    await expect(dialog).toBeHidden();

    await row('meeting').getByRole('link', { name: l.add, exact: true }).click();
    await expect(dialog).toBeVisible();
    await expect(section).toBeFocused();
    await expect(section).toContainText(l.help);
    await expect(section).toContainText('Weekly notes · meeting');
    await expect(section).toContainText(l.context);
    await expect(section).toContainText('Send the summary to the team');
    await expect(section).toContainText('example:meeting-1');
    await expect(section).toContainText(l.links);
    // The whole meeting note is kept as a supporting link, never as the item link.
    await expect(section.getByRole('link', { name: 'Meeting note', exact: true })).toHaveAttribute('href', noteUrl);
    await expect(section.getByRole('link', { name: l.open, exact: true })).toHaveCount(0);
    await screenshot(page, { path: test.info().outputPath(`origins-${locale}-section.png`) });
    await dialog.getByRole('button', { name: locale === 'en' ? 'Close details' : 'Zavřít detail' }).click();

    // The verified detail shows the exact item link and its scoped reference.
    await row('verified').getByRole('button', { name: 'Verified request', exact: true }).click();
    await expect(section.getByRole('link', { name: l.open, exact: true })).toHaveAttribute('href', itemUrl);
    await expect(section).toContainText('example:workspace / example:message-1');
    await expect(section).not.toContainText(l.help);
    expect(errors).toEqual([]);
    expect(external).toEqual([]);
  } finally { await context.close(); }
});
