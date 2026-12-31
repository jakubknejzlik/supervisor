import { test, expect, newContext, screenshot } from './proof.mjs';
import { fixture, issuer } from '../../../worker/test/fixture.mjs';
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
// The one action that opens the editor, by keyboard; it must land in the field.
async function openEditor(dialog, add = 'Add tag') {
  const section = dialog.locator('.record-tags'), input = section.getByRole('combobox');
  await expect(input).toHaveCount(0);
  await section.getByRole('button', { name: add, exact: true }).press('Enter');
  await expect(input).toBeFocused(); await expect(section.locator('.tag-status')).toBeEmpty();
}
// The collapsed section: heading, tags and button in one line, nothing else.
async function expectOneLine(section) {
  const { height, centers } = await section.evaluate(node => {
    const parts = [...node.querySelectorAll('h3, .task-tag, .tag-remove, .tag-add, .missing')].filter(part => part.getClientRects().length);
    return { height: node.getBoundingClientRect().height, centers: parts.map(part => { const box = part.getBoundingClientRect(); return box.y + box.height / 2; }) };
  });
  expect(height, 'height of one control').toBeLessThanOrEqual(45);
  expect(Math.max(...centers) - Math.min(...centers), 'shared center line').toBeLessThanOrEqual(2);
}
// Every editable tag is one outlined control: label and × side by side inside it, neither with its own border.
async function expectGrouped(section, count) {
  const chips = await section.locator('.tag-chip').evaluateAll(nodes => nodes.map(node => {
    const [label, remove, ...rest] = node.children, outline = getComputedStyle(node, '::after');
    const [outer, left, right] = [node, label, remove].map(part => part.getBoundingClientRect());
    return { border: `${outline.borderTopWidth} ${outline.borderTopStyle}`, own: [label, remove].map(part => getComputedStyle(part).borderTopWidth),
      siblings: label.matches('button.task-tag') && remove.matches('button.tag-remove') && !rest.length,
      joined: Math.abs(left.right - right.left) <= 1, filled: [left, right].every(box => Math.abs(box.top - outer.top) <= 1 && Math.abs(box.bottom - outer.bottom) <= 1)
        && Math.abs(left.left - outer.left) <= 1 && Math.abs(right.right - outer.right) <= 1,
      target: right.width >= (matchMedia('(pointer:coarse)').matches ? 44 : 32) && right.height >= (matchMedia('(pointer:coarse)').matches ? 44 : 32) };
  }));
  expect(chips).toEqual(Array(count).fill({ border: '1px solid', own: ['0px', '0px'], siblings: true, joined: true, filled: true, target: true }));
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
    await expect(dialog.locator('.record-tags')).not.toContainText('No tags.');
    await openEditor(dialog);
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
    await openEditor(dialog);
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
    await openEditor(dialog);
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
    await openEditor(dialog);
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
      await expect(dialog.getByRole('button', { name: 'Přidat tag', exact: true })).toHaveCount(editing);
      await expect(dialog.getByRole('button', { name: `Odebrat tag: ${CLIENT}`, exact: true })).toHaveCount(editing);
      if (editing) await openEditor(dialog, 'Přidat tag');
      await expect(dialog.getByRole('combobox', { name: 'Nový tag', exact: true })).toHaveCount(editing);
      expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth), 'detail has no horizontal overflow').toBe(true);
      await screenshot(page, { path: test.info().outputPath(`tags-cs-${email ? 'reader' : 'writer'}.png`) });
    } finally { await stop(); }
  }
});

test('tags: the editor opens on demand and returns to the compact section after saving or cancelling', async ({ browser }) => {
  const { base, tool, patch, page, stop } = await start(browser);
  try {
    await tool('upsert_record', { id: 'tags:compact', expectedRev: 0, patch: { name: 'Compact task', state: 'running' } });
    await tool('upsert_record', { id: 'tags:other', expectedRev: 0, patch: { name: 'Other task', state: 'running', tags: ['Design'] } });
    await page.goto(base);
    await expect(page.locator('#connection-status')).toHaveText('Live');
    await page.getByRole('button', { name: 'Compact task', exact: true }).click();
    const dialog = page.getByRole('dialog'), section = dialog.locator('.record-tags'), input = dialog.getByRole('combobox', { name: 'New tag', exact: true });
    const tags = dialog.locator('.tag-list .task-tag'), status = dialog.locator('.tag-status');
    const opener = section.locator('.tag-add'), leave = section.getByRole('button', { name: 'Close', exact: true });
    const compact = async () => { await expect(input).toHaveCount(0); await expect(leave).toHaveCount(0); await expect(opener).toBeVisible(); };
    await compact(); await expectOneLine(section);

    // One click opens the editor in place of its button; Close drops the draft and its message.
    await opener.click();
    await expect(input).toBeFocused(); await expect(opener).toBeHidden();
    await input.fill('   '); await input.press('Enter');
    await expect(status).toContainText('at least one visible character');
    await input.fill('Draft'); await leave.click();
    await compact(); await expect(opener).toBeFocused(); await expect(status).toBeEmpty(); await expectOneLine(section);
    expect((await tool('get_record', { id: 'tags:compact' })).data.tags).toBeUndefined();

    // Escape closes the suggestions, then the editor, and only then the detail.
    await opener.press('Enter');
    await expect(input).toHaveValue('');
    await input.fill('des'); await expect(dialog.getByRole('option')).toHaveText(['Design']);
    await input.press('Escape'); await expect(dialog.getByRole('option')).toHaveCount(0); await expect(input).toBeFocused();
    await input.press('Escape'); await compact();
    await expect(dialog).toBeVisible(); await expect(opener).toBeFocused();

    // A saved tag stays after returning to the compact section, also through live updates.
    await opener.press('Enter');
    await input.fill('Mine'); await input.press('Enter');
    await expect(tags).toHaveText(['Mine']); await expect(status).toHaveText('Tags saved');
    await leave.click();
    await compact(); await expect(tags).toHaveText(['Mine']); await expectOneLine(section);
    await patch('tags:compact', { tags: ['Mine', 'From MCP'] });
    await expect(tags).toHaveText(['Mine', 'From MCP']);
    await compact(); await expect(opener).toBeFocused();

    // Removal works without the editor, and a rejected one is still reported.
    await page.route('**/api/tasks/*/tags', async route => { await patch('tags:compact', { tags: ['Concurrent'] }); await route.continue(); }, { times: 1 });
    await dialog.getByRole('button', { name: 'Remove tag: Mine', exact: true }).click();
    await expect(status).toBeVisible(); await expect(status).toContainText('nothing was saved');
    await expect(tags).toHaveText(['Concurrent']); await compact();
    await dialog.getByRole('button', { name: 'Remove tag: Concurrent', exact: true }).click();
    await expect(tags).toHaveCount(0); await expect(status).toHaveText('Tags saved');
    await compact(); await expectOneLine(section);

    // An open editor does not follow the user to another opening of the detail.
    await opener.click(); await input.fill('Draft');
    await dialog.getByRole('button', { name: 'Close details' }).click();
    await page.getByRole('button', { name: 'Compact task', exact: true }).click();
    await compact();
  } finally { await stop(); }
});

test('tags: the label and × of one outlined tag keep separate states and actions', async ({ browser, browserName }) => {
  const { base, tool, page, shown, params, stop } = await start(browser);
  try {
    const long = 'Dlouhý'.repeat(10), saved = async () => (await tool('get_record', { id: 'tags:group' })).data.tags;
    await tool('upsert_record', { id: 'tags:group', expectedRev: 0, patch: { name: 'Grouped task', state: 'running', tags: ['Design', long, CLIENT, 'Q3'] } });
    await tool('upsert_record', { id: 'tags:other', expectedRev: 0, patch: { name: 'Other task', state: 'running', tags: ['Q3'] } });
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto(base);
    await expect(page.locator('#connection-status')).toHaveText('Live');
    await page.getByRole('button', { name: 'Grouped task', exact: true }).click();
    const dialog = page.getByRole('dialog'), section = dialog.locator('.record-tags'), tags = section.locator('.tag-list .task-tag');
    const label = name => section.getByRole('button', { name: `Filter by tag: ${name}`, exact: true });
    const remove = name => section.getByRole('button', { name: `Remove tag: ${name}`, exact: true });
    await expectGrouped(section, 4);

    // Only the focused or hovered half of the tag is marked, and the ring stays inside it.
    const outline = locator => locator.evaluate(node => { const style = getComputedStyle(node); return style.outlineStyle === 'none' ? null : parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth); });
    const background = locator => locator.evaluate(node => getComputedStyle(node).backgroundColor);
    await remove('Design').focus();
    for (const [target, sibling] of [[label(long), remove(long)], [remove(long), label(long)]]) {
      // Safari reaches buttons with Alt+Tab (same convention as footer.spec.mjs); Chromium uses Tab.
      await page.keyboard.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab'); await expect(target).toBeFocused();
      expect(await outline(target)).toBeLessThanOrEqual(0); expect(await outline(target)).not.toBeNull();
      expect(await outline(sibling)).toBeNull();
      if (test.info().project.use.isMobile) continue;
      await target.hover();
      await expect.poll(async () => await background(target) !== await background(sibling), 'only one half is highlighted').toBe(true);
    }

    // × removes only its own tag and does not filter; the keyboard does the same.
    await remove(long).click();
    await expect(tags).toHaveText(['Design', CLIENT, 'Q3']); await expect(dialog).toBeVisible();
    expect(await saved()).toEqual(['Design', CLIENT, 'Q3']); expect(params().has('tag')).toBe(false);
    await remove('Design').press('Enter');
    await expect(tags).toHaveText([CLIENT, 'Q3']); await expect(dialog).toBeVisible();
    expect(await saved()).toEqual([CLIENT, 'Q3']); expect(params().has('tag')).toBe(false);
    await expectGrouped(section, 2);

    // The label only filters. The tag then carries the active state on its shared outline.
    await label(CLIENT).click();
    await expect(dialog).toBeHidden(); await expect.poll(shown).toEqual(['tags:group']);
    expect(params().getAll('tag')).toEqual([CLIENT]); expect(await saved()).toEqual([CLIENT, 'Q3']);
    await page.getByRole('button', { name: 'Grouped task', exact: true }).click();
    await expect(section.locator('.tag-chip.active')).toHaveCount(1);
    await expect(section.locator('.tag-chip.active .task-tag')).toHaveText(CLIENT);
    await expectGrouped(section, 2);
  } finally { await stop(); }
});

for (const email of [undefined, 'reader@example.invalid']) {
  test(`tags: compact section in both languages, themes and widths for a ${email ? 'reader' : 'writer'}`, async ({ browser }) => {
    test.setTimeout(90000);
    const { base, tool, page, stop } = await start(browser, { email });
    try {
      const several = ['Design', CLIENT, 'Ready to test', 'Dlouhý'.repeat(10), 'Q3'];
      const tasks = { 'No tags task': [], 'One tag task': ['Design'], 'Several tags task': several };
      for (const [index, [name, tags]] of Object.entries(tasks).entries()) {
        await tool('upsert_record', { id: `tags:compact-${index}`, expectedRev: 0, patch: { name, state: 'running', status: 'Synthetic result', tags } });
      }
      const native = page.viewportSize(), dialog = page.getByRole('dialog'), section = dialog.locator('.record-tags');
      await page.goto(base);
      for (const [locale, heading, add, none] of [['en', 'Tags', 'Add tag', 'No tags.'], ['cs', 'Tagy', 'Přidat tag', 'Žádné tagy.']]) for (const theme of ['light', 'dark']) {
        await page.evaluate(([locale, theme]) => { localStorage.setItem('supervisor.locale', locale); localStorage.setItem('supervisor.theme', theme); }, [locale, theme]);
        await page.reload();
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        for (const [name, tags] of Object.entries(tasks)) {
          await page.getByRole('button', { name, exact: true }).click();
          for (const viewport of [native, { width: 320, height: 640 }]) {
            await page.setViewportSize(viewport);
            await expect(section.getByRole('heading', { name: heading, exact: true })).toBeVisible();
            await expect(section.locator('.task-tag')).toHaveText(tags);
            await expect(section.getByRole('button', { name: add, exact: true })).toHaveCount(email ? 0 : 1);
            await expect(section.locator('.tag-remove')).toHaveCount(email ? 0 : tags.length);
            await expect(section.getByRole('combobox')).toHaveCount(0);
            await expect(section.locator('p:visible')).toHaveCount(0);
            await expect(section.getByText(none, { exact: true })).toHaveCount(email && !tags.length ? 1 : 0);
            await expectGrouped(section, email ? 0 : tags.length);
            if (tags.length < 2) await expectOneLine(section);
            expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth), 'detail has no horizontal overflow').toBe(true);
            await screenshot(page, { path: test.info().outputPath(`tags-${tags.length}-${viewport.width}-${locale}-${theme}.png`) });
          }
          await page.setViewportSize(native);
          await page.locator('#record-modal-close').click();
        }
      }
    } finally { await stop(); }
  });
}

test('rows: the next-action badge needs a visible label, with and without tags and through live updates', async ({ browser }) => {
  test.setTimeout(60000);
  const { base, tool, patch, page, shown, row, stop } = await start(browser);
  try {
    const handoff = { sentAt: '2026-03-10T08:00:00Z' }, meta = { responsible: 'Sample reviewer', handoff };
    const you = { state: 'decision', requestedFrom: [{ issuer, sub: 'test-subject' }] };
    const cases = {
      absent: { nextAction: meta },
      null: { nextAction: { ...meta, label: null } },
      empty: { nextAction: { ...meta, label: '' } },
      blank: { nextAction: { ...meta, label: ' \n\t ' } },
      legacy: { nextAction: { text: 'Legacy text', who: 'Sample reviewer', handoff } },
      'blank-you': { ...you, nextAction: { ...meta, label: '' } },
      visible: { nextAction: { ...meta, label: 'Review results' }, badge: 'waiting-other' },
      'visible-you': { ...you, nextAction: { ...meta, label: 'Choose an option' }, badge: 'waiting-you' },
    };
    const ids = suffix => Object.keys(cases).map(key => `badge:${key}:${suffix}`).sort();
    for (const [key, { badge, ...fields }] of Object.entries(cases)) for (const tags of [[], ['Design']]) {
      await tool('upsert_record', { id: `badge:${key}:${tags.length ? 'tagged' : 'plain'}`, expectedRev: 0,
        patch: { name: `${key} ${tags.length ? 'tagged' : 'plain'}`, state: 'running', implementer: 'Sample implementer', ...fields, tags } });
    }
    await page.goto(base);
    await expect(page.locator('#connection-status')).toHaveText('Live');
    await expect.poll(shown).toEqual([...ids('plain'), ...ids('tagged')].sort());
    // The label badge is the only badge placed directly in the task cell, below the source.
    const actionBadge = id => row(id).locator('.task-cell > .badge');
    const expectMetadata = async (id, { needsYou = false, tags = [] } = {}) => {
      await expect(row(id).locator('.tags .person')).toHaveText('Handled by: Sample implementer');
      await expect(row(id).locator('.follow-up-owner')).toHaveText('Next step owner: Sample reviewer');
      await expect(row(id).locator('.handoff-pending')).toHaveText('Sent, awaiting acceptance');
      await expect(row(id).locator('.attention-tag')).toHaveText(needsYou ? ['On you'] : []);
      await expect(page.locator(`.needs-you[data-record-id="${id}"]`)).toHaveCount(needsYou ? 1 : 0);
      await expect(row(id).locator('.task-tag')).toHaveText(tags);
    };
    for (const [key, { badge, nextAction, requestedFrom }] of Object.entries(cases)) for (const tags of [[], ['Design']]) {
      const id = `badge:${key}:${tags.length ? 'tagged' : 'plain'}`;
      await expect(actionBadge(id), id).toHaveCount(badge ? 1 : 0);
      if (badge) { await expect(actionBadge(id)).toHaveText(nextAction.label); await expect(actionBadge(id)).toHaveClass(`badge ${badge}`); }
      await expectMetadata(id, { needsYou: Boolean(requestedFrom), tags });
    }

    // The same open page follows a label that disappears and comes back.
    for (const [suffix, tags] of [['plain', []], ['tagged', ['Design']]]) for (const [key, needsYou] of [['visible', false], ['visible-you', true]]) {
      const id = `badge:${key}:${suffix}`;
      await patch(id, { nextAction: { ...meta, label: '' } });
      await expect(actionBadge(id)).toHaveCount(0);
      await expectMetadata(id, { needsYou, tags });
      await patch(id, { nextAction: { ...meta, label: 'Visible again' } });
      await expect(actionBadge(id)).toHaveText('Visible again');
      await expect(actionBadge(id)).toHaveClass(`badge ${needsYou ? 'waiting-you' : 'waiting-other'}`);
      await expectMetadata(id, { needsYou, tags });
    }

    // Tag filtering does not depend on the label.
    await row('badge:empty:tagged').getByRole('button', { name: 'Filter by tag: Design', exact: true }).click();
    await expect.poll(shown).toEqual(ids('tagged'));
  } finally { await stop(); }
});
