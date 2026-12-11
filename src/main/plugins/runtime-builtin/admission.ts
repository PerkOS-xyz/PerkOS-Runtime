import { randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { LocalEngineSlot } from '../../core/runtime'

const host = '127.0.0.1'
const work = new Set(['/completion', '/v1/chat/completions', '/v1/responses', '/v1/messages'])
const prepare = new Set(['/apply-template', '/tokenize', '/v1/messages/count_tokens'])
const key = () => randomBytes(32).toString('base64url')

function matches(actual: string | undefined, expected: string): boolean {
  if (actual === undefined) return false
  const supplied = Buffer.from(actual)
  const allowed = Buffer.from('Bearer ' + expected)
  return supplied.length === allowed.length && timingSafeEqual(supplied, allowed)
}

interface Lease {
  key: string
  doingWork: boolean
  controller: AbortController
}

/** The built-in model's local HTTP entry point. All generation uses this admission counter. */
export class BuiltinAdmission {
  readonly apiKey = key()
  private readonly closed = new AbortController()
  private readonly server = createServer((request, response) => { void this.forward(request, response) })
  private active = 0
  private lease?: Lease

  constructor(private readonly upstreamPort: number, private readonly upstreamKey: string, private readonly slots: number) {}

  async start(): Promise<string> {
    this.server.listen(0, host)
    await once(this.server, 'listening')
    const address = this.server.address()
    if (address === null || typeof address === 'string') throw new Error('The local model proxy could not start.')
    this.server.unref()
    return `http://${host}:${address.port}/v1`
  }

  get reserved(): boolean { return this.lease !== undefined }

  reserve(): LocalEngineSlot {
    if (this.closed.signal.aborted || this.reserved || this.active >= this.slots) {
      throw new Error('The local model has no available slots. Try again when a request finishes.')
    }
    const lease = { key: key(), doingWork: false, controller: new AbortController() }
    this.lease = lease
    return { apiKey: lease.key, signal: lease.controller.signal, release: () => {
      if (this.lease === lease) this.lease = undefined
      lease.controller.abort()
    } }
  }

  close(): void {
    this.closed.abort()
    this.lease?.controller.abort()
    this.lease = undefined
    this.server.close()
    this.server.closeAllConnections()
  }

  private async forward(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const current = this.lease
    const lease = current !== undefined && matches(request.headers.authorization, current.key) ? current : undefined
    const reject = (status: number, message: string) => response.writeHead(status, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ error: { message } }))
    if (lease === undefined && !matches(request.headers.authorization, this.apiKey)) {
      reject(401, 'The local model credential is invalid.')
      return
    }
    const [path = '', query] = (request.url ?? '').split('?', 2)
    const usesSlot = request.method === 'POST' && work.has(path)
    const allowed = usesSlot || (request.method === 'POST' && prepare.has(path))
      || (request.method === 'GET' && (path === '/v1/models' || path === '/slots'))
    if (!allowed) { reject(404, 'Unknown local model endpoint.'); return }
    if (usesSlot && (lease?.doingWork || (lease === undefined && current !== undefined
      && this.active - Number(current.doingWork) >= this.slots - 1))) {
      reject(429, 'Capacity is reserved for another local client.')
      return
    }
    if (usesSlot) {
      this.active++
      if (lease !== undefined) lease.doingWork = true
    }
    const gone = new AbortController()
    const abort = () => gone.abort()
    response.once('close', abort)
    const signal = AbortSignal.any([gone.signal, this.closed.signal, ...(lease === undefined ? [] : [lease.controller.signal])])
    try {
      const url = new URL(`http://${host}:${this.upstreamPort}`)
      url.pathname = path
      url.search = query ?? ''
      const post = request.method === 'POST'
      const options: RequestInit & { duplex: 'half' } = {
        method: request.method, signal, redirect: 'error', duplex: 'half',
        headers: { Authorization: 'Bearer ' + this.upstreamKey, 'Content-Type': request.headers['content-type'] ?? 'application/json',
          ...(request.headers.accept === undefined ? {} : { Accept: request.headers.accept }),
          ...(request.headers['content-length'] === undefined ? {} : { 'Content-Length': request.headers['content-length'] }) },
        ...(post ? { body: Readable.toWeb(request) as ReadableStream<Uint8Array> } : {}),
      }
      const upstream = await fetch(url, options)
      const mime = upstream.headers.get('content-type')
      response.writeHead(upstream.status, mime === null ? undefined : { 'Content-Type': mime })
      if (upstream.body === null) response.end()
      else await pipeline(Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]), response, { signal })
    } catch {
      if (!response.destroyed && !signal.aborted && !response.headersSent) reject(502, 'The local model did not answer.')
      else response.destroy()
    } finally {
      response.removeListener('close', abort)
      if (usesSlot) {
        this.active--
        if (lease !== undefined) lease.doingWork = false
      }
    }
  }
}
