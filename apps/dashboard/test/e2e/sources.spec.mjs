import { test, expect, newContext, screenshot, expectSettingsGear } from './proof.mjs';
import { fixture } from '../../../worker/test/fixture.mjs';
import { runtime } from '../../../worker/test/runtime.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

// Synthetic sources and a fixed DO clock; no external hosts are contacted.
const T0 = Date.parse('2026-12-01T08:00:00.000Z');
const minutes = n => new Date(T0 + n * 60000).toISOString();
// Source management lives in the Settings drawer, opened from the dashboard header.
async function openSources(page) {
  await page.locator('.top-bar').getByRole('button', { name: 'Settings', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Settings', exact: true });
  await expect(drawer).toBeVisible();
  return drawer.getByRole('region', { name: 'Sources', exact: true });
}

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
    const section = await openSources(page);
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

    // Close Settings to reach the task list behind the drawer.
    await page.getByRole('dialog', { name: 'Settings' }).getByRole('button', { name: 'Close settings' }).click();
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

// Synthetic hint texts only; no real workspace, channel or person.
const HINTS = 'In the Example workspace, inspect every pinned message in #project-updates\nand follow its thread, including replies to older roots.';
const OTHER = 'Edited elsewhere:\nread only pinned items.';
const UNICODE = 'Projdi připnuté zprávy v #novinky 🐎\n\t— včetně odpovědí ve „starých“ vláknech.';
const HTML_LIKE = '<img src=x onerror="window.__hinted=1"><b>bold</b> & <script>window.__hinted=2</script>';

test('sources: retrieval hints are created, edited, protected from stale edits, shown as plain text, kept across toggles and reloads, and cleared', async ({ browser }) => {
  const keys = await fixture(), token = await keys.token(), external = [];
  const mf = await runtime(keys.jwks, { extraBindings: { TEST_LOCAL_ASSERTION: JSON.stringify({ dashboard: token, mcp: token }) }, outboundService: request => {
    external.push(request.url); return new Response(null, { status: 503 });
  } });
  const base = String(await mf.ready);
  const ns = await mf.getDurableObjectNamespace('STORE'), stub = ns.get(ns.idFromName('supervisor-store-v1'));
  const client = new Client({ name: 'sources-hints-browser-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), { requestInit: { headers: { 'Cf-Access-Jwt-Assertion': token } } }));
  const tool = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError, JSON.stringify(args)).not.toBe(true);
    return JSON.parse(result.content[0].text);
  };
  const listed = async () => Object.fromEntries((await tool('list_sources', { includeDisabled: true })).sources.map(source => [source.name, source]));
  const context = await newContext(browser, { ...test.info().project.use, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': token, 'Accept-Language': 'en' } });
  const errors = [], dialogs = [];
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === new URL(base).origin) return route.continue();
    external.push(route.request().url()); return route.abort();
  });
  try {
    await stub.setSourceNow(T0);
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', dialog => { dialogs.push(dialog.message()); dialog.dismiss(); });
    await page.addInitScript(() => localStorage.setItem('supervisor.locale', 'en'));
    await page.goto(base);
    const section = await openSources(page);

    // Create with a multiline hint; the form explains that secrets do not belong there.
    const createHints = section.getByLabel('Retrieval hints (optional)', { exact: true });
    await expect(page.locator('#source-hints-help')).toContainText('Never put credentials, tokens, passwords or other secrets here.');
    await expect(createHints).toHaveAttribute('aria-describedby', 'source-hints-help');
    await section.getByLabel('Type', { exact: true }).fill('slack');
    await section.getByLabel('Name', { exact: true }).fill('Example workspace');
    await createHints.fill(HINTS);
    await section.getByRole('button', { name: 'Add source' }).click();
    await expect(section.getByRole('status')).toHaveText('Source added');
    await expect(createHints).toHaveValue('');
    await section.getByLabel('Type', { exact: true }).fill('slack');
    await section.getByLabel('Name', { exact: true }).fill('Partner workspace');
    await section.getByRole('button', { name: 'Add source' }).click();
    await expect(section.locator('.source-item')).toHaveCount(2);
    let sources = await listed();
    expect(sources['Example workspace'].hints).toBe(HINTS);
    expect(sources['Partner workspace'].hints).toBe(null);
    const id = sources['Example workspace'].id;
    await stub.setSourceNow(T0 + 60000);
    await tool('record_source_check', { sourceId: id, result: 'success', checkpoint: 'ts-1' });
    const coverageBefore = (await listed())['Example workspace'];

    const item = name => section.locator('.source-item').filter({ has: page.getByRole('button', { name, exact: true }) });
    await item('Example workspace').getByRole('button', { name: 'Example workspace', exact: true }).click();
    const detail = page.getByRole('region', { name: 'Check history: Example workspace' });
    const shown = detail.locator('.source-hints-text');
    expect(await shown.evaluate(node => node.textContent)).toBe(HINTS);
    expect(await shown.evaluate(node => getComputedStyle(node).whiteSpace)).toBe('pre-wrap');

    // Open the editor, then let another editor save first: the stale save is rejected and the draft is kept.
    await detail.getByRole('button', { name: 'Edit hints: Example workspace' }).click();
    const editor = detail.getByLabel('Retrieval hints', { exact: true });
    await expect(editor).toBeFocused();
    await expect(editor).toHaveValue(HINTS);
    await expect(detail.locator('.source-hints-form .source-hint')).toContainText('Never put credentials, tokens, passwords or other secrets here.');
    await editor.fill(UNICODE);
    const elsewhere = await mf.dispatchFetch(new URL(`/api/sources/${id}`, base), { method: 'PATCH', headers: { 'Cf-Access-Jwt-Assertion': token, 'Content-Type': 'application/json' }, body: JSON.stringify({ hints: OTHER, expectedHints: HINTS }) });
    expect(elsewhere.status).toBe(200);
    // The live refresh shows the newer saved hints without discarding the open draft.
    await expect.poll(() => shown.evaluate(node => node.textContent)).toBe(OTHER);
    await expect(editor).toHaveValue(UNICODE);
    await detail.getByRole('button', { name: 'Save hints' }).click();
    await expect(section.getByRole('status')).toHaveText('The hints were changed elsewhere. Your text is kept; review the saved hints and save again to replace them.');
    await expect(editor).toHaveValue(UNICODE);
    expect((await listed())['Example workspace'].hints).toBe(OTHER);
    await detail.getByRole('button', { name: 'Save hints' }).click();
    await expect(section.getByRole('status')).toHaveText('Hints saved');
    await expect(editor).toHaveCount(0);
    expect(await shown.evaluate(node => node.textContent)).toBe(UNICODE);
    expect((await listed())['Example workspace'].hints).toBe(UNICODE);

    // HTML-like text is displayed literally and never parsed or run.
    await detail.getByRole('button', { name: 'Edit hints: Example workspace' }).click();
    await editor.fill(HTML_LIKE);
    await detail.getByRole('button', { name: 'Save hints' }).click();
    await expect(section.getByRole('status')).toHaveText('Hints saved');
    // 'Hints saved' may still show from the previous save: wait for the new text.
    await expect.poll(() => shown.evaluate(node => node.textContent)).toBe(HTML_LIKE);
    await expect(detail.locator('.source-hints img, .source-hints b, .source-hints script')).toHaveCount(0);
    expect(await page.evaluate(() => window.__hinted)).toBeUndefined();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no horizontal overflow').toBe(true);

    // Disable and re-enable keep the hints.
    await item('Example workspace').getByRole('button', { name: 'Disable: Example workspace' }).click();
    await expect(section.getByRole('status')).toHaveText('Source disabled');
    await section.getByLabel('Show disabled sources').check();
    expect(await page.getByRole('region', { name: 'Check history: Example workspace' }).locator('.source-hints-text').evaluate(node => node.textContent)).toBe(HTML_LIKE);
    await item('Example workspace').getByRole('button', { name: 'Enable: Example workspace' }).click();
    await expect(item('Example workspace').locator('.source-disabled')).toHaveCount(0);
    expect((await listed())['Example workspace']).toMatchObject({ enabled: true, hints: HTML_LIKE });

    // Readback after reload, in the dashboard and through MCP.
    await page.reload();
    await openSources(page);
    await item('Example workspace').getByRole('button', { name: 'Example workspace', exact: true }).click();
    expect(await page.getByRole('region', { name: 'Check history: Example workspace' }).locator('.source-hints-text').evaluate(node => node.textContent)).toBe(HTML_LIKE);
    expect((await tool('list_sources', {})).sources.find(source => source.id === id).hints).toBe(HTML_LIKE);

    // An emptied field clears the hints; the check then uses its default behaviour.
    const reloaded = page.getByRole('region', { name: 'Check history: Example workspace' });
    await reloaded.getByRole('button', { name: 'Edit hints: Example workspace' }).click();
    await reloaded.getByLabel('Retrieval hints', { exact: true }).fill('   ');
    await reloaded.getByRole('button', { name: 'Save hints' }).click();
    await expect(section.getByRole('status')).toHaveText('Hints saved');
    await expect(reloaded.locator('.source-hints')).toContainText('No hints. The check uses its default behaviour.');
    await expect(reloaded.locator('.source-hints-text')).toHaveCount(0);
    await expect(reloaded.getByRole('button', { name: 'Edit hints: Example workspace' })).toBeFocused();
    await screenshot(page, { path: test.info().outputPath('source-hints.png'), fullPage: true });

    sources = await listed();
    // Isolation, and editing hints alone never moved the checkpoint or the last complete success.
    expect(sources['Partner workspace'].hints).toBe(null);
    expect(sources['Example workspace']).toMatchObject({ hints: null, checkpoint: coverageBefore.checkpoint, lastCompleteSuccessAt: coverageBefore.lastCompleteSuccessAt, lastAttempt: coverageBefore.lastAttempt });
    expect(errors).toEqual([]);
    expect(dialogs).toEqual([]);
    expect(external).toEqual([]);
  } finally { await context.close(); await client.close(); await mf.dispose(); }
});

test('sources: a delayed hints save keeps text typed meanwhile and never closes an editor reopened after cancel', async ({ browser }) => {
  const keys = await fixture(), token = await keys.token(), external = [];
  const mf = await runtime(keys.jwks, { extraBindings: { TEST_LOCAL_ASSERTION: JSON.stringify({ dashboard: token, mcp: token }) }, outboundService: request => {
    external.push(request.url); return new Response(null, { status: 503 });
  } });
  const base = String(await mf.ready);
  const ns = await mf.getDurableObjectNamespace('STORE'), stub = ns.get(ns.idFromName('supervisor-store-v1'));
  const context = await newContext(browser, { ...test.info().project.use, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': token, 'Accept-Language': 'en' } });
  const errors = [];
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === new URL(base).origin) return route.continue();
    external.push(route.request().url()); return route.abort();
  });
  const stored = async id => (await (await mf.dispatchFetch(new URL('/api/data.json', base), { headers: { 'Cf-Access-Jwt-Assertion': token } })).json()).sourceCoverage.find(row => row.id === id).hints;
  let page = null, gate = null, release = () => {};
  const hold = () => { let done; gate = { held: new Promise(resolve => { done = resolve; }) }; release = () => { gate = null; done(); }; };
  try {
    await stub.setSourceNow(T0);
    const created = await mf.dispatchFetch(new URL('/api/sources', base), { method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': token, 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'slack', name: 'Delayed workspace', hints: HINTS }) });
    expect(created.status).toBe(201);
    const { id } = (await created.json()).source;
    page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    // While a gate is held, each PATCH is recorded but reaches the server only on
    // release, so the stored hints show whether a save is still in flight. The page
    // route only falls back, so the context route is the one place that continues a
    // request and cleanup cannot hand an already continued request to it again.
    const patches = [];
    await page.route(url => url.pathname.startsWith('/api/sources/'), async route => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      patches.push(route.request().postDataJSON());
      if (gate) await gate.held;
      return route.fallback();
    });
    await page.addInitScript(() => localStorage.setItem('supervisor.locale', 'en'));
    await page.goto(base);
    const section = await openSources(page);
    await section.getByRole('button', { name: 'Delayed workspace', exact: true }).click();
    const detail = page.getByRole('region', { name: 'Check history: Delayed workspace' });
    const shown = detail.locator('.source-hints-text'), editor = detail.getByLabel('Retrieval hints', { exact: true });
    const save = detail.getByRole('button', { name: 'Save hints' }), status = section.getByRole('status');
    // Release the held save and let the dashboard finish handling its response, so
    // an editor that is still open afterwards was not merely not closed yet.
    const settle = async () => {
      // The emptied status is hidden and has no role, so clear it by its id.
      await page.locator('#source-status').evaluate(node => { node.textContent = ''; });
      release();
      await expect(status).toHaveText('Hints saved');
      await page.waitForTimeout(750);
    };

    // 1. Typing while the save is in flight: the typed text is kept and saved next.
    await detail.getByRole('button', { name: 'Edit hints: Delayed workspace' }).click();
    await editor.fill('First draft');
    hold();
    await save.click();
    await expect.poll(() => patches.length).toBe(1);
    await expect(save).toHaveAttribute('aria-disabled', 'true');
    expect(await stored(id)).toBe(HINTS);
    await editor.press('End');
    await editor.pressSequentially(' plus more');
    // A second submit during the save sends nothing (forced: the button is aria-disabled).
    await save.click({ force: true });
    await page.waitForTimeout(250);
    expect(patches).toHaveLength(1);
    await settle();
    expect(await stored(id)).toBe('First draft');
    await expect.poll(() => shown.evaluate(node => node.textContent)).toBe('First draft');
    await expect(editor).toHaveValue('First draft plus more');
    await expect(save).not.toHaveAttribute('aria-disabled');
    // The kept text is based on the hints just saved, so saving it is not a stale edit.
    await save.click();
    await expect(editor).toHaveCount(0);
    expect(patches[1]).toEqual({ hints: 'First draft plus more', expectedHints: 'First draft' });
    expect(await stored(id)).toBe('First draft plus more');

    // 2. Cancel and reopen while the save is in flight: the stale response neither
    // closes the new editor nor rebases it, so its save is checked against the
    // hints it was opened with.
    await detail.getByRole('button', { name: 'Edit hints: Delayed workspace' }).click();
    await editor.fill('Second draft');
    hold();
    await save.click();
    await expect.poll(() => patches.length).toBe(3);
    await detail.getByRole('button', { name: 'Cancel' }).click();
    await expect(editor).toHaveCount(0);
    await detail.getByRole('button', { name: 'Edit hints: Delayed workspace' }).click();
    await expect(editor).toHaveValue('First draft plus more');
    await editor.press('End');
    await editor.pressSequentially(' reopened');
    await settle();
    expect(await stored(id)).toBe('Second draft');
    await expect.poll(() => shown.evaluate(node => node.textContent)).toBe('Second draft');
    await expect(editor).toHaveValue('First draft plus more reopened');
    await expect(editor).toBeFocused();
    await save.click();
    await expect(status).toHaveText('The hints were changed elsewhere. Your text is kept; review the saved hints and save again to replace them.');
    await expect(editor).toHaveValue('First draft plus more reopened');
    expect(patches[3]).toEqual({ hints: 'First draft plus more reopened', expectedHints: 'First draft plus more' });
    expect(await stored(id)).toBe('Second draft');
    await save.click();
    await expect(status).toHaveText('Hints saved');
    await expect(editor).toHaveCount(0);
    expect(patches[4]).toEqual({ hints: 'First draft plus more reopened', expectedHints: 'Second draft' });
    expect(await stored(id)).toBe('First draft plus more reopened');
    expect(patches).toHaveLength(5);
    expect(errors).toEqual([]);
    expect(external).toEqual([]);
  } finally {
    // A failed step must not leave a save held: the context close would then wait
    // for it until the test timeout and hide the failing assertion.
    release();
    // Cleanup never throws over the error of the failing step.
    await page?.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
    await context.close().catch(() => {}); await mf.dispose();
  }
});

test('settings drawer: header entry replaces the dashboard registry; keyboard, Escape, close control and both locales on desktop and mobile', async ({ browser, browserName }) => {
  const keys = await fixture(), token = await keys.token(), external = [];
  const mf = await runtime(keys.jwks, { extraBindings: { TEST_LOCAL_ASSERTION: JSON.stringify({ dashboard: token, mcp: token }) }, outboundService: request => {
    external.push(request.url); return new Response(null, { status: 503 });
  } });
  const base = String(await mf.ready);
  const ns = await mf.getDurableObjectNamespace('STORE'), stub = ns.get(ns.idFromName('supervisor-store-v1'));
  const context = await newContext(browser, { ...test.info().project.use, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': token, 'Accept-Language': 'en' } });
  const errors = [];
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === new URL(base).origin) return route.continue();
    external.push(route.request().url()); return route.abort();
  });
  // Safari reaches buttons with Alt+Tab (same convention as footer.spec.mjs); Chromium uses Tab.
  const tab = page => page.keyboard.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
  try {
    await stub.setSourceNow(T0);
    const created = await mf.dispatchFetch(new URL('/api/sources', base), { method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': token, 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'slack', name: 'Drawer workspace', hints: 'Pinned messages only.' }) });
    expect(created.status).toBe(201);
    const { id } = (await created.json()).source;
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => localStorage.setItem('supervisor.locale', 'en'));
    await page.goto(base);
    const viewport = page.viewportSize();
    const settings = page.locator('.top-bar').getByRole('button', { name: 'Settings', exact: true });
    const drawer = page.getByRole('dialog', { name: 'Settings', exact: true });

    // The main dashboard no longer shows the registry; Settings is a visible header entry.
    await expect(settings).toBeVisible();
    // Icon-only gear: no visible label; the localized name comes from aria-label and title.
    await expectSettingsGear(page, 'Settings');
    await expect(settings).toHaveAttribute('aria-haspopup', 'dialog');
    await expect(drawer).toBeHidden();
    await expect(page.locator('main #sources, main .source-list, main .source-form')).toHaveCount(0);
    await expect(page.locator('.source-item')).toHaveCount(1);
    await expect(page.locator('.source-item')).toBeHidden();
    const bar = await page.locator('.top-bar').boundingBox(), button = await settings.boundingBox();
    expect(button.height).toBeGreaterThanOrEqual(44);
    expect(button.x + button.width).toBeLessThanOrEqual(viewport.width);
    expect(button.y + button.height).toBeLessThanOrEqual(bar.y + bar.height);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no horizontal overflow').toBe(true);

    // Keyboard: Settings opens a right-side drawer with focus on its visible close control.
    await settings.focus();
    await page.keyboard.press('Enter');
    await expect(drawer).toBeVisible();
    const close = drawer.getByRole('button', { name: 'Close settings', exact: true });
    await expect(close).toBeVisible();
    await expect(close).toBeFocused();
    const panel = await drawer.boundingBox();
    expect(Math.abs(panel.x + panel.width - viewport.width)).toBeLessThanOrEqual(1);
    expect(panel.y).toBeLessThanOrEqual(1);
    expect(panel.height).toBeGreaterThanOrEqual(viewport.height - 1);
    if (viewport.width > 650) expect(panel.width).toBeLessThan(viewport.width);
    else expect(panel.width).toBeGreaterThanOrEqual(viewport.width - 1);
    const section = drawer.getByRole('region', { name: 'Sources', exact: true });
    await expect(section.getByRole('heading', { name: 'Sources', exact: true })).toBeVisible();
    // The drawer is modal: the page behind it cannot be reached with Tab.
    await tab(page);
    await expect(section.getByLabel('Show disabled sources')).toBeFocused();
    expect(await page.evaluate(() => document.querySelector('main').contains(document.activeElement))).toBe(false);
    expect(await page.evaluate(() => getComputedStyle(document.body).overflow)).toBe('hidden');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no horizontal overflow').toBe(true);
    expect(await drawer.evaluate(node => node.scrollWidth <= node.clientWidth), 'drawer has no horizontal overflow').toBe(true);

    // Rows, check history with retrieval hints, interval and management controls with their existing IDs.
    const item = section.locator('.source-item').filter({ has: page.getByRole('button', { name: 'Drawer workspace', exact: true }) });
    await expect(item).toHaveAttribute('data-source-id', id);
    await item.getByRole('button', { name: 'Drawer workspace', exact: true }).click();
    const detail = section.getByRole('region', { name: 'Check history: Drawer workspace' });
    await expect(detail.locator('.source-hints-text')).toHaveText('Pinned messages only.');
    await expect(detail).toContainText('No check attempts recorded.');
    await expect(item.getByLabel('Check interval: Drawer workspace')).toBeVisible();
    await expect(item.getByRole('button', { name: 'Disable: Drawer workspace' })).toBeVisible();
    await expect(section.getByRole('button', { name: 'Add source' })).toBeVisible();
    await screenshot(page, { path: test.info().outputPath('settings-drawer.png') });

    // Escape in the delete confirmation closes only the confirmation and keeps the drawer open.
    await item.getByRole('button', { name: 'Delete: Drawer workspace' }).click();
    const confirm = page.getByRole('dialog', { name: 'Delete source?' });
    await expect(confirm).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(confirm).toBeHidden();
    await expect(drawer).toBeVisible();
    await expect(item.getByRole('button', { name: 'Delete: Drawer workspace' })).toBeFocused();

    // Escape closes the drawer and returns focus to Settings.
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
    await expect(settings).toBeFocused();
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.body).overflow)).not.toBe('hidden');

    // The visible close control does the same; the drawer keeps its expanded state.
    await settings.click();
    await expect(close).toBeFocused();
    await expect(detail).toBeVisible();
    await close.click();
    await expect(drawer).toBeHidden();
    await expect(settings).toBeFocused();

    // On desktop, a click on the backdrop beside the drawer also closes it.
    if (viewport.width > 650) {
      await settings.click();
      await expect(drawer).toBeVisible();
      await page.mouse.click(20, viewport.height / 2);
      await expect(drawer).toBeHidden();
      await expect(settings).toBeFocused();
    }

    // Czech labels: the existing source labels plus the Settings entry and its close control.
    await page.locator('#locale').selectOption('cs');
    const nastaveni = await expectSettingsGear(page, 'Nastavení');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no horizontal overflow').toBe(true);
    await nastaveni.click();
    const csDrawer = page.getByRole('dialog', { name: 'Nastavení', exact: true });
    await expect(csDrawer.getByRole('button', { name: 'Zavřít nastavení', exact: true })).toBeFocused();
    await expect(csDrawer.getByRole('region', { name: 'Zdroje', exact: true })).toContainText('Drawer workspace');
    await page.keyboard.press('Escape');
    await expect(csDrawer).toBeHidden();
    await expect(nastaveni).toBeFocused();
    expect(errors).toEqual([]);
    expect(external).toEqual([]);
  } finally { await context.close(); await mf.dispose(); }
});

test('sources: an agent creates, retries, edits, disables and re-enables a source over MCP and the Settings drawer shows each change', async ({ browser }) => {
  const keys = await fixture(), token = await keys.token(), external = [];
  const mf = await runtime(keys.jwks, { extraBindings: { TEST_LOCAL_ASSERTION: JSON.stringify({ dashboard: token, mcp: token }) }, outboundService: request => {
    external.push(request.url); return new Response(null, { status: 503 });
  } });
  const base = String(await mf.ready);
  const ns = await mf.getDurableObjectNamespace('STORE'), stub = ns.get(ns.idFromName('supervisor-store-v1'));
  const client = new Client({ name: 'sources-agent-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), { requestInit: { headers: { 'Cf-Access-Jwt-Assertion': token } } }));
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    return { failed: result.isError === true, value: JSON.parse(result.content[0].text) };
  };
  const context = await newContext(browser, { ...test.info().project.use, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': token, 'Accept-Language': 'en' } });
  const errors = [];
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === new URL(base).origin) return route.continue();
    external.push(route.request().url()); return route.abort();
  });
  let page, release = () => {}, held = null;
  try {
    await stub.setSourceNow(T0);
    page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => localStorage.setItem('supervisor.locale', 'en'));
    await page.goto(base);
    const section = await openSources(page);
    await expect(section).toContainText('No sources yet.');
    const item = section.locator('.source-item').filter({ has: page.getByRole('button', { name: 'Agent workspace', exact: true }) });

    // Create, then retry: one row in MCP and in the drawer.
    const args = { type: 'slack', name: 'Agent workspace', key: 'agent-workspace-key' };
    const created = await call('create_source', args);
    expect(created.value).toMatchObject({ created: true, source: { ...args, rev: 1 } });
    const id = created.value.source.id;
    await expect(item).toHaveCount(1);
    expect((await call('create_source', args)).value).toEqual({ created: false, source: created.value.source });
    await page.reload();
    const reopened = await openSources(page);
    await expect(reopened.locator('.source-item')).toHaveCount(1);
    await expect(item.locator('.source-interval dd')).toHaveText('Every check');

    // Hints and interval edited by the agent appear in the drawer.
    const edited = await call('update_source', { sourceId: id, expectedRev: 1, hints: HINTS, checkIntervalMinutes: 1440 });
    expect(edited.value.source).toMatchObject({ id, rev: 2, hints: HINTS, checkIntervalMinutes: 1440 });
    await expect(item.locator('.source-interval dd')).toHaveText('Daily');
    await item.getByRole('button', { name: 'Agent workspace', exact: true }).click();
    const shownHints = page.getByRole('region', { name: 'Check history: Agent workspace' }).locator('.source-hints-text');
    await expect(shownHints).toHaveCount(1);
    expect(await shownHints.evaluate(node => node.textContent)).toBe(HINTS);

    // Disabled by the agent: hidden by default, shown as disabled on request, skipped by the check.
    expect((await call('update_source', { sourceId: id, expectedRev: 2, enabled: false })).value.source).toMatchObject({ enabled: false, rev: 3 });
    await expect(item).toHaveCount(0);
    expect((await call('list_sources', {})).value.sources).toEqual([]);
    await reopened.getByLabel('Show disabled sources').check();
    await expect(item.locator('.source-disabled')).toHaveText('Disabled');

    // Settings PATCHes are recorded; while a gate is held they reach the server only on release.
    // The page route only falls back, so the context route is the one place that continues a
    // request and cleanup cannot hand an already continued request to it again.
    const patches = [];
    await page.route(url => url.pathname.startsWith('/api/sources/'), async route => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      patches.push(route.request().postDataJSON());
      if (held) await held;
      return route.fallback();
    });
    const hold = () => { held = new Promise(resolve => { release = () => { held = null; resolve(); }; }); };

    // Re-enabled by the agent; a stale write after a Settings edit loses nothing.
    expect((await call('update_source', { sourceId: id, expectedRev: 3, enabled: true })).value.source).toMatchObject({ enabled: true, rev: 4 });
    await expect(item.locator('.source-disabled')).toHaveCount(0);
    const interval = item.getByLabel('Check interval: Agent workspace'), status = reopened.getByRole('status');
    await interval.selectOption({ label: 'Every hour' });
    await expect(status).toHaveText('Check interval saved');
    // Settings sent the revision it displayed.
    expect(patches).toEqual([{ checkIntervalMinutes: 60, expectedRev: 4 }]);
    expect(await call('update_source', { sourceId: id, expectedRev: 4, checkIntervalMinutes: 10080 })).toEqual({ failed: true, value: { error: 'source_conflict' } });
    expect((await call('list_sources', { includeNotDue: true })).value.sources[0]).toMatchObject({ id, rev: 5, checkIntervalMinutes: 60, hints: HINTS, enabled: true });
    await expect(item.locator('.source-interval dd')).toHaveText('Every hour');

    // A delayed Settings edit after a newer MCP edit: Settings reports the conflict,
    // shows the refreshed source and the newer MCP value survives.
    hold();
    await interval.selectOption({ label: 'Every 6 hours' });
    await expect.poll(() => patches.length).toBe(2);
    expect(patches[1]).toEqual({ checkIntervalMinutes: 360, expectedRev: 5 });
    expect((await call('update_source', { sourceId: id, expectedRev: 5, checkIntervalMinutes: 10080 })).value.source).toMatchObject({ rev: 6, checkIntervalMinutes: 10080 });
    release();
    await expect(status).toHaveText('This source was changed elsewhere, so nothing was saved. The current settings are shown; make the change again if it is still needed.');
    await expect(item.locator('.source-interval dd')).toHaveText('Weekly');
    await expect(interval).toHaveValue('10080');
    expect((await call('list_sources', { includeNotDue: true })).value.sources[0]).toMatchObject({ id, rev: 6, checkIntervalMinutes: 10080, enabled: true });

    // The same for a delayed disable: the source stays enabled with the agent's newer hints.
    hold();
    await item.getByRole('button', { name: 'Disable: Agent workspace' }).click();
    await expect.poll(() => patches.length).toBe(3);
    expect(patches[2]).toEqual({ enabled: false, expectedRev: 6 });
    expect((await call('update_source', { sourceId: id, expectedRev: 6, hints: 'Newer agent hints.' })).value.source).toMatchObject({ rev: 7, hints: 'Newer agent hints.' });
    release();
    await expect(status).toHaveText('This source was changed elsewhere, so nothing was saved. The current settings are shown; make the change again if it is still needed.');
    await expect.poll(() => shownHints.evaluate(node => node.textContent)).toBe('Newer agent hints.');
    await expect(item.getByRole('button', { name: 'Disable: Agent workspace' })).toBeVisible();
    expect((await call('list_sources', { includeNotDue: true })).value.sources[0]).toMatchObject({ id, rev: 7, enabled: true, checkIntervalMinutes: 10080, hints: 'Newer agent hints.' });
    // Made again on the refreshed source, the edit applies.
    await item.getByRole('button', { name: 'Disable: Agent workspace' }).click();
    await expect(status).toHaveText('Source disabled');
    expect(patches[3]).toEqual({ enabled: false, expectedRev: 7 });
    expect((await call('list_sources', { includeDisabled: true, includeNotDue: true })).value.sources[0]).toMatchObject({ id, rev: 8, enabled: false, hints: 'Newer agent hints.' });
    expect(errors).toEqual([]);
    expect(external).toEqual([]);
  } finally {
    release();
    await page?.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
    await context.close().catch(() => {}); await client.close(); await mf.dispose();
  }
});

test('sources: linked task count and filtered task list for an enabled, a disabled and a deleted source, and tasks without a source link, in English and Czech', async ({ browser }) => {
  const keys = await fixture(), token = await keys.token(), external = [];
  const mf = await runtime(keys.jwks, { extraBindings: { TEST_LOCAL_ASSERTION: JSON.stringify({ dashboard: token, mcp: token }) }, outboundService: request => {
    external.push(request.url); return new Response(null, { status: 503 });
  } });
  const base = String(await mf.ready);
  const ns = await mf.getDurableObjectNamespace('STORE'), stub = ns.get(ns.idFromName('supervisor-store-v1'));
  const client = new Client({ name: 'sources-tasks-browser-test', version: '1' });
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
    const alpha = (await tool('create_source', { type: 'slack', name: 'Alpha workspace', key: 'alpha-workspace-key' })).source;
    const beta = (await tool('create_source', { type: 'email', name: 'Beta inbox', key: 'beta-inbox-key' })).source;
    const task = async (id, patch) => (await tool('upsert_record', { id, expectedRev: 0, patch: { name: id, ...patch } }));
    const origin = n => ({ type: 'slack', name: 'Alpha workspace', account: 'example:account', item: `example:item-${n}`, url: `https://example.invalid/items/${n}` });
    const linked = [
      await task('coverage:alpha-open', { state: 'running', sourceId: alpha.id, origin: origin(1) }),
      await task('coverage:alpha-done', { state: 'done', sourceId: alpha.id, origin: origin(2) }),
      await task('coverage:beta-open', { state: 'review', sourceId: beta.id }),
      await task('coverage:beta-done', { state: 'done', sourceId: beta.id }),
    ];
    // Tasks without a link, like tasks created before the registry.
    await task('coverage:legacy-open', { state: 'running' });
    await task('coverage:legacy-done', { state: 'done' });

    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => localStorage.setItem('supervisor.locale', 'en'));
    await page.goto(base);
    const rows = page.locator('#rows tr');
    const shown = () => rows.evaluateAll(nodes => nodes.map(node => node.dataset.recordId).sort());
    const noOverflow = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no horizontal overflow').toBe(true);
    const settings = page.locator('.top-bar').getByRole('button', { name: 'Settings', exact: true });
    const drawer = page.getByRole('dialog', { name: 'Settings', exact: true });
    const section = drawer.getByRole('region', { name: 'Sources', exact: true });
    const item = name => section.locator('.source-item').filter({ has: page.getByRole('button', { name, exact: true }) });
    const withoutSource = page.getByLabel('Without source link');
    const sourceFilter = page.getByRole('group', { name: 'Filter by source' });
    await expect(rows).toHaveCount(3);

    // Tasks without a source link: counted under the current filters and filtered to.
    await expect(page.locator('#without-source-count')).toHaveText('1');
    await withoutSource.check();
    await expect.poll(shown).toEqual(['coverage:legacy-open']);
    expect(new URL(page.url()).searchParams.get('source')).toBe('none');
    await page.locator('#include-done').check();
    await expect(page.locator('#without-source-count')).toHaveText('2');
    await expect.poll(shown).toEqual(['coverage:legacy-done', 'coverage:legacy-open']);
    await noOverflow();
    await screenshot(page, { path: test.info().outputPath('without-source-link.png'), fullPage: true });
    await withoutSource.uncheck();
    await page.locator('#include-done').uncheck();
    await expect(rows).toHaveCount(3);
    expect(new URL(page.url()).searchParams.has('source')).toBe(false);

    // Enabled source: the detail shows its linked task count and opens the filtered list (open and completed).
    await settings.click();
    await item('Alpha workspace').getByRole('button', { name: 'Alpha workspace', exact: true }).click();
    const alphaDetail = section.getByRole('region', { name: 'Check history: Alpha workspace' });
    await expect(alphaDetail.locator('.source-task-summary')).toHaveText('Linked tasks: 2');
    await alphaDetail.getByRole('button', { name: 'Show tasks: Alpha workspace', exact: true }).click();
    await expect(drawer).toBeHidden();
    await expect.poll(shown).toEqual(['coverage:alpha-done', 'coverage:alpha-open']);
    await expect(sourceFilter).toBeVisible();
    await expect(sourceFilter.locator('#source-filter-active')).toHaveText('Source: Alpha workspace');
    await expect(page.locator('#records')).toBeFocused();
    expect(new URL(page.url()).searchParams.get('source')).toBe(alpha.id);
    await expect(withoutSource).not.toBeChecked();
    await noOverflow();
    await screenshot(page, { path: test.info().outputPath('source-tasks.png'), fullPage: true });
    await sourceFilter.getByRole('button', { name: 'Show all tasks', exact: true }).click();
    await expect(sourceFilter).toBeHidden();
    await expect(rows).toHaveCount(6);

    // Disabled source: the detail and its filtered list stay; no task changes.
    await tool('update_source', { sourceId: beta.id, expectedRev: beta.rev, enabled: false });
    await settings.click();
    await section.getByLabel('Show disabled sources').check();
    await item('Beta inbox').getByRole('button', { name: 'Beta inbox', exact: true }).click();
    const betaDetail = section.getByRole('region', { name: 'Check history: Beta inbox' });
    await expect(betaDetail.locator('.source-task-summary')).toHaveText('Linked tasks: 2');
    await betaDetail.getByRole('button', { name: 'Show tasks: Beta inbox', exact: true }).click();
    await expect(drawer).toBeHidden();
    await expect.poll(shown).toEqual(['coverage:beta-done', 'coverage:beta-open']);
    await expect(sourceFilter.locator('#source-filter-active')).toHaveText('Source: Beta inbox (disabled)');

    // Deleted source: the filtered list stays, and Settings keeps its count and the way to it.
    const removed = await mf.dispatchFetch(new URL(`/api/sources/${beta.id}`, base), { method: 'DELETE', headers: { 'Cf-Access-Jwt-Assertion': token, 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: true }) });
    expect(removed.status).toBe(200);
    await expect(sourceFilter.locator('#source-filter-active')).toHaveText('Source: Deleted source: Beta inbox');
    await expect.poll(shown).toEqual(['coverage:beta-done', 'coverage:beta-open']);
    for (const before of linked) expect(await tool('get_record', { id: before.id })).toEqual(before);
    expect((await tool('list_records', { sourceId: beta.id })).map(record => record.id)).toEqual(['coverage:beta-done', 'coverage:beta-open']);
    await sourceFilter.getByRole('button', { name: 'Show all tasks', exact: true }).click();
    await settings.click();
    await expect(item('Beta inbox')).toHaveCount(0);
    const deleted = section.getByRole('group', { name: 'Deleted source: Beta inbox', exact: true });
    await expect(deleted).toContainText('Deleted');
    await expect(deleted.locator('.source-task-summary')).toHaveText('Linked tasks: 2');
    expect(await drawer.evaluate(node => node.scrollWidth <= node.clientWidth), 'drawer has no horizontal overflow').toBe(true);
    await deleted.getByRole('button', { name: 'Show tasks: Beta inbox', exact: true }).click();
    await expect(drawer).toBeHidden();
    await expect.poll(shown).toEqual(['coverage:beta-done', 'coverage:beta-open']);

    // The filter survives a reload; then the Czech labels.
    await page.reload();
    await expect.poll(shown).toEqual(['coverage:beta-done', 'coverage:beta-open']);
    await page.locator('#locale').selectOption('cs');
    await expect(page.getByLabel('Bez vazby na zdroj')).toBeVisible();
    const csFilter = page.getByRole('group', { name: 'Filtr podle zdroje' });
    await expect(csFilter.locator('#source-filter-active')).toHaveText('Zdroj: Smazaný zdroj: Beta inbox');
    await expect(csFilter.getByRole('button', { name: 'Zobrazit všechny úkoly', exact: true })).toBeVisible();
    await noOverflow();
    await page.locator('.top-bar').getByRole('button', { name: 'Nastavení', exact: true }).click();
    const csSection = page.getByRole('dialog', { name: 'Nastavení', exact: true }).getByRole('region', { name: 'Zdroje', exact: true });
    const csDeleted = csSection.getByRole('group', { name: 'Smazaný zdroj: Beta inbox', exact: true });
    await expect(csDeleted.locator('.source-task-summary')).toHaveText('Navázané úkoly: 2');
    await expect(csSection.getByText('Smazané zdroje', { exact: true })).toBeVisible();
    await csDeleted.getByRole('button', { name: 'Zobrazit úkoly: Beta inbox', exact: true }).click();
    await expect.poll(shown).toEqual(['coverage:beta-done', 'coverage:beta-open']);
    await csFilter.getByRole('button', { name: 'Zobrazit všechny úkoly', exact: true }).click();
    await expect(page.locator('#without-source-count')).toHaveText('2');

    // The last linked tasks are unlinked explicitly: the deleted source keeps its
    // detail with a zero count and its (now empty) filtered list, in Czech and English.
    for (const id of ['coverage:beta-open', 'coverage:beta-done']) {
      const current = await tool('get_record', { id });
      await tool('upsert_record', { id, expectedRev: current.rev, patch: { sourceId: null } });
    }
    // Completed tasks are still included: two legacy and two formerly linked tasks.
    await expect(page.locator('#without-source-count')).toHaveText('4');
    await page.locator('.top-bar').getByRole('button', { name: 'Nastavení', exact: true }).click();
    await expect(csDeleted.locator('.source-task-summary')).toHaveText('Navázané úkoly: 0');
    await csDeleted.getByRole('button', { name: 'Zobrazit úkoly: Beta inbox', exact: true }).click();
    await expect(csFilter.locator('#source-filter-active')).toHaveText('Zdroj: Smazaný zdroj: Beta inbox');
    await expect(rows).toHaveCount(0);
    expect(new URL(page.url()).searchParams.get('source')).toBe(beta.id);
    await page.locator('#locale').selectOption('en');
    await expect(sourceFilter.locator('#source-filter-active')).toHaveText('Source: Deleted source: Beta inbox');
    await settings.click();
    await expect(section.getByText('Deleted sources', { exact: true })).toBeVisible();
    await expect(deleted.locator('.source-task-summary')).toHaveText('Linked tasks: 0');
    expect(await drawer.evaluate(node => node.scrollWidth <= node.clientWidth), 'drawer has no horizontal overflow').toBe(true);
    await screenshot(page, { path: test.info().outputPath('deleted-source-zero.png'), fullPage: true });
    // The view survives a reload with no linked task left.
    await page.reload();
    await expect(sourceFilter.locator('#source-filter-active')).toHaveText('Source: Deleted source: Beta inbox');
    await expect(rows).toHaveCount(0);
    await settings.click();
    await expect(deleted.locator('.source-task-summary')).toHaveText('Linked tasks: 0');
    expect(errors).toEqual([]);
    expect(external).toEqual([]);
  } finally { await context.close(); await client.close(); await mf.dispose(); }
});
