import type { IncomingMessage, ServerResponse } from 'node:http'
import { supportKinds, supportLimits } from '../shared/support'
import type { Support } from './core/support'

export const supportApiPath = '/support/api'
export const supportMcpPath = '/support/mcp'
const protocols = ['2025-11-25', '2025-06-18', '2025-03-26']
const string = (maxLength: number) => ({ type: 'string', maxLength })
const supportTools = [
  {
    name: 'support_report',
    description: 'Report a Runtime bug or improvement. Use a stable requestId when retrying the same report. Share only information intended for the support team.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['requestId', 'kind', 'title', 'description'],
      properties: {
        requestId: { type: 'string', pattern: '^[a-zA-Z0-9_-]{8,80}$' },
        kind: { type: 'string', enum: supportKinds },
        title: string(supportLimits.title), description: string(supportLimits.description),
        expected: string(supportLimits.expected), impact: string(supportLimits.impact),
      },
    },
  },
  {
    name: 'support_my_reports',
    description: 'List the most recent reports submitted with this support credential and their status.',
    inputSchema: { type: 'object', additionalProperties: false },
  },
]

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export async function serveSupport(request: IncomingMessage, response: ServerResponse, path: string, support: Support, tls: boolean): Promise<void> {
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
  const reporter = support.authenticate(request.headers.authorization, mcp ? 'mcp' : 'web')
  if (reporter === undefined) {
    response.setHeader('www-authenticate', 'Bearer realm="PerkOS Support"')
    return json(401, { error: 'Enter a valid support access key.' })
  }
  if (!mcp && request.method === 'GET') return json(200, support.mine(reporter.id))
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
  // A credential may be revoked while a request body is arriving.
  if (support.authenticate(request.headers.authorization, reporter.channel === 'mcp' ? 'mcp' : 'web') === undefined) {
    return json(401, { error: 'The support access key was revoked.' })
  }
  if (!mcp) {
    try { return json(200, support.submit(body, reporter)) }
    catch (error) { return json(400, { error: supportError(error) }) }
  }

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
  if (method === 'tools/list') return reply({ tools: supportTools })
  if (method !== 'tools/call') return rpcError(-32601, 'Method not found.')
  if (!supportTools.some(tool => tool.name === args.name)) return rpcError(-32602, 'Unknown support tool.')
  try {
    const value = args.name === 'support_report' ? support.submit(args.arguments, reporter) : support.mine(reporter.id)
    return reply({ content: [{ type: 'text', text: JSON.stringify(value) }] })
  } catch (error) {
    return reply({ isError: true, content: [{ type: 'text', text: supportError(error) }] })
  }
}

function supportError(error: unknown): string {
  // SQLite failures can include internal schema names. Validation messages are safe for reporters.
  return error instanceof Error && !('code' in error) ? error.message : 'Runtime could not save the report. Try again.'
}
