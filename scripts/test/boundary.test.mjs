import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { afterAll, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, copyFileSync, symlinkSync, existsSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { transpile } from 'typescript';
import { BoundaryError, boundary, inspectText, loadPolicy, scanBoundary, validateBoundary } from '../boundary-lib.mjs';
import { applyBaseline } from '../boundary-baseline.mjs';

const scratchParent = resolve(process.env.TMPDIR ?? '.local/tmp'); mkdirSync(scratchParent, { recursive: true });
const scratch = mkdtempSync(join(scratchParent, 'boundary-tests-'));
const env = { PATH: process.env.PATH, HOME: join(scratch, 'home'), TMPDIR: scratch,
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Example', GIT_AUTHOR_EMAIL: 'author@example.invalid',
  GIT_COMMITTER_NAME: 'Example', GIT_COMMITTER_EMAIL: 'author@example.invalid' };
mkdirSync(env.HOME);
const policy = join(scratch, 'policy.json');
const literals = Object.fromEntries(['A', 'D', 'C', 'S', 'P', 'E'].map(category => [category, [`synthetic-forbidden-${category.toLowerCase()}`]]));
writeFileSync(policy, JSON.stringify({ version: 1, literals }));
const scan = repo => scanBoundary(repo, { allRefs: true, policyFile: policy, scratch });
const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
function fixture(name) {
  const repo = join(scratch, name); mkdirSync(repo);
  git(repo, 'init', '--quiet', '--initial-branch=main', '--template=');
  writeFileSync(join(repo, 'README.md'), 'Synthetic fixture\n');
  git(repo, 'add', '.'); git(repo, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Initial');
  return repo;
}
function commit(repo, message) {
  git(repo, 'add', '--all'); git(repo, '-c', 'commit.gpgsign=false', 'commit', '-qm', message);
}
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

// Small, self-contained export repositories: no project data or real policy.
function exportFixture(name) {
  const repo = fixture(name);
  const paths = ['README.md', '.gitleaks.toml', 'scripts/export-boundary.json',
    'scripts/boundary-lib.mjs', 'scripts/scan-public-history.mjs', 'scripts/clean-export.ts'];
  mkdirSync(join(repo, 'scripts'));
  for (const path of paths.filter(path => path !== 'scripts/export-boundary.json')) {
    copyFileSync(path, join(repo, path));
  }
  writeFileSync(join(repo, 'README.md'), 'Synthetic export fixture\n');
  writeFileSync(join(repo, 'scripts/export-boundary.json'), JSON.stringify({
    version: 1, files: paths.map(path => ({ from: path, to: path })),
  }));
  commit(repo, 'Export tools');
  return repo;
}
function setExportEntry(repo, entry) {
  const path = join(repo, 'scripts/export-boundary.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  manifest.files = manifest.files.filter(file => file.to !== entry.to);
  manifest.files.push(entry);
  writeFileSync(path, JSON.stringify(manifest));
}
function cleanProof(repo) {
  return spawnSync('bun', ['scripts/clean-export.ts', '--generic', '--skip-proof', '--output', join(scratch, 'exports')],
    { cwd: repo, env, encoding: 'utf8' });
}
function expectCleanProof(repo, added = false) {
  const result = cleanProof(repo);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const proof = JSON.parse(readFileSync(/Export proof: (.+)/.exec(result.stdout)[1], 'utf8'));
  expect(proof.fileCount).toBe(added ? 7 : 6);
  expect(proof.files.some(file => file.to === 'new-file.txt')).toBe(added);
  expect(existsSync(join(proof.clone, 'new-file.txt'))).toBe(added);
  expect(proof.scan.findings).toEqual([]);
}
function trustedCheckout(repo, name) {
  const trusted = join(scratch, name);
  execFileSync('git', ['clone', '--quiet', repo, trusted], { env, stdio: 'pipe' });
  return trusted;
}
function trustedScan(trusted, repo, passes) {
  const reportFile = join(mkdtempSync(join(scratch, 'trusted-report-')), 'report.json');
  const result = spawnSync(process.execPath, [join(trusted, 'scripts/scan-public-history.mjs'),
    '--repo', repo, '--policy', policy, '--scratch', scratch, '--report', reportFile], { env, encoding: 'utf8' });
  expect(result.status, result.stdout + result.stderr).toBe(passes ? 0 : 1);
  const report = JSON.parse(readFileSync(reportFile, 'utf8'));
  expect([...new Set(report.findings.map(item => item.category))]).toEqual(passes ? [] : ['path-or-mode']);
}

it('passes clean-proof and the trusted scan through two reviewed add-a-file steps', () => {
  const repo = exportFixture('two-step-export');
  const trusted = trustedCheckout(repo, 'two-step-trusted');
  const entry = { from: 'new-file.txt', to: 'new-file.txt' };
  setExportEntry(repo, { ...entry, pending: true });
  commit(repo, 'Approve absent path');
  expectCleanProof(repo);
  trustedScan(trusted, repo, true);

  // PR 1 is now on main; refresh only the trusted checkout from that main.
  git(trusted, 'fetch', '--quiet', 'origin', 'main');
  git(trusted, 'checkout', '--quiet', '--detach', 'FETCH_HEAD');
  setExportEntry(repo, entry);
  writeFileSync(join(repo, entry.from), 'Synthetic approved content\n');
  commit(repo, 'Activate approved path');
  expectCleanProof(repo, true);
  trustedScan(trusted, repo, true);

  setExportEntry(repo, { from: 'unapproved.txt', to: 'unapproved.txt', pending: true });
  writeFileSync(join(repo, 'unapproved.txt'), 'Synthetic unapproved content\n');
  commit(repo, 'Unapproved pending path with content');
  const rejected = cleanProof(repo);
  expect(rejected.status).not.toBe(0);
  expect(rejected.stderr).toContain('Pending boundary path already present; drop pending');
  trustedScan(trusted, repo, false);
  writeFileSync(join(repo, 'scripts/scan-public-history.mjs'), 'process.exit(0);\n');
  writeFileSync(join(repo, 'scripts/boundary-lib.mjs'), 'export const destinations = new Set(["unapproved.txt"]);\n');
  commit(repo, 'Replace candidate scanner and library');
  expect(spawnSync(process.execPath, ['scripts/scan-public-history.mjs'], { cwd: repo, env }).status).toBe(0);
  trustedScan(trusted, repo, false);
});

it.each([true, false])('rejects file plus manifest entry before approval (pending=%s)', pending => {
  const repo = exportFixture(`unapproved-export-${pending}`);
  const trusted = trustedCheckout(repo, `unapproved-trusted-${pending}`);
  setExportEntry(repo, { from: 'new-file.txt', to: 'new-file.txt', ...(pending ? { pending: true } : {}) });
  writeFileSync(join(repo, 'new-file.txt'), 'Synthetic unapproved content\n');
  commit(repo, 'Unapproved path with content');
  if (pending) {
    const result = cleanProof(repo);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Pending boundary path already present; drop pending');
  } else expectCleanProof(repo, true);
  trustedScan(trusted, repo, false);
});

it('rejects keeping pending after approval when the file is committed', () => {
  const repo = exportFixture('pending-after-approval');
  setExportEntry(repo, { from: 'new-file.txt', to: 'new-file.txt', pending: true });
  commit(repo, 'Approve absent path');
  const trusted = trustedCheckout(repo, 'pending-after-approval-trusted');
  // Working-tree bytes do not make an absent committed path present.
  writeFileSync(join(repo, 'new-file.txt'), 'Synthetic approved content\n');
  expectCleanProof(repo);
  commit(repo, 'Keep pending with content');
  const result = cleanProof(repo);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('Pending boundary path already present; drop pending');
  trustedScan(trusted, repo, true);
});

it.each(['source-file', 'destination-file', 'source-directory', 'destination-directory', 'source-symlink', 'destination-symlink'])(
  'rejects pending mappings when the committed %s exists', kind => {
    const repo = exportFixture(`pending-${kind}`);
    setExportEntry(repo, { from: 'future-source', to: 'future-destination', pending: true });
    const path = join(repo, kind.startsWith('source') ? 'future-source' : 'future-destination');
    if (kind.endsWith('directory')) { mkdirSync(path); writeFileSync(join(path, 'child.txt'), 'Synthetic child\n'); }
    else if (kind.endsWith('symlink')) symlinkSync('absent-target', path);
    else writeFileSync(path, 'Synthetic content\n');
    commit(repo, 'Pending mapping with existing path');
    const result = cleanProof(repo);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Pending boundary path already present; drop pending');
  },
);

it('still rejects absent sources without pending', () => {
  const repo = exportFixture('missing-normal-export');
  setExportEntry(repo, { from: 'missing.txt', to: 'missing.txt' });
  commit(repo, 'Missing normal source');
  const result = cleanProof(repo);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('Boundary source missing or not a regular Git blob');
});

it.each([false, null, 0, 1, 'true', {}, [], undefined])('rejects pending value %s', pending => {
  expect(() => validateBoundary({ version: 1, files: [{ from: 'new.txt', to: 'new.txt', pending }] }))
    .toThrow('Invalid boundary entry');
});
it('validates pending entries with the normal safety rules and rejects unknown entry keys', () => {
  expect(() => validateBoundary({ version: 1, files: [{ from: 'new.txt', to: 'new.txt', pending: true }] })).not.toThrow();
  for (const pending of [true, undefined]) {
    const entry = { from: 'new.txt', to: 'new.txt', ...(pending ? { pending } : {}) };
    expect(() => validateBoundary({ version: 1, files: [{ ...entry, unknown: true }] })).toThrow('Invalid boundary entry');
    for (const path of ['.env.local', '../escape', '.git/config', 'live/source.ts']) {
      expect(() => validateBoundary({ version: 1, files: [{ ...entry, from: path, to: path }] }))
        .toThrow('Unsafe or duplicate boundary path');
    }
    expect(() => validateBoundary({ version: 1, files: [{ ...entry, from: '../escape' }] })).toThrow();
    expect(() => validateBoundary({ version: 1, files: [entry, entry] })).toThrow();
  }
});

// Execute the CLI's actual environment block without running an export.
const exportSource = readFileSync('scripts/clean-export.ts', 'utf8');
const exportEnvSource = exportSource.slice(exportSource.indexOf('const env:'), exportSource.indexOf('const gitExport ='));
const exportEnv = new Function('process', 'join', 'isAbsolute', 'target', 'sandboxHome', 'temp',
  transpile(exportEnvSource) + '\nreturn env;');
it.each([undefined, '/shared/browser cache', 'relative/cache', '0', ''])(
  'clean export handles explicit browser cache %s and preserves HOME isolation', browserPath => {
    const caller = { HOME: '/caller/home', XDG_CONFIG_HOME: '/caller/config', BUN_INSTALL_CACHE_DIR: '/shared/bun' };
    if (browserPath !== undefined) caller.PLAYWRIGHT_BROWSERS_PATH = browserPath;
    const create = () => exportEnv({ env: caller }, join, isAbsolute, '/export', '/export/home', '/export/tmp');
    if (browserPath !== undefined && !isAbsolute(browserPath)) {
      expect(create).toThrow('PLAYWRIGHT_BROWSERS_PATH must be an absolute path');
      return;
    }
    const result = create();
    expect(result).toMatchObject({ HOME: '/export/home', TMPDIR: '/export/tmp', XDG_CONFIG_HOME: '/export/config',
      BUN_INSTALL_CACHE_DIR: '/shared/bun' });
    if (browserPath === undefined) expect(result).not.toHaveProperty('PLAYWRIGHT_BROWSERS_PATH');
    else expect(result.PLAYWRIGHT_BROWSERS_PATH).toBe(browserPath);
  },
);

it('fails closed on missing/incomplete policy, missing scanner and shallow history', () => {
  expect(() => loadPolicy()).toThrow('Protected policy required');
  const bad = join(scratch, 'empty.json'); writeFileSync(bad, '{}');
  expect(() => loadPolicy(bad)).toThrow('incomplete');
  const repo = fixture('clean');
  expect(scan(repo)).toMatchObject({ complete: true, commits: 1, findings: [], gitleaks: { version: '8.30.1' } });
  writeFileSync(join(repo, 'README.md'), 'Uncommitted synthetic content');
  expect(() => scan(repo)).toThrow('differs from HEAD');
  git(repo, 'checkout', '--', 'README.md');
  writeFileSync(join(repo, 'project-register.json'), '{}');
  expect(() => scan(repo)).toThrow('differs from HEAD');
  rmSync(join(repo, 'project-register.json'));
  const result = spawnSync(process.execPath, ['scripts/scan-public-history.mjs', '--repo', repo, '--scratch', scratch], { env, encoding: 'utf8' });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Protected policy required');
  const shallow = join(scratch, 'shallow');
  execFileSync('git', ['clone', '--quiet', '--depth=1', `file://${repo}`, shallow], { env });
  expect(() => scan(shallow)).toThrow('Incomplete');
  const noScanner = spawnSync(process.execPath, ['scripts/scan-public-history.mjs', '--repo', repo, '--generic', '--scratch', scratch], {
    env: { ...env, PATH: '' }, encoding: 'utf8',
  });
  expect(noScanner.status).not.toBe(0);
});

it.each(['generic', 'complete'].flatMap(scanMode => ['history', 'branch', 'tag'].map(mode => ({ scanMode, mode }))))(
  '$scanMode scan rejects a synthetic secret reachable only through $mode', ({ scanMode, mode }) => {
    const repo = fixture(`secret-${scanMode}-${mode}`);
    if (mode !== 'history') git(repo, 'checkout', '-qb', 'side');
    // This exact synthetic value is allowed only at its reviewed fixture path.
    copyFileSync('scripts/test/fixtures/synthetic-secret.txt', join(repo, 'README.md'));
    commit(repo, 'Synthetic planted fixture');
    if (mode === 'history') {
      writeFileSync(join(repo, 'README.md'), 'Clean current content\n'); commit(repo, 'Remove fixture');
    } else {
      if (mode === 'tag') git(repo, '-c', 'tag.gpgsign=false', 'tag', '-a', 'synthetic-tag', '-m', 'Retained fixture');
      git(repo, 'checkout', '-q', 'main');
      if (mode === 'tag') git(repo, 'branch', '-D', 'side');
    }
    const result = spawnSync(process.execPath, ['scripts/scan-public-history.mjs', '--repo', repo,
      '--all-refs', ...(scanMode === 'generic' ? ['--generic'] : ['--policy', policy]), '--scratch', scratch], { env, encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Gitleaks git failed');
    expect(result.stdout + result.stderr).not.toContain(readFileSync('scripts/test/fixtures/synthetic-secret.txt', 'utf8').trim());
    console.log(`synthetic-${mode}: ${scanMode} boundary exit ${result.status} (gitleaks history rejection)`);
  },
);

const boundaryWorkflow = readFileSync('.github/workflows/boundary.yml', 'utf8');
const protectedSteps = boundaryWorkflow.split(/^      - /m).slice(1);
const protectedStep = name => protectedSteps.find(step => step.startsWith(`name: ${name}\n`));
function workflowBlock(step, key) {
  const indent = key === 'script' ? 12 : 10;
  const inline = new RegExp(`^ {${indent - 2}}${key}: (?!\\|)(.+)$`, 'm').exec(step);
  if (inline) return inline[1];
  return new RegExp(`^ {${indent - 2}}${key}: \\|\\n((?: {${indent}}.*\\n|\\n)*)`, 'm').exec(step)[1]
    .split('\n').map(line => line.slice(indent)).join('\n');
}
it.each([
  ['same-repository PR head', 'workflow_run', 'main', 'owner/repo', true],
  ['public fork PR head', 'workflow_run', 'main', 'someone/repo', false],
  ['manual dispatch from the default branch', 'workflow_dispatch', 'main', undefined, true],
  ['manual dispatch from another branch', 'workflow_dispatch', 'task', undefined, false],
])('protected policy job condition: %s', (_, event, ref, head, runs) => {
  const condition = /^ {4}if: (.+)$/m.exec(boundaryWorkflow)[1];
  expect(condition).not.toMatch(/[^\w .'()=|&]/);
  const github = { event_name: event, ref_name: ref, repository: 'owner/repo',
    event: { repository: { default_branch: 'main' }, workflow_run: { head_repository: { full_name: head } } } };
  expect(new Function('github', `return ${condition.replaceAll(' == ', ' === ')};`)(github)).toBe(runs);
});
it('keeps protected CI trusted, candidate-scoped and fail-closed on every PR head', () => {
  expect(readFileSync('scripts/export-templates/boundary.yml', 'utf8')).toBe(boundaryWorkflow);
  expect(boundaryWorkflow).toContain('workflows: [Export checks]');
  expect(boundaryWorkflow).toContain('types: [completed]');
  expect(boundaryWorkflow).toContain('if: github.ref_name == github.event.repository.default_branch');
  expect(boundaryWorkflow).toContain('environment: boundary-review');
  expect(protectedStep('Quiet checkout trusted tools')).toContain('SCAN_SHA: ${{ github.workflow_sha }}');
  for (const name of ['Quiet checkout exact candidate', 'Mark complete check pending on exact candidate', 'Record exact-candidate result']) {
    expect(protectedStep(name)).toContain('SCAN_SHA: ${{ inputs.candidate || github.event.workflow_run.head_sha }}');
  }
  expect(protectedSteps[0]).toBe(protectedStep('Mark complete check pending on exact candidate'));
  expect(boundaryWorkflow).not.toMatch(/continue-on-error|steps\.policy|--all-refs|refs\/heads\/\*|refs\/tags\/\*|--depth|--shallow/);
  const scanStep = protectedStep('Complete protected candidate scan');
  expect(scanStep).toContain('BOUNDARY_POLICY_GZ: ${{ secrets.BOUNDARY_POLICY_GZ }}');
  expect(scanStep).toContain('node trusted/scripts/scan-public-history.mjs --repo candidate --policy');
  expect(scanStep).not.toContain('        if:');
  for (const name of ['Record exact-candidate result', 'Remove protected input']) {
    expect(protectedStep(name)).toContain('        if: always()');
  }
  expect(protectedStep('Record exact-candidate result')).toContain('RESULT: ${{ steps.protected_scan.outcome }}');
});

it.each(['unset', 'empty', 'valid', 'invalid-base64', 'invalid-gzip', 'corrupt-gzip', 'malformed', 'whitespace', 'incomplete', 'finding', 'foreign-finding'])(
  'protected workflow handles %s compressed policy/candidate without leaking values or inventing a pass', async kind => {
    const cwd = join(scratch, `protected-workflow-${kind}`); mkdirSync(cwd);
    const temp = join(cwd, 'temp'); mkdirSync(temp);
    const encode = text => gzipSync(text).toString('base64');
    const valid = encode(readFileSync(policy, 'utf8'));
    const corrupt = gzipSync(readFileSync(policy, 'utf8')); corrupt[corrupt.length - 8] ^= 1;
    const input = { unset: undefined, empty: '', 'invalid-base64': valid + '!',
      'invalid-gzip': Buffer.from('synthetic-invalid-gzip').toString('base64'),
      'corrupt-gzip': corrupt.toString('base64'), malformed: encode('{synthetic-invalid-policy'),
      whitespace: encode(' '), incomplete: encode('{}') };
    const workflowEnv = { ...env, RUNNER_TEMP: temp };
    if (kind !== 'unset') workflowEnv.BOUNDARY_POLICY_GZ = input[kind] ?? valid;
    const run = name => spawnSync('bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c',
      workflowBlock(protectedStep(name), 'run')], { cwd, env: workflowEnv, encoding: 'utf8' });
    const fixtureData = pinnedFixture(`protected-candidate-${kind}`);
    const candidate = fixtureData.repo;
    if (kind === 'finding' || kind === 'foreign-finding') {
      if (kind === 'foreign-finding') git(candidate, 'checkout', '-qb', 'foreign');
      writeFileSync(join(candidate, 'README.md'), literals.A[0]); commit(candidate, 'Synthetic finding');
      writeFileSync(join(candidate, 'README.md'), 'Clean current content\n'); commit(candidate, 'Remove finding');
      if (kind === 'foreign-finding') {
        copyFileSync('scripts/test/fixtures/synthetic-secret.txt', join(candidate, 'README.md')); commit(candidate, 'Foreign secret');
        git(candidate, 'checkout', '-qb', 'task', 'main');
        writeFileSync(join(candidate, 'LICENSE'), 'Clean candidate\n'); commit(candidate, 'Candidate change');
      }
    }
    symlinkSync(candidate, join(cwd, 'candidate'));
    mkdirSync(join(cwd, 'trusted/scripts'), { recursive: true });
    for (const file of ['boundary-lib.mjs', 'boundary-baseline.mjs', 'boundary-self-check.mjs', 'scan-public-history.mjs', 'export-boundary.json']) copyFileSync(join('scripts', file), join(cwd, 'trusted/scripts', file));
    copyFileSync('.gitleaks.toml', join(cwd, 'trusted/.gitleaks.toml'));
    copyFileSync(fixtureData.baselineFile, join(cwd, 'trusted/scripts/boundary-baseline.json'));
    const statuses = []; let resultSummary = '';
    const sha = git(candidate, 'rev-parse', 'HEAD');
    workflowEnv.SCAN_SHA = sha;
    const core = { summary: { addRaw(value) { resultSummary += value; return this; }, async write() {} } };
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
    const post = (name, outcome) => new AsyncFunction('github', 'context', 'core', 'process', workflowBlock(protectedStep(name), 'script'))(
      { rest: { repos: { createCommitStatus: async status => statuses.push(status) } } },
      { repo: { owner: 'example-owner', repo: 'example-repo' }, serverUrl: 'https://github.com', runId: 1 }, core,
      { env: { SCAN_SHA: sha, RESULT: outcome } },
    );
    await post('Mark complete check pending on exact candidate');
    const result = run('Complete protected candidate scan');
    const passed = kind === 'valid' || kind === 'foreign-finding';
    expect(result.status).toBe(passed ? 0 : 1);
    if (!passed) expect(result.stderr).toContain(kind === 'finding' ? 'Boundary failed' :
      kind === 'incomplete' ? 'Protected policy incomplete' :
      ['malformed', 'whitespace'].includes(kind) ? 'Protected policy unreadable' : 'Protected policy decoding failed');
    await post('Record exact-candidate result', passed ? 'success' : 'failure');
    expect(statuses).toMatchObject([
      { sha, state: 'pending', context: 'public-boundary' },
      { sha, state: passed ? 'success' : 'failure', context: 'public-boundary',
        target_url: 'https://github.com/example-owner/example-repo/actions/runs/1' },
    ]);
    expect(resultSummary.includes('PASS')).toBe(passed);
    const publicOutput = result.stdout + result.stderr + resultSummary +
      (existsSync(join(temp, 'complete.json')) ? readFileSync(join(temp, 'complete.json'), 'utf8') : '');
    for (const literal of Object.values(literals).flat()) expect(publicOutput).not.toContain(literal);
    if (!passed) expect(publicOutput).not.toContain('PASS');
    if (existsSync(join(temp, 'policy.json'))) expect(statSync(join(temp, 'policy.json')).mode & 0o777).toBe(0o600);
    expect(run('Remove protected input').status).toBe(0);
    expect(existsSync(join(temp, 'policy.json'))).toBe(false);
    console.log(`protected-workflow-${kind}: scan exit ${result.status}, status ${statuses[1].state}`);
  },
);

it.each(['skipped', 'cancelled', 'failure', ''])('protected workflow fails when the scan outcome is %s', async outcome => {
  const statuses = [];
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  await new AsyncFunction('github', 'context', 'core', 'process', workflowBlock(protectedStep('Record exact-candidate result'), 'script'))(
    { rest: { repos: { createCommitStatus: async status => statuses.push(status) } } },
    { repo: { owner: 'example-owner', repo: 'example-repo' }, serverUrl: 'https://github.com', runId: 1 },
    { summary: { addRaw() { return this; }, async write() {} } },
    { env: { SCAN_SHA: 'a'.repeat(40), RESULT: outcome } },
  );
  expect(statuses).toMatchObject([{ sha: 'a'.repeat(40), state: 'failure', context: 'public-boundary' }]);
});

it.each(['history', 'branch', 'tag-metadata', 'commit-metadata', 'ref', 'path'])('exact policy rejects %s markers', mode => {
  const repo = fixture(`marker-${mode}`);
  if (mode === 'history' || mode === 'branch') {
    if (mode === 'branch') git(repo, 'checkout', '-qb', 'side');
    writeFileSync(join(repo, 'README.md'), literals.A[0]); commit(repo, 'Plant marker');
    if (mode === 'history') { writeFileSync(join(repo, 'README.md'), 'Clean\n'); commit(repo, 'Remove marker'); }
    else git(repo, 'checkout', '-q', 'main');
  } else if (mode === 'tag-metadata') git(repo, '-c', 'tag.gpgsign=false', 'tag', '-a', 'synthetic-tag', '-m', literals.A[0]);
  else if (mode === 'commit-metadata') git(repo, '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', literals.A[0]);
  else if (mode === 'ref') git(repo, 'branch', literals.A[0]);
  else { writeFileSync(join(repo, 'project-register.json'), '{}'); commit(repo, 'Forbidden path'); }
  const report = join(scratch, `${mode}.json`);
  expect(() => scanBoundary(repo, { allRefs: true, policyFile: policy, scratch, reportFile: report })).toThrow('Boundary failed');
  expect(JSON.parse(readFileSync(report)).findings.some(item => mode === 'path' ? item.category === 'path-or-mode' : item.category === 'A')).toBe(true);
});

it('rejects binary files, symlinks, unapproved files and unsafe manifest mappings', () => {
  const repo = fixture('binary'); writeFileSync(join(repo, 'README.md'), Buffer.from([0, 255])); commit(repo, 'Binary');
  expect(() => scan(repo)).toThrow('Boundary failed');
  const linkRepo = fixture('symlink'); rmSync(join(linkRepo, 'README.md'));
  symlinkSync('synthetic-target', join(linkRepo, 'README.md')); commit(linkRepo, 'Symlink');
  expect(() => scan(linkRepo)).toThrow('Boundary failed');
  const blobRepo = fixture('blob-ref');
  const blob = execFileSync('git', ['-C', blobRepo, 'hash-object', '-w', '--stdin'], { input: 'Synthetic blob', env, encoding: 'utf8' }).trim();
  git(blobRepo, 'update-ref', 'refs/tags/blob-tag', blob);
  expect(() => scan(blobRepo)).toThrow('Boundary failed');
  for (const to of ['../escape', 'live/source.ts', 'project-register.json', '.git/config']) {
    expect(() => validateBoundary({ version: 1, files: [{ from: 'README.md', to }] })).toThrow();
  }
  expect(() => validateBoundary({ ...boundary, files: [boundary.files[0], boundary.files[0]] })).toThrow();
  expect(inspectText('example@example.invalid', 'sample', literals)).toEqual([]);
  expect(inspectText(['C', '0123456789'].join(''), 'sample', literals)[0].category).toBe('slack-id');
});

it('scans annotated tag secrets as metadata, beyond the patch history', () => {
  const repo = fixture('tag-secret-metadata');
  git(repo, '-c', 'tag.gpgsign=false', 'tag', '-a', 'synthetic-tag', '-m', readFileSync('scripts/test/fixtures/synthetic-secret.txt', 'utf8'));
  expect(() => scan(repo)).toThrow('Gitleaks dir failed');
});

// Construct the non-example address so the test source itself is exportable.
const rejectedEmail = ['synthetic-boundary-probe', 'synthetic.invalid'].join('@');
function capturedScan(repo, mode, label) {
  const report = join(scratch, `${label}.json`);
  const result = spawnSync(process.execPath, ['scripts/scan-public-history.mjs', '--repo', repo,
    '--all-refs', ...(mode === 'generic' ? ['--generic'] : ['--policy', policy]), '--scratch', scratch, '--report', report],
  { env, encoding: 'utf8' });
  const outputs = [readFileSync(report, 'utf8'), result.stdout, result.stderr];
  outputs.forEach(output => expect(output).not.toContain(rejectedEmail));
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Boundary failed');
  return JSON.parse(outputs[0]);
}

it.each(['generic', 'complete'].flatMap(mode => ['branch', 'tag'].map(kind => ({ mode, kind }))))(
  'redacts rejected $kind names with verifiable ref identities in $mode mode', ({ mode, kind }) => {
    const repo = fixture(`redacted-${mode}-${kind}`);
    const name = `synthetic-${rejectedEmail}`;
    if (kind === 'branch') git(repo, 'branch', '-m', name);
    else git(repo, '-c', 'tag.gpgsign=false', 'tag', '-a', name, '-m', 'Synthetic tag');
    const fullName = `refs/${kind === 'branch' ? 'heads' : 'tags'}/${name}`;
    const oid = git(repo, 'rev-parse', fullName);
    const names = git(repo, 'for-each-ref', '--sort=refname', '--format=%(refname)').split('\n');
    const identity = { index: names.indexOf(fullName), oid,
      nameDigest: createHash('sha256').update(fullName).digest('hex') };
    const report = capturedScan(repo, mode, `ref-${mode}-${kind}`);
    expect(report.complete).toBe(mode === 'complete');
    expect(report.refs).toContainEqual(identity);
    expect(report.refs.every(ref => Object.keys(ref).sort().join(',') === 'index,nameDigest,oid')).toBe(true);
    expect(report.findings).toContainEqual({ object: identity, line: 1, category: 'email' });
    if (kind === 'branch') expect(report.refs).toHaveLength(1);
  },
);

it.each(['generic', 'complete'].flatMap(mode => ['path', 'commit-message', 'tag-message', 'content'].map(kind => ({ mode, kind }))))(
  'never echoes rejected $kind values in $mode mode', ({ mode, kind }) => {
    const repo = fixture(`redacted-${mode}-${kind}`);
    if (kind === 'path') { writeFileSync(join(repo, rejectedEmail), 'Synthetic path'); commit(repo, 'Path fixture'); }
    else if (kind === 'commit-message') git(repo, '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', rejectedEmail);
    else if (kind === 'tag-message') git(repo, '-c', 'tag.gpgsign=false', 'tag', '-a', 'synthetic-tag', '-m', rejectedEmail);
    else { writeFileSync(join(repo, 'README.md'), rejectedEmail); commit(repo, 'Content fixture'); }
    expect(capturedScan(repo, mode, `value-${mode}-${kind}`).findings.some(item => item.category === 'email')).toBe(true);
  },
);

it.each(['git', 'filesystem', 'report'])('redacts scanner %s failure diagnostics', kind => {
  const repo = kind === 'git' ? join(scratch, rejectedEmail) : fixture(`error-${kind}`);
  const blocked = join(scratch, `blocked-${kind}-${rejectedEmail}`);
  if (kind === 'filesystem') writeFileSync(blocked, 'Synthetic non-directory');
  const result = spawnSync(process.execPath, ['scripts/scan-public-history.mjs', '--repo', repo,
    '--generic', '--scratch', kind === 'filesystem' ? blocked : scratch,
    ...(kind === 'report' ? ['--report', join(blocked, 'report.json')] : [])], { env, encoding: 'utf8' });
  expect(result.status).toBe(1);
  expect(result.stdout + result.stderr).not.toContain(rejectedEmail);
  expect(result.stderr).toContain('values redacted');
});

// Extract and execute the actual pre-scan shell blocks, rather than copies of
// individual fetch commands. A new empty destination exercises the first fetch.
const checkoutBlocks = ['checks', 'boundary'].flatMap(template => {
  const workflow = readFileSync(`scripts/export-templates/${template}.yml`, 'utf8');
  if (workflow.includes('actions/checkout@')) throw new Error('Pre-scan checkout action must not log candidate data');
  return [...workflow.matchAll(/      - name: (Quiet checkout [^\n]+)\n([\s\S]*?)(?=      - |$)/g)].map(match => {
    const path = /CHECKOUT_PATH: (.+)/.exec(match[2])[1];
    const script = match[2].split('        run: |\n')[1].split('\n').map(line => line.slice(10)).join('\n');
    return { template, name: match[1], path, script };
  });
});
it.each(checkoutBlocks)('workflow $template / $name hides refs, subjects and Git errors on first fetch', ({ template, name, path, script }) => {
  const id = `${template}-${name.replaceAll(' ', '-')}`;
  const source = fixture(`workflow-source-${id}`);
  git(source, 'branch', '-m', `synthetic-${rejectedEmail}`);
  git(source, '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', `Synthetic subject ${rejectedEmail}`);
  git(source, 'tag', `synthetic-${rejectedEmail}`);
  const sha = git(source, 'rev-parse', 'HEAD');
  const remote = join(scratch, `remote-${id}.git`);
  execFileSync('git', ['clone', '--quiet', '--bare', source, remote], { env, stdio: 'pipe' });
  for (const failure of [false, true]) {
    const cwd = join(scratch, `checkout-${id}-${failure}`); mkdirSync(cwd);
    const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', script], {
      cwd, env: { ...env, SCAN_SHA: sha, CHECKOUT_PATH: path, GH_TOKEN: '',
        SOURCE_URL: failure ? join(scratch, `missing-${rejectedEmail}.git`) : remote }, encoding: 'utf8',
    });
    expect(result.stdout + result.stderr).not.toContain(rejectedEmail);
    expect(result.status).toBe(failure ? 1 : 0);
    if (failure) expect(result.stderr).toBe('Boundary checkout failed; values redacted\n');
    else {
      expect(result.stdout + result.stderr).toBe('');
      const checkout = join(cwd, path);
      expect(git(checkout, 'rev-parse', 'HEAD')).toBe(sha);
      expect(git(checkout, 'log', '-1', '--format=%s')).toContain(rejectedEmail);
      expect(git(checkout, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/boundary-candidate');
      expect(git(checkout, 'rev-list', '--count', 'HEAD')).toBe('2');
      expect(git(checkout, 'rev-parse', '--is-shallow-repository')).toBe('false');
    }
  }
});

it('accepts reviewed Apache-2.0 uppercase wording but still flags Slack-shaped IDs', () => {
  for (const line of ['TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION',
    'WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND', 'DASHBOARD']) expect(inspectText(line, 'LICENSE')).toEqual([]);
  expect(inspectText(['owner U0', 'ABCDEFGH'].join(''), 'x').map(f => f.category)).toEqual(['slack-id']);
  expect(inspectText(['CONDITIONS', 'X'].join(''), 'x').map(f => f.category)).toEqual(['slack-id']);
});

it('generic precheck accepts a version tag at audited main and checks its annotation', () => {
  const repo = fixture('version-tag');
  git(repo, '-c', 'tag.gpgsign=false', 'tag', '-a', 'v0.1.0', '-m', 'Release v0.1.0');
  expect(git(repo, 'rev-parse', 'v0.1.0^{}')).toBe(git(repo, 'rev-parse', 'main'));
  expect(scanBoundary(repo, { allRefs: true, generic: true, scratch })).toMatchObject({ findings: [], commits: 1 });
});


it.each(['generic', 'complete'])('release boundary %s scans tag ref, message, tagger identity and tagged notes', mode => {
  for (const kind of ['ref', 'message', 'tagger', 'notes']) {
    const repo = fixture(`release-${mode}-${kind}`);
    mkdirSync(join(repo, 'docs'));
    writeFileSync(join(repo, 'docs/release-notes.md'), kind === 'notes' ? rejectedEmail : 'Reviewed release notes\n');
    commit(repo, 'Release notes');
    const tag = kind === 'ref' ? `v0.1.0-${rejectedEmail}` : 'v0.1.0';
    execFileSync('git', ['-C', repo, '-c', 'tag.gpgsign=false', 'tag', '-a', tag, '-m', kind === 'message' ? rejectedEmail : 'Release v0.1.0'], {
      env: { ...env, ...(kind === 'tagger' ? { GIT_COMMITTER_EMAIL: rejectedEmail } : {}) }, stdio: 'pipe',
    });
    if (kind === 'notes') {
      writeFileSync(join(repo, 'docs/release-notes.md'), 'Clean later notes\n'); commit(repo, 'Later notes');
    }
    expect(capturedScan(repo, mode, `release-${mode}-${kind}`).findings.some(item => item.category === 'email')).toBe(true);
  }
});

it('protected release boundary checks tagger and notes against the exact private policy', () => {
  for (const kind of ['tagger', 'notes']) {
    const repo = fixture(`release-policy-${kind}`);
    mkdirSync(join(repo, 'docs'));
    writeFileSync(join(repo, 'docs/release-notes.md'), kind === 'notes' ? literals.A[0] : 'Reviewed notes\n');
    commit(repo, 'Release notes');
    execFileSync('git', ['-C', repo, '-c', 'tag.gpgsign=false', 'tag', '-a', 'v0.1.0', '-m', 'Release v0.1.0'], {
      env: { ...env, ...(kind === 'tagger' ? { GIT_COMMITTER_NAME: literals.A[0] } : {}) }, stdio: 'pipe',
    });
    expect(() => scan(repo)).toThrow('Boundary failed');
  }
});


it.each(['generic', 'complete'])('%s candidate-only scan passes with an unrelated unapproved file; all-refs reports path-or-mode', mode => {
  const repo = fixture(`candidate-isolation-${mode}`);
  const options = mode === 'generic' ? { generic: true } : { policyFile: policy };
  git(repo, 'checkout', '-qb', 'unrelated');
  writeFileSync(join(repo, 'unapproved.txt'), 'Unrelated content\n'); commit(repo, 'Unrelated file');
  git(repo, 'checkout', '-qb', 'candidate', 'main');
  writeFileSync(join(repo, 'README.md'), 'Candidate content\n'); commit(repo, 'Candidate change');
  for (const allRefs of [false, true]) {
    const reportFile = join(scratch, `candidate-${mode}-${allRefs}.json`);
    const result = spawnSync(process.execPath, ['scripts/scan-public-history.mjs', '--repo', repo,
      ...(mode === 'generic' ? ['--generic'] : ['--policy', policy]), ...(allRefs ? ['--all-refs'] : []), '--scratch', scratch, '--report', reportFile], { env, encoding: 'utf8' });
    const report = JSON.parse(readFileSync(reportFile, 'utf8'));
    expect(result.status).toBe(allRefs ? 1 : 0);
    expect(report.commits).toBe(allRefs ? 3 : 2);
    expect(report.findings.map(item => item.category)).toEqual(allRefs ? ['path-or-mode'] : []);
    expect(readFileSync(reportFile, 'utf8')).not.toMatch(/unrelated|candidate|refs\/heads/);
    console.log(`candidate isolation ${allRefs ? '--all-refs' : 'default'}: exit ${result.status}, ${report.commits} commits, categories ${JSON.stringify(report.findings.map(item => item.category))}`);
  }
  // The gitleaks subprocess must use the same candidate-only history scope.
  git(repo, 'checkout', '-q', 'unrelated');
  copyFileSync('scripts/test/fixtures/synthetic-secret.txt', join(repo, 'README.md')); commit(repo, 'Unrelated secret');
  git(repo, 'checkout', '-q', 'candidate');
  expect(scanBoundary(repo, { ...options, scratch }).findings).toEqual([]);
  expect(() => scanBoundary(repo, { ...options, allRefs: true, scratch })).toThrow('Gitleaks git failed');
});

it.each(['generic', 'complete'])('%s candidate-only scan rejects an unapproved file removed from its own history', mode => {
  const repo = fixture(`candidate-history-${mode}`);
  const options = mode === 'generic' ? { generic: true } : { policyFile: policy };
  git(repo, 'checkout', '-qb', 'candidate');
  writeFileSync(join(repo, 'unapproved.txt'), 'Historical content\n'); commit(repo, 'Historical file');
  rmSync(join(repo, 'unapproved.txt')); commit(repo, 'Remove historical file');
  const reportFile = join(scratch, `candidate-history-${mode}.json`);
  expect(() => scanBoundary(repo, { ...options, scratch, reportFile })).toThrow('Boundary failed');
  expect(JSON.parse(readFileSync(reportFile, 'utf8')).findings.map(item => item.category)).toEqual(['path-or-mode']);
});

it('keeps candidate CI and its template identical without fetching other branch or tag refs', () => {
  const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
  expect(ci).toBe(readFileSync('scripts/export-templates/checks.yml', 'utf8'));
  expect(ci).not.toMatch(/refs\/heads\/\*|refs\/tags\/\*|--all-refs|--depth|--shallow/);
  expect(ci).toContain('fetch --quiet --no-progress --no-tags origin "$SCAN_SHA"');
  expect(ci).toContain('node scripts/scan-public-history.mjs --generic');
});

function pinnedFixture(name, withSecret = false, treeLines = [literals.A[0]]) {
  const repo = fixture(`baseline-${name}`);
  writeFileSync(join(repo, 'README.md'), `${literals.D[0]}\n`); commit(repo, 'Historical marker');
  const historical = git(repo, 'rev-parse', 'HEAD:README.md');
  if (withSecret) {
    copyFileSync('scripts/test/fixtures/synthetic-secret.txt', join(repo, 'README.md')); commit(repo, 'Historical credential fixture');
  }
  writeFileSync(join(repo, 'README.md'), `Before\n${treeLines.join('\n')}\nAfter\n`); commit(repo, 'Reviewed tree');
  const trustedCommit = git(repo, 'rev-parse', 'HEAD');
  const reportFile = join(scratch, `${name}-initial.json`);
  try { scanBoundary(repo, { policyFile: policy, scratch, reportFile }); } catch { /* Capture findings, including secret failures. */ }
  const findings = JSON.parse(readFileSync(reportFile, 'utf8')).findings;
  const treeBlob = git(repo, 'rev-parse', 'HEAD:README.md');
  const baseline = { trustedCommit, policySha256: createHash('sha256').update(readFileSync(policy)).digest('hex'), entries: findings.map(finding => ({
    ...finding, scope: finding.object === treeBlob ? 'tree' : 'history', ...(finding.object === treeBlob ? { path: 'README.md' } : {}),
  })) };
  const baselineFile = join(scratch, `${name}-baseline.json`); writeFileSync(baselineFile, JSON.stringify(baseline));
  return { repo, baseline, baselineFile, historical, reportFile: join(scratch, `${name}-result.json`) };
}

const allRefsCases = [
  ['P1 main and old/new tags clean', true],
  ['P2 other branch clean edit', true],
  ['P3 independent branch line shifts', true],
  ['N1 other branch protected copy', false, 'A'],
  ['N2 other branch historical blob reuse', false, 'D'],
  ['N3 old tag protected annotation', false, 'A'],
  ['N4 old tag-only commit from older history', false, 'A'],
  ['N5 new tag protected annotation', false, 'A'],
  ['N6 new tag non-reserved tagger', false, 'email'],
  ['N7 old branch at trusted history', true],
  ['N8 side branch merge carries pinned line', false, 'baseline-nonlinear'],
  ['N9 older-history fork unchanged pinned blob', false, 'D'],
  ['N10 old tag non-reserved tagger', false, 'email'],
  ['N11 protected ref name', false, 'A'],
  ['N12 side branch commit metadata', false, 'A'],
  ['N13 unrelated root carries pinned blob', false, 'D'],
  ['N14 side branch historical secret', false, 'gitleaks'],
  ['N15 other branch shifted protected copy', false, 'A'],
];
it.each(allRefsCases)('protected all-refs baseline %s', (name, passes, category) => {
  const { repo, baseline, baselineFile, historical, reportFile } = pinnedFixture(`all-refs-${name.split(' ')[0]}`);
  const older = git(repo, 'rev-parse', `${baseline.trustedCommit}^`);
  const original = readFileSync(join(repo, 'README.md'), 'utf8');
  const historicalBytes = execFileSync('git', ['-C', repo, 'cat-file', 'blob', historical], { env });
  const tag = (ref, target, message = 'Reviewed release', email = env.GIT_COMMITTER_EMAIL) =>
    execFileSync('git', ['-C', repo, '-c', 'tag.gpgsign=false', 'tag', '-a', ref, target, '-m', message], {
      env: { ...env, GIT_COMMITTER_EMAIL: email }, stdio: 'pipe',
    });
  tag('v0.1.0', older);
  writeFileSync(join(repo, 'README.md'), `${original}Main suffix\n`); commit(repo, 'Main change');
  const main = git(repo, 'rev-parse', 'HEAD');
  tag('v0.2.0', main);
  const code = name.split(' ')[0];
  if (['P2', 'P3', 'N1', 'N2', 'N8', 'N12', 'N14', 'N15'].includes(code)) {
    git(repo, 'checkout', '-qb', 'side', code === 'P3' ? baseline.trustedCommit : main);
    if (code === 'N2') writeFileSync(join(repo, 'LICENSE'), historicalBytes);
    else if (code === 'N12') git(repo, '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', literals.A[0]);
    else if (code === 'N14') {
      copyFileSync('scripts/test/fixtures/synthetic-secret.txt', join(repo, 'LICENSE')); commit(repo, 'Historical secret');
      rmSync(join(repo, 'LICENSE'));
    } else writeFileSync(join(repo, 'README.md'), `${['P3', 'N15'].includes(code) ? 'Side prefix\n' : ''}${original}Side suffix\n${['N1', 'N15'].includes(code) ? literals.A[0] + '\n' : ''}`);
    if (code !== 'N12') commit(repo, 'Side change');
    if (code === 'N2') expect(git(repo, 'rev-parse', 'HEAD:LICENSE')).toBe(historical);
    if (code === 'P3') {
      writeFileSync(join(repo, 'README.md'), `Another prefix\nSide prefix\n${original}Side suffix\n`);
      commit(repo, 'Second side shift');
    }
    if (code === 'N8') {
      git(repo, 'checkout', '-qb', 'topic', main);
      writeFileSync(join(repo, 'LICENSE'), 'Topic change\n'); commit(repo, 'Topic change');
      git(repo, 'checkout', '-q', 'side');
      git(repo, '-c', 'commit.gpgsign=false', 'merge', '--no-ff', '-m', 'Side merge', 'topic');
    }
    git(repo, 'checkout', '-q', 'main');
  }
  if (['N3', 'N5', 'N6', 'N10'].includes(code)) {
    const old = ['N3', 'N10'].includes(code);
    git(repo, 'tag', '-d', old ? 'v0.1.0' : 'v0.2.0');
    tag(old ? 'v0.1.0' : 'v0.2.0', old ? older : main,
      ['N3', 'N5'].includes(code) ? literals.A[0] : 'Reviewed release',
      ['N6', 'N10'].includes(code) ? rejectedEmail : env.GIT_COMMITTER_EMAIL);
  }
  if (['N4', 'N9'].includes(code)) {
    git(repo, 'checkout', '-qb', 'older-fork', older);
    if (code === 'N4') writeFileSync(join(repo, 'README.md'), `${literals.A[0]}\n`);
    else writeFileSync(join(repo, 'LICENSE'), 'Clean unrelated edit\n');
    commit(repo, 'Older history fork');
    if (code === 'N4') tag('v0.0.9', 'HEAD');
    git(repo, 'checkout', '-q', 'main');
    if (code === 'N4') git(repo, 'branch', '-D', 'older-fork');
  }
  if (code === 'N7') git(repo, 'branch', 'old-branch', older);
  if (code === 'N11') git(repo, 'branch', literals.A[0], older);
  if (code === 'N13') {
    git(repo, 'checkout', '--orphan', 'unrelated-root');
    writeFileSync(join(repo, 'README.md'), historicalBytes);
    commit(repo, 'Unrelated root'); git(repo, 'checkout', '-q', 'main');
  }
  const options = { allRefs: true, policyFile: policy, baselineFile, scratch, reportFile };
  if (passes) {
    const report = scanBoundary(repo, options);
    expect(report).toMatchObject({ complete: true, findings: [],
      gitleaks: { historyExit: 0, directoryExit: 0 },
      baseline: { used: true, policyHashMatch: true, counts: { pinned: 2, new: 0 } } });
    expect(report.refs).toHaveLength(code === 'P1' ? 3 : 4);
    expect(report.baseline.counts.inherited).toBe(code === 'P3' ? 3 : code === 'P2' ? 2 : 1);
  } else {
    expect(() => scanBoundary(repo, options)).toThrow(category === 'gitleaks' ? 'Gitleaks git failed' : 'Boundary failed');
    const report = JSON.parse(readFileSync(reportFile, 'utf8'));
    expect(report.baseline).toMatchObject({ used: true, policyHashMatch: true, counts: { pinned: 2 } });
    if (category === 'gitleaks') expect(report.gitleaks.failed).toBe(true);
    else expect(report.findings.map(finding => finding.category)).toContain(category);
    if (code === 'N8') expect(report.findings.some(finding => finding.category === 'A' && finding.commit === git(repo, 'rev-parse', 'side'))).toBe(true);
    const output = readFileSync(reportFile, 'utf8');
    for (const literal of Object.values(literals).flat()) expect(output).not.toContain(literal);
    expect(output).not.toContain(rejectedEmail);
  }
});

it('protected all-refs baseline fails closed on an unwalked untrusted blob', () => {
  const { repo, baseline } = pinnedFixture('unwalked');
  const oid = execFileSync('git', ['-C', repo, 'hash-object', '-w', '--stdin'], {
    input: literals.A[0], env, encoding: 'utf8',
  }).trim();
  const finding = { object: oid, line: 1, category: 'A' };
  const result = applyBaseline(repo, baseline, [...baseline.entries, finding], new Set([oid]), literals,
    { git: (repo, args) => git(repo, ...args), inspectText, BoundaryError }, { allRefs: true });
  expect(result.findings).toContainEqual({ ...finding, category: 'A-unwalked' });
});

const baselineCases = [
  ['P1 unchanged', true], ['P2 shifted line', true], ['P3 two shifts', true], ['P4 historical pinned blob', true],
  ['F1 changed line', false], ['F2 copy', false], ['F3 rename', false], ['F4 delete and readd', false],
  ['F5 revert', false], ['F6 intermediate commit', false], ['F7 same file copy', false], ['F8 commit message', false],
  ['F9 merge', false], ['F10 unrelated root', false], ['F11 UNSET', false], ['F11 mismatch', false],
  ['F12 historical secret', false], ['F13 historical blob reuse', false],
];
it.each(baselineCases)('protected baseline %s', (name, passes) => {
  const data = pinnedFixture(name.replaceAll(' ', '-'), name.startsWith('F12'));
  const { repo, baseline, baselineFile, historical, reportFile } = data;
  const original = readFileSync(join(repo, 'README.md'), 'utf8');
  const write = content => writeFileSync(join(repo, 'README.md'), content);
  const save = () => commit(repo, 'Candidate change');
  if (name.startsWith('P1')) { writeFileSync(join(repo, 'LICENSE'), 'Synthetic license\n'); save(); }
  if (name.startsWith('P2') || name.startsWith('P3')) { write(`Prefix\n${original}`); save(); }
  if (name.startsWith('P3')) { write(`Second prefix\nPrefix\n${original}`); save(); }
  if (name.startsWith('P4')) { write(`${original}Suffix\n`); save(); }
  if (name.startsWith('F1 ')) { write(original.replace(literals.A[0], `${literals.A[0]}x`)); save(); }
  if (name.startsWith('F2')) { copyFileSync(join(repo, 'README.md'), join(repo, 'LICENSE')); save(); }
  if (name.startsWith('F3')) { git(repo, 'mv', 'README.md', 'LICENSE'); save(); }
  if (name.startsWith('F4')) { rmSync(join(repo, 'README.md')); save(); write(original); save(); }
  if (name.startsWith('F5')) { write('Clean replacement\n'); save(); git(repo, '-c', 'commit.gpgsign=false', 'revert', '--no-edit', 'HEAD'); }
  if (name.startsWith('F6')) { write(`${original}${literals.A[0]}x\n`); save(); write(original); save(); }
  if (name.startsWith('F7')) { write(`${original}${literals.A[0]}\n`); save(); }
  if (name.startsWith('F8')) git(repo, '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', literals.A[0]);
  if (name.startsWith('F9')) {
    git(repo, 'checkout', '-qb', 'side'); writeFileSync(join(repo, 'LICENSE'), 'Side\n'); save();
    git(repo, 'checkout', '-q', 'main'); write(`${original}Main\n`); save();
    git(repo, '-c', 'commit.gpgsign=false', 'merge', '--no-ff', '-m', 'Merge fixture', 'side');
  }
  if (name.startsWith('F10')) { git(repo, 'checkout', '--orphan', 'unrelated'); write(original); save(); }
  if (name.startsWith('F11')) { baseline.policySha256 = name.endsWith('UNSET') ? 'UNSET' : '0'.repeat(64); writeFileSync(baselineFile, JSON.stringify(baseline)); }
  if (name.startsWith('F13')) { writeFileSync(join(repo, 'LICENSE'), git(repo, 'cat-file', 'blob', historical)); save(); }
  const options = { policyFile: policy, baselineFile, scratch, reportFile };
  if (passes) {
    const report = scanBoundary(repo, options);
    expect(report.findings).toEqual([]);
    expect(report.baseline).toMatchObject({ used: true, policyHashMatch: true, counts: { pinned: 2, new: 0 } });
    if (name.startsWith('P2') || name.startsWith('P3') || name.startsWith('P4')) expect(report.baseline.counts.inherited).toBe(name.startsWith('P3') ? 2 : 1);
  } else {
    expect(() => scanBoundary(repo, options)).toThrow(name.startsWith('F11') ? /actual sha256: [a-f0-9]{64}/ : name.startsWith('F12') ? 'Gitleaks git failed' : 'Boundary failed');
    const report = JSON.parse(readFileSync(reportFile, 'utf8'));
    if (name.startsWith('F10')) expect(report.baseline.used).toBe(false);
    else if (name.startsWith('F11')) expect(report.baseline.policyHashMatch).toBe(false);
    else if (name.startsWith('F12')) expect(report.gitleaks.failed).toBe(true);
    else expect(report.findings.some(finding => finding.category === (name.startsWith('F9') ? 'baseline-nonlinear' : name.startsWith('F13') ? 'D' : 'A'))).toBe(true);
  }
});

it('rejects unpinned findings at the trusted commit and mismatched intended ref sets', () => {
  const { repo, baseline, baselineFile } = pinnedFixture('unpinned');
  baseline.entries.pop(); writeFileSync(baselineFile, JSON.stringify(baseline));
  expect(() => scanBoundary(repo, { policyFile: policy, baselineFile, scratch })).toThrow('Boundary failed');
  expect(() => scanBoundary(repo, { policyFile: policy, scratch, expectedCandidate: '0'.repeat(40) })).toThrow('Scanned ref set differs');
  expect(() => scanBoundary(repo, { policyFile: policy, scratch, allRefs: true, expectedCandidate: baseline.trustedCommit })).toThrow('Scanned ref set differs');
});

it('runs all three local real-policy negative self-check cases with a synthetic policy', () => {
  const { repo, baselineFile } = pinnedFixture('self-check');
  const result = spawnSync(process.execPath, ['scripts/boundary-self-check.mjs', repo, policy, baselineFile, scratch], { env, encoding: 'utf8' });
  expect(result.status).toBe(0);
  expect(result.stdout).toMatch(/copy PASS.*\nchanged-line PASS.*\nhistorical-blob PASS/);
  for (const literal of Object.values(literals).flat()) expect(result.stdout + result.stderr).not.toContain(literal);
});

it.each(['remove-lines', 'delete-path'])('passes the full scan and all negative probes after complete remediation: %s', kind => {
  const treeLines = Array.from({ length: 9 }, (_, index) => literals[['A', 'C', 'S'][index % 3]][0]);
  const { repo, baseline, baselineFile } = pinnedFixture(`remediated-${kind}`, false, treeLines);
  expect(baseline.entries.filter(entry => entry.scope === 'tree')).toHaveLength(9);
  if (kind === 'delete-path') rmSync(join(repo, 'README.md'));
  else writeFileSync(join(repo, 'README.md'), 'Before\nAfter\n');
  commit(repo, 'Remove every approved tree line');
  const report = scanBoundary(repo, { policyFile: policy, baselineFile, scratch });
  expect(report).toMatchObject({ complete: true, findings: [],
    baseline: { used: true, policyHashMatch: true, counts: { pinned: 10, inherited: 0, new: 0 } },
    gitleaks: { historyExit: 0, directoryExit: 0 } });
  const result = spawnSync(process.execPath, ['scripts/boundary-self-check.mjs', repo, policy, baselineFile, scratch], { env, encoding: 'utf8' });
  expect(result.status).toBe(0);
  expect(result.stdout).toMatch(/copy PASS.*\nchanged-line PASS.*\nhistorical-blob PASS/);
  for (const literal of Object.values(literals).flat()) expect(result.stdout + result.stderr).not.toContain(literal);
});

it.each(['tree', 'history'])('fails closed when the immutable %s probe object is missing', scope => {
  const { repo, baseline, baselineFile } = pinnedFixture(`missing-probe-${scope}`);
  baseline.entries.find(entry => entry.scope === scope).object = '0'.repeat(40);
  writeFileSync(baselineFile, JSON.stringify(baseline));
  const result = spawnSync(process.execPath, ['scripts/boundary-self-check.mjs', repo, policy, baselineFile, scratch], { env, encoding: 'utf8' });
  expect(result.status).toBe(1);
  expect(result.stdout).not.toContain('PASS');
  expect(result.stderr).toBe('Protected boundary negative self-check failed; values redacted\n');
});

it.each(['binary', 'mode', 'identity', 'line-deletion'])('preserves complete checks with a baseline: %s', kind => {
  const { repo, baselineFile, reportFile } = pinnedFixture(`additional-${kind}`);
  if (kind === 'binary') writeFileSync(join(repo, 'LICENSE'), Buffer.from([0, 255]));
  if (kind === 'mode') {
    rmSync(join(repo, 'README.md')); symlinkSync('LICENSE', join(repo, 'README.md'));
  }
  if (kind === 'line-deletion') writeFileSync(join(repo, 'README.md'), `${literals.A[0]}\nAfter\n`);
  if (kind === 'identity') execFileSync('git', ['-C', repo, '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'Identity fixture'], {
    env: { ...env, GIT_AUTHOR_NAME: literals.A[0] }, stdio: 'pipe',
  });
  else commit(repo, 'Candidate change');
  const options = { policyFile: policy, baselineFile, scratch, reportFile };
  if (kind === 'line-deletion') expect(scanBoundary(repo, options).baseline.counts.inherited).toBe(1);
  else {
    expect(() => scanBoundary(repo, options)).toThrow('Boundary failed');
    const categories = JSON.parse(readFileSync(reportFile, 'utf8')).findings.map(finding => finding.category);
    expect(categories).toContain({ binary: 'binary', mode: 'path-or-mode', identity: 'A' }[kind]);
  }
});
