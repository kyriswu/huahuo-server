import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import electron from 'electron';

const serverRoot = resolve(import.meta.dirname, '../..');
const fromServer = createRequire(resolve(serverRoot, 'package.json'));
const { createServer } = await import(pathToFileURL(fromServer.resolve('vite')));
const vite = await createServer({root: resolve(serverRoot, 'web-ui')});

try {
  await vite.listen();
  vite.printUrls();
  const origin = vite.resolvedUrls.local[0];
  const child = spawn(electron, ['.'], {
    stdio: 'inherit',
    env: {...process.env, HUAHUO_WEB_ORIGIN: origin},
  });
  const stop = () => child.kill();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  process.exitCode = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', code => resolve(code ?? 0));
  });
} finally {
  await vite.close();
}
