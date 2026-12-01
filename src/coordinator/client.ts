import { mkdir, readFile, open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { WebSocket } from 'ws'
import type { CoreEvent } from '../shared/contract'
import { linkedTimeout, waitsForLinkReach } from '../shared/linked-timeout'

type Milestone = Extract<CoreEvent, { type: 'task/milestone' }>
const PAIR = 'Pair first using the invitation prompt from Settings → Devices.'
export class Coordinator {
  private socket?: WebSocket
  private connecting?: Promise<void>
  private seq = 0
  private boot = ''
  private id = 0
  private stopped = false
  private retry?: NodeJS.Timeout
  private delay = 500
  private unauthorized = false
  private pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; reachProgress?: () => void }>()
  private events: Milestone[] = []
  private listeners = new Set<() => void>()
  private reset = 0
  constructor(private readonly port = 3170, private readonly file = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'perkos', 'coordinator.json'), private readonly defaultName = 'Claude coordinator') {}
  async pair(code: string, name = this.defaultName): Promise<string> {
    if (!/^(?:\d{6}|agent-[A-Za-z0-9_-]{43})$/.test(code)) throw new Error('Use the invitation key from Settings or the six-digit device code.')
    let response: Response
    try { response = await fetch(`http://127.0.0.1:${this.port}/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name, scope: 'coordinate', mcp: true }), signal: AbortSignal.timeout(10000) }) }
    catch { throw new Error('Open PerkOS and enable access in Settings, Devices, then try again.') }
    const data = await response.json().catch(() => undefined) as { token?: string; error?: string } | undefined
    if (!response.ok) throw new Error(typeof data?.error === 'string' ? data.error : 'Copy a new invitation prompt in Settings.')
    if (typeof data?.token !== 'string') throw new Error('Update PerkOS, then pair again.')
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 })
    const saved = await open(this.file, 'w', 0o600)
    try { await saved.chmod(0o600); await saved.writeFile(JSON.stringify({ token: data.token })) }
    finally { await saved.close() }
    // A new pairing starts a new session; do not reuse the previous device's
    // connection, queued milestones or replay cursor.
    const previous = this.socket
    if (previous && previous.readyState !== WebSocket.CLOSED) {
      await new Promise<void>(resolve => { previous.once('close', resolve); previous.terminate() })
    }
    clearTimeout(this.retry)
    this.socket = undefined
    this.seq = 0
    this.boot = ''
    this.events = []
    this.reset++
    for (const listener of this.listeners) listener()
    return 'Paired. You can remove this coordinator in Settings, Devices.'
  }
  async connect(): Promise<void> {
    if (this.stopped) throw new Error('Coordinator stopped. Start it again.')
    if (this.socket?.readyState === WebSocket.OPEN) return
    if (this.connecting) return this.connecting
    clearTimeout(this.retry)
    this.connecting = this.open().finally(() => { this.connecting = undefined })
    return this.connecting
  }
  private async open(): Promise<void> {
    let token: string
    try { token = (JSON.parse(await readFile(this.file, 'utf8')) as { token: string }).token } catch { throw new Error(PAIR) }
    if (this.stopped) throw new Error('Coordinator stopped. Start it again.')
    await new Promise<void>((resolve, reject) => {
      const cursor = this.boot ? `?since=${this.seq}&boot=${encodeURIComponent(this.boot)}` : ''
      const socket = new WebSocket(`ws://127.0.0.1:${this.port}/ws${cursor}`, { headers: { Authorization: `Bearer ${token}` }, handshakeTimeout: 10000 })
      this.socket = socket
      socket.once('open', () => { this.delay = 500; this.unauthorized = false; resolve() })
      socket.on('unexpected-response', (_request, response) => {
        this.unauthorized = response.statusCode === 401 || response.statusCode === 403
        response.resume()
        socket.terminate()
      })
      socket.on('error', () => reject(new Error('Open PerkOS and enable access in Settings, Devices; pair again if removed.')))
      socket.on('message', raw => {
        let msg: Record<string, any>
        try { msg = JSON.parse(String(raw)) } catch { return }
        if (msg.hello) { this.seq = msg.hello.seq; this.boot = msg.hello.boot }
        if (msg.reset) {
          this.seq = msg.seq; this.boot = msg.boot
        }
        if (typeof msg.seq === 'number') this.seq = msg.seq
        const linked = msg.event?.type === 'node/event'
        const event = linked ? msg.event.event : msg.event
        if (msg.reset || event?.type === 'node/reset') {
          this.events = []
          this.reset++
          for (const listener of this.listeners) listener()
        }
        if (event?.type === 'task/milestone' && !(linked && event.milestone === 'digest')) {
          this.events.push(event)
          if (this.events.length > 4000) { this.events.shift(); this.reset++ }
          for (const listener of this.listeners) listener()
        }
        if (typeof msg.reachWaiting === 'number') this.pending.get(msg.reachWaiting)?.reachProgress?.()
        if (typeof msg.id === 'number') {
          const p = this.pending.get(msg.id)
          this.pending.delete(msg.id)
          if (msg.error) p?.reject(new Error(String(msg.error))); else p?.resolve(msg.result)
        }
      })
      socket.on('close', () => {
        reject(new Error('Connection closed. Open PerkOS and pair again in Settings, Devices.'))
        for (const p of this.pending.values()) p.reject(new Error('Connection lost. Read the board before retrying a change.'))
        this.pending.clear()
        this.scheduleRetry()
      })
    })
  }
  private scheduleRetry(): void {
    clearTimeout(this.retry)
    if (this.stopped || this.unauthorized || !this.listeners.size) return
    this.retry = setTimeout(() => {
      if (this.listeners.size) void this.connect().catch(() => {})
    }, this.delay)
    this.delay = Math.min(this.delay * 2, 30000)
  }
  async call<T = unknown>(method: string, args: unknown[] = [], timeoutMs = 30000): Promise<T> {
    this.unauthorized = false
    await this.connect()
    let computer = method === 'nodes.call' && typeof args[0] === 'string' ? args[0] : undefined
    const reachProgress = computer !== undefined && waitsForLinkReach(args[1])
    const id = ++this.id
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(computer === undefined
          ? 'PerkOS did not answer in time. The request may still have been applied. Read the board before retrying.'
          : linkedTimeout(computer)))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value as T) },
        reject: error => { clearTimeout(timer); reject(error) },
        reachProgress: reachProgress ? () => { timer.refresh() } : undefined,
      })
      this.socket!.send(JSON.stringify({ id, method, args, reachProgress: reachProgress || undefined }))
      if (computer !== undefined) {
        void this.call<Array<{ id: string; name: string }>>('nodes.list').then(nodes => {
          computer = nodes.find(node => node.id === args[0])?.name ?? computer
        }).catch(() => undefined)
      }
    })
  }
  async wait(codes: string[] = [], milestones: string[] = [], timeout = 60000): Promise<unknown> {
    this.unauthorized = false
    const reset = this.reset
    await this.connect()
    return new Promise(resolve => {
      const finish = (value: unknown): void => {
        clearTimeout(timer)
        this.listeners.delete(check)
        if (!this.listeners.size) clearTimeout(this.retry)
        resolve(value)
      }
      const check = (): void => {
        if (this.stopped) return finish('Coordinator stopped.')
        if (this.reset !== reset) return finish('Event history expired. Read the board, then wait again.')
        const matched = this.events.filter(e => (!codes.length || codes.includes('any') || codes.includes(e.code ?? '') || codes.includes(e.taskId ?? '')) && (!milestones.length || milestones.includes('any') || milestones.includes(e.milestone)))
        if (matched.length) { this.events = this.events.filter(e => !matched.includes(e)); finish(matched) }
      }
      const timer = setTimeout(() => finish('Timed out. No matching milestones.'), Math.min(Math.max(timeout, 1), 600000))
      this.listeners.add(check); check()
    })
  }
  close(): void { this.stopped = true; clearTimeout(this.retry); this.socket?.terminate(); for (const listener of this.listeners) listener() }
}
