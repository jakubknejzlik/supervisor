import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import patches from './sst-compatibility.json';

export function applyCompatibilityPatch(source: string, patch: typeof patches[number]) {
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');
  if (hash(source) === patch.after) return source;
  if (hash(source) !== patch.before || source.split(patch.old).length !== 2) throw new Error(`Unreviewed SST SDK source: ${patch.file}`);
  const next = source.replace(patch.old, patch.replacement);
  if (hash(next) !== patch.after) throw new Error('SST compatibility patch checksum mismatch');
  return next;
}
export function prepareSst() {
  if (!existsSync('.sst/platform/config.d.ts')) {
    // The real graph imports SST's naming source. On a cold checkout that SDK
    // does not exist yet, and SST bundles run() even during install. Bootstrap
    // from metadata only, in the project root so the SDK lands in root .sst/.
    // Explicit stage also works in credential-free export homes without USER.
    const installer = `.sst-install-${process.pid}.config.ts`;
    writeFileSync(installer, `export default $config({ app() { return { name: 'supervisor', home: 'cloudflare', providers: { cloudflare: { version: '6.24.0' } } }; }, run() { return {}; } });\n`, { flag: 'wx' });
    try {
      const result = spawnSync('bunx', ['--no-install', 'sst', 'install', '--stage', 'sdk', '--config', installer], { stdio: 'inherit', env: { ...process.env, SST_TELEMETRY_DISABLED: '1' } });
      if (result.status !== 0) throw new Error('Local SST SDK installation failed');
    } finally { rmSync(installer, { force: true }); }
  }
  const platform = JSON.parse(readFileSync('.sst/platform/package.json', 'utf8'));
  if (platform.dependencies['@pulumi/cloudflare'] !== '6.24.0') throw new Error('Unexpected SST platform provider pin');
  for (const patch of patches) {
    const file = `.sst/platform/${patch.file}`;
    const source = readFileSync(file, 'utf8');
    const next = applyCompatibilityPatch(source, patch);
    if (next === source) continue;
    writeFileSync(file, next);
  }
  console.log('SST 4.17.1 / Cloudflare 6.24.0: verified local compatibility patches');
}

if (import.meta.main) prepareSst();
