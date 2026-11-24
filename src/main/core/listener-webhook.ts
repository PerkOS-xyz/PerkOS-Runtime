import { createHmac, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { ListenerWebhookEndpoint, ListenerWebhookKey } from '../../shared/contract'
import { readJson, writeJson } from './store'

const LOOPBACK = '127.0.0.1'
const MAX_BODY_BYTES = 64 * 1024
const TIMESTAMP_WINDOW_MS = 5 * 60_000

interface WebhookConfig {
  dataDir: string
  now?: () => number
  timeoutMs?: number
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    listenerWebhook: ListenerWebhook
  }
}

export class ListenerWebhook extends Service {
  static readonly inject = ['listeners']
  readonly ready: Promise<void>
  private readonly server: ReturnType<typeof createServer>
  private readonly now: () => number
  private readonly timeoutMs: number
  private windowStart = 0
  private requests = 0
  private active = 0
  private stopped = false

  constructor(ctx: Context, config: WebhookConfig) {
    super(ctx, 'listenerWebhook')
    this.now = config.now ?? Date.now
    this.timeoutMs = config.timeoutMs ?? 10_000
    this.server = createServer({
      headersTimeout: this.timeoutMs,
      requestTimeout: this.timeoutMs,
      connectionsCheckingInterval: Math.min(this.timeoutMs, 1_000),
      maxHeaderSize: 8 * 1024,
    }, (req, res) => { void this.receive(req, res) })
    this.server.maxConnections = 64
    this.ready = this.listen(join(config.dataDir, 'listener-webhook-port.json')).catch(error => {
      this.stop()
      ctx.get('log')?.error('main.start', 'listener-webhook.ts', error)
    })
    ctx.effect(() => () => this.stop())
  }

  private async listen(file: string): Promise<void> {
    const saved = readJson(file, 0)
    const port = typeof saved === 'number' && Number.isInteger(saved) && saved > 0 && saved <= 65535 ? saved : 0
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(port, LOOPBACK, resolve)
    })
    const address = this.server.address()
    if (address && typeof address === 'object' && !port) writeJson(file, address.port)
  }

  private stop(): void {
    this.stopped = true
    this.server.close()
    this.server.closeAllConnections()
  }

  endpoint(projectId: string, id: string): ListenerWebhookEndpoint {
    const keyIssued = this.ctx.listeners.webhookKeyIssued(projectId, id)
    const address = this.server.address()
    if (this.stopped || !address || typeof address === 'string') throw new Error('The local webhook receiver is unavailable.')
    const path = '/listeners/' + encodeURIComponent(projectId) + '/' + encodeURIComponent(id)
    return { url: 'http://' + LOOPBACK + ':' + address.port + path, keyIssued }
  }

  async rotateKey(projectId: string, id: string): Promise<ListenerWebhookKey> {
    const { url } = this.endpoint(projectId, id)
    return { url, keyIssued: true, key: await this.ctx.listeners.rotateWebhookKey(projectId, id) }
  }

  private async receive(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const finish = (status: number) => {
      if (res.destroyed || res.writableEnded) return
      res.writeHead(status, status === 503 ? { Connection: 'close', 'Retry-After': '1' } : { Connection: 'close' })
      res.end()
    }

    const now = performance.now()
    if (now - this.windowStart >= 1000) {
      this.windowStart = now
      this.requests = 0
    }
    if (this.stopped || this.active >= 32 || this.requests >= 256) return finish(503)
    this.requests++
    this.active++
    const timer = setTimeout(() => finish(408), this.timeoutMs)
    try {
      const path = /^\/listeners\/([^/?#]+)\/([^/?#]+)$/.exec(req.url ?? '')
      if (!path) return finish(404)
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST')
        return finish(405)
      }

      const timestamp = header(req, 'x-perkos-timestamp')
      const deliveryId = header(req, 'x-perkos-delivery')
      const signature = header(req, 'x-perkos-signature')
      if (!timestamp || !/^\d{1,12}$/.test(timestamp) || !this.fresh(timestamp) ||
          !deliveryId || !/^[\x21-\x7e]{1,256}$/.test(deliveryId) ||
          !signature || !/^sha256=[a-f0-9]{64}$/.test(signature)) return finish(401)
      if (Number(req.headers['content-length']) > MAX_BODY_BYTES) return finish(413)

      const projectId = decodeURIComponent(path[1]!)
      const id = decodeURIComponent(path[2]!)
      const chunks: Buffer[] = []
      let bytes = 0
      for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
        bytes += chunk.length
        if (bytes > MAX_BODY_BYTES) return finish(413)
        chunks.push(chunk)
      }
      if (this.stopped || res.destroyed || res.writableEnded) return
      const body = Buffer.concat(chunks, bytes)
      const credential = await this.ctx.listeners.webhookCredential(projectId, id)
      if (this.stopped || res.destroyed || res.writableEnded) return
      if (!credential || !this.fresh(timestamp)) return finish(401)
      if (!credential.current()) return finish(503)
      const mac = createHmac('sha256', credential.key).update(timestamp + '\n' + deliveryId + '\n').update(body).digest()
      if (!timingSafeEqual(mac, Buffer.from(signature.slice(7), 'hex'))) return finish(401)

      let payload: unknown
      try {
        payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
      } catch {
        return finish(400)
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return finish(400)

      const result = this.ctx.listeners.accept(projectId, id, deliveryId, payload)
      const status = { full: 503, missing: 404, queued: 202, duplicate: 200, paused: 200 }[result]
      finish(status)
    } catch {
      finish(503)
    } finally {
      clearTimeout(timer)
      this.active--
    }
  }

  private fresh(timestamp: string): boolean {
    return Math.abs(this.now() - Number(timestamp) * 1000) <= TIMESTAMP_WINDOW_MS
  }
}

function header(req: IncomingMessage, name: string): string | undefined {
  const values = req.headersDistinct[name]
  if (values?.length === 1) return values[0]
}
