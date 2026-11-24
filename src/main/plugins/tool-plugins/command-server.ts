import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { openStdioServer } from './stdio-server'
import type { SeatTools } from './seat'

export const COMMAND_SERVER = 'perkos_seat_commands'
export const COMMAND_TOKEN = 'PERKOS_SEAT_COMMAND_TOKEN'

export async function startSeatCommandServer(tools: SeatTools) {
  const token = randomBytes(32).toString('hex')
  const processes = new Map<string, ReturnType<typeof openStdioServer>>()
  const server = createServer(async (request, response) => {
    const end = (code: number, body?: unknown) => {
      response.writeHead(code, { 'content-type': 'application/json' })
      response.end(body === undefined ? undefined : JSON.stringify(body))
    }
    const name = request.url?.slice('/mcp/'.length)
    const stdio = request.url?.startsWith('/mcp/') && name ? tools.servers[name] : undefined
    if ((request.url !== '/mcp' && !stdio) || request.method !== 'POST') return end(405)
    if (request.headers.authorization !== `Bearer ${token}` || tools.signal.aborted) return end(401)
    try {
      let data = ''
      for await (const chunk of request) {
        data += String(chunk)
        if (data.length > 16_384) return end(413)
      }
      const message = JSON.parse(data)
      const { id, method, params } = message
      if (typeof method !== 'string' || (id !== undefined && typeof id !== 'string' && typeof id !== 'number')) return end(400)
      if (stdio && name) {
        if (!['initialize', 'ping', 'tools/list', 'tools/call', 'notifications/initialized', 'notifications/cancelled'].includes(method)) {
          return end(200, { jsonrpc: '2.0', id, error: { code: -32601, message: 'Unsupported desk plugin MCP request.' } })
        }
        tools.signal.throwIfAborted()
        let process = processes.get(name)
        try {
          if (!process) {
            await stdio.ready()
            process = processes.get(name) ?? openStdioServer(stdio, tools.signal)
            processes.set(name, process)
          }
          const result = await process.forward(message)
          return result === undefined ? end(202) : end(200, result)
        } catch (error) {
          return end(200, { jsonrpc: '2.0', id, error: { code: -32000, message: (error as Error).message } })
        }
      }
      const reply = (result: unknown) => end(200, { jsonrpc: '2.0', id, result })
      if (id === undefined) return end(202)
      if (method === 'initialize') return reply({ protocolVersion: '2024-11-05', capabilities: { tools: {} },
        serverInfo: { name: COMMAND_SERVER, version: '1' } })
      if (method === 'ping') return reply({})
      if (method === 'tools/list') return reply({ tools: Object.keys(tools.commands).map(name => ({
        name, description: `Run desk plugin command ${name}.`, inputSchema: { type: 'object', additionalProperties: false },
      })) })
      const command = method === 'tools/call' && Object.hasOwn(tools.commands, params?.name) ? tools.commands[params.name] : undefined
      if (!command) return end(200, { jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown seat tool.' } })
      try {
        tools.signal.throwIfAborted()
        reply({ content: [{ type: 'text', text: await command() }] })
      } catch (error) {
        reply({ isError: true, content: [{ type: 'text', text: (error as Error).message }] })
      }
    } catch {
      end(400)
    }
  })
  server.unref()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    token, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    stop: async () => {
      await Promise.all([
        new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() }),
        ...[...processes.values()].map(process => process.close()),
      ])
    },
  }
}
