import { spawn } from 'node:child_process'
import { openSync, closeSync } from 'node:fs'
import { join } from 'node:path'

/** Dev's parent exits with Electron, so restart the entire dev server in its own process group. */
export async function restartAfterUpdate(
  app: { relaunch(): void; quit(): void },
  root: string,
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (env.ELECTRON_RENDERER_URL !== undefined) {
    const log = openSync(join(dataDir, 'update-restart.log'), 'a')
    try {
      const child = spawn('npm', ['run', 'dev'], {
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
  app.quit()
}
