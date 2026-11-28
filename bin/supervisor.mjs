#!/usr/bin/env node
import { setup, parseOptions } from '../setup/index.mjs';
try { await setup(parseOptions(process.argv.slice(2))); }
catch (error) {
  // Never print thrown values from providers, dependency tools or filesystem paths.
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const message = error instanceof Error ? error.message : 'Setup failed.';
  console.error(token ? message.split(token).join('[redacted]') : message);
  process.exitCode = 1;
}
