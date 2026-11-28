import { expect, it } from 'vitest';
import { parseStable, compareStable, updateNotice, githubNotesUrl, validReleaseRepository } from '../src/release.ts';
const latest = version => ({ schema: 1, version, tag: `v${version}`, publishedAt: '2026-11-28T00:00:00Z', notesUrl: 'https://github.com/example-owner/supervisor/releases/tag/v0.2.0' });
it('stable parse accepts only canonical X.Y.Z and rejects prerelease/build suffixes', () => {
  expect(parseStable('0.1.0')).toEqual(['0', '1', '0']);
  for (const value of ['1.2.3-rc.1', '1.2.3+build', '01.2.3', '1.2', 'v1.2.3', '1.2.3\n', null]) expect(parseStable(value)).toBeNull();
});
it('stable comparison orders newer, current and ahead including large decimal components', () => {
  expect(compareStable('0.2.0', '0.1.0')).toBe(1);
  expect(compareStable('0.1.0', '0.1.0')).toBe(0);
  expect(compareStable('0.1.0', '1.0.0')).toBe(-1);
  expect(compareStable('1.10.0', '1.9.0')).toBe(1);
  expect(compareStable('999999999999999999999.0.0', '999999999999999999998.0.0')).toBe(1);
  expect(compareStable('unknown', '0.1.0')).toBeNull();
});
it('updateNotice returns versions and notes only for a newer stable release', () => {
  expect(updateNotice('0.1.0', latest('0.2.0'))).toEqual({ available: true, installed: '0.1.0', latest: '0.2.0', notesUrl: latest('0.2.0').notesUrl });
});
it.each([
  ['current', '0.1.0', latest('0.1.0')], ['ahead', '0.3.0', latest('0.2.0')],
  ['unknown installed', 'unknown', latest('0.2.0')], ['unparseable installed', 'v0.1.0', latest('0.2.0')],
  ['prerelease latest', '0.1.0', latest('0.2.0-rc.1')], ['build latest', '0.1.0', latest('0.2.0+build')],
  ['invalid latest', '0.1.0', { version: '0.2.0' }], ['mismatched tag', '0.1.0', { ...latest('0.2.0'), tag: 'v0.3.0' }],
])('updateNotice suppresses %s', (_name, installed, release) => expect(updateNotice(installed, release)).toEqual({ available: false }));
it('notes links accept only the HTTPS GitHub origin without credentials', () => {
  for (const url of ['https://github.com.evil.invalid/x', 'http://github.com/x', `https://${['user', 'github.com'].join('@')}/x`, 'javascript:alert(1)']) {
    expect(githubNotesUrl(url)).toBeNull();
    expect(updateNotice('0.1.0', { ...latest('0.2.0'), notesUrl: url })).toMatchObject({ available: true, notesUrl: null });
  }
});
it('release repository rejects dot segments that URL parsing would normalize out of the repo', () => {
  for (const bad of ['example-owner/.', 'example-owner/..', './repo', '../repo', 'example-owner/', 'example-owner/a/b', ' example-owner/repo']) expect(validReleaseRepository(bad)).toBe(false);
  for (const ok of ['example-owner/supervisor', 'example-owner/my.repo', 'example-owner/.github', 'example-owner/..x']) expect(validReleaseRepository(ok)).toBe(true);
});
