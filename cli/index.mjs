import { Storage } from './storage.mjs';
import { login, logout } from './oauth.mjs';
import { upload } from './upload.mjs';
import { serverUrl } from './http.mjs';
import { diagnostic, fail } from './errors.mjs';
const help = {
  login: 'Usage: supervisor login --server https://<host>/mcp\nOpen a browser to register and authorize this uploader.',
  upload: 'Usage: supervisor upload <file> --task <id> [--server URL] [--name N] [--content-type T]\nUpload 1 byte through 2 MiB; stdout contains only a metadata receipt.',
  logout: 'Usage: supervisor logout [--server URL]\nDelete this server\'s local registration and tokens. No remote revocation.',
};
export function parse(argv, env = process.env) {
  const [command, ...args] = argv;
  if (!Object.hasOwn(help, command)) fail('invalid_arguments');
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) return { command, help: true };
  const result = { command, server: env.SUPERVISOR_SERVER };
  const flags = { '--server': 'server', ...(command === 'upload' ? { '--task': 'taskId', '--name': 'name', '--content-type': 'contentType' } : {}) };
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (Object.hasOwn(flags, arg)) {
      if (seen.has(arg) || !args[i + 1] || args[i + 1].startsWith('--')) fail('invalid_arguments');
      seen.add(arg); result[flags[arg]] = args[++i];
    } else if (command === 'upload' && !arg.startsWith('-') && !result.path) result.path = arg;
    else fail('invalid_arguments');
  }
  if (command === 'upload' && (!result.path || !result.taskId)) fail('invalid_arguments');
  result.server = serverUrl(result.server);
  return result;
}
export async function main(argv) {
  // Node emits an error event as well as invoking a failed write callback.
  process.stdout.on('error', () => { process.exitCode = 1; });
  try {
    if (Number(process.versions.node.split('.')[0]) < 22) fail('invalid_arguments');
    const options = parse(argv);
    if (options.help) { process.stdout.write(help[options.command] + '\n'); return; }
    const storage = await new Storage().init();
    if (options.command === 'login') await login(storage, options.server);
    else if (options.command === 'logout') await logout(storage, options.server);
    else await upload(storage, options.server, options.path, options);
  } catch (error) { process.stderr.write(diagnostic(error) + '\n'); process.exitCode = 1; }
}
