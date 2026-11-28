import { readFile } from 'node:fs/promises';
import { validReleaseRepository } from '../packages/core/src/repository.mjs';

export function validateManifest(value) {
  if (value?.schema !== 1 || !validReleaseRepository(value.repository) ||
      !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(value.version) ||
      value.tag !== `v${value.version}` || !/^[a-f0-9]{40}$/.test(value.commit)) {
    throw new Error('Invalid release manifest (repository, tag, version or commit).');
  }
  return value;
}
export async function readManifest(root, options = {}) {
  try { return validateManifest(JSON.parse(await readFile(new URL('release-manifest.json', root), 'utf8'))); }
  catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Invalid release manifest.');
    if (!options.repository || !options.tag) throw new Error('Development checkout requires --repository owner/repo --tag vX.Y.Z.');
    return validateManifest({ schema: 1, repository: options.repository, tag: options.tag, version: options.tag.slice(1), commit: '0'.repeat(40) });
  }
}
