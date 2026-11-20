import type { Readable, Writable } from 'node:stream'
import { createInterface } from 'node:readline'
import { Coordinator } from './client'
import { callTool, tools } from './tools'

const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

export function startMcp(client: Coordinator, input: Readable, output: Writable): ReturnType<typeof createInterface> {
  const lines = createInterface({ input })
  lines.on('line', line => { void handle(line) })
  lines.on('close', () => { client.close() })
  async function handle(line: string): Promise<void> {
    let msg: { id?: number | string; method?: string; params?: { protocolVersion?: string; name?: string; arguments?: Record<string, unknown> } }
    try { msg = JSON.parse(line) } catch { reply(null, undefined, { code: -32700, message: 'Send one JSON-RPC message per line.' }); return }
    if (!msg || typeof msg !== 'object') { reply(null, undefined, { code: -32600, message: 'Send a JSON-RPC request.' }); return }
    if (msg.id === undefined) return
    if (msg.method === 'initialize') {
      const requested = msg.params?.protocolVersion
      const protocolVersion = requested !== undefined && versions.includes(requested) ? requested : versions[0]
      reply(msg.id, { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'perkos-coordinator', version: '1' } })
    } else if (msg.method === 'ping') reply(msg.id, {})
    else if (msg.method === 'tools/list') reply(msg.id, { tools })
    else if (msg.method === 'tools/call') {
      try {
        const value = await callTool(client, msg.params?.name ?? '', msg.params?.arguments ?? {})
        reply(msg.id, { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] })
      } catch (error) {
        reply(msg.id, { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : 'Could not complete the call. Read the board, then try again.' }] })
      }
    } else reply(msg.id, undefined, { code: -32601, message: 'Use initialize, tools/list or tools/call.' })
  }
  function reply(id: unknown, result?: unknown, error?: unknown): void {
    output.write(JSON.stringify({ jsonrpc: '2.0', id, ...(error ? { error } : { result }) }) + '\n')
  }

  return lines
}
