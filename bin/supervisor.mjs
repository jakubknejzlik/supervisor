#!/usr/bin/env node
import { setup, parseOptions } from '../setup/index.mjs';
import { redactor } from '../setup/runner.mjs';
if (['login', 'upload', 'logout'].includes(process.argv[2])) {
  const { main } = await import('../cli/index.mjs');
  await main(process.argv.slice(2));
} else {
try { await setup(parseOptions(process.argv.slice(2))); }
catch (error) {
  // Never print thrown values from providers, dependency tools or filesystem paths.
  const message = error instanceof Error ? error.message : 'Setup failed.';
  console.error(redactor(process.env, process.argv.slice(2))(message));
  process.exitCode = 1;
}
}
