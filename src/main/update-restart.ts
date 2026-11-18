import { spawn } from 'node:child_process'
import { openSync, closeSync } from 'node:fs'
import { join } from 'node:path'

/** A dev server started by hand dies with Electron, so a detached launcher restarts the app from the built files (`npm run start`), never the dev server. */
export async function restartAfterUpdate(
  app: { relaunch(): void; exit(code: number): void },
  root: string,
  dataDir: string,
  stopServer: () => Promise<void>,
  env: NodeJS.ProcessEnv = process.env,
  /** Writes `app.stopping` and flushes the journal: `app.exit` skips the core's own dispose, so nothing else would. */
  stopping?: () => void,
): Promise<void> {
  if (env.ELECTRON_RENDERER_URL !== undefined) {
    const log = openSync(join(dataDir, 'update-restart.log'), 'a')
    try {
      const child = spawn('node', ['-e', restartScript({ parent: process.pid, dataDir, root })], {
        cwd: root,
        detached: true,
        stdio: ['ignore', log, log],
        env: { ...env, ELECTRON_RENDERER_URL: undefined, ELECTRON_RUN_AS_NODE: undefined },
      })
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject)
        child.once('spawn', resolve)
      })
      child.unref()
    } finally {
      closeSync(log)
    }
  } else {
    app.relaunch()
  }
  try { stopping?.() } catch { /* The restart goes on without its journal line. */ }
  try {
    await stopServer()
  } finally {
    app.exit(0)
  }
}

/** The detached launcher cannot start Electron until the old process and listener are gone. */
export function restartScript(config: { parent: number; dataDir: string; root: string; port?: number; executable?: string }): string {
  return `
const { parent, dataDir, root, port = 3170, executable } = ${JSON.stringify(config)};
const fs = require('node:fs');
const net = require('node:net');
const { join } = require('node:path');
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } };
const sleep = () => new Promise(resolve => setTimeout(resolve, 250));
const portFree = () => new Promise(resolve => {
  const server = net.createServer();
  server.once('error', () => resolve(false));
  server.listen(port, () => server.close(() => resolve(true)));
});
(async () => {
  while (alive(parent)) await sleep();
  while (true) {
    let locked = false;
    try { const pid = Number(fs.readFileSync(join(dataDir, 'runtime.pid'), 'utf8')); locked = !pid || alive(pid); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (!locked && await portFree()) break;
    await sleep();
  }
  const child = require('node:child_process').spawn(executable ?? 'npm', executable ? [] : ['run', 'start'], {
    cwd: root, detached: true, stdio: 'inherit', env: { ...process.env, PERKOS_DATA_DIR: dataDir, ELECTRON_RENDERER_URL: undefined, ELECTRON_RUN_AS_NODE: undefined }
  });
  child.once('error', error => { console.error(error); process.exitCode = 1; });
  child.unref();
})().catch(error => { console.error(error); process.exitCode = 1; });
`
}
