import { createHash } from 'node:crypto';
import { afterAll, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, copyFileSync, symlinkSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { boundary, inspectText, loadPolicy, scanBoundary, validateBoundary } from '../boundary-lib.mjs';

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
const scan = repo => scanBoundary(repo, { policyFile: policy, scratch });
const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
function fixture(name, identity = {}) {
  const repo = join(scratch, name); mkdirSync(repo);
  git(repo, 'init', '--quiet', '--initial-branch=main', '--template=');
  writeFileSync(join(repo, 'README.md'), 'Synthetic fixture\n');
  git(repo, 'add', '.');
  execFileSync('git', ['-C', repo, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Initial'], {
    env: { ...env, ...identity }, stdio: 'pipe',
  });
  return repo;
}
function commit(repo, message) {
  git(repo, 'add', '--all'); git(repo, '-c', 'commit.gpgsign=false', 'commit', '-qm', message);
}
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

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
it('keeps the exported workflow identical and guards every protected action on policy availability', () => {
  expect(readFileSync('scripts/export-templates/boundary.yml', 'utf8')).toBe(boundaryWorkflow);
  for (const step of protectedSteps.slice(1)) {
    const condition = /        if: (.+)/.exec(step)[1];
    expect(condition).toBe(`${step.includes('always()') ? 'always() && ' : ''}steps.policy.outputs.configured == 'true'`);
  }
  expect(boundaryWorkflow).not.toContain('continue-on-error');
  expect(protectedStep('Record exact-candidate result')).toContain('RESULT: ${{ steps.protected_scan.outcome }}');
});

it.each(['unset', 'empty', 'valid', 'malformed', 'whitespace', 'incomplete', 'finding'])(
  'protected workflow handles %s policy without leaking values or inventing a pass', async kind => {
    const cwd = join(scratch, `protected-workflow-${kind}`); mkdirSync(cwd);
    const temp = join(cwd, 'temp'); mkdirSync(temp);
    const outputs = join(temp, 'outputs'); const summary = join(temp, 'summary');
    const input = { empty: '', valid: readFileSync(policy, 'utf8'), malformed: '{synthetic-invalid-policy',
      whitespace: ' ', incomplete: '{}', finding: readFileSync(policy, 'utf8') }[kind];
    const workflowEnv = { ...env, RUNNER_TEMP: temp, GITHUB_OUTPUT: outputs, GITHUB_STEP_SUMMARY: summary };
    if (input !== undefined) workflowEnv.BOUNDARY_POLICY = input;
    const run = name => spawnSync('bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c',
      workflowBlock(protectedStep(name), 'run')], { cwd, env: workflowEnv, encoding: 'utf8' });
    const availability = run('Check protected policy availability');
    expect(availability.status).toBe(0);
    const configured = kind !== 'unset' && kind !== 'empty';
    expect(readFileSync(outputs, 'utf8')).toBe(`configured=${configured}\n`);
    if (!configured) {
      expect(availability.stdout).toContain('::notice::Protected scan not run (local audit)');
      expect(readFileSync(summary, 'utf8')).toContain('NOT RUN (local audit)');
      expect(availability.stdout + readFileSync(summary, 'utf8')).not.toMatch(/PASS|success/);
      expect(existsSync(join(temp, 'policy.json'))).toBe(false);
      expect(existsSync(join(temp, 'complete.json'))).toBe(false);
      return;
    }
    const candidate = fixture(`protected-candidate-${kind}`);
    if (kind === 'finding') { writeFileSync(join(candidate, 'README.md'), literals.A[0]); commit(candidate, 'Synthetic finding'); }
    symlinkSync(candidate, join(cwd, 'candidate'));
    symlinkSync(resolve('.'), join(cwd, 'trusted'));
    const result = run('Complete protected all-ref scan');
    const passed = kind === 'valid';
    expect(result.status).toBe(passed ? 0 : 1);
    if (!passed) expect(result.stderr).toContain(kind === 'finding' ? 'Boundary failed' :
      kind === 'incomplete' ? 'Protected policy incomplete' : 'Protected policy unreadable');
    const statuses = []; let resultSummary = '';
    const core = { summary: { addRaw(value) { resultSummary += value; return this; }, async write() {} } };
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
    await new AsyncFunction('github', 'context', 'core', 'process', workflowBlock(protectedStep('Record exact-candidate result'), 'script'))(
      { rest: { repos: { createCommitStatus: async status => statuses.push(status) } } },
      { repo: { owner: 'example-owner', repo: 'example-repo' }, serverUrl: 'https://github.com', runId: 1 }, core,
      { env: { SCAN_SHA: git(candidate, 'rev-parse', 'HEAD'), RESULT: passed ? 'success' : 'failure' } },
    );
    expect(statuses).toMatchObject([{ state: passed ? 'success' : 'failure', context: 'public-boundary' }]);
    expect(resultSummary.includes('PASS')).toBe(passed);
    const publicOutput = availability.stdout + availability.stderr + result.stdout + result.stderr + resultSummary +
      (existsSync(join(temp, 'complete.json')) ? readFileSync(join(temp, 'complete.json'), 'utf8') : '');
    for (const literal of Object.values(literals).flat()) expect(publicOutput).not.toContain(literal);
    if (!passed) expect(publicOutput).not.toContain('PASS');
    expect(run('Remove protected input').status).toBe(0);
    expect(existsSync(join(temp, 'policy.json'))).toBe(false);
    console.log(`protected-workflow-${kind}: scan exit ${result.status}, status ${statuses[0].state}`);
  },
);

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
  expect(() => scanBoundary(repo, { policyFile: policy, scratch, reportFile: report })).toThrow('Boundary failed');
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
    ...(mode === 'generic' ? ['--generic'] : ['--policy', policy]), '--scratch', scratch, '--report', report],
  { env, encoding: 'utf8' });
  const outputs = [readFileSync(report, 'utf8'), result.stdout, result.stderr];
  outputs.forEach(output => expect(output).not.toContain(rejectedEmail));
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Boundary failed');
  return JSON.parse(outputs[0]);
}

const githubEmail = ['noreply', 'github.com'].join('@');
it.each(['generic', 'complete'].flatMap(mode => ['+0100', '-0700'].map(offset => ({ mode, offset }))))(
  '$mode scan accepts the exact GitHub web-flow committer header ($offset)', ({ mode, offset }) => {
    const repo = fixture(`github-committer-${mode}-${offset}`, {
      GIT_COMMITTER_NAME: 'GitHub', GIT_COMMITTER_EMAIL: githubEmail,
      GIT_COMMITTER_DATE: `2000-01-01T00:00:00${offset}`,
    });
    expect(scanBoundary(repo, { ...(mode === 'generic' ? { generic: true } : { policyFile: policy }), scratch }))
      .toMatchObject({ complete: mode === 'complete', findings: [] });
  },
);

it.each(['generic', 'complete'])('%s scan still flags GitHub web-flow email in the author header', mode => {
  const repo = fixture(`github-author-${mode}`, {
    GIT_AUTHOR_NAME: 'GitHub', GIT_AUTHOR_EMAIL: githubEmail,
    GIT_COMMITTER_NAME: 'GitHub', GIT_COMMITTER_EMAIL: githubEmail,
  });
  expect(capturedScan(repo, mode, `github-author-${mode}`).findings).toEqual([
    { object: git(repo, 'rev-parse', 'HEAD'), line: 2, category: 'email' },
  ]);
});

it.each(['generic', 'complete'])('%s scan still flags GitHub web-flow email in the commit message and preserves line numbers', mode => {
  const repo = fixture(`github-message-${mode}`);
  execFileSync('git', ['-C', repo, '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm',
    `committer GitHub <${githubEmail}> 1795985128 +0100`], {
    env: { ...env, GIT_COMMITTER_NAME: 'GitHub', GIT_COMMITTER_EMAIL: githubEmail }, stdio: 'pipe',
  });
  expect(capturedScan(repo, mode, `github-message-${mode}`).findings).toEqual([
    { object: git(repo, 'rev-parse', 'HEAD'), line: 6, category: 'email' },
  ]);
});

it.each(['generic', 'complete'])('%s scan still flags the web-flow email under a different committer name', mode => {
  const repo = fixture(`github-other-name-${mode}`, {
    GIT_COMMITTER_NAME: 'Someone', GIT_COMMITTER_EMAIL: githubEmail,
  });
  expect(capturedScan(repo, mode, `github-other-name-${mode}`).findings).toEqual([
    { object: git(repo, 'rev-parse', 'HEAD'), line: 3, category: 'email' },
  ]);
});

it.each(['generic', 'complete'])('%s scan still flags a personal committer email on a non-example domain', mode => {
  const repo = fixture(`personal-committer-${mode}`, {
    GIT_COMMITTER_NAME: 'Person', GIT_COMMITTER_EMAIL: ['person', 'corp-sample.io'].join('@'),
  });
  expect(capturedScan(repo, mode, `personal-committer-${mode}`).findings).toEqual([
    { object: git(repo, 'rev-parse', 'HEAD'), line: 3, category: 'email' },
  ]);
});

it.each(['generic', 'complete'].flatMap(mode => ['blob', 'tag', 'path', 'ref'].map(kind => ({ mode, kind }))))(
  '$mode scan still flags GitHub web-flow email in $kind objects or names', ({ mode, kind }) => {
    const repo = fixture(`github-${mode}-${kind}`);
    const header = `committer GitHub <${githubEmail}> 1795985128 +0100`;
    if (kind === 'blob') { writeFileSync(join(repo, 'README.md'), header); commit(repo, 'Blob fixture'); }
    else if (kind === 'tag') git(repo, '-c', 'tag.gpgsign=false', 'tag', '-a', 'synthetic-tag', '-m', header);
    else if (kind === 'path') { writeFileSync(join(repo, githubEmail), 'Path fixture'); commit(repo, 'Path fixture'); }
    else git(repo, 'branch', githubEmail);
    expect(capturedScan(repo, mode, `github-${mode}-${kind}`).findings.some(item => item.category === 'email')).toBe(true);
  },
);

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
      expect(git(checkout, 'for-each-ref', '--format=%(refname)')).toContain(rejectedEmail);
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
  expect(scanBoundary(repo, { generic: true, scratch })).toMatchObject({ findings: [], commits: 1 });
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
