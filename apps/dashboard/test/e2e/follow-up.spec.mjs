import { test, expect, newContext, screenshot } from './proof.mjs';
import { fixture, issuer } from '../../../worker/test/fixture.mjs';
import { runtime } from '../../../worker/test/runtime.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

// Synthetic follow-up fixtures only; no messages are sent anywhere.
let mf, base, token, client;
const message = [{ label: 'Sample message', url: 'https://example.com/message' }];
const reply = [{ label: 'Sample reply', url: 'https://example.com/reply' }];
const handoff = { sentAt: '2026-03-10T08:00:00Z', evidence: message };
const acceptance = { confirmedAt: '2026-03-10T09:30:00Z', evidence: reply };
const lastReminderAt = '2026-03-10T09:00:00Z', past = '2026-03-11T09:00:00Z', future = '2099-03-12T09:00:00Z';
const action = extra => ({ label: 'Review results', responsible: 'Sample reviewer', ...extra });
const records = {
  pending: { name: 'Pending handoff', state: 'running', nextStep: 'Wait for the reviewer', nextAction: action({ handoff, lastReminderAt, nextCheckAt: future }) },
  accepted: { name: 'Accepted handoff', state: 'review', nextAction: action({ handoff, acceptance, nextCheckAt: future }) },
  overdue: { name: 'Overdue owner work', state: 'running', nextAction: action({ handoff, acceptance, nextCheckAt: past }) },
  decision: { name: 'Decision for you', state: 'decision', requestedFrom: [{ issuer, sub: 'test-subject' }], nextAction: action({ label: 'Choose an option', handoff, nextCheckAt: future }) },
  missing: { name: 'Missing next step', state: 'running' },
  legacy: { name: 'Legacy next action', state: 'running', nextStep: 'Legacy step', nextAction: { label: 'Legacy action', who: 'Legacy reviewer', isViewer: true } },
  plain: { name: 'Legacy plain record', state: 'running', nextStep: 'Legacy step only' },
  done: { name: 'Completed handoff', state: 'done', nextAction: action({ handoff, nextCheckAt: past }) },
};
const text = {
  en: { owner: 'Next step owner: ', accepted: 'Accepted', pending: 'Sent, awaiting acceptance', unknown: 'Handoff not recorded', overdue: 'Follow-up overdue', missing: 'Next step missing', reminder: 'Last reminder: ', check: 'Next check: ', attention: 'On you', live: 'Live',
    reminderDate: /^3\/10\/2026,\s10:00\sAM$/, checkDate: /^3\/12\/2099,\s10:00\sAM$/, pastDate: /^3\/11\/2026,\s10:00\sAM$/, sentLabel: 'Handoff sent', acceptanceLabel: 'Acceptance', ownerLabel: 'Next step owner', notRecorded: 'Not recorded' },
  cs: { owner: 'Za další krok odpovídá: ', accepted: 'Převzato', pending: 'Odesláno, čeká na převzetí', unknown: 'Předání nezaznamenáno', overdue: 'Kontrola po termínu', missing: 'Chybí další krok', reminder: 'Poslední připomínka: ', check: 'Další kontrola: ', attention: 'Na tobě', live: 'Živě',
    reminderDate: /^10\.\s3\.\s2026\s10:00$/, checkDate: /^12\.\s3\.\s2099\s10:00$/, pastDate: /^11\.\s3\.\s2026\s10:00$/, sentLabel: 'Předáno', acceptanceLabel: 'Převzetí', ownerLabel: 'Za další krok odpovídá', notRecorded: 'Nedoloženo' },
};
test.beforeAll(async () => {
  const keys = await fixture(); token = await keys.token();
  // A non-UTC display zone proves dates are localized, not printed raw.
  mf = await runtime(keys.jwks, { extraBindings: { DISPLAY_TIMEZONE: 'Europe/Prague' } }); base = String(await mf.ready);
  client = new Client({ name: 'follow-up-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), { requestInit: { headers: { 'Cf-Access-Jwt-Assertion': token } } }));
  for (const [id, patch] of Object.entries(records)) await tool('upsert_record', { id: `follow:${id}`, expectedRev: 0, patch });
});
test.afterAll(async () => { await client?.close(); await mf?.dispose(); });
async function tool(name, args) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  return JSON.parse(result.content[0].text);
}

for (const locale of ['en', 'cs']) test(`${locale}: owner, sent versus accepted, overdue, missing and completed follow-up in wide and narrow layouts`, async ({ browser }) => {
  const l = text[locale];
  const context = await newContext(browser, { ...test.info().project.use, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': token, 'Accept-Language': locale } });
  try {
    const page = await context.newPage();
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(language => localStorage.setItem('supervisor.locale', language), locale);
    await page.goto(`${base}?done=1&q=${encodeURIComponent('follow:')}`);
    const row = id => page.locator(`[data-record-id="follow:${id}"]`);
    await expect(page.locator('#rows tr')).toHaveCount(Object.keys(records).length);

    const pending = row('pending').locator('.follow-up');
    await expect(pending.locator('.follow-up-owner')).toHaveText(l.owner + 'Sample reviewer');
    await expect(pending.locator('.handoff-pending')).toHaveText(l.pending);
    await expect(pending.locator('.last-reminder')).toContainText(l.reminder);
    await expect(pending.locator('.last-reminder time')).toHaveText(l.reminderDate);
    await expect(pending.locator('.last-reminder time')).toHaveAttribute('datetime', lastReminderAt);
    await expect(pending.locator('.next-check time')).toHaveText(l.checkDate);
    await expect(pending.locator('.followup-overdue')).toHaveCount(0);

    await expect(row('accepted').locator('.handoff-accepted')).toHaveText(l.accepted);
    await expect(row('accepted').locator('.handoff-pending, .followup-overdue')).toHaveCount(0);

    // Overdue owner work is not a request for your decision.
    await expect(row('overdue').locator('.followup-overdue')).toHaveText(l.overdue);
    await expect(row('overdue').locator('.handoff-accepted')).toHaveText(l.accepted);
    await expect(row('overdue').locator('.next-check time')).toHaveText(l.pastDate);
    await expect(row('overdue')).not.toHaveClass(/needs-you/);
    await expect(row('overdue').locator('.attention-tag')).toHaveCount(0);
    // The decision request keeps the existing waiting-on-you rules while acceptance is pending.
    await expect(row('decision')).toHaveClass(/needs-you/);
    await expect(row('decision').locator('.attention-tag')).toHaveText(l.attention);
    await expect(row('decision').locator('.badge.waiting-you')).toHaveText('Choose an option');
    await expect(row('decision').locator('.handoff-pending')).toHaveText(l.pending);
    await expect(row('decision').locator('.followup-overdue')).toHaveCount(0);
    await expect(page.locator('#rows .record-title-button').first()).toHaveText('Decision for you');
    await expect(page).toHaveTitle(/^\(1\) /);

    await expect(row('missing').locator('.followup-missing')).toHaveText(l.missing);
    await expect(row('missing').locator('.follow-up-owner, .badge[class*="handoff-"]')).toHaveCount(0);
    // Legacy `who` is the display fallback; a legacy record without the new keys shows nothing new.
    await expect(row('legacy').locator('.follow-up-owner')).toHaveText(l.owner + 'Legacy reviewer');
    await expect(row('legacy').locator('.handoff-unknown')).toHaveText(l.unknown);
    await expect(row('legacy').locator('.follow-up time, .followup-missing, .followup-overdue')).toHaveCount(0);
    await expect(row('plain').locator('.follow-up')).toHaveCount(0);
    // Completion leaves no stale follow-up warning.
    await expect(row('done').locator('.follow-up')).toHaveCount(0);

    const original = page.viewportSize();
    const widths = test.info().project.name === 'desktop' ? [1280, 390] : [original.width];
    for (const width of widths) {
      if (width !== original.width) await page.setViewportSize({ width, height: original.height });
      for (const id of ['pending', 'overdue', 'decision', 'missing']) {
        const fits = await row(id).locator('.follow-up').evaluate(node => {
          const cell = node.closest('td').getBoundingClientRect();
          return [...node.querySelectorAll('*')].every(child => {
            const rect = child.getBoundingClientRect();
            return rect.left >= cell.left - 0.5 && rect.right <= cell.right + 0.5;
          });
        });
        expect(fits, `${width}px ${id} follow-up stays inside its cell`).toBe(true);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}px horizontal overflow`).toBe(true);
      await screenshot(page, { path: test.info().outputPath(`follow-up-${locale}-${width}.png`), fullPage: true });
    }
    if (page.viewportSize().width !== original.width) await page.setViewportSize(original);

    await row('overdue').getByRole('button', { name: 'Overdue owner work', exact: true }).click();
    const details = page.getByRole('dialog').locator('.follow-up-details');
    const field = label => details.locator('div').filter({ has: page.locator('dt', { hasText: new RegExp(`^${label}$`) }) }).locator('dd');
    await expect(field(l.ownerLabel)).toHaveText('Sample reviewer');
    await expect(field(l.sentLabel).getByRole('link', { name: 'Sample message' })).toHaveAttribute('href', message[0].url);
    await expect(field(l.acceptanceLabel).locator('.handoff-accepted')).toHaveText(l.accepted);
    await expect(field(l.acceptanceLabel).getByRole('link', { name: 'Sample reply' })).toHaveAttribute('href', reply[0].url);
    await expect(field(locale === 'en' ? 'Last reminder' : 'Poslední připomínka')).toHaveText(l.notRecorded);
    await expect(details.locator('.followup-overdue')).toHaveText(l.overdue);
    // Follow-up details never join the context metadata list that other views address.
    await expect(page.getByRole('dialog').locator('.record-metadata')).toHaveCount(1);
    const modal = await page.getByRole('dialog').locator('.record-modal-content').evaluate(node => node.scrollWidth <= node.clientWidth);
    expect(modal, 'modal follow-up details do not overflow').toBe(true);
    await screenshot(page, { path: test.info().outputPath(`follow-up-detail-${locale}.png`), fullPage: true });
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

for (const locale of ['en', 'cs']) test(`${locale}: live updates move follow-up from pending to overdue, accepted and completed without reload`, async ({ browser }) => {
  const l = text[locale], id = `followlive:${locale}:${test.info().project.name}`;
  let rev = 0;
  const write = async patch => { rev = (await tool('upsert_record', { id, expectedRev: rev, patch })).rev; };
  await write({ name: 'Live follow-up', state: 'running', nextAction: action({ handoff, nextCheckAt: future }) });
  const context = await newContext(browser, { ...test.info().project.use, extraHTTPHeaders: { 'Cf-Access-Jwt-Assertion': token, 'Accept-Language': locale } });
  try {
    const page = await context.newPage();
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    let navigations = 0;
    page.on('request', request => { if (request.resourceType() === 'document') navigations++; });
    await page.addInitScript(language => localStorage.setItem('supervisor.locale', language), locale);
    await page.goto(`${base}?done=1&q=${encodeURIComponent('Live follow-up')}`);
    await expect(page.locator('#connection-status')).toHaveText(l.live);
    const row = page.locator(`[data-record-id="${id}"]`);
    await expect(row.locator('.handoff-pending')).toHaveText(l.pending);
    await expect(row.locator('.followup-overdue')).toHaveCount(0);

    await write({ nextAction: action({ handoff, lastReminderAt, nextCheckAt: past }) });
    await expect(row.locator('.followup-overdue')).toHaveText(l.overdue);
    await expect(row.locator('.last-reminder time')).toHaveText(l.reminderDate);
    await expect(row.locator('.handoff-pending')).toHaveText(l.pending);

    await write({ nextAction: action({ handoff, acceptance, nextCheckAt: future }) });
    await expect(row.locator('.handoff-accepted')).toHaveText(l.accepted);
    await expect(row.locator('.handoff-pending, .followup-overdue, .last-reminder')).toHaveCount(0);

    // The open modal follows the same transitions.
    await row.getByRole('button', { name: 'Live follow-up', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.locator('.follow-up-details .handoff-accepted')).toHaveText(l.accepted);
    await write({ nextAction: action({ label: null, responsible: undefined }) });
    await expect(dialog.locator('.follow-up-details .followup-missing')).toHaveText(l.missing);
    await expect(row.locator('.followup-missing')).toHaveText(l.missing);
    await expect(row.locator('.follow-up-owner')).toHaveText(l.owner + l.notRecorded);
    await expect(dialog.locator('.record-metadata')).toHaveCount(1);
    // A missing owner wraps inside the task cell instead of overflowing it.
    const ownerFits = await row.locator('.follow-up-owner').evaluate(node => {
      const cell = node.closest('td').getBoundingClientRect(), rect = node.getBoundingClientRect();
      return rect.left >= cell.left - 0.5 && rect.right <= cell.right + 0.5;
    });
    expect(ownerFits, 'missing owner stays inside its cell').toBe(true);

    await write({ state: 'done', nextAction: action({ handoff, nextCheckAt: past }) });
    await expect(dialog.locator('.follow-up-details')).toHaveCount(0);
    await expect(row.locator('.follow-up')).toHaveCount(0);
    expect(navigations).toBe(1);
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});
