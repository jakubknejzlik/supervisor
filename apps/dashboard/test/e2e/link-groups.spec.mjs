import { test, expect, newContext, screenshot } from './proof.mjs';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixture } from '../../../worker/test/fixture.mjs';
import { runtime } from '../../../worker/test/runtime.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

let mf, base, token, client;
const custom = 'Reports <img src=x onerror="window.__unsafe=true">';
const link = (label, path) => ({ label, url: `https://example.com/${path}` });
const groups = {
  slack: [link('Discussion', 'thread')], changes: [link('Change', 'change')],
  [custom]: [link('Results', 'report'), link('More results', 'report/2')],
  preview: [link('Test environment', 'preview')], issues: [link('Tracked issue', 'issue')],
  other: [link('Source', 'source')], 'Empty report': [],
};
test.beforeAll(async () => {
  const keys = await fixture(); token = await keys.token();
  mf = await runtime(keys.jwks); base = String(await mf.ready);
  client = new Client({ name: 'link-group-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), { requestInit: { headers: { 'Cf-Access-Jwt-Assertion': token } } }));
  for (const [id, patch] of [
    ['groups', { name: 'Named groups', links: groups, nextAction: { label: 'Review supplied evidence', links: {
      Slack: { state: 'linked', items: [link('Review discussion', 'review')] },
      'QA report': { state: 'missing', items: [link('Must stay missing', 'missing')] },
      Approval: { state: 'not_relevant' }, 'Agent state': { state: 'queued' },
    } } }],
    ['no-action', { name: 'Without next action', links: { issues: groups.issues, preview: groups.preview, Empty: [] } }],
    ['single', { name: 'Single group', links: { slack: groups.slack } }],
    ['legacy', { name: 'Legacy explicit action', links: { slack: [], changes: [], preview: [], issues: [], other: [] }, nextAction: { label: 'Legacy review', links: {
      issue: { state: 'linked', items: groups.issues }, change: { state: 'missing' },
      preview: { state: 'linked', items: [groups.preview[0], { ...link('Verified preview', 'verified'), revisionVerified: true }] },
      Slack: { state: 'linked', items: groups.slack },
    } } }],
  ]) {
    const write = await client.callTool({ name: 'upsert_record', arguments: { id: `links:${id}`, expectedRev: 0, patch: { agent: 'Agent A', state: 'running', nextStep: 'Review evidence asynchronously', ...patch } } });
    expect(write.isError).toBeFalsy();
  }
});
test.afterAll(async () => { await client?.close(); await mf?.dispose(); });

for (const locale of ['en', 'cs']) test(`${locale}: named groups have distinct headings and only explicit next-action evidence`, async ({ browser }) => {
  const context = await newContext(browser, { ...test.info().project.use, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': token, 'Accept-Language': locale } });
  try {
    const page = await context.newPage();
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    // Simulate a pre-validation stored snapshot: unsafe-only groups stay out of the table.
    await page.route('**/api/data.json', async route => {
      const response = await route.fetch(); const snapshot = await response.json();
      snapshot.records.find(record => record.id === 'links:groups').links.Unsafe = [{ label: 'HTTP', url: 'http://example.com/unsafe' }];
      await route.fulfill({ response, json: snapshot });
    });
    await page.goto(base);
    await page.locator('#locale').selectOption(locale);
    const missing = locale === 'en' ? 'Not recorded' : 'Nedoloženo';
    const notRelevant = locale === 'en' ? 'Not relevant' : 'Není relevantní';
    const slack = locale === 'en' ? 'Slack threads' : 'Slack vlákna';
    const tickets = locale === 'en' ? 'Tickets' : 'Požadavky';
    const other = locale === 'en' ? 'Other sources' : 'Další zdroje';
    const row = page.locator('[data-record-id="links:groups"]');
    const shortcuts = row.locator('.record-link-groups');
    await expect(shortcuts.locator('a')).toHaveText([slack, 'PR / MR', custom]);
    await expect(shortcuts.getByRole('button')).toHaveText('+3');
    await expect(shortcuts).not.toContainText('Empty report');
    await expect(shortcuts).not.toContainText('Unsafe');
    await expect(row.locator('.review-links li')).toHaveText([
      'Slack: Review discussion', `QA report: ${missing}`, `Approval: ${notRelevant}`, 'Agent state: queued',
    ]);
    await expect(row.locator('.review-links a')).toHaveCount(1);
    const noAction = page.locator('[data-record-id="links:no-action"]');
    await expect(noAction.locator('.owner-action')).toHaveCount(0);
    await expect(noAction.locator('.record-link-groups a')).toHaveText([tickets, 'Preview / test']);
    const legacyRow = page.locator('[data-record-id="links:legacy"]');
    await expect(legacyRow.locator('.record-link-groups a')).toHaveCount(0);
    const single = page.locator('[data-record-id="links:single"] .record-link-groups');
    await expect(single.locator('a')).toHaveText([slack]);
    await expect(single.getByRole('button')).toHaveCount(0);
    // Shortcuts stack one per line, left-aligned inside the Links cell, with the +N button last.
    const layout = list => list.evaluate(node => {
      const cell = node.closest('td'), style = getComputedStyle(cell), box = cell.getBoundingClientRect();
      const content = { left: box.left + parseFloat(style.paddingLeft), right: box.right - parseFloat(style.paddingRight) };
      return { content, height: node.getBoundingClientRect().height, items: [...node.children].map(child => {
        const rect = child.getBoundingClientRect();
        return { tag: child.tagName, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom,
          ellipsis: getComputedStyle(child).textOverflow === 'ellipsis', truncated: child.scrollWidth > child.clientWidth };
      }) };
    });
    const original = page.viewportSize();
    const widths = test.info().project.name === 'desktop' ? [1440, 1050, 390] : [original.width];
    for (const width of widths) {
      if (width !== original.width) await page.setViewportSize({ width, height: original.height });
      const { content, items } = await layout(shortcuts);
      expect(items.map(item => item.tag), `${width}px order`).toEqual(['A', 'A', 'A', 'BUTTON']);
      for (const [index, item] of items.entries()) {
        expect(Math.abs(item.left - content.left), `${width}px item ${index} left edge`).toBeLessThanOrEqual(0.5);
        expect(item.right, `${width}px item ${index} stays inside the cell`).toBeLessThanOrEqual(content.right + 0.5);
        if (index) {
          const gap = item.top - items[index - 1].bottom;
          expect(gap, `${width}px item ${index} sits below the previous one`).toBeGreaterThanOrEqual(3);
          expect(gap, `${width}px item ${index} small vertical gap`).toBeLessThanOrEqual(5);
        }
      }
      if (width >= 1050) {
        // The long custom group name is cut with an ellipsis instead of widening the column.
        expect(items[2].ellipsis, `${width}px custom group ellipsis`).toBe(true);
        expect(items[2].truncated, `${width}px custom group truncated`).toBe(true);
      }
      const one = await layout(single);
      expect(one.items).toHaveLength(1);
      expect(one.height, `${width}px single group is one line`).toBeLessThanOrEqual(26);
      expect((await layout(legacyRow.locator('.record-link-groups'))).height, `${width}px no groups adds nothing`).toBe(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}px horizontal overflow`).toBe(true);
    }
    const screenshots = join(tmpdir(), 'supervisor-link-groups');
    mkdirSync(screenshots, { recursive: true });
    const prefix = join(screenshots, `${locale}-${test.info().project.name}`);
    const desktop = test.info().project.name === 'desktop';
    if (desktop) await page.setViewportSize({ width: 1440, height: original.height });
    await screenshot(page, { path: `${prefix}-table.png`, fullPage: true });
    if (desktop) await page.setViewportSize(original);
    await shortcuts.getByRole('button').click();
    const dialog = page.getByRole('dialog');
    const sources = dialog.locator('section').filter({ has: page.locator('h3', { hasText: locale === 'en' ? 'Links and evidence' : 'Odkazy a důkazy' }) });
    await expect(sources.locator('h4')).toHaveText([slack, 'PR / MR', custom, 'Preview / test', tickets, other, 'Empty report', 'Unsafe']);
    const ticketHeading = sources.getByRole('heading', { name: tickets, exact: true });
    const otherHeading = sources.getByRole('heading', { name: other, exact: true });
    await expect(ticketHeading).toHaveCount(1);
    await expect(otherHeading).toHaveCount(1);
    expect(await ticketHeading.textContent()).not.toBe(await otherHeading.textContent());
    await expect(sources.locator('a')).toHaveCount(7);
    await expect(sources.locator('.missing')).toHaveText([missing, missing]);
    await expect(dialog.locator('img')).toHaveCount(0);
    expect(await page.evaluate(() => window.__unsafe)).toBeUndefined();
    await expect(dialog.locator('.review-links li')).toHaveText([
      'Slack: Review discussion', `QA report: ${missing}`, `Approval: ${notRelevant}`, 'Agent state: queued',
    ]);
    await sources.scrollIntoViewIfNeeded();
    await screenshot(dialog, { path: `${prefix}-detail.png` });
    await screenshot(dialog.locator('.modal-next-action'), { path: `${prefix}-next-action.png` });
    await dialog.getByRole('button', { name: locale === 'en' ? 'Close details' : 'Zavřít detail' }).click();
    await noAction.getByRole('button', { name: 'Without next action', exact: true }).click();
    await expect(dialog.locator('.owner-action')).toHaveCount(0);
    await expect(dialog.locator('h4')).toHaveText([tickets, 'Preview / test', 'Empty']);
    await dialog.getByRole('button', { name: locale === 'en' ? 'Close details' : 'Zavřít detail' }).click();
    await legacyRow.getByRole('button', { name: 'Legacy explicit action', exact: true }).click();
    const evidence = dialog.locator('.review-links');
    await expect(evidence.locator('.slot-label')).toHaveText([locale === 'en' ? 'Issue: ' : 'Ticket: ', 'PR/MR: ', 'Preview: ', 'Slack: ']);
    await expect(evidence.locator('li').nth(1)).toHaveText(`PR/MR: ${missing}`);
    await expect(evidence.getByRole('link', { name: 'Discussion', exact: true })).toHaveAttribute('href', groups.slack[0].url);
    await expect(evidence.locator('li').nth(2).locator('.missing')).toHaveCount(1);
    await expect(evidence.locator('li').nth(2)).toContainText(locale === 'en' ? '(revision unverified)' : '(revize neověřena)');
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});
