import type { IncomingMessage, ServerResponse } from 'node:http'
import { supportClient, SupportRequestError } from '../shared/support-client'
import { supportGuide, supportTools, supportWorkerTools } from '../shared/support'

export const supportApiPath = '/support/api'
export const supportMcpPath = '/support/mcp'
const protocols = ['2025-11-25', '2025-06-18', '2025-03-26']

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export async function serveSupport(request: IncomingMessage, response: ServerResponse, path: string, tls: boolean): Promise<void> {
  const json = (status: number, body: unknown): void => {
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body))
  }
  const mcp = path === supportMcpPath
  const origin = request.headers.origin
  const host = request.headers.host ?? ''
  const scheme = tls ? 'https' : 'http'
  if ((!tls && !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?$/i.test(host))
    || (origin !== undefined && origin !== `${scheme}://${host}`)) {
    return json(403, { error: 'Use the support link provided by the team.' })
  }
  const key = /^Bearer (\S+)$/.exec(request.headers.authorization ?? '')?.[1]
  const fail = (error: unknown): void => {
    const status = error instanceof SupportRequestError ? error.status : 503
    if (status === 401) response.setHeader('www-authenticate', 'Bearer realm="PerkOS Support"')
    json(status, { error: supportError(error) })
  }
  if (!mcp && request.method === 'GET') {
    try { return json(200, await supportClient.mine(key)) }
    catch (error) { return fail(error) }
  }
  if (request.method !== 'POST') {
    response.setHeader('allow', mcp ? 'POST' : 'GET, POST')
    return json(405, { error: 'Method not allowed.' })
  }
  if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    return json(415, { error: 'Send JSON.' })
  }
  const protocol = request.headers['mcp-protocol-version']
  if (mcp && protocol !== undefined && (typeof protocol !== 'string' || !protocols.includes(protocol))) {
    return json(400, { error: 'Unsupported MCP protocol version.' })
  }

  let body: unknown
  try {
    let bytes = 0
    const chunks: Buffer[] = []
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      bytes += buffer.length
      if (bytes > 32_768) {
        request.resume()
        return json(413, { error: 'This report is too long.' })
      }
      chunks.push(buffer)
    }
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return json(400, { error: 'Send a valid JSON object.' })
  }
  if (!mcp) {
    try { return json(200, await supportClient.submit(key, body)) }
    catch (error) { return fail(error) }
  }

  let role
  try { ({ role } = await supportClient.role(key)) }
  catch (error) { return fail(error) }
  const { jsonrpc, id, method, params } = object(body)
  const reply = (result: unknown) => json(200, { jsonrpc: '2.0', id, result })
  const rpcError = (code: number, message: string, status = 200) => json(status, {
    jsonrpc: '2.0', id: typeof id === 'string' || typeof id === 'number' ? id : null, error: { code, message },
  })
  if (jsonrpc !== '2.0' || typeof method !== 'string'
    || (id !== undefined && typeof id !== 'string' && typeof id !== 'number')) return rpcError(-32600, 'Invalid JSON-RPC request.', 400)
  if (id === undefined) { response.writeHead(202).end(); return }
  const args = object(params)
  if (method === 'initialize') return reply({
    protocolVersion: typeof args.protocolVersion === 'string' && protocols.includes(args.protocolVersion) ? args.protocolVersion : protocols[0],
    capabilities: { tools: {} }, serverInfo: { name: 'perkos-support', version: '1' },
  })
  if (method === 'ping') return reply({})
  const tools = role === 'worker' ? supportWorkerTools : supportTools
  if (method === 'tools/list') return reply({ tools })
  if (method !== 'tools/call') return rpcError(-32601, 'Method not found.')
  if (!tools.some(tool => tool.name === args.name)) return rpcError(-32602, 'Unknown support tool.')
  try {
    const input = object(args.arguments)
    let value
    switch (args.name) {
      case 'support_help': value = supportGuide; break
      case 'support_report': value = await supportClient.submit(key, input); break
      case 'support_my_reports': value = await supportClient.mine(key); break
      case 'support_pending_tasks': value = await supportClient.pending(key); break

    }
    return reply({ content: [{ type: 'text', text: JSON.stringify(value) }] })
  } catch (error) {
    return reply({ isError: true, content: [{ type: 'text', text: supportError(error) }] })
  }
}

function supportError(error: unknown): string {
  return error instanceof SupportRequestError ? error.message : 'PerkOS Support could not complete the request.'
}
