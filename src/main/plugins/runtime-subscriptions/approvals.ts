/**
 * A tiny MCP endpoint served from the app over HTTP on 127.0.0.1, so Claude
 * Code (`--mcp-config '{"type":"http", ...}'`) can ask the host before every
 * tool use. One endpoint per Claude Code turn: random port, random token in
 * the `Authorization` header, closed when the turn ends.
 *
 * The host's answer is either `allow` (optionally with a different `input`) or
 * `deny` with a short `message` the model reads. A tool use nobody answers in
 * `timeoutMs` is denied with a short message, so the model does not wait.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { AddressInfo } from 'node:net'

/** One permission request the way Claude Code sends it. */
export interface ApprovalRequest {
  toolName: string
  input: Record<string, unknown>
  toolUseId: string
}

/** The host's answer to one request. */
export type ApprovalAnswer =
  | { behavior: 'allow'; updatedInput: Record<string, unknown> }
  | { behavior: 'deny'; message: string }

export interface ApprovalsServer {
  /** The URL Claude Code opens: `http://127.0.0.1:<port>/mcp`. */
  url: string
  /** The bearer token the host sends in `--mcp-config` so only Claude Code can call this port. */
  token: string
  /** The tool name Claude Code calls: `mcp__perkos__approval_prompt`. */
  toolName: string
  stop(): Promise<void>
}

export interface ApprovalsOptions {
  /** The host answers each permission call. Returns the MCP payload to send back. */
  onApproval(request: ApprovalRequest): Promise<ApprovalAnswer>
  /** How long a call waits before it is denied; the caller may answer sooner. */
  timeoutMs?: number
  /** Called with one line each time a message comes in or goes out, for tests. */
  log?: (line: string) => void
}

const MCP_SERVER_NAME = 'perkos'
const MCP_TOOL_NAME = 'approval_prompt'
/** The default wait before an unanswered tool call is denied. */
export const DEFAULT_APPROVAL_TIMEOUT_MS = 10 * 60 * 1000

/**
 * Start the HTTP MCP endpoint. The returned server has one route (`POST /mcp`)
 * that implements enough of MCP's Streamable HTTP transport for Claude Code's
 * `--permission-prompt-tool`: initialize, tools/list and tools/call.
 * @param options - how the host answers, how long to wait, where to log.
 * @returns the endpoint's URL, its token and a way to stop it.
 */
export async function startApprovalsServer(options: ApprovalsOptions): Promise<ApprovalsServer> {
  const token = randomBytes(24).toString('base64url')
  const timeoutMs = options.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS
  const log = options.log ?? (() => undefined)
  const server = createServer((req, res) => void handle(req, res, token, timeoutMs, options.onApproval, log))
  // The server must not keep the process alive after the turn ends.
  server.unref()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    token,
    toolName: `mcp__${MCP_SERVER_NAME}__${MCP_TOOL_NAME}`,
    stop: () => closeServer(server),
  }
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>(resolve => server.close(() => resolve()))
}

/** One HTTP request the way Streamable HTTP transports it: POST /mcp with a JSON-RPC message. */
async function handle(req: IncomingMessage, res: ServerResponse, token: string, timeoutMs: number, onApproval: ApprovalsOptions['onApproval'], log: (line: string) => void): Promise<void> {
  if (req.method !== 'POST' || req.url !== '/mcp') { res.writeHead(404); res.end(); return }
  if (!sameSecret(req.headers['authorization'], `Bearer ${token}`)) { res.writeHead(401); res.end(); return }
  const body = await readBody(req)
  if (body === undefined) { res.writeHead(413); res.end(); return }
  let msg: { jsonrpc?: string; id?: number | string; method?: string; params?: Record<string, unknown> }
  try { msg = JSON.parse(body) as typeof msg } catch { res.writeHead(400); res.end(); return }
  log(`<- ${msg.method ?? '?'} id=${String(msg.id)}`)
  const reply = (payload: unknown): void => {
    const text = JSON.stringify(payload)
    log(`-> ${text.slice(0, 300)}`)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(text)
  }
  if (msg.method === 'initialize') {
    reply({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: `perkos-approvals`, version: '1' } } })
    return
  }
  // Notifications carry no id and need no body back; Claude Code also sends `notifications/cancelled` on deny.
  if (msg.method === 'notifications/initialized' || msg.method === 'notifications/cancelled') {
    res.writeHead(202); res.end(); return
  }
  if (msg.method === 'tools/list') {
    reply({ jsonrpc: '2.0', id: msg.id, result: { tools: [{
      name: MCP_TOOL_NAME,
      description: 'Ask the host whether a tool use is allowed.',
      inputSchema: {
        type: 'object',
        properties: {
          tool_name: { type: 'string' },
          input: { type: 'object' },
          tool_use_id: { type: 'string' },
        },
        required: ['tool_name', 'input'],
      },
    }] } })
    return
  }
  if (msg.method === 'resources/list' || msg.method === 'prompts/list') {
    reply({ jsonrpc: '2.0', id: msg.id, result: msg.method === 'resources/list' ? { resources: [] } : { prompts: [] } })
    return
  }
  if (msg.method === 'tools/call') {
    const args = (msg.params?.['arguments'] ?? {}) as { tool_name?: string; input?: Record<string, unknown>; tool_use_id?: string }
    const request: ApprovalRequest = {
      toolName: typeof args.tool_name === 'string' ? args.tool_name : 'tool',
      input: args.input ?? {},
      toolUseId: typeof args.tool_use_id === 'string' ? args.tool_use_id : '',
    }
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reply({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ behavior: 'deny', message: 'No one is here to answer right now. Try again when a person is on this chat.' } satisfies ApprovalAnswer) }] } })
    }, timeoutMs)
    try {
      const answer = await onApproval(request)
      if (settled) return
      settled = true
      clearTimeout(timer)
      reply({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(answer) }] } })
    } catch (error) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const message = error instanceof Error ? error.message : String(error)
      reply({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ behavior: 'deny', message } satisfies ApprovalAnswer) }] } })
    }
    return
  }
  if (typeof msg.id !== 'undefined') {
    reply({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } })
    return
  }
  res.writeHead(202); res.end()
}

/** The most a request body may hold: a permission question is a few kilobytes. */
const MOST_BODY = 256 * 1024

/** @returns the body, or undefined when it is larger than any permission question. */
async function readBody(req: IncomingMessage): Promise<string | undefined> {
  const parts: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MOST_BODY) return undefined
    parts.push(chunk as Buffer)
  }
  return Buffer.concat(parts).toString('utf8')
}

/** Compare a header with the secret in constant time. */
function sameSecret(given: string | undefined, expected: string): boolean {
  if (given === undefined) return false
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}
