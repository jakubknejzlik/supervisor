import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
export function buildDefines() {
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
  let commit = process.env.SUPERVISOR_BUILD_COMMIT;
  if (!commit) {
    try { commit = execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
    catch { commit = 'unknown'; }
  }
  // Keep build metadata compact and prevent arbitrary environment text reaching UI.
  if (commit !== commit.trim() || !/^[a-f0-9]{7,40}$/.test(commit)) commit = 'unknown';
  return { __SUPERVISOR_VERSION__: JSON.stringify(version), __SUPERVISOR_COMMIT__: JSON.stringify(commit) };
}
