import { randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { EngineRoute } from './core/runtime'
import type { LocalInferenceConnection, LocalInferenceProtocol } from '../shared/contract'
import { inferenceInput, type InferencePath } from './inference-input'

const maxBody = 1024 ** 2
const host = '127.0.0.1'
const paths = new Set<string>(['/v1/chat/completions', '/v1/responses', '/v1/messages', '/v1/messages/count_tokens'])
type Selected = { model: string; route(): Promise<EngineRoute> }

interface Session {
  server: Server
  ready: Promise<LocalInferenceConnection>
  controller: AbortController
  key: string
  busy: boolean
}

function reply(response: ServerResponse, status: number, data: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  response.end(JSON.stringify(data))
}

function reject(response: ServerResponse, path: string, status: number, message: string): void {
  const type = status === 401 ? 'authentication_error' : status === 429 ? 'rate_limit_error' : status >= 500 ? 'api_error' : 'invalid_request_error'
  reply(response, status, { ...(path.startsWith('/v1/messages') ? { type: 'error' } : {}), error: { type, message } })
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > maxBody) throw new Error('Request body exceeds 1 MiB.')
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }
  catch { throw new Error('Send a valid JSON request body.') }
}

/** A temporary, loopback-only connection to the selected model on this desktop. */
export class LocalInference {
  private session?: Session

  constructor(private readonly selected: () => Promise<Selected>) {}

  status(): Promise<LocalInferenceConnection | null> {
    return this.session?.ready ?? Promise.resolve(null)
  }

  start(): Promise<LocalInferenceConnection> {
    if (this.session !== undefined) return this.session.ready
    const controller = new AbortController()
    const key = randomBytes(32).toString('base64url')
    const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000, maxHeaderSize: 8192 },
      (request, response) => { void this.handle(session, request, response) })
    const ready = once(server, 'listening', { signal: controller.signal }).then(() => {
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('The local inference port did not start.')
      return { origin: `http://${host}:${address.port}`, key }
    }).catch((error: unknown) => {
      if (this.session === session) this.stop()
      throw error
    })
    const session = { server, ready, controller, key, busy: false }
    this.session = session
    server.listen({ host, port: 0, signal: controller.signal })
    server.unref()
    return ready
  }

  stop(): null {
    const session = this.session
    this.session = undefined
    session?.controller.abort()
    session?.server.closeAllConnections()
    return null
  }

  async test(protocol: LocalInferenceProtocol): Promise<string> {
    const connection = await this.status()
    if (connection === null) throw new Error('Start the local API first.')
    const auth = { authorization: `Bearer ${connection.key}`, 'Content-Type': 'application/json' }
    const signal = AbortSignal.timeout(45_000)
    const models = await fetch(connection.origin + '/v1/models', { headers: auth, signal })
    if (!models.ok) throw new Error('The local API could not find a model.')
    const { data } = await models.json() as { data: Array<{ id: string }> }
    const model = data[0]?.id
    if (model === undefined) throw new Error('Choose a local model first.')
    const prompt = 'Reply with the single word Ready.'
    const messages = [{ role: 'user', content: prompt }]
    const path = protocol === 'messages' ? '/v1/messages' : protocol === 'responses' ? '/v1/responses' : '/v1/chat/completions'
    const body = protocol === 'responses' ? { input: prompt, max_output_tokens: 128 } : { messages, max_tokens: 128 }
    const result = await fetch(connection.origin + path, {
      method: 'POST', headers: auth, signal, body: JSON.stringify({ ...body, model, reasoning_effort: 'none' }),
    })
    if (!result.ok) throw new Error(`Connection test failed (HTTP ${result.status}).`)
    const answer = await result.json() as {
      content?: Array<{ text?: string }>
      choices?: Array<{ message?: { content?: string } }>
      output?: Array<{ content?: Array<{ text?: string }> }>
    }
    const text = answer.content?.map(item => item.text ?? '').join('')
      ?? answer.choices?.[0]?.message?.content
      ?? answer.output?.flatMap(item => item.content?.map(block => block.text ?? '') ?? []).join('')
    if (!text?.trim()) throw new Error('The model did not return text in the selected format.')
    return model
  }

  private async handle(session: Session, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = request.url ?? ''
    const address = session.server.address()
    if (address === null || typeof address === 'string') return reject(response, path, 503, 'The local API is stopping.')
    const allowedHost = `${host}:${address.port}`
    if (request.headers.host !== allowedHost || (request.headers.origin !== undefined && request.headers.origin !== `http://${allowedHost}`)) {
      return reject(response, path, 403, 'Use the loopback address shown in Settings.')
    }
    const supplied = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]+)$/i)?.[1] ?? request.headers['x-api-key']
    if (typeof supplied !== 'string' || supplied.length !== session.key.length || !/^[A-Za-z0-9_-]+$/.test(supplied) ||
        !timingSafeEqual(Buffer.from(supplied, 'ascii'), Buffer.from(session.key))) return reject(response, path, 401, 'Provide the current local API key.')
    const models = path === '/v1/models' && request.method === 'GET'
    if (!models && !(request.method === 'POST' && paths.has(path))) return reject(response, path, 404, 'Unknown inference endpoint.')
    if (!models && session.busy) return reject(response, path, 429, 'The local API is already handling a request.')
    if (!models && request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      return reject(response, path, 415, 'Use application/json.')
    }
    if (!models && Number(request.headers['content-length']) > maxBody) return reject(response, path, 413, 'Request body exceeds 1 MiB.')

    if (!models) session.busy = true
    const disconnected = new AbortController()
    const stop = (): void => disconnected.abort()
    response.once('close', stop)
    const deadline = AbortSignal.timeout(120_000)
    const signal = AbortSignal.any([disconnected.signal, session.controller.signal, deadline])
    try {
      const selected = await this.selected()
      signal.throwIfAborted()
      if (models) {
        reply(response, 200, { object: 'list', data: [{ object: 'model', id: selected.model, created: 0, owned_by: 'perkos' }] })
        return
      }
      let input: unknown
      try {
        const body = await readBody(request)
        input = inferenceInput(path as InferencePath, body, selected.model, 8192)
      } catch (error) {
        if (!signal.aborted) reject(response, path, 400, error instanceof Error ? error.message : 'Invalid inference request.')
        return
      }
      signal.throwIfAborted()
      const route = await selected.route()
      const base = new URL(route.baseURL)
      if (route.routeClass !== 'local' || route.model !== selected.model || base.protocol !== 'http:' ||
          base.hostname !== host || base.pathname !== '/v1' || base.username || base.password || base.search || base.hash) {
        throw new Error('The selected model is unavailable on this computer.')
      }
      const upstream = await fetch(new URL(path, base), {
        method: 'POST', redirect: 'error', signal,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${route.apiKey}` },
        body: JSON.stringify(input),
      })
      if (!upstream.ok || upstream.body === null) {
        await upstream.body?.cancel()
        reject(response, path, upstream.status >= 400 && upstream.status < 500 ? upstream.status : 502, 'The local model could not complete this request.')
        return
      }
      response.writeHead(upstream.status, {
        'Cache-Control': 'no-store', 'Content-Type': upstream.headers.get('content-type') ?? 'application/json',
      })
      await pipeline(Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]), response, { signal })
    } catch {
      if (response.destroyed || disconnected.signal.aborted || session.controller.signal.aborted) return
      if (response.headersSent) response.destroy()
      else if (deadline.aborted) reject(response, path, 504, 'The local model did not answer in time.')
      else reject(response, path, 503, 'The selected local model is unavailable or still starting.')
    } finally {
      response.removeListener('close', stop)
      if (!models) session.busy = false
    }
  }
}
