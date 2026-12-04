import { mkdtemp, mkdir, readFile, writeFile, cp, rm, readdir } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { releaseManifest } from './release-manifest.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scratch = await mkdtemp(join(tmpdir(), 'supervisor-packaging-'));
// Package caches live outside scratch. Preserve the caller's shared Bun cache.
const cacheParent = process.env.BUN_INSTALL_CACHE_DIR ? dirname(process.env.BUN_INSTALL_CACHE_DIR) : join(homedir(), '.cache');
await mkdir(cacheParent, { recursive: true });
const caches = await mkdtemp(join(cacheParent, 'supervisor-packaging-'));
function command(executable, args, options = {}, expectedCode = 0, capture = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Packaging command timed out')); }, 120000);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => { clearTimeout(timer); code === expectedCode ? resolve(capture ? { code, stdout, stderr } : (stdout || stderr).trim()) : reject(new Error(`Packaging command failed (${code}): ${stdout}${stderr}`)); });
  });
}
let server;
try {
  const source = join(scratch, 'source'); await mkdir(source);
  const boundary = JSON.parse(await readFile(join(root, 'scripts/export-boundary.json'), 'utf8'));
  for (const path of new Set(boundary.files.map(file => file.to))) {
    await mkdir(dirname(join(source, path)), { recursive: true });
    await cp(join(root, path), join(source, path));
  }
  const { version } = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
  const manifest = releaseManifest(version, { GITHUB_REPOSITORY: 'example-owner/supervisor', RELEASE_TAG: `v${version}`, GITHUB_SHA: '0'.repeat(40) });
  await writeFile(join(source, 'release-manifest.json'), JSON.stringify(manifest));
  const env = { ...process.env, npm_config_cache: join(caches, 'npm-pack') };
  delete env.CLOUDFLARE_API_TOKEN; delete env.GH_TOKEN; delete env.GITHUB_TOKEN;
  const packed = JSON.parse(await command('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', scratch], { cwd: source, env }));
  const paths = packed[0].files.map(file => file.path);
  const referencePath = 'skills/supervisor/references/sidechat-workflow.md';
  assert.ok(paths.includes(referencePath), 'Packed skill must include its side-chat reference');
  assert.ok(paths.includes('release-manifest.json'));
  for (const path of paths) assert.ok(path === 'release-manifest.json' || boundary.files.some(file => file.to === path), `Unexpected packaged file: ${path}`);
  for (const path of new Set(boundary.files.map(file => file.to))) {
    if (path !== '.gitignore') assert.ok(paths.includes(path), `Missing packaged source: ${path}`);
  }
  const prefix = join(scratch, 'installed');
  await command('npm', ['install', '--prefix', prefix, '--ignore-scripts', '--omit=dev', '--package-lock=false', '--no-audit', '--no-fund', join(scratch, `supervisor-${version}.tgz`)], { env });
  const installedRoot = join(prefix, 'node_modules/supervisor');
  const skillPath = join(installedRoot, 'skills/supervisor/SKILL.md');
  const skill = await readFile(skillPath, 'utf8');
  const referenceLink = skill.match(/\[[^\]]+\]\((references\/sidechat-workflow\.md)\)/)?.[1];
  assert.ok(referenceLink, 'Installed skill must link to its side-chat reference');
  const reference = await readFile(resolve(dirname(skillPath), referenceLink), 'utf8');
  assert.equal(reference, await readFile(join(root, referencePath), 'utf8'));
  // Exercise only setup's local source-copy stage, without preflight or deployment.
  const { createProject } = await import(pathToFileURL(join(installedRoot, 'setup/project.mjs')));
  const project = join(scratch, 'project');
  await createProject(project, pathToFileURL(installedRoot + '/'), {}, null, manifest);
  const copiedSkill = join(project, 'skills/supervisor/SKILL.md');
  assert.equal(await readFile(copiedSkill, 'utf8'), skill);
  assert.equal(await readFile(resolve(dirname(copiedSkill), referenceLink), 'utf8'), reference);
  console.log('installed skill: PASS (entry point links to bundled reference; setup copies both)');
  const installed = join(prefix, 'node_modules/.bin/supervisor');
  // Non-command dispatch retains the legacy top-level usage (including exit 1).
  const baseline = JSON.parse(await readFile(join(root, 'cli/test/setup-baseline.json'), 'utf8'));
  const legacyBin = join(source, 'bin/legacy.mjs'); await writeFile(legacyBin, baseline.bin);
  const legacyHelp = await command('node', [legacyBin, '--help'], { env }, 1, true);
  assert.deepEqual(legacyHelp, { code: 1, stdout: '', stderr: 'Usage: supervisor setup [--help]\n' });
  assert.deepEqual(await command(installed, ['--help'], { env }, 1, true), legacyHelp);
  assert.ok((await command(installed, ['setup', '--help'], { env })).includes('Usage: supervisor setup'));
  for (const name of ['login', 'upload', 'logout']) {
    assert.ok((await command(installed, [name, '--help'], { env })).includes(`Usage: supervisor ${name}`));
  }
  console.log('installed CLI: PASS (byte-exact legacy top-level usage/rc; setup/login/upload/logout help)');
  const tgz = await readFile(join(scratch, `supervisor-${version}.tgz`));
  server = createServer((req, res) => {
    if (req.url !== '/x.tgz') { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' }); res.end(tgz);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/x.tgz`;
  for (const executable of ['npx', 'bunx']) {
    let runtimeVersion;
    try { runtimeVersion = await command(executable === 'bunx' ? 'bun' : 'npm', ['--version'], { env }); }
    catch (error) {
      if (executable === 'bunx' && error.code === 'ENOENT') { console.log('bunx: SKIP (Bun is not installed)'); continue; }
      throw error;
    }
    const cwd = join(scratch, executable); await mkdir(cwd);
    const cacheEnv = { ...env, npm_config_cache: join(caches, executable) };
    // Never replace an exported shared Bun cache; an isolated cache is used only without one.
    if (!cacheEnv.BUN_INSTALL_CACHE_DIR) cacheEnv.BUN_INSTALL_CACHE_DIR = join(caches, 'bunx');
    const args = executable === 'npx' ? ['--yes', '--package', url, '--', 'supervisor', 'setup', '--help'] : ['--package', url, 'supervisor', 'setup', '--help'];
    const output = await command(executable, args, { cwd, env: cacheEnv });
    assert.ok(output.includes(`${manifest.repository} ${manifest.tag}`), `${executable} must read its packed manifest`);
    assert.deepEqual(await readdir(cwd), [], `${executable} help must leave cwd empty`);
    console.log(`${executable}: PASS (${executable === 'bunx' ? 'Bun' : 'npm'} ${runtimeVersion}; Node ${process.versions.node}; manifest ${manifest.repository} ${manifest.tag}; cwd empty)`);
  }
} finally {
  if (server) await new Promise(resolve => server.close(resolve));
  await rm(scratch, { recursive: true, force: true });
  await rm(caches, { recursive: true, force: true });
}
