import { test, expect, newContext, screenshot } from './proof.mjs';
import { fixture } from '../../../worker/test/fixture.mjs';
import { runtime } from '../../../worker/test/runtime.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const LITERAL = '<b>a, b</b> & c=d?#/%+1', CLIENT = 'Čeká na klienta';
async function start(browser, { email, locale = 'en' } = {}) {
  const keys = await fixture(), token = await keys.token(), viewer = email ? await keys.token({ email }) : token;
  const mf = await runtime(keys.jwks), base = String(await mf.ready);
  const client = new Client({ name: 'tags-browser-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), { requestInit: { headers: { 'Cf-Access-Jwt-Assertion': token } } }));
  const tool = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError, JSON.stringify(args)).not.toBe(true);
    return JSON.parse(result.content[0].text);
  };
  const patch = async (id, fields) => tool('upsert_record', { id, expectedRev: (await tool('get_record', { id })).rev, patch: fields });
  const context = await newContext(browser, { ...test.info().project.use, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': viewer } });
  await context.addInitScript(locale => { if (!localStorage.getItem('supervisor.locale')) localStorage.setItem('supervisor.locale', locale); }, locale);
  const page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const shown = () => page.locator('#rows .summary-row').evaluateAll(rows => rows.map(row => row.dataset.recordId).sort());
  const fits = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no horizontal overflow').toBe(true);
  return { base, client, tool, patch, page, shown, fits, params: () => new URL(page.url()).searchParams,
    row: id => page.locator(`[data-record-id="${id}"]`),
    async stop() { await context.close(); await client.close(); await mf.dispose(); expect(errors).toEqual([]); } };
}

test('tags: inline creation, suggestions, deduplication, click-to-filter, multiple selections, untagged, reload and MCP edits', async ({ browser }) => {
  const { base, tool, patch, page, shown, fits, params, row, stop } = await start(browser);
  try {
    await tool('upsert_record', { id: 'tags:one', expectedRev: 0, patch: { name: 'First task', state: 'waiting', category: 'Operations' } });
    await tool('upsert_record', { id: 'tags:two', expectedRev: 0, patch: { name: 'Second task', state: 'running', category: 'Sales' } });
    await tool('upsert_record', { id: 'tags:three', expectedRev: 0, patch: { name: 'Third task', state: 'running', category: 'Sales' } });
    await tool('upsert_record', { id: 'tags:done', expectedRev: 0, patch: { name: 'Completed task', state: 'done', category: 'Sales', tags: [LITERAL] } });
    await page.goto(base);
    const dialog = page.getByRole('dialog'), input = dialog.getByRole('combobox', { name: 'New tag', exact: true });
    const options = dialog.getByRole('option'), tags = dialog.locator('.tag-list .task-tag');
    const open = name => page.getByRole('button', { name, exact: true }).click();
    const close = () => dialog.getByRole('button', { name: 'Close details' }).click();

    // Create two tags on one task with the keyboard, without any setup.
    await open('First task');
    await expect(dialog.locator('.record-tags')).toContainText('No tags.');
    await input.fill('  Design '); await input.press('Enter');
    await expect(tags).toHaveText(['Design']);
    await expect(input).toHaveValue(''); await expect(input).toBeFocused();
    await input.fill(CLIENT); await dialog.getByRole('button', { name: 'Add tag', exact: true }).click();
    await expect(tags).toHaveText(['Design', CLIENT]);
    await input.fill('DESIGN'); await input.press('Enter');
    await expect(dialog.locator('.tag-status')).toHaveText('The task already has this tag.');
    await input.fill('   '); await input.press('Enter');
    await expect(dialog.locator('.tag-status')).toContainText('at least one visible character');
    await expect(tags).toHaveCount(2);
    await fits(); await screenshot(page, { path: test.info().outputPath('tag-editor.png') });
    await close();
    await expect(row('tags:one').locator('.task-tag')).toHaveText(['Design', CLIENT]);

    // Reuse on another task: suggested while typing, picked with the keyboard.
    await open('Second task');
    await input.fill('ceka'); await expect(options).toHaveText([CLIENT]);
    await input.fill('des'); await expect(options).toHaveText(['Design']);
    await expect(input).toHaveAttribute('aria-expanded', 'true');
    await input.press('Escape');
    await expect(options).toHaveCount(0); await expect(dialog).toBeVisible();
    await input.fill(''); await input.press('ArrowDown'); await input.press('ArrowDown');
    await expect(options).toHaveText([LITERAL, CLIENT, 'Design']);
    await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true');
    await input.press('Escape');
    // A typed case variant without picking the suggestion is still the same tag.
    await input.fill('design'); await input.press('Enter');
    await expect(tags).toHaveText(['Design']);
    // Removing it here keeps it on the first task; a pointer adds it again.
    await dialog.getByRole('button', { name: 'Remove tag: Design', exact: true }).click();
    await expect(tags).toHaveCount(0);
    expect((await tool('get_record', { id: 'tags:one' })).data.tags).toEqual(['Design', CLIENT]);
    await input.fill('des'); await options.first().click();
    await expect(tags).toHaveText(['Design']);
    await close();
    expect((await tool('get_record', { id: 'tags:one' })).data).toEqual({ name: 'First task', state: 'waiting', category: 'Operations', tags: ['Design', CLIENT] });

    // Clicking a tag filters; tab counts and the URL follow, and focus stays on the tag.
    await row('tags:two').getByRole('button', { name: 'Filter by tag: Design', exact: true }).press('Enter');
    await expect.poll(shown).toEqual(['tags:one', 'tags:two']);
    await expect(row('tags:two').locator('.task-tag')).toBeFocused();
    await expect(page.locator('.agent-tabs button')).toHaveText(['All 2', 'Operations 1', 'Sales 1']);
    expect(params().getAll('tag')).toEqual(['Design']);

    // Multiple selections and Untagged match any; the other filters still apply.
    const toggle = page.locator('#tag-filter-toggle'), panel = page.locator('#tag-filter-panel'), active = page.getByRole('group', { name: 'Selected tags' });
    const option = name => panel.getByRole('checkbox', { name });
    await toggle.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(panel.locator('.tag-option')).toHaveText(['Untagged1', `${LITERAL}0`, `${CLIENT}1`, 'Design2']);
    await option(/^Design/).uncheck(); await option(/^Čeká/).focus(); await page.keyboard.press('Space');
    await expect(option(/^Čeká/)).toBeFocused();
    await expect.poll(shown).toEqual(['tags:one']);
    await option(/^Untagged/).check();
    await expect.poll(shown).toEqual(['tags:one', 'tags:three']);
    await expect(active.getByRole('button')).toHaveText(['Untagged ×', `${CLIENT} ×`]);
    await page.locator('#search').fill('third');
    await expect.poll(shown).toEqual(['tags:three']);
    await expect(page.locator('.agent-tabs button')).toHaveText(['All 1', 'Sales 1']);
    await page.locator('#search').fill('');
    await option(/^<b>/).check();
    await expect.poll(shown).toEqual(['tags:one', 'tags:three']);
    await page.locator('#include-done').check();
    await expect.poll(shown).toEqual(['tags:done', 'tags:one', 'tags:three']);
    await expect(row('tags:done').locator('.task-tag')).toHaveText(LITERAL);
    await expect(row('tags:done').locator('.task-tag b')).toHaveCount(0);
    await fits(); await screenshot(page, { path: test.info().outputPath('tag-filter.png'), fullPage: true });

    // The selection round-trips through the URL, survives live MCP edits and clears.
    await page.reload();
    await expect.poll(shown).toEqual(['tags:done', 'tags:one', 'tags:three']);
    expect(params().getAll('tag').sort()).toEqual([LITERAL, CLIENT].sort()); expect(params().get('untagged')).toBe('1');
    await expect(page.locator('#connection-status')).toHaveText('Live');
    await patch('tags:three', { tags: ['From MCP'] });
    await expect.poll(shown).toEqual(['tags:done', 'tags:one']);
    await patch('tags:one', { tags: [] });
    await expect(active.getByRole('button')).toHaveCount(3);
    await active.getByRole('button', { name: `Remove from filter: ${LITERAL}`, exact: true }).click();
    await active.getByRole('button', { name: `Remove from filter: ${CLIENT}`, exact: true }).click();
    // The task whose last tag was removed is now untagged.
    await expect.poll(shown).toEqual(['tags:one']);
    await page.locator('#reset').click();
    await expect.poll(shown).toEqual(['tags:one', 'tags:three', 'tags:two']);
    await expect(active).toBeHidden();
    expect(params().has('tag') || params().has('untagged')).toBe(false);
  } finally { await stop(); }
});

test('tags: a live update keeps the draft, a stale edit is rejected and a detail tag filters the list', async ({ browser }) => {
  const { base, tool, patch, page, shown, params, stop } = await start(browser);
  try {
    await tool('upsert_record', { id: 'tags:live', expectedRev: 0, patch: { name: 'Live task', state: 'running', tags: ['Design'] } });
    await tool('upsert_record', { id: 'tags:other', expectedRev: 0, patch: { name: 'Other task', state: 'running', tags: ['Ready to test'] } });
    await page.goto(base);
    await expect(page.locator('#connection-status')).toHaveText('Live');
    await page.getByRole('button', { name: 'Live task', exact: true }).click();
    const dialog = page.getByRole('dialog'), input = dialog.getByRole('combobox', { name: 'New tag', exact: true }), tags = dialog.locator('.tag-list .task-tag');
    await input.fill('rea'); await expect(dialog.getByRole('option')).toHaveText(['Ready to test']);
    await patch('tags:live', { tags: ['Design', 'From MCP'] });
    await expect(tags).toHaveText(['Design', 'From MCP']);
    await expect(input).toHaveValue('rea'); await expect(input).toBeFocused();
    await expect(dialog.getByRole('option')).toHaveText(['Ready to test']);

    // Another change lands just before the edit reaches the server.
    await page.route('**/api/tasks/*/tags', async route => { await patch('tags:live', { tags: ['Concurrent'] }); await route.continue(); }, { times: 1 });
    await input.fill('Mine'); await input.press('Enter');
    await expect(dialog.locator('.tag-status')).toContainText('nothing was saved');
    await expect(tags).toHaveText(['Concurrent']); await expect(input).toHaveValue('Mine');
    expect((await tool('get_record', { id: 'tags:live' })).data.tags).toEqual(['Concurrent']);
    await input.press('Enter');
    await expect(tags).toHaveText(['Concurrent', 'Mine']);

    await dialog.getByRole('button', { name: 'Filter by tag: Mine', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect.poll(shown).toEqual(['tags:live']);
    expect(params().getAll('tag')).toEqual(['Mine']); expect(params().has('record')).toBe(false);
  } finally { await stop(); }
});

test('tags: a task with more than 50 tags can be extended, filtered, reloaded and shortened', async ({ browser }) => {
  const { base, tool, page, shown, fits, params, row, stop } = await start(browser);
  try {
    const many = Array.from({ length: 55 }, (_, index) => `Tag ${index}`);
    await tool('upsert_record', { id: 'tags:many', expectedRev: 0, patch: { name: 'Many tags', state: 'running', tags: many } });
    await tool('upsert_record', { id: 'tags:other', expectedRev: 0, patch: { name: 'Other task', state: 'running', tags: ['Tag 1'] } });
    await page.goto(base);
    await page.getByRole('button', { name: 'Many tags', exact: true }).click();
    const dialog = page.getByRole('dialog'), input = dialog.getByRole('combobox', { name: 'New tag', exact: true }), tags = dialog.locator('.tag-list .task-tag');
    await expect(tags).toHaveText(many);
    await input.fill('Tag 55'); await input.press('Enter');
    await expect(tags).toHaveText([...many, 'Tag 55']);
    expect((await tool('get_record', { id: 'tags:many' })).data.tags).toEqual([...many, 'Tag 55']);
    await fits();
    await dialog.getByRole('button', { name: 'Filter by tag: Tag 55', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect.poll(shown).toEqual(['tags:many']);
    await page.reload();
    await expect.poll(shown).toEqual(['tags:many']);
    expect(params().getAll('tag')).toEqual(['Tag 55']);
    await expect(row('tags:many').locator('.task-tag')).toHaveText([...many, 'Tag 55']);
    await fits();
    await page.getByRole('button', { name: 'Many tags', exact: true }).click();
    await dialog.getByRole('button', { name: 'Remove tag: Tag 55', exact: true }).click();
    await expect(tags).toHaveText(many);
    await dialog.getByRole('button', { name: 'Remove tag: Tag 1', exact: true }).click();
    await expect(tags).toHaveCount(54);
    expect((await tool('get_record', { id: 'tags:many' })).data.tags).toEqual(many.filter(tag => tag !== 'Tag 1'));
    expect((await tool('get_record', { id: 'tags:other' })).data.tags).toEqual(['Tag 1']);
  } finally { await stop(); }
});

test('tags: Czech controls on a 320px screen, and no editing for a read-only viewer', async ({ browser }) => {
  const long = 'Dlouhý'.repeat(10);
  for (const email of [undefined, 'reader@example.invalid']) {
    const { base, tool, page, shown, fits, row, stop } = await start(browser, { email, locale: 'cs' });
    try {
      await page.setViewportSize({ width: 320, height: 640 });
      await tool('upsert_record', { id: 'tags:cs', expectedRev: 0, patch: { name: 'Český úkol', state: 'running', tags: [long, CLIENT] } });
      await tool('upsert_record', { id: 'tags:none', expectedRev: 0, patch: { name: 'Bez štítku', state: 'running' } });
      await page.goto(base);
      await page.getByRole('button', { name: 'Filtr podle tagu', exact: true }).click();
      await page.getByRole('checkbox', { name: /^Bez tagu/ }).check();
      await expect.poll(shown).toEqual(['tags:none']);
      await fits();
      await page.getByRole('button', { name: 'Zrušit filtry', exact: true }).click();
      await expect(row('tags:cs').locator('.task-tag')).toHaveText([long, CLIENT]);
      await page.getByRole('button', { name: 'Český úkol', exact: true }).click();
      const dialog = page.getByRole('dialog');
      await expect(dialog.locator('.tag-list .task-tag')).toHaveText([long, CLIENT]);
      const editing = email ? 0 : 1;
      await expect(dialog.getByRole('combobox', { name: 'Nový tag', exact: true })).toHaveCount(editing);
      await expect(dialog.getByRole('button', { name: 'Přidat tag', exact: true })).toHaveCount(editing);
      await expect(dialog.getByRole('button', { name: `Odebrat tag: ${CLIENT}`, exact: true })).toHaveCount(editing);
      expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth), 'detail has no horizontal overflow').toBe(true);
      await screenshot(page, { path: test.info().outputPath(`tags-cs-${email ? 'reader' : 'writer'}.png`) });
    } finally { await stop(); }
  }
});
