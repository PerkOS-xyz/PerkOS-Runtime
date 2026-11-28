import { basename, dirname, isAbsolute, join } from 'node:path'
import type { AgentLaunch } from '../shared/agent-setup'

export function agentLaunch(command: string, appPath: string, port: number,
  appImage = process.platform === 'linux' && process.env['APPDIR'] === dirname(command) ? process.env['APPIMAGE'] : undefined): AgentLaunch {
  const asar = basename(appPath) === 'app.asar'
  // AppRun adds --no-sandbox on hosts without user namespaces. Node rejects that flag.
  if (asar && appImage && isAbsolute(appImage) && !process.argv.includes('--no-sandbox')) {
    // An AppImage mounts at a new path on each invocation. Resolve the entry from that mount.
    const entry = "require('node:path').join(require('node:path').dirname(process.execPath), 'resources/app.asar.unpacked/out/coordinator/index.cjs')"
    const script = `--eval=const entry = ${entry}; process.argv.splice(1, 0, entry); require(entry)`
    return { command: appImage, script, port }
  }
  const root = asar ? appPath + '.unpacked' : appPath
  return { command, script: join(root, 'out', 'coordinator', 'index.cjs'), port }
}
