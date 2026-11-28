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
export function validateReleaseNotes(notes: string, version: string, tag: string) {
  const kind = releaseKind(version, tag);
  const text = notes.replace(/<!--[\s\S]*?-->/g, '');
  const heading = text.match(/^# Supervisor v([^\s]+)[ \t]*\r?$/m)?.[1];
  if (heading !== version) throw new Error('Release notes heading must equal Supervisor v followed by the package version');
  // Previews do not announce stable capabilities; their audited notes are still required.
  if (kind === 'prerelease') return;
  const section = text.split(/^## What's new for agents[ \t]*\r?$/m)[1]?.split(/^#{1,2}\s/m)[0];
  if (!section || !/[A-Za-z0-9]/.test(section.replace(/^#{3,6}\s.*$/gm, ''))) {
    throw new Error("Stable release notes require a non-empty What's new for agents section");
  }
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
  else if (process.argv[3] === '--check-notes') validateReleaseNotes(await readFile(process.argv[4] ?? new URL('../docs/release-notes.md', import.meta.url), 'utf8'), version, tag);
  else await writeFile(process.argv[3] ?? 'latest.json', JSON.stringify(releaseMetadata(version, tag, process.env.GITHUB_REPOSITORY ?? '')) + '\n');
}
