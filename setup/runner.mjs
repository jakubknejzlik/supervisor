import { spawn, spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { mkdirSync, openSync, writeSync, closeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const secretName = /token|secret|pass(?:word|wd)?|credential|api[-_]?key|auth|cookie|private[-_]?key|(?:database|redis|connection)[-_]?(?:url|string)|(?:encryption|signing)[-_]?key/i;
export function redactor(env = {}, args = [], secret = '') {
  const values = [secret, ...Object.entries(env).filter(([key]) => secretName.test(key)).map(([, value]) => value)];
  for (let index = 0; index < args.length; index++) {
    const [key, ...value] = String(args[index]).split('=');
    if (secretName.test(key) && /^(?:--?|\w+=)/.test(args[index])) values.push(value.length ? value.join('=') : args[index + 1]);
  }
  const secrets = [...new Set(values.filter(value => typeof value === 'string' && value))].sort((a, b) => b.length - a.length);
  const redact = text => secrets.reduce((result, value) => result.split(value).join('[redacted]'), String(text));
  redact.suffix = Math.max(0, ...secrets.map(value => value.length - 1));
  return redact;
}

export async function checkToolchain(root, { nodeVersion = process.versions.node, probe = spawnSync, env = process.env } = {}) {
  const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
  const nodeRequired = pkg.engines.node;
  const bunRequired = pkg.packageManager.replace(/^bun@/, '');
  // The repository declares a Node lower bound and an exact Bun package-manager pin.
  const minimum = /^>=(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(nodeRequired);
  if (!minimum) throw new Error('Unsupported Node engine declaration in package.json.');
  const version = /^(\d+)\.(\d+)\.(\d+)$/.exec(nodeVersion.replace(/^v/, ''));
  const lower = minimum.slice(1).map(value => Number(value ?? 0));
  const found = version?.slice(1).map(Number);
  const meets = found && (found[0] > lower[0] || found[0] === lower[0] && (found[1] > lower[1] || found[1] === lower[1] && found[2] >= lower[2]));
  const problems = [];
  if (!meets) problems.push(`Node: found ${nodeVersion}; required ${nodeRequired}. Install/upgrade Node: https://nodejs.org/en/download/`);
  const probeEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !secretName.test(key)));
  const bun = probe('bun', ['--version'], { env: probeEnv, encoding: 'utf8' });
  const bunFound = bun.status === 0 ? bun.stdout.trim() : 'missing';
  if (bunFound !== bunRequired) problems.push(`Bun: found ${bunFound}; required ${bunRequired}. Install/upgrade: npm install -g bun@${bunRequired} (https://bun.sh/docs/installation).`);
  const bunx = probe('bunx', ['--version'], { env: probeEnv, encoding: 'utf8' });
  if (bunx.error || bunx.status !== 0) problems.push('bunx: found missing/unusable; required on PATH. Reinstall Bun and add its bin directory to PATH: https://bun.sh/docs/installation');
  if (problems.length) throw new Error(redactor(env)(problems.join('\n')));
  return { nodeRequired, bunRequired };
}

export function openLog(cwd, stage = 'production', phase = 'local preparation') {
  const directory = resolve(cwd, '.local', 'setup', stage);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, `${phase.replace(/[^a-z0-9]+/gi, '-')}-${randomUUID()}.log`);
  const fd = openSync(path, 'wx', 0o600);
  return { path, write: text => writeSync(fd, text), close: () => closeSync(fd) };
}
export function failureReport(error, { phase, command, logPath, redact = String }) {
  const cause = error instanceof Error ? error.message : 'Unknown failure.';
  const result = new Error(redact(`Setup failed [${phase}]\nCommand: ${command.join(' ')}\nCause: ${cause}\nLog: ${logPath}`));
  result.setupFailure = true;
  result.logPath = logPath;
  return result;
}
const terminal = (text, stream) => (stream === 'stderr' ? process.stderr : process.stdout).write(text);
export async function run(command, args, { cwd = process.cwd(), env = process.env, output = terminal, secret = '', capture = false, stage, phase = 'local preparation', spawn: spawnChild = spawn, onLog = () => {} }) {
  const redact = redactor(env, args, secret);
  const log = openLog(cwd, stage, phase);
  onLog(log.path);
  log.write(`Command: ${redact([command, ...args].join(' '))}\n`);
  try {
    return await new Promise((resolve, reject) => {
      const child = spawnChild(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '', startError;
      for (const [name, stream] of [['stdout', child.stdout], ['stderr', child.stderr]]) {
        stream.setEncoding('utf8');
        if (capture && name === 'stdout') {
          // SST state can contain private values unknown to the redactor. Keep it only in memory.
          stream.on('data', chunk => { stdout += chunk; });
          continue;
        }
        let pending = '', line = '';
        const emit = text => {
          line += text;
          let end;
          while ((end = line.indexOf('\n')) >= 0) {
            const complete = line.slice(0, end + 1); line = line.slice(end + 1);
            if (name === 'stderr') stderr = redact(stderr + complete).slice(-8192);
            log.write(`[${name}] ${complete}`);
            output(complete, name);
          }
        };
        stream.on('data', chunk => {
          pending += chunk;
          // Keep a suffix to redact secrets split across child output chunks.
          const safe = redact(pending);
          const count = Math.max(0, safe.length - redact.suffix);
          emit(safe.slice(0, count)); pending = safe.slice(count);
        });
        stream.on('end', () => {
          emit(redact(pending));
          if (line) {
            if (name === 'stderr') stderr = redact(stderr + line).slice(-8192);
            log.write(`[${name}] ${line}\n`);
            output(line + '\n', name);
          }
        });
      }
      child.on('error', error => { startError = error; });
      child.on('close', (code, signal) => {
        if (code === 0 && !startError) return resolve(stdout);
        reject(new Error(startError ? `Could not start command (${startError.code ?? 'unknown error'}); check installation and PATH.` :
          `${signal ? `Signal ${signal}` : `Exit ${code}`}${stderr.trim() ? ': ' + redact(stderr.trim()) : '; see command output.'}`));
      });
    });
  } catch (error) {
    const report = failureReport(error, { phase, command: [command, ...args], logPath: log.path, redact });
    log.write(report.message + '\n');
    throw report;
  } finally { log.close(); }
}
