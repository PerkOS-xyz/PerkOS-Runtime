/**
 * The connection from this computer to a linked computer's PerkOS Runtime: the
 * same WebSocket and API the person's other devices use, kept up across bad
 * networks. It reconnects with growing pauses, asks for the events it missed,
 * and treats a silent socket as a dead one.
 */
import { WebSocket } from 'ws'
import type { CoreEvent } from '../../shared/contract'

/** The other computer ticks every 10 s; this long without a word means the socket died. */
const SILENCE_MS = 25_000
const RETRY_MIN_MS = 800
const RETRY_MAX_MS = 15_000
/** The longest a call may take before it fails. */
const CALL_MS = 60_000

export interface LinkEvents {
  /** The link opened or closed. */
  state(open: boolean): void
  /** An event from the other computer, once, in order. */
  event(event: CoreEvent): void
  /** The other computer could not replay what was missed (too much, or it restarted): reload what shows from it. */
  reset(): void
  /** The other computer no longer knows this one. The link stops. */
  unpaired(): void
}

export interface LinkOptions {
  retryMinMs?: number
  retryMaxMs?: number
  silenceMs?: number
}

interface Message {
  seq?: number
  event?: CoreEvent
  hello?: { seq: number; boot?: string }
  reset?: boolean
  boot?: string
  tick?: number
  id?: number
  result?: unknown
  error?: string
}

export class NodeLink {
  private socket: WebSocket | undefined
  private lastSeq = 0
  private boot: string | undefined
  private heard = 0
  private attempt = 0
  private retry: NodeJS.Timeout | undefined
  private watchdog: NodeJS.Timeout | undefined
  private nextId = 1
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>()
  private stopped = false

  /**
   * @param url - the other computer's address, such as http://100.64.0.2:3170.
   * @param token - this computer's token there.
   * @param on - where the link reports.
   * @param options - pauses, for tests.
   */
  constructor(private readonly url: string, private readonly token: string, private readonly on: LinkEvents, private readonly options: LinkOptions = {}) {}

  /** @returns whether calls can go now. */
  get open(): boolean {
    return this.socket?.readyState === WebSocket.OPEN
  }

  /** Connect, and stay connected until `stop`. */
  start(): void {
    this.stopped = false
    this.watchdog = setInterval(() => {
      if (this.socket !== undefined && Date.now() - this.heard > (this.options.silenceMs ?? SILENCE_MS)) this.socket.terminate()
    }, 5_000)
    this.watchdog.unref()
    this.connect()
  }

  /** Try again now instead of after the current pause, such as when the network comes back. */
  wake(): void {
    if (this.stopped || this.socket !== undefined || this.retry === undefined) return
    clearTimeout(this.retry)
    this.retry = undefined
    this.attempt = 0
    this.connect()
  }

  /** Close the link and fail the calls still waiting. */
  stop(): void {
    this.stopped = true
    if (this.retry !== undefined) clearTimeout(this.retry)
    if (this.watchdog !== undefined) clearInterval(this.watchdog)
    this.retry = undefined
    this.watchdog = undefined
    const socket = this.socket
    this.socket = undefined
    socket?.terminate()
    this.failPending('The link to that computer was closed.')
  }

  /**
   * Call a method of the other computer's API.
   * @param method - such as `chats.send`.
   * @param args - its arguments.
   * @returns what it returned; rejects with its error, or when the link is down.
   */
  async call<T>(method: string, args: unknown[] = []): Promise<T> {
    const socket = this.socket
    if (socket === undefined || socket.readyState !== WebSocket.OPEN) throw new Error('Not connected.')
    return new Promise<T>((resolve, reject) => {
      const id = this.nextId++
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('That computer took too long to answer.'))
      }, CALL_MS)
      timer.unref()
      this.pending.set(id, { resolve: value => resolve(value as T), reject, timer })
      socket.send(JSON.stringify({ id, method, args }))
    })
  }

  activity(event: CoreEvent): void {
    if (this.open) this.socket?.send(JSON.stringify({ activity: event }))
  }

  private target(): string {
    const target = new URL('/ws', this.url)
    target.protocol = target.protocol === 'https:' ? 'wss:' : 'ws:'
    target.searchParams.set('token', this.token)
    if (this.lastSeq > 0 && this.boot !== undefined) {
      target.searchParams.set('since', String(this.lastSeq))
      target.searchParams.set('boot', this.boot)
    }
    return target.toString()
  }

  private connect(): void {
    if (this.stopped) return
    const socket = new WebSocket(this.target(), { handshakeTimeout: 15_000 })
    let opened = false
    let ended = false
    const end = (): void => {
      if (ended) return
      ended = true
      if (this.socket === socket) this.socket = undefined
      if (opened) {
        this.failPending('Lost the connection to that computer.')
        this.on.state(false)
      }
      this.schedule()
    }
    socket.on('open', () => {
      opened = true
      this.socket = socket
      this.heard = Date.now()
      this.attempt = 0
      this.on.state(true)
    })
    socket.on('message', raw => {
      this.heard = Date.now()
      this.receive(String(raw))
    })
    socket.on('ping', () => {
      this.heard = Date.now()
    })
    socket.on('unexpected-response', (request, response) => {
      request.destroy()
      if (response.statusCode === 401) {
        ended = true
        this.stop()
        this.on.unpaired()
        return
      }
      end()
    })
    // A failed connection also closes; the close decides what comes next.
    socket.on('error', () => undefined)
    socket.on('close', end)
  }

  private receive(raw: string): void {
    let data: Message
    try {
      data = JSON.parse(raw) as Message
    } catch {
      return
    }
    if (data.reset === true) {
      this.lastSeq = data.seq ?? 0
      this.boot = data.boot
      this.on.reset()
      return
    }
    if (data.hello !== undefined) {
      this.lastSeq = data.hello.seq
      this.boot = data.hello.boot
      return
    }
    if (data.event !== undefined) {
      if (data.seq !== undefined) {
        if (data.seq <= this.lastSeq) return
        this.lastSeq = data.seq
      }
      this.on.event(data.event)
      return
    }
    if (typeof data.id !== 'number') return
    const waiting = this.pending.get(data.id)
    this.pending.delete(data.id)
    if (waiting === undefined) return
    clearTimeout(waiting.timer)
    if (data.error !== undefined) waiting.reject(new Error(data.error))
    else waiting.resolve(data.result === null ? undefined : data.result)
  }

  private schedule(): void {
    if (this.stopped || this.retry !== undefined) return
    const min = this.options.retryMinMs ?? RETRY_MIN_MS
    const max = this.options.retryMaxMs ?? RETRY_MAX_MS
    const pause = Math.min(min * 2 ** this.attempt, max) * (0.6 + Math.random() * 0.8)
    this.attempt += 1
    this.retry = setTimeout(() => {
      this.retry = undefined
      this.connect()
    }, pause)
    this.retry.unref()
  }

  private failPending(reason: string): void {
    for (const waiting of this.pending.values()) {
      clearTimeout(waiting.timer)
      waiting.reject(new Error(reason))
    }
    this.pending.clear()
  }
}
