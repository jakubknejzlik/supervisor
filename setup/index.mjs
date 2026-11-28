import { appendFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readManifest } from './manifest.mjs';
import { preflight, cloudflareClient, listAll, validHostname, validId } from './preflight.mjs';
import { generateConfig, readProject, createProject, saveReceipt, configName, receiptName, proveDeployment, requireCreateOnlyPlan } from './project.mjs';
import { run, checkToolchain, redactor, openLog, failureReport } from './runner.mjs';
import { prompt } from './prompt.mjs';

export const sourceRoot = new URL('../', import.meta.url);
export function parseOptions(args) {
  if (args[0] !== 'setup') throw new Error('Usage: supervisor setup [--help]');
  const options = {};
  for (let index = 1; index < args.length; index++) {
    const key = args[index];
    if (['--help', '--yes-plan-reviewed'].includes(key)) {
      if (options[key.slice(2)]) throw new Error('Repeated setup option.');
      options[key.slice(2)] = true;
    } else if (['--hostname', '--email', '--account', '--idp', '--dir', '--stage', '--repository', '--tag'].includes(key)) {
      const value = args[++index];
      if (!value || value.startsWith('--') || options[key.slice(2)]) throw new Error('Missing or repeated setup option.');
      options[key.slice(2)] = value;
    } else throw new Error('Unknown setup option. See supervisor setup --help.');
  }
  return options;
}
export async function setup(options, dependencies = {}) {
  const { root = sourceRoot, cwd = process.cwd(), env = process.env, runner = run,
    ask = prompt, output = (text, stream) => (stream === 'stderr' ? process.stderr : process.stdout).write(text), interactive = !!process.stdin.isTTY,
    fetch: fetcher, base, persistReceipt = saveReceipt, toolchain = {} } = dependencies;
  if (!options.help) await checkToolchain(root, { env, ...toolchain });
  const manifest = await readManifest(root, options);
  if (options.help) {
    output(`Supervisor setup — ${manifest.repository} ${manifest.tag}\nUsage: supervisor setup [--hostname host] [--email admin] [--dir path]\n  --account id  --idp id  --stage name (default production)\n  --yes-plan-reviewed  Explicit consent to deploy AFTER the displayed diff\n  CLOUDFLARE_API_TOKEN: environment or hidden terminal prompt; never a CLI flag\n  Prerequisites: Node and Bun as declared in package.json, bunx on PATH, active zone, Zero Trust organization and IdP, activated R2\n  Development only: --repository owner/repo --tag vX.Y.Z\n`);
    return { deployed: false };
  }
  // Bun is required: this source distribution has a frozen Bun workspace lockfile.
  const publicEnv = { ...env }; delete publicEnv.CLOUDFLARE_API_TOKEN;
  let dir = options.dir ? resolve(cwd, options.dir) : cwd;
  let existing = await readProject(dir);
  let hostname = existing?.config.hostname ?? options.hostname;
  let email = existing?.config.principals?.[0]?.email ?? options.email;
  if (existing && ((options.hostname && options.hostname !== hostname) || (options.email && options.email.toLowerCase() !== email) ||
      (options.account && options.account !== existing.receipt.accountId) || (options.stage && options.stage !== existing.config.stage) ||
      (options.idp && options.idp !== existing.config.allowedIdps[0]))) throw new Error('Setup flags conflict with the existing project; reuse its configuration.');
  if (!hostname && interactive) hostname = await ask('Hostname: ');
  if (!email && interactive) email = await ask('Admin login email: ');
  email = email?.toLowerCase();
  if (!validHostname(hostname) || !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/.test(email ?? '')) throw new Error('Supply a valid --hostname and --email.');
  const stage = existing?.config.stage ?? options.stage ?? 'production';
  if (!/^[a-z][a-z0-9-]{0,19}$/.test(stage)) throw new Error('Invalid stage name.');
  if (!existing && !options.dir) {
    dir = resolve(cwd, `supervisor-${hostname}`);
    existing = await readProject(dir);
    if (existing) return setup({ ...options, dir }, dependencies);
  }
  const token = env.CLOUDFLARE_API_TOKEN || (interactive ? await ask('Cloudflare API token (hidden): ', true) : '');
  if (!token || /[\s\x00-\x1f]/.test(token)) throw new Error('Supply an active CLOUDFLARE_API_TOKEN through the environment or hidden prompt.');
  if ([hostname, email, dir, stage, JSON.stringify(manifest), JSON.stringify(existing ?? {})].some(value => value.includes(token))) throw new Error('Token must be distinct from public setup values.');
  const redact = redactor(env, [], token);
  const safeOutput = (text, stream) => output(redact(text), stream);
  let phase = 'preflight', command = ['supervisor', 'setup'], logPath;
  const onRequest = argv => { command = argv; logPath = undefined; };
  const invoke = (cmd, args, context) => {
    command = [cmd, ...args]; logPath = undefined;
    return runner(cmd, args, { ...context, stage, phase, onLog: path => { logPath = path; } });
  };
  try {
    const exportState = (config, accountId, projectDir) => invoke('bunx', ['--no-install', 'sst', 'state', 'export', '--stage', config.stage], {
      cwd: projectDir, env: { ...publicEnv, SUPERVISOR_CONFIG: join(projectDir, configName), CLOUDFLARE_DEFAULT_ACCOUNT_ID: accountId, CLOUDFLARE_API_TOKEN: token },
      output: safeOutput, secret: token, capture: true,
    });
    let recoveredRecords;
    const discovery = await preflight({ hostname, token, account: existing?.receipt.accountId ?? options.account,
      idp: existing?.config.allowedIdps[0] ?? options.idp, ownRecords: existing?.receipt.records ?? [], fetch: fetcher, base, onRequest,
      recover: existing ? async evidence => {
        await proveDeployment({ ...evidence, config: existing.config,
          exportState: () => exportState(existing.config, evidence.accountId, dir) });
        if (!existing.receipt.records.length) recoveredRecords = evidence.records;
      } : undefined,
      chooseIdp: interactive ? async providers => {
        safeOutput(providers.map((provider, index) => `${index + 1}. ${provider.id}\n`).join(''));
        return providers[Number(await ask('Choose IdP number: ')) - 1]?.id;
      } : undefined });
    if (existing && (existing.config.zoneId !== discovery.zoneId || existing.config.zoneName !== discovery.zoneName || existing.config.accessTeamDomain !== discovery.accessTeamDomain || !validId(existing.receipt.accountId))) throw new Error('Cloudflare prerequisites differ from this project; stop and review the private configuration.');
    phase = 'local preparation';
    command = ['supervisor', 'setup', '--dir', dir];
    const config = existing?.config ?? generateConfig(hostname, email, discovery, manifest, stage);
    const receipt = existing?.receipt ?? await createProject(dir, root, config, discovery.accountId, manifest);
    if (recoveredRecords) {
      receipt.records = recoveredRecords.map(({ id, name, type, content }) => ({ id, name, type, content }));
      await persistReceipt(dir, receipt);
      safeOutput('Recovered deployment receipt from SST state and Worker Custom Domain readback.\n');
    }
    const localManifest = await readManifest(pathToFileURL(dir + '/'));
    const childEnv = { ...publicEnv, SUPERVISOR_CONFIG: join(dir, configName), CLOUDFLARE_DEFAULT_ACCOUNT_ID: discovery.accountId, SUPERVISOR_BUILD_COMMIT: localManifest.commit };
    const execute = (command, args, cloud = false, capture = false) => invoke(command, args, { cwd: dir,
      env: cloud ? { ...childEnv, CLOUDFLARE_API_TOKEN: token } : childEnv, output: safeOutput, secret: token, capture });
    await execute('bun', ['install', '--frozen-lockfile']);
    await execute('bun', ['scripts/validate-setup.ts', '--stage', stage]);
    await execute('bun', ['run', 'typecheck']); // prepares the checksum-verified pinned SST SDK
    await execute('bun', ['run', 'build']);
    safeOutput(`Review infrastructure plan for ${hostname} (stage ${stage}):\n`);
    phase = 'SST diff/plan';
    const firstDeployment = !receipt.records.length;
    if (firstDeployment) {
      const plan = await execute('bunx', ['--no-install', 'sst', 'diff', '--stage', stage, '--json'], true, true);
      requireCreateOnlyPlan(plan);
      safeOutput('Verified create-only plan (Created):\n' + plan + '\n');
    } else {
      await execute('bunx', ['--no-install', 'sst', 'diff', '--stage', stage], true);
    }
    const confirmed = options['yes-plan-reviewed'] || (interactive && (await ask('Plan reviewed. Type deploy to create/update resources: ')) === 'deploy');
    if (!confirmed) {
      safeOutput(`Plan only; no deployment. Project kept in ${dir}. Review it and rerun with --dir and --yes-plan-reviewed to deploy.\n`);
      return { deployed: false, dir };
    }
    phase = 'deploy';
    await execute('bunx', ['--no-install', 'sst', 'deploy', '--stage', stage], true);
    phase = 'post-deploy checks';
    try {
      const get = cloudflareClient(token, { fetch: fetcher, base, onRequest });
      const records = await listAll(get, `/zones/${discovery.zoneId}/dns_records?name=${encodeURIComponent(hostname)}`);
      await proveDeployment({ config, ...discovery, records, get, exportState: () => exportState(config, discovery.accountId, dir) });
      receipt.records = records.map(({ id, name, type, content }) => ({ id, name, type, content }));
      command = ['supervisor', 'setup', 'save-receipt'];
      await persistReceipt(dir, receipt);
    } catch (error) {
      if (error.setupFailure) throw error;
      throw new Error('Deployment completed, but receipt readback/save failed. Keep this project and SST state; rerun setup with --dir to recover automatically when ownership is proven. If recovery stops, follow docs/setup.md#manual-recovery-after-a-partial-deploy for a verified own deployment. Cause: ' + error.message);
    }
    safeOutput(`Dashboard: https://${hostname}/\nMCP: https://${hostname}/mcp\nSign in with the configured admin email through Cloudflare Access.\nIn ChatGPT, create a connector using the MCP URL, follow OAuth to your Access team, sign in through the selected IdP and approve consent. Then call list_records; new installations start empty.\nKeep ${configName}, ${receiptName} and .sst state private and backed up. See docs/releases.md for manual upgrades.\n`);
    return { deployed: true, dir };
  } catch (error) {
    if (error.setupFailure) throw error;
    const log = logPath ? undefined : openLog(dir, stage, phase);
    const report = failureReport(error, { phase, command: error.command ?? command, logPath: logPath ?? log.path, redact });
    if (log) {
      try { log.write(report.message + '\n'); } finally { log.close(); }
    } else await appendFile(logPath, report.message + '\n');
    throw report;
  }
}
