import { basename, join } from 'node:path'
import type { AgentLaunch } from '../shared/agent-setup'

export function agentLaunch(command: string, appPath: string, port: number): AgentLaunch {
  const root = basename(appPath) === 'app.asar' ? appPath + '.unpacked' : appPath
  return { command, script: join(root, 'out', 'coordinator', 'index.cjs'), port }
}
