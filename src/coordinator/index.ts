import { Coordinator } from './client'
import { startMcp } from './mcp'

const client = new Coordinator()
const lines = startMcp(client, process.stdin, process.stdout)
process.on('SIGTERM', () => { client.close(); lines.close() })
process.on('SIGINT', () => { client.close(); lines.close() })
