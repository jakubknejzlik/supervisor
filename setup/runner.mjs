import { spawn } from 'node:child_process';

export async function run(command, args, { cwd, env, output = text => process.stdout.write(text), secret = '', capture = false }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    // Retain a suffix on each stream so a token split across chunks stays redacted.
    for (const stream of [child.stdout, child.stderr]) {
      let pending = '';
      stream.setEncoding('utf8');
      stream.on('data', chunk => {
        if (capture && stream === child.stdout) stdout += chunk;
        pending += chunk;
        if (secret) pending = pending.split(secret).join('[redacted]');
        const count = Math.max(0, pending.length - (secret.length || 1));
        if (!capture || stream === child.stderr) output(pending.slice(0, count)); pending = pending.slice(count);
      });
      stream.on('end', () => { if (!capture || stream === child.stderr) output(secret ? pending.split(secret).join('[redacted]') : pending); });
    }
    child.on('error', () => reject(new Error('Required local command could not start.')));
    child.on('close', code => code === 0 ? resolve(stdout) : reject(new Error('Local command failed; setup stopped.')));
  });
}
