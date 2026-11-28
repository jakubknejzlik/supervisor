#!/usr/bin/env node
import { setup, parseOptions } from '../setup/index.mjs';
import { redactor } from '../setup/runner.mjs';
try { await setup(parseOptions(process.argv.slice(2))); }
catch (error) {
  // Never print thrown values from providers, dependency tools or filesystem paths.
  const message = error instanceof Error ? error.message : 'Setup failed.';
  console.error(redactor(process.env, process.argv.slice(2))(message));
  process.exitCode = 1;
}
