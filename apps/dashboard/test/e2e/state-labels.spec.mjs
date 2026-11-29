import { test, expect, newContext, screenshot } from './proof.mjs';
import { fixture, actor } from '../../../worker/test/fixture.mjs';
import { runtime } from '../../../worker/test/runtime.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

let mf, base, token, client;
const legacy = 'Legacy check by example-owner via sample source';
const result = 'Sample result <img src=x onerror="window.__unsafeCheck=true">';
test.beforeAll(async () => {
  const keys = await fixture(); token = await keys.token();
  mf = await runtime(keys.jwks); base = String(await mf.ready);
  client = new Client({ name: 'state-label-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), { requestInit: { headers: { 'Cf-Access-Jwt-Assertion': token } } }));
  for (const [id, state] of [['running-a', 'running'], ['running-b', 'running'], ['review', 'review'], ['legacy', 'running'], ['unknown', 'awaiting_external_review']]) {
    const write = await client.callTool({ name: 'upsert_record', arguments: { id: `state:${id}`, expectedRev: 0, patch: { name: `Sample ${id}`, state, stateLabel: legacy } } });
    expect(write.isError).toBeFalsy();
    if (id !== 'legacy') {
      const check = await client.callTool({ name: 'check_record', arguments: { id: `state:${id}`, expectedRev: 1, source: 'slack', result } });
      expect(check.isError).toBeFalsy();
    }
  }
});
test.afterAll(async () => { await client?.close(); await mf?.dispose(); });

for (const locale of ['en', 'cs']) test(`${locale}: lifecycle options, badges, legacy deep links and separate check details`, async ({ browser }) => {
  const context = await newContext(browser, { ...test.info().project.use, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': token, 'Accept-Language': locale } });
  try {
    const page = await context.newPage();
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    // This pre-existing link uses the unchanged lifecycle key.
    await page.goto(`${base}?state=running`);
    await page.locator('#locale').selectOption(locale);
    const running = locale === 'en' ? 'Running' : 'Rozpracováno';
    const review = locale === 'en' ? 'Review' : 'Ke kontrole';
    const claim = locale === 'en' ? `Checked — claimed by ${actor} via slack` : `Zkontrolováno — tvrzení od ${actor} přes slack`;
    const resultText = (locale === 'en' ? 'Result: ' : 'Výsledek: ') + result;
    const states = page.locator('#state');
    await expect(states).toHaveValue('running');
    expect(new URL(page.url()).searchParams.get('state')).toBe('running');
    const options = await states.locator('option').evaluateAll(nodes => nodes.map(node => [node.value, node.textContent]));
    expect(Object.fromEntries(options)).toEqual({ '': locale === 'en' ? 'All states' : 'Všechny stavy', running, review, awaiting_external_review: 'Awaiting external review' });
    expect(options).toHaveLength(4);
    await expect(page.locator('#rows tr')).toHaveCount(3);
    expect(await page.locator('#rows tr').evaluateAll(rows => rows.map(row => row.dataset.recordId).sort())).toEqual(['state:legacy', 'state:running-a', 'state:running-b']);
    const row = page.locator('[data-record-id="state:running-a"]');
    await expect(row.locator('.state-running')).toHaveText(running);
    await screenshot(page, { path: test.info().outputPath(`states-${locale}.png`), fullPage: true });
    await row.getByRole('button', { name: 'Sample running-a', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.locator('.state-running')).toHaveText(running);
    const checked = dialog.locator('.record-metadata > div').filter({ has: page.locator('dt', { hasText: locale === 'en' ? 'Last checked' : 'Poslední kontrola' }) });
    await expect(checked).toContainText(claim);
    await expect(checked).toContainText(resultText);
    await expect(checked).toContainText(legacy);
    await expect(dialog.locator('img')).toHaveCount(0);
    expect(await page.evaluate(() => window.__unsafeCheck)).toBeUndefined();
    await screenshot(page, { path: test.info().outputPath(`state-detail-${locale}.png`), fullPage: true });
    await dialog.getByRole('button', { name: locale === 'en' ? 'Close details' : 'Zavřít detail' }).click();
    await page.getByRole('button', { name: 'Sample legacy', exact: true }).click();
    await expect(dialog).toContainText(legacy);
    await dialog.getByRole('button', { name: locale === 'en' ? 'Close details' : 'Zavřít detail' }).click();
    await states.selectOption('review');
    await expect(page.locator('#rows tr')).toHaveCount(1);
    await expect(page.locator('[data-record-id="state:review"] .state-review')).toHaveText(review);
    await page.reload();
    await expect(states).toHaveValue('review');
    await expect(page.locator('#rows tr')).toHaveCount(1);
    await page.locator('#locale').selectOption(locale === 'en' ? 'cs' : 'en');
    await expect(states).toHaveValue('review');
    await expect(states.locator('option[value="review"]')).toHaveText(locale === 'en' ? 'Ke kontrole' : 'Review');
    await states.selectOption('awaiting_external_review');
    await expect(page.locator('#rows tr')).toHaveCount(1);
    await expect(page.locator('.state-awaiting_external_review')).toHaveText('Awaiting external review');
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});
