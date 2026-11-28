import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { latestSchema, parseStable, validReleaseRepository } from '@supervisor/core/release';

export function releaseKind(version: string, tag: string): 'stable' | 'prerelease' {
  if (tag !== `v${version}`) throw new Error('Release tag must equal v followed by the package version');
  if (parseStable(version)) return 'stable';
  const match = /^(.*?)-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)$/.exec(version);
  if (match && match[0] === version && parseStable(match[1]) && match[2].split('.').every(part => !/^\d+$/.test(part) || part === '0' || !part.startsWith('0'))) return 'prerelease';
  throw new Error('Invalid release version');
}
export function releaseMetadata(version: string, tag: string, repository: string, publishedAt = new Date().toISOString()) {
  if (releaseKind(version, tag) !== 'stable') throw new Error('latest.json requires stable semver');
  if (!validReleaseRepository(repository)) throw new Error('Release repository must be owner/repo');
  return latestSchema.parse({ schema: 1, version, tag, publishedAt, notesUrl: `https://github.com/${repository}/releases/tag/${tag}` });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const tag = process.argv[2];
  if (process.argv[3] === '--classify') console.log(releaseKind(version, tag));
  else await writeFile(process.argv[3] ?? 'latest.json', JSON.stringify(releaseMetadata(version, tag, process.env.GITHUB_REPOSITORY ?? '')) + '\n');
}
