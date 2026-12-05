import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { BoundaryError, git, scanBoundary, scannerEnv } from './boundary-lib.mjs';

// Local disposable commits only. Candidate data is never executed or pushed.
export function negativeSelfCheck(repo, policyFile, baselineFile, scratch) {
  const baseline = JSON.parse(readFileSync(baselineFile, 'utf8'));
  const candidate = git(repo, ['rev-parse', 'HEAD']).trim();
  const reachable = new Set(git(repo, ['rev-list', '--objects', '--no-object-names', baseline.trustedCommit]).trim().split('\n'));
  if (baseline.entries.some(entry => !reachable.has(entry.object))) throw new BoundaryError('Negative self-check baseline object unavailable');
  const candidatePaths = new Set(git(repo, ['ls-tree', '-rz', candidate]).split('\0').filter(Boolean).map(row => row.slice(row.indexOf('\t') + 1)));
  const tree = baseline.entries.find(entry => entry.scope === 'tree');
  const historical = baseline.entries.find(entry => entry.scope === 'history' && git(repo, ['cat-file', '-t', entry.object]).trim() === 'blob');
  if (!tree || !historical) throw new BoundaryError('Negative self-check fixtures unavailable');
  // Trusted blobs remain probe inputs even after the candidate removes every approved line.
  const source = git(repo, ['cat-file', 'blob', tree.object]);
  const original = source.split('\n')[tree.line - 1];
  if (original === undefined) throw new BoundaryError('Negative self-check baseline line unavailable');
  const current = candidatePaths.has(tree.path) ? git(repo, ['show', `${candidate}:${tree.path}`]) : '';
  const line = current.split('\n').indexOf(original);
  const temp = mkdtempSync(join(scratch, 'negative-'));
  const env = { ...scannerEnv(), GIT_AUTHOR_NAME: 'Export', GIT_AUTHOR_EMAIL: 'export@example.invalid',
    GIT_COMMITTER_NAME: 'Export', GIT_COMMITTER_EMAIL: 'export@example.invalid' };
  const cases = ['copy', 'changed-line', 'historical-blob'];
  const results = [];
  try {
    for (const name of cases) {
      const local = join(temp, name); mkdirSync(local);
      const run = args => execFileSync('git', ['-C', local, ...args], { env, stdio: 'pipe' });
      run(['init', '--quiet', '--template=']);
      run(['fetch', '--quiet', '--no-tags', resolve(repo), candidate]);
      run(['checkout', '--quiet', '--detach', candidate]);
      if (name === 'copy') writeFileSync(join(local, 'boundary-probe.txt'), source);
      if (name === 'changed-line') {
        if (line >= 0) {
          const lines = current.split('\n'); lines[line] += 'x';
          writeFileSync(join(local, tree.path), lines.join('\n'));
        } else {
          // Reintroduce a changed protected line when no inherited occurrence survives.
          writeFileSync(join(local, 'boundary-probe.txt'), `${original}x\n`);
        }
      }
      if (name === 'historical-blob') writeFileSync(join(local, 'boundary-probe.txt'), git(repo, ['cat-file', 'blob', historical.object], { encoding: null }));
      run(['add', '--all']);
      run(['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Protected boundary negative probe']);
      const reportFile = join(temp, `${name}.json`);
      let rejected = false;
      try { scanBoundary(local, { policyFile, baselineFile, scratch: temp, reportFile }); }
      catch (error) { if (!(error instanceof BoundaryError)) throw error; rejected = true; }
      const report = JSON.parse(readFileSync(reportFile, 'utf8'));
      const counts = {};
      for (const finding of report.findings) counts[finding.category] = (counts[finding.category] ?? 0) + 1;
      // A structural rejection alone does not prove the protected policy rejected reuse.
      const passed = rejected && report.baseline.policyHashMatch && ['A', 'D', 'C', 'S', 'P', 'E'].some(category => counts[category]);
      console.log(`${name} ${passed ? 'PASS' : 'FAIL'} ${JSON.stringify(counts)}`);
      results.push(passed);
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
  if (results.length !== cases.length || results.some(passed => !passed)) throw new BoundaryError('Protected boundary negative self-check failed');
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  try { negativeSelfCheck(...process.argv.slice(2)); }
  catch { console.error('Protected boundary negative self-check failed; values redacted'); process.exitCode = 1; }
}
