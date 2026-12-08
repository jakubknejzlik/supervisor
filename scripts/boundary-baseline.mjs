import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const key = finding => JSON.stringify([finding.object, finding.line, finding.category]);
const lineKey = finding => JSON.stringify([finding.line, finding.category]);

// The baseline is supplied by reviewed tools, never read from candidate content.
export function baselineContext(repo, file, policyFile, { scannerEnv, BoundaryError }) {
  if (!file) return;
  let baseline;
  try { baseline = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new BoundaryError('Protected boundary baseline unreadable'); }
  if (!/^[a-f0-9]{40}$/.test(baseline.trustedCommit) ||
      !/^(UNSET|[a-f0-9]{64})$/.test(baseline.policySha256) || !Array.isArray(baseline.entries) ||
      baseline.entries.some(entry => !/^[a-f0-9]{40}$/.test(entry.object) || !Number.isInteger(entry.line) || entry.line < 1 ||
        !['A', 'D', 'C', 'S', 'P', 'E'].includes(entry.category) || !['tree', 'history'].includes(entry.scope) ||
        (entry.scope === 'tree' ? typeof entry.path !== 'string' : entry.path !== undefined)) ||
      new Set(baseline.entries.map(key)).size !== baseline.entries.length) throw new BoundaryError('Invalid protected boundary baseline');
  const ancestor = spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', baseline.trustedCommit, 'HEAD'], { env: scannerEnv(), stdio: 'pipe' });
  if (ancestor.status === 1 || ancestor.status === 128) return;
  if (ancestor.status !== 0) throw new BoundaryError('Protected boundary ancestry check failed');
  const policySha256 = createHash('sha256').update(readFileSync(policyFile)).digest('hex');
  return { ...baseline, policyHashMatch: baseline.policySha256 === policySha256, actualPolicySha256: policySha256 };
}

export function applyBaseline(repo, context, objectFindings, blobIds, policy, { git, inspectText, BoundaryError }, { allRefs = false } = {}) {
  const { trustedCommit, entries } = context;
  const pinned = new Set(entries.map(key));
  const reachable = new Set(git(repo, ['rev-list', '--objects', '--no-object-names', trustedCommit]).trim().split('\n'));
  const tree = commit => new Map(git(repo, ['ls-tree', '-rz', commit]).split('\0').filter(Boolean).map(row => {
    const tab = row.indexOf('\t'); return [row.slice(tab + 1), row.slice(0, tab).split(' ')[2]];
  }));
  const initial = tree(trustedCommit);
  for (const entry of entries) {
    if (!reachable.has(entry.object) || (entry.scope === 'tree' && initial.get(entry.path) !== entry.object) ||
        (entry.scope === 'history' && [...initial.values()].includes(entry.object))) throw new BoundaryError('Protected boundary baseline scope mismatch');
  }
  const initialApproved = new Map();
  for (const entry of entries.filter(entry => entry.scope === 'tree')) {
    if (!initialApproved.has(entry.path)) initialApproved.set(entry.path, []);
    initialApproved.get(entry.path).push(entry);
  }
  const stateOf = new Map();
  const walked = new Set();
  const findings = []; let pinnedCount = 0; let inherited = 0;
  const observed = new Set();
  for (const finding of objectFindings) {
    if (reachable.has(finding.object)) {
      if (pinned.has(key(finding))) { pinnedCount++; observed.add(key(finding)); }
      else findings.push(finding);
    } else if (!blobIds.has(finding.object) || finding.category === 'binary') findings.push(finding);
  }
  if (observed.size !== pinned.size) findings.push({ object: trustedCommit, line: 0, category: 'baseline-pin-missing' });
  // Every untrusted commit on every ref is checked after its untrusted parents.
  const range = allRefs ? ['--topo-order', '--reverse', '--all', 'HEAD', `^${trustedCommit}`] : ['--reverse', `${trustedCommit}..HEAD`];
  for (const commit of git(repo, ['rev-list', ...range]).trim().split('\n').filter(Boolean)) {
    const parents = git(repo, ['rev-list', '--parents', '-n', '1', commit]).trim().split(' ').slice(1);
    let approved;
    if (parents.length !== 1) {
      findings.push({ object: commit, line: 0, category: 'baseline-nonlinear' });
      // No inherited state can cross a merge or root.
      approved = new Map();
    } else if (parents[0] === trustedCommit) approved = initialApproved;
    else approved = stateOf.get(parents[0]) ?? new Map();
    const parent = parents[0];
    const current = tree(commit);
    const prior = parent ? tree(parent) : new Map();
    // Forks from older trusted history, roots and merges inherit nothing, including
    // unchanged pinned blobs. Recheck their whole tree rather than only the diff.
    const inherits = parents.length === 1 && (parent === trustedCommit || stateOf.has(parent));
    const changed = parent && (!allRefs || inherits) ? git(repo, ['diff-tree', '-r', '--no-renames', '--no-commit-id', '--name-only', '-z', parent, commit]).split('\0').filter(Boolean) : [...current.keys()];
    const next = new Map(approved);
    for (const path of changed) {
      next.delete(path);
      if (!current.has(path)) continue;
      const oid = current.get(path);
      if (!blobIds.has(oid)) continue; // Structural mode checks reject non-blobs separately.
      walked.add(oid);
      const text = git(repo, ['cat-file', 'blob', oid]);
      const found = inspectText(text, oid, policy);
      const oldApproved = new Set((approved.get(path) ?? []).map(lineKey));
      const hunks = parent && prior.has(path) ? [...git(repo, ['diff-tree', '-r', '--no-renames', '--no-ext-diff', '--no-textconv', '--diff-algorithm=myers', '--no-indent-heuristic', '-U0', parent, commit, '--', path])
        .matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map(match => ({
          oldStart: Number(match[1]), oldCount: Number(match[2] ?? 1), newStart: Number(match[3]), newCount: Number(match[4] ?? 1),
        })) : [];
      const oldLines = prior.has(path) ? git(repo, ['cat-file', 'blob', prior.get(path)]).split('\n') : [];
      const newLines = text.split('\n');
      const accepted = [];
      for (const finding of found) {
        let shift = 0; let changedLine = !prior.has(path);
        for (const hunk of hunks) {
          if (hunk.newCount && finding.line >= hunk.newStart && finding.line < hunk.newStart + hunk.newCount) changedLine = true;
          if (finding.line > hunk.newStart + hunk.newCount - (hunk.newCount ? 1 : 0)) shift += hunk.newCount - hunk.oldCount;
        }
        const oldLine = finding.line - shift;
        if (!changedLine && oldApproved.has(lineKey({ ...finding, line: oldLine })) && oldLines[oldLine - 1] === newLines[finding.line - 1]) {
          accepted.push(finding); inherited++;
        } else findings.push({ ...finding, commit, pathDigest: createHash('sha256').update(path).digest('hex') });
      }
      if (accepted.length) next.set(path, accepted);
    }
    stateOf.set(commit, next);
  }
  // Untrusted blob findings may be omitted only after the commit walk adjudicates them.
  for (const finding of objectFindings) {
    if (!reachable.has(finding.object) && blobIds.has(finding.object) && !walked.has(finding.object)) {
      findings.push({ ...finding, category: `${finding.category}-unwalked` });
    }
  }
  return { findings, pinned: pinnedCount, inherited };
}
