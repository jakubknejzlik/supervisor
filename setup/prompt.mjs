import { createInterface } from 'node:readline/promises';
export async function prompt(question, hidden = false) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Non-interactive setup requires flags and CLOUDFLARE_API_TOKEN.');
  if (!hidden) {
    const reader = createInterface({ input: process.stdin, output: process.stdout });
    try { return (await reader.question(question)).trim(); } finally { reader.close(); }
  }
  process.stdout.write(question);
  const wasRaw = process.stdin.isRaw;
  process.stdin.setRawMode(true); process.stdin.resume();
  try {
    return await new Promise((resolve, reject) => {
      let value = '';
      const onData = chunk => {
        for (const char of chunk.toString()) {
          if (char === '\u0003' || char === '\u0004') { finish(); reject(new Error('Setup cancelled.')); return; }
          if (char === '\r' || char === '\n') { finish(); resolve(value); return; }
          if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
          else if (char >= ' ' && char <= '~') value += char;
        }
      };
      const finish = () => { process.stdin.off('data', onData); process.stdout.write('\n'); };
      process.stdin.on('data', onData);
    });
  } finally { process.stdin.setRawMode(wasRaw); process.stdin.pause(); }
}
