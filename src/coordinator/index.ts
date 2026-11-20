import { homedir } from 'node:os'
import { join } from 'node:path'
import { agentClients, type AgentClient } from '../shared/agent-setup'
import { Coordinator } from './client'
import { startMcp } from './mcp'

const [, , portArg, profile] = process.argv
const port = portArg === undefined ? undefined : Number(portArg)
if ((port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535))
    || (profile !== undefined && !/^[a-z0-9][a-z0-9-]{0,39}$/.test(profile))) {
  console.error('Usage: index.cjs [port] [profile]')
  process.exit(1)
}

const file = profile === undefined ? undefined
  : join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'perkos', 'mcp', `${port ?? 3170}-${profile}.json`)
const label = profile !== undefined && Object.hasOwn(agentClients, profile) ? agentClients[profile as AgentClient] : profile
const client = new Coordinator(port, file, label === undefined ? undefined : `${label} coordinator`)
const lines = startMcp(client, process.stdin, process.stdout)
process.on('SIGTERM', () => { client.close(); lines.close() })
process.on('SIGINT', () => { client.close(); lines.close() })
