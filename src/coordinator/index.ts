import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { agentLaunch } from '../main/agent-launch'
import { agentClients, type AgentClient } from '../shared/agent-setup'
import { Coordinator } from './client'
import { startMcp } from './mcp'
import { tools } from './tools'

const [, , portArg, profile] = process.argv
const root = resolve(dirname(process.argv[1]!), '../..')
const archive = basename(root) === 'app.asar.unpacked' ? root.slice(0, -'.unpacked'.length) : undefined
const version = readVersion()
const toolNames = tools.map(tool => tool.name)
const catalogFlag = '--tool-catalog'
if (portArg === catalogFlag) {
  process.stdout.write(JSON.stringify({ version, toolNames }))
} else {
  serve()
}

function readVersion(): string | undefined {
  if (archive === undefined) return undefined
  try {
    const manifest = JSON.parse(readFileSync(join(archive, 'package.json'), 'utf8'))
    return typeof manifest.version === 'string' ? manifest.version : undefined
  } catch {
    return undefined
  }
}

async function readAppToolNames(appVersion: string): Promise<string[] | undefined> {
  if (archive === undefined) return undefined
  // Start from the installation on disk. AppImages resolve their entry in the new mount.
  const { command, script } = agentLaunch(process.execPath, archive, 3170)
  try {
    const { stdout } = await promisify(execFile)(command, [script, catalogFlag], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 5000, maxBuffer: 64 * 1024, windowsHide: true,
    })
    const catalog = JSON.parse(stdout)
    if (catalog.version === appVersion && Array.isArray(catalog.toolNames) && catalog.toolNames.every((name: unknown) => typeof name === 'string')) {
      return catalog.toolNames
    }
  } catch {
    // An update can replace the installation while it is being read.
  }
}

function serve(): void {
  const port = portArg === undefined ? undefined : Number(portArg)
  if ((port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535))
      || (profile !== undefined && !/^[a-z0-9][a-z0-9-]{0,39}$/.test(profile))) {
    console.error('Usage: index.cjs [port] [profile]')
    process.exit(1)
  }

  const config = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'perkos')
  const file = profile === undefined ? undefined
    : join(config, 'mcp', `${port ?? 3170}-${profile}.json`)
  const label = profile !== undefined && Object.hasOwn(agentClients, profile) ? agentClients[profile as AgentClient] : profile
  const client = new Coordinator(port, file, label === undefined ? undefined : `${label} coordinator`)
  const lines = startMcp(client, process.stdin, process.stdout, {
    build: { version, toolNames, readAppToolNames },
    toolListFile: file === undefined ? join(config, 'coordinator.tools') : file + '.tools',
  })
  process.on('SIGTERM', () => { client.close(); lines.close() })
  process.on('SIGINT', () => { client.close(); lines.close() })
}
