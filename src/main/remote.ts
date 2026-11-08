/**
 * Other devices reaching this computer's agents: the person's phone, or
 * another computer. When it is on, an HTTP server serves the same window the
 * app shows, and a WebSocket carries the same API (`api.ts`) and events
 * (`events.ts`). A device pairs once with a one-time code from this computer
 * and keeps a token; only nearby addresses are let in (this network, and
 * the person's Tailscale network). Managing remote access itself stays on
 * this computer.
 */
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { networkInterfaces } from 'node:os'
import { extname, join, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { type WebSocket, WebSocketServer } from 'ws'
import type { CoreEvent, DeviceView, RemoteStatus } from '../shared/contract'
import { type ApiHost, createApi } from './api'
import { readJson, writeJson } from './core/store'
import { forwardEvents } from './events'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** Remote access was turned on or off, a code opened, or a device paired, connected or left. */
    'remote/changed'(status: RemoteStatus): void
  }
}

export const REMOTE_PORT = 3170
const PAIR_TTL_MS = 10 * 60_000
const PAIR_TRIES = 5
const MAX_BODY = 4096

interface Device {
  id: string
  name: string
  tokenHash: string
  pairedAt: number
  lastSeenAt?: number
}

const hash = (token: string): string => createHash('sha256').update(token).digest('hex')

/**
 * A call's arguments as the IPC would deliver them: JSON has no `undefined`,
 * so an absent argument arrives as `null` and handlers expect `undefined`.
 * @param args - the arguments from the message.
 * @returns them, with `null` read as absent.
 */
export function fromJson(args: unknown): unknown[] {
  return Array.isArray(args) ? args.map(arg => (arg === null ? undefined : arg)) : []
}

/**
 * @param address - a peer's IP address.
 * @returns whether it is this computer, a private network, link-local, or Tailscale (100.64.0.0/10, fd7a::/16).
 */
export function nearby(address: string | undefined): boolean {
  if (address === undefined) return false
  const ip = address.replace(/^::ffff:/, '')
  if (ip === '::1' || ip.startsWith('127.') || ip.startsWith('10.') || ip.startsWith('192.168.') || ip.startsWith('169.254.')) return true
  const v4 = /^(172|100)\.(\d+)\./.exec(ip)
  if (v4 !== null) {
    const second = Number(v4[2])
    return v4[1] === '172' ? second >= 16 && second <= 31 : second >= 64 && second <= 127
  }
  return /^f[cd][0-9a-f]{2}:/i.test(ip) || /^fe[89ab][0-9a-f]:/i.test(ip)
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.ico': 'image/x-icon',
}

export interface RemoteOptions {
  dataDir: string
  /** The built window (`index.html` and its assets) served to other devices. */
  webRoot: string
  port?: number
  /** Turn it on at start even when the saved setting is off, as `perkos serve` does. */
  forceOn?: boolean
}

export class RemoteAccess {
  private server: Server | undefined
  private readonly sockets = new WebSocketServer({ noServer: true })
  private readonly online = new Map<string, number>()
  private pairing: { code: string; expiresAt: number; tries: number } | undefined
  private problem: string | undefined
  private readonly settingsFile: string
  private readonly devicesFile: string
  readonly port: number

  constructor(private readonly ctx: Context, private readonly options: RemoteOptions) {
    this.settingsFile = join(options.dataDir, 'remote.json')
    this.devicesFile = join(options.dataDir, 'devices.json')
    this.port = options.port ?? REMOTE_PORT
  }

  private devices(): Device[] {
    const value = readJson(this.devicesFile, [])
    return Array.isArray(value) ? value as Device[] : []
  }

  private enabledSetting(): boolean {
    const value = readJson(this.settingsFile, {})
    return typeof value === 'object' && value !== null && (value as Record<string, unknown>)['enabled'] === true
  }

  /** @returns what the Settings screen shows. */
  status(): RemoteStatus {
    const enabled = this.server !== undefined
    const urls = enabled ? this.urls() : []
    return {
      enabled,
      port: this.port,
      urls,
      ...(this.pairing !== undefined && this.pairing.expiresAt > Date.now() ? { pairing: { code: this.pairing.code, expiresAt: this.pairing.expiresAt } } : {}),
      devices: this.devices().map((device): DeviceView => ({
        id: device.id,
        name: device.name,
        pairedAt: device.pairedAt,
        ...(device.lastSeenAt === undefined ? {} : { lastSeenAt: device.lastSeenAt }),
        online: (this.online.get(device.id) ?? 0) > 0,
      })),
      ...(this.problem === undefined ? {} : { problem: this.problem }),
    }
  }

  private changed(): void {
    this.ctx.emit('remote/changed', this.status())
  }

  private urls(): string[] {
    const urls: string[] = []
    for (const entries of Object.values(networkInterfaces())) {
      for (const entry of entries ?? []) {
        if (entry.internal || entry.family !== 'IPv4' || !nearby(entry.address)) continue
        urls.push(`http://${entry.address}:${this.port}`)
      }
    }
    return urls
  }

  /** Start serving when the saved setting (or `forceOn`) says so. */
  async start(): Promise<void> {
    if (this.options.forceOn === true || this.enabledSetting()) await this.listen()
  }

  /** Let other devices in, and remember it. */
  async enable(): Promise<RemoteStatus> {
    writeJson(this.settingsFile, { enabled: true })
    await this.listen()
    return this.status()
  }

  /** Stop serving and close every device's connection; paired devices stay paired. */
  async disable(): Promise<RemoteStatus> {
    writeJson(this.settingsFile, { enabled: false })
    await this.stop()
    this.changed()
    return this.status()
  }

  /** Open a new one-time pairing code. */
  pair(): RemoteStatus {
    this.pairing = { code: String(randomInt(0, 1_000_000)).padStart(6, '0'), expiresAt: Date.now() + PAIR_TTL_MS, tries: 0 }
    this.changed()
    return this.status()
  }

  /** Unpair a device and close its connection. */
  revoke(deviceId: string): RemoteStatus {
    writeJson(this.devicesFile, this.devices().filter(device => device.id !== deviceId))
    for (const client of this.sockets.clients) {
      if ((client as WebSocket & { deviceId?: string }).deviceId === deviceId) client.close(4401, 'Unpaired')
    }
    this.changed()
    return this.status()
  }

  private async listen(): Promise<void> {
    if (this.server !== undefined) return
    const server = createServer((request, response) => void this.handle(request, response))
    server.on('upgrade', (request, socket, head) => {
      const deviceId = this.authorize(request)
      if (deviceId === undefined) {
        socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n')
        return
      }
      this.sockets.handleUpgrade(request, socket, head, client => this.connect(client, deviceId))
    })
    await new Promise<void>((done, fail) => {
      server.once('error', fail)
      server.listen(this.port, '0.0.0.0', () => {
        server.off('error', fail)
        done()
      })
    }).then(() => {
      this.server = server
      this.problem = undefined
    }, (error: unknown) => {
      this.problem = (error as NodeJS.ErrnoException).code === 'EADDRINUSE'
        ? `Port ${this.port} is already in use on this computer.`
        : `Could not start: ${error instanceof Error ? error.message : String(error)}`
    })
    this.changed()
  }

  /** Close the server and every connection. */
  async stop(): Promise<void> {
    for (const client of this.sockets.clients) client.close(1001, 'Closed on the computer')
    const server = this.server
    this.server = undefined
    if (server === undefined) return
    const closed = new Promise<void>(done => server.close(() => done()))
    // Browsers keep idle connections open; close them so the port frees now.
    server.closeAllConnections()
    await closed
  }

  /** @returns the device a connection belongs to, or undefined when it may not connect. */
  private authorize(request: IncomingMessage): string | undefined {
    if (!nearby(request.socket.remoteAddress)) return undefined
    const token = new URL(request.url ?? '/', 'http://local').searchParams.get('token')
    if (token === null || token === '') return undefined
    const wanted = Buffer.from(hash(token))
    return this.devices().find(device => {
      const stored = Buffer.from(device.tokenHash)
      return stored.length === wanted.length && timingSafeEqual(stored, wanted)
    })?.id
  }

  private connect(client: WebSocket, deviceId: string): void {
    (client as WebSocket & { deviceId?: string }).deviceId = deviceId
    this.online.set(deviceId, (this.online.get(deviceId) ?? 0) + 1)
    writeJson(this.devicesFile, this.devices().map(device => (device.id === deviceId ? { ...device, lastSeenAt: Date.now() } : device)))
    this.changed()
    const host: ApiHost = {
      local: false,
      pickFolder: async () => {
        throw new Error('Choose a folder on the computer itself.')
      },
      openExternal: async () => {
        throw new Error('Open links on this device.')
      },
    }
    const api = createApi(this.ctx, host)
    const send = (payload: unknown): void => {
      if (client.readyState === client.OPEN) client.send(JSON.stringify(payload))
    }
    const stop = forwardEvents(this.ctx, (event: CoreEvent) => send({ event }))
    client.on('message', raw => {
      let message: { id?: unknown; method?: unknown; args?: unknown }
      try {
        message = JSON.parse(String(raw)) as typeof message
      } catch {
        // Not a call: nothing to answer.
        return
      }
      const { id, method, args } = message
      if (typeof id !== 'number' || typeof method !== 'string') return
      const handler = Object.hasOwn(api.handlers, method) ? api.handlers[method] : undefined
      if (handler === undefined) {
        send({ id, error: `Unknown call ${method}.` })
        return
      }
      Promise.resolve()
        .then(async () => handler(...fromJson(args)))
        .then(result => send({ id, result: result ?? null }), (error: unknown) => send({ id, error: error instanceof Error ? error.message : String(error) }))
    })
    client.on('close', () => {
      stop()
      api.dispose()
      this.online.set(deviceId, Math.max((this.online.get(deviceId) ?? 1) - 1, 0))
      this.changed()
    })
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!nearby(request.socket.remoteAddress)) {
      response.writeHead(403).end('Only devices on this network can reach PerkOS Agent.')
      return
    }
    const url = new URL(request.url ?? '/', 'http://local')
    // Lets a device tell an unpaired token from a computer it cannot reach.
    if (url.pathname === '/auth') {
      response.writeHead(this.authorize(request) === undefined ? 401 : 204, { 'cache-control': 'no-store' }).end()
      return
    }
    if (request.method === 'POST' && url.pathname === '/pair') {
      await this.pairDevice(request, response)
      return
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405).end()
      return
    }
    this.serveFile(url.pathname, response)
  }

  private async pairDevice(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const json = (status: number, body: unknown): void => {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body))
    }
    let body = ''
    for await (const chunk of request) {
      body += String(chunk)
      if (body.length > MAX_BODY) {
        json(413, { error: 'Too long.' })
        return
      }
    }
    let code = ''
    let name = ''
    try {
      const parsed = JSON.parse(body) as { code?: unknown; name?: unknown }
      code = typeof parsed.code === 'string' ? parsed.code.trim() : ''
      name = typeof parsed.name === 'string' ? parsed.name.trim().slice(0, 60) : ''
    } catch {
      json(400, { error: 'Send the code as JSON.' })
      return
    }
    const pairing = this.pairing
    if (pairing === undefined || pairing.expiresAt <= Date.now()) {
      json(410, { error: 'There is no open code. Open a new one on the computer, in Settings, under Devices.' })
      return
    }
    if (code !== pairing.code) {
      pairing.tries += 1
      if (pairing.tries >= PAIR_TRIES) this.pairing = undefined
      this.changed()
      json(401, { error: pairing.tries >= PAIR_TRIES ? 'Too many wrong codes. Open a new one on the computer.' : 'That code does not match.' })
      return
    }
    this.pairing = undefined
    const token = randomBytes(32).toString('base64url')
    const device: Device = { id: randomUUID(), name: name === '' ? 'A device' : name, tokenHash: hash(token), pairedAt: Date.now() }
    writeJson(this.devicesFile, [...this.devices(), device])
    this.changed()
    json(200, { token, deviceId: device.id })
  }

  private serveFile(pathname: string, response: ServerResponse): void {
    const root = resolve(this.options.webRoot)
    const index = join(root, 'index.html')
    if (!existsSync(index)) {
      response.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' }).end('PerkOS Agent has no built window to serve yet. Run `npm run build` on the computer.')
      return
    }
    let decoded = '/'
    try {
      decoded = decodeURIComponent(pathname)
    } catch {
      // A malformed path is served the window, like any unknown path.
    }
    const candidate = resolve(root, `.${decoded}`)
    const inside = candidate === root || candidate.startsWith(`${root}${sep}`)
    const file = inside && existsSync(candidate) && statSync(candidate).isFile() ? candidate : index
    const type = TYPES[extname(file)] ?? 'application/octet-stream'
    response.writeHead(200, {
      'content-type': type,
      'cache-control': file === index ? 'no-store' : 'public, max-age=3600',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    })
    createReadStream(file).pipe(response)
  }
}
