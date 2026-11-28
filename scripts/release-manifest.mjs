import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { validateManifest } from '../setup/manifest.mjs';

export function releaseManifest(version, env) {
  return validateManifest({ schema: 1, repository: env.GITHUB_REPOSITORY, tag: env.RELEASE_TAG, version, commit: env.GITHUB_SHA });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  await writeFile(process.argv[2] ?? 'release-manifest.json', JSON.stringify(releaseManifest(version, process.env)) + '\n');
}
