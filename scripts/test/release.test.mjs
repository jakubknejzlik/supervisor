import { expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { releaseKind, releaseMetadata, validateReleaseNotes } from '../release-metadata.ts';
import { latestSchema } from '@supervisor/core/release';
import { buildDefines } from '../build-info.mjs';
import { build } from 'esbuild';

it('resolves the shipped side-chat reference without home paths or hostnames', () => {
  const skill = resolve('skills/supervisor/SKILL.md');
  const entry = readFileSync(skill, 'utf8');
  const target = entry.match(/\[[^\]]+\]\((references\/sidechat-workflow\.md)\)/)?.[1];
  expect(target).toBe('references/sidechat-workflow.md');
  const reference = readFileSync(new URL(target, pathToFileURL(skill)), 'utf8');
  expect(reference.trim().length).toBeGreaterThan(0);
  expect(reference).not.toMatch(/(?:~[\\/]|[\\/](?:Users|home)[\\/]|[A-Z]:\\Users\\)/i);
  expect(reference).not.toMatch(/(?:[a-z][a-z0-9+.-]*:\/\/|\blocalhost\b|\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b)/i);
});

it('requires substantive agent notes for stable releases, without borrowing the next section', () => {
  const title = '# Supervisor v0.2.0\n';
  for (const notes of ['', 'Changes', "## What's new for agents\n\n## Upgrade\nUpgrade first", "## What's new for agents\n<!-- TODO -->\n### Capability\n- "]) {
    expect(() => validateReleaseNotes(title + notes, '0.2.0', 'v0.2.0')).toThrow("What's new for agents");
  }
  for (const notes of ["## What's new for agents\nOffer deadlines.", "## What's new for agents\r\nSet dueDate.\r\n## Upgrade\r\nNo migration."]) {
    expect(() => validateReleaseNotes(title + notes, '0.2.0', 'v0.2.0')).not.toThrow();
  }
  // Already published notes are immutable; the new publication gate has no legacy bypass.
  expect(() => validateReleaseNotes('# Supervisor v0.1.0\nOriginal notes.', '0.1.0', 'v0.1.0')).toThrow("What's new for agents");
});

it('requires the notes heading to match the package and tag for stable and preview releases', () => {
  for (const version of ['0.2.0', '0.2.0-rc.1']) {
    for (const heading of ['', '# Release', '# Supervisor v0.1.0', `<!-- # Supervisor v${version} -->`]) {
      expect(() => validateReleaseNotes(heading + "\n## What's new for agents\nOffer deadlines.", version, `v${version}`)).toThrow('Release notes heading');
    }
    expect(() => validateReleaseNotes(`# Supervisor v${version}\r\n## What's new for agents\r\nOffer deadlines.`, version, `v${version}`)).not.toThrow();
    expect(() => validateReleaseNotes(`# Supervisor v${version}`, version, 'v9.9.9')).toThrow('Release tag must equal');
  }
  expect(() => validateReleaseNotes('# Supervisor v0.2.0-rc.1\nExperimental only.', '0.2.0-rc.1', 'v0.2.0-rc.1')).not.toThrow();
});

it('notes CLI checks the supplied body, heading and tag before stable publication', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'release-notes-'));
  try {
    const notes = join(scratch, 'notes.md');
    const version = JSON.parse(readFileSync('package.json')).version;
    const tag = `v${version}`;
    const run = (releaseTag = tag) => spawnSync('bun', ['scripts/release-metadata.ts', releaseTag, '--check-notes', notes], { encoding: 'utf8' });
    writeFileSync(notes, `# Supervisor v${version}\nNo agent section.`);
    const missing = run();
    expect(missing.status === 0).toBe(releaseKind(version, tag) === 'prerelease');
    if (releaseKind(version, tag) === 'stable') expect(missing.stderr).toContain("What's new for agents");
    writeFileSync(notes, "# Supervisor v9.9.9\n## What's new for agents\nOffer deadlines.");
    expect(run().stderr).toContain('Release notes heading');
    expect(run().status).not.toBe(0);
    writeFileSync(notes, `# Supervisor v${version}\n## What's new for agents\nOffer deadlines after upgrading.`);
    expect(run().status).toBe(0);
    expect(run('v9.9.9').stderr).toContain('Release tag must equal');
    expect(run('v9.9.9').status).not.toBe(0);
    // The default path also checks the repository's actual release body.
    const checkedIn = spawnSync('bun', ['scripts/release-metadata.ts', tag, '--check-notes'], { encoding: 'utf8' });
    expect(checkedIn.stderr).toBe('');
    expect(checkedIn.status).toBe(0);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

it('release metadata generator emits the complete stable schema from version and tag', () => {
  const value = releaseMetadata('0.1.0', 'v0.1.0', 'example-owner/supervisor', '2026-11-28T00:00:00Z');
  expect(latestSchema.parse(value)).toEqual({ schema: 1, version: '0.1.0', tag: 'v0.1.0', publishedAt: '2026-11-28T00:00:00Z', notesUrl: 'https://github.com/example-owner/supervisor/releases/tag/v0.1.0' });
});
it('release metadata CLI fails for a tag mismatch', () => {
  const result = spawnSync('bun', ['scripts/release-metadata.ts', 'v9.9.9'], { encoding: 'utf8' });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('Release tag must equal');
});
it('prereleases are classified for GitHub but cannot generate stable latest.json', () => {
  expect(releaseKind('0.2.0-rc.1', 'v0.2.0-rc.1')).toBe('prerelease');
  expect(releaseKind('0.2.0-rc-candidate.1', 'v0.2.0-rc-candidate.1')).toBe('prerelease');
  expect(() => releaseMetadata('0.2.0-rc.1', 'v0.2.0-rc.1', 'example-owner/supervisor')).toThrow('stable semver');
  for (const value of ['0.2.0+build', '0.2.0-01', '01.2.0-rc.1']) expect(() => releaseKind(value, `v${value}`)).toThrow('Invalid release');
});
it('Worker build defines inject the root version and an explicit commit into the bundle', async () => {
  const original = process.env.SUPERVISOR_BUILD_COMMIT;
  try {
    process.env.SUPERVISOR_BUILD_COMMIT = 'abc1234';
    const define = buildDefines();
    const result = await build({ entryPoints: ['apps/worker/src/build.ts'], bundle: true, write: false, format: 'esm', define });
    expect(result.outputFiles[0].text).toContain(JSON.parse(readFileSync('package.json')).version);
    expect(result.outputFiles[0].text).toContain('abc1234');
    process.env.SUPERVISOR_BUILD_COMMIT = 'invalid';
    expect(JSON.parse(buildDefines().__SUPERVISOR_COMMIT__)).toBe('unknown');
  } finally { if (original === undefined) delete process.env.SUPERVISOR_BUILD_COMMIT; else process.env.SUPERVISOR_BUILD_COMMIT = original; }
});
it('release workflow repeats every existing gate and grants write access only to publication', () => {
  const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
  const release = readFileSync('.github/workflows/release.yml', 'utf8');
  for (const [, command] of ci.matchAll(/      - run: (.+)/g)) {
    if (command.startsWith('node scripts/scan-public-history.mjs ')) continue;
    expect(release).toContain(`      - run: ${command}`);
  }
  expect(release.match(/contents: write/g)).toHaveLength(1);
  expect(release.split('  publish:')[0]).not.toContain('contents: write');
  expect(release).not.toMatch(/sst (?:deploy|diff)/);
  expect(release).toContain('--prerelease --latest=false');
});

it('pins the E2E browser image to the installed Playwright version', () => {
  const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
  const e2e = ci.split('  e2e:\n')[1].split('  clean-proof:\n')[0];
  const image = e2e.match(/^    container: mcr\.microsoft\.com\/playwright:v(\d+\.\d+\.\d+)-noble(?:@sha256:[a-f0-9]{64})?$/m);
  expect(image, 'E2E must use a pinned official Playwright Noble image').not.toBeNull();
  expect(image[1]).toBe(JSON.parse(readFileSync('package.json', 'utf8')).devDependencies['@playwright/test']);
  expect(e2e).not.toMatch(/actions\/cache@|PLAYWRIGHT_BROWSERS_PATH|playwright install/);
  expect(e2e).toContain('shell: bash');
  expect(e2e).toContain('HOME: /root');
  expect(e2e).toContain('git config --global --add safe.directory "$GITHUB_WORKSPACE"');
});

it('limits push checks to main and skips duplicate clean-export execution only on PRs', () => {
  const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
  expect(ci).toMatch(/^on:\n  push:\n    branches: \[main\]\n  pull_request:\n/m);
  const cleanProof = ci.split('  clean-proof:\n')[1].split('  precheck:\n')[0];
  const steps = cleanProof.split('      - ').slice(1);
  const prSteps = steps.filter(step => step.includes('--skip-proof'));
  expect(prSteps).toHaveLength(1);
  expect(prSteps[0]).toBe(`name: Export and scan PR candidate
        if: github.event_name == 'pull_request'
        run: |
          bun run clean:proof --skip-proof --output "$RUNNER_TEMP/export"
`);
  expect(ci.match(/--skip-proof/g)).toHaveLength(1);
  expect(cleanProof).toContain(`      - run: bun run clean:proof --output "$RUNNER_TEMP/export"
        if: github.event_name != 'pull_request'
`);
  const browserSteps = steps.filter(step => /browser cache|actions\/cache@|playwright install/.test(step));
  expect(browserSteps).toHaveLength(3);
  for (const step of browserSteps) expect(step).toContain("        if: github.event_name != 'pull_request'\n");
  const boundary = readFileSync('.github/workflows/boundary.yml', 'utf8');
  expect(boundary).toContain('workflows: [Export checks]');
  expect(boundary).toContain('if: github.ref_name == github.event.repository.default_branch');
  const release = readFileSync('.github/workflows/release.yml', 'utf8');
  expect(release).not.toContain('--skip-proof');
});

it('build commit falls back to unknown outside a Git checkout', () => {
  const parent = resolve(tmpdir()); mkdirSync(parent, { recursive: true });
  const scratch = mkdtempSync(join(parent, 'build-info-'));
  try {
    writeFileSync(join(scratch, 'package.json'), JSON.stringify({ version: '0.1.0' }));
    const env = { ...process.env, GIT_CEILING_DIRECTORIES: parent }; delete env.SUPERVISOR_BUILD_COMMIT; delete env.GIT_DIR; delete env.GIT_WORK_TREE;
    const code = `import { buildDefines } from ${JSON.stringify(pathToFileURL(resolve('scripts/build-info.mjs')).href)}; console.log(JSON.stringify(buildDefines()));`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: scratch, env, encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(JSON.parse(JSON.parse(result.stdout).__SUPERVISOR_COMMIT__)).toBe('unknown');
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});


it('release workflow audits all tag refs before publishing exactly the tagged notes file', () => {
  const workflow = readFileSync('.github/workflows/release.yml', 'utf8');
  const [verify, publish] = workflow.split('  publish:');
  expect(verify).toContain("'+refs/tags/*:refs/tags/*'");
  expect(verify).toContain('node scripts/scan-public-history.mjs --all-refs --generic');
  expect(verify).toContain('refs/tags/$RELEASE_TAG^{commit}');
  expect(verify).toContain('git cat-file -t HEAD:docs/release-notes.md');
  expect(verify).toContain('git show HEAD:docs/release-notes.md > "$RUNNER_TEMP/release-notes.md"');
  expect(verify).toContain('test -s "$RUNNER_TEMP/release-notes.md"');
  expect(verify).toContain('bun scripts/release-metadata.ts "$RELEASE_TAG" --check-notes "$RUNNER_TEMP/release-notes.md"');
  expect(verify).not.toContain('continue-on-error');
  expect(publish).toContain('needs: verify');
  expect(publish).toContain('name: release-notes');
  expect(publish.match(/--notes-file release-notes.md/g)).toHaveLength(2);
  expect(publish).not.toMatch(/--generate-notes|--notes /);
  expect(JSON.parse(readFileSync('scripts/export-boundary.json')).files).toContainEqual({ from: 'docs/release-notes.md', to: 'docs/release-notes.md' });
  expect(readFileSync('docs/release-notes.md', 'utf8').trim()).not.toBe('');
});


it('release metadata requires a valid configured repository and uses it for notes', () => {
  for (const repository of [undefined, '', 'owner', 'owner/repo/extra', 'owner/repo?query', 'owner/repo\n']) {
    expect(() => releaseMetadata('0.1.0', 'v0.1.0', repository)).toThrow('owner/repo');
  }
  expect(releaseMetadata('0.1.0', 'v0.1.0', 'another-owner/custom.repo').notesUrl)
    .toBe('https://github.com/another-owner/custom.repo/releases/tag/v0.1.0');
  const workflow = readFileSync('.github/workflows/release.yml', 'utf8');
  expect(workflow).toContain('GITHUB_REPOSITORY: ${{ github.repository }}');
});

it('metadata CLI uses GITHUB_REPOSITORY and fails closed when it is absent', () => {
  const parent = resolve(tmpdir()); mkdirSync(parent, { recursive: true });
  const scratch = mkdtempSync(join(parent, 'release-metadata-'));
  try {
    const tag = `v${JSON.parse(readFileSync('package.json')).version}`;
    const destination = join(scratch, 'latest.json');
    const env = { ...process.env, GITHUB_REPOSITORY: 'example-owner/supervisor' };
    const run = () => spawnSync('bun', ['scripts/release-metadata.ts', tag, destination], { env, encoding: 'utf8' });
    expect(run().status).toBe(0);
    expect(JSON.parse(readFileSync(destination)).notesUrl).toBe(`https://github.com/${env.GITHUB_REPOSITORY}/releases/tag/${tag}`);
    delete env.GITHUB_REPOSITORY;
    expect(run().status).not.toBe(0);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

it('the exported tree has no hardcoded GitHub supervisor release source except the example placeholder', () => {
  const manifest = JSON.parse(readFileSync('scripts/export-boundary.json'));
  const findings = [];
  for (const { from } of manifest.files) {
    const content = readFileSync(from, 'utf8');
    for (const match of content.matchAll(/github\.com\/([^/\s]+)\/supervisor\/(?:releases(?:\/|\b)|blob\/[^/\s]+\/docs\/releases\.md)/g)) {
      if (match[1] !== 'example-owner') findings.push(from);
    }
  }
  expect(findings).toEqual([]);
});
