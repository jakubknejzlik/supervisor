import { expect, it } from 'vitest';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { schemas } from '@supervisor/core/schema';
import { checkBundle } from '../check-bundle.mjs';
it('ships a UI-only shell and schema-valid optional sample writes', async () => {
  const files = readdirSync('apps/dashboard/dist').sort();
  expect(files).toEqual(['app.js', 'chevron.svg', 'favicon-review.svg', 'favicon.svg', 'index.html', 'style.css']);
  const html = readFileSync('apps/dashboard/dist/index.html', 'utf8');
  expect(html).toContain('content="/api/data.json"');
  expect(html).toContain('content="/api/ws"');
  expect(html).not.toContain('./data.js');
  expect(html).not.toContain('href="https://github.com/');
  const sample = JSON.parse(readFileSync('examples/sample-records.json', 'utf8'));
  for (const item of sample) expect(schemas.upsert_record.parse(item)).toEqual(item);
  await checkBundle();
  const worker = readFileSync('dist/worker.mjs', 'utf8');
  expect(worker).toContain(JSON.stringify(JSON.parse(readFileSync('package.json', 'utf8')).version));
  expect(worker).not.toContain('__SUPERVISOR_VERSION__');
});
it('fails the deployed-bundle gate when test authentication enters an embedded asset', async () => {
  const file = 'apps/worker/src/generated/assets.ts';
  const original = readFileSync(file, 'utf8');
  try {
    writeFileSync(file, original.replace('Supervisor', 'TEST_JWKS'));
    await expect(checkBundle()).rejects.toThrow('Forbidden bundle marker: TEST_JWKS');
  } finally { writeFileSync(file, original); }
});
it('serves the select chevron locally with no data, blob or inline style sources in dashboard assets', () => {
  const css = readFileSync('apps/dashboard/dist/style.css', 'utf8');
  expect(css).toContain('background-image:url("./chevron.svg")');
  for (const file of ['app.js', 'style.css', 'index.html']) {
    const asset = readFileSync(`apps/dashboard/dist/${file}`, 'utf8');
    expect(asset).not.toMatch(/(?:data|blob):/i);
    expect(asset).not.toMatch(/\bstyle\s*=/i);
  }
  expect(readFileSync('apps/dashboard/dist/chevron.svg', 'utf8')).toBe(readFileSync('apps/dashboard/public/chevron.svg', 'utf8'));
});
