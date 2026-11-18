/**
 * `window.perkos` for another device: the same API as the window's IPC,
 * over a WebSocket to the computer that serves this page. A device pairs
 * once with the computer's one-time code and keeps its token here.
 */
import { buildApi } from '../../../shared/client'
import { BOARD_VERSION } from '../../../shared/board-events'
import type { CoreEvent, PerkosApi } from '../../../shared/contract'

const TOKEN_KEY = 'perkos-device-token'

export function savedToken(): string | undefined {
  try {
    return localStorage.getItem(TOKEN_KEY) ?? undefined
  } catch {
    // Storage blocked (a private window): pair again each time.
    return undefined
  }
}

export function forgetToken(): void {
  try {
    localStorage.removeItem(TOKEN_KEY)
  } catch {
    // Nothing stored.
  }
}

/**
 * Pair this device with the computer's one-time code.
 * @param code - the six digits the computer shows.
 * @param name - what the computer calls this device.
 * @returns the device's token, also kept on this device.
 */
export async function pair(code: string, name: string): Promise<string> {
  const response = await fetch('/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name }) })
  const body = await response.json().catch(() => ({})) as { token?: string; error?: string }
  if (!response.ok || body.token === undefined) throw new Error(body.error ?? 'The computer did not accept the code.')
  try {
    localStorage.setItem(TOKEN_KEY, body.token)
  } catch {
    // Kept for this visit only.
  }
  return body.token
}

/** Why a connection could not open. */
export class ConnectError extends Error {
  constructor(readonly reason: 'unpaired' | 'unreachable') {
    super(reason === 'unpaired' ? 'This device is no longer paired.' : 'Could not reach the computer.')
  }
}

/** Whether the link to the computer is up. */
export type LinkState = 'open' | 'reconnecting'

/** A socket that hears nothing for this long is treated as dead: the computer ticks every 10 s. */
const SILENCE_MS = 25_000
const RETRY_MIN_MS = 800
const RETRY_MAX_MS = 15_000

function socketUrl(ticket: string, since: number, boot: string | undefined): string {
  const base = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?ticket=${encodeURIComponent(ticket)}&boardVersion=${BOARD_VERSION}`
  if (boot !== undefined) return `${base}&since=${since}&boot=${encodeURIComponent(boot)}`
  return since > 0 ? `${base}&since=${since}` : base
}

// The token goes in a header, never in an address: an address stays in the browser's history and in logs.
const bearer = (token: string): RequestInit => ({ headers: { authorization: `Bearer ${token}` }, cache: 'no-store' })

/**
 * Whether the computer still knows this device.
 * @param token - this device's token.
 * @returns `paired`, `unpaired`, or `unreachable` when the computer did not answer.
 */
export async function check(token: string): Promise<'paired' | 'unpaired' | 'unreachable'> {
  const answer = await fetch('/auth', bearer(token)).catch(() => undefined)
  if (answer?.status === 204) return 'paired'
  return answer?.status === 401 ? 'unpaired' : 'unreachable'
}

/**
 * Ask the computer for a ticket: it opens one connection, once, within seconds. A browser cannot send a header
 * with a WebSocket, so the ticket is what goes in the socket's address instead of the token.
 * @param token - this device's token.
 * @returns the ticket, `unpaired` when the computer no longer knows this device, or undefined when it did not answer.
 */
async function ticketFor(token: string): Promise<{ ticket: string } | 'unpaired' | undefined> {
  const answer = await fetch('/ticket', { ...bearer(token), method: 'POST' }).catch(() => undefined)
  if (answer === undefined) return undefined
  if (answer.status === 401) return 'unpaired'
  const body = await answer.json().catch(() => ({})) as { ticket?: unknown }
  return answer.ok && typeof body.ticket === 'string' ? { ticket: body.ticket } : undefined
}

/**
 * Connect to the computer, and stay connected: when the network drops, it
 * reconnects with growing pauses and gets the events it missed, so the page
 * keeps its place, a running answer goes on, and an approval still waits.
 * @param token - this device's token.
 * @param onState - told when the link goes down and comes back.
 * @param onUnpaired - told when the computer no longer knows this device.
 * @returns the API, once the first connection opens.
 */
export async function connect(token: string, onState: (state: LinkState) => void, onUnpaired: () => void): Promise<PerkosApi> {
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  const listeners = new Set<(event: CoreEvent) => void>()
  let next = 1
  let lastSeq = 0
  /** Identifies the numbered event history. */
  let boot: string | undefined
  let run: string | undefined
  let heard = Date.now()
  let socket: WebSocket | undefined
  let watchingLoad = false
  let attempt = 0
  let retry: ReturnType<typeof setTimeout> | undefined

  const receive = (message: MessageEvent): void => {
    heard = Date.now()
    let data: { seq?: number; event?: CoreEvent; hello?: { seq: number; boot?: string; run?: string }; tick?: number; reset?: boolean; id?: number; result?: unknown; error?: string }
    try {
      data = JSON.parse(String(message.data)) as typeof data
    } catch {
      return
    }
    if (data.reset === true) {
      // Too much happened while away: start the page over.
      location.reload()
      return
    }
    if (data.hello !== undefined) {
      // Only milestones survive a restart. Reload the browser's cached board and session state.
      if (run !== undefined && data.hello.run !== run) {
        location.reload()
        return
      }
      lastSeq = data.hello.seq
      boot = data.hello.boot
      run = data.hello.run
      return
    }
    if (data.event !== undefined) {
      if (data.seq !== undefined) {
        if (data.seq <= lastSeq) return
        lastSeq = data.seq
      }
      for (const listener of listeners) listener(data.event)
      return
    }
    if (typeof data.id !== 'number') return
    const waiting = pending.get(data.id)
    pending.delete(data.id)
    if (waiting === undefined) return
    if (data.error !== undefined) waiting.reject(new Error(data.error))
    else waiting.resolve(data.result === null ? undefined : data.result)
  }

  const open = async (): Promise<'open' | 'unpaired' | 'failed'> => {
    const granted = await ticketFor(token)
    if (granted === undefined) return 'failed'
    if (granted === 'unpaired') return 'unpaired'
    return new Promise(resolve => {
      const next = new WebSocket(socketUrl(granted.ticket, lastSeq, boot))
      let opened = false
      next.onopen = () => {
        opened = true
        socket = next
        heard = Date.now()
        attempt = 0
        if (watchingLoad) void call('nodes.watchLoad', true).catch(() => undefined)
        onState('open')
        resolve('open')
      }
      next.onmessage = receive
      next.onclose = () => {
        if (socket === next) socket = undefined
        for (const waiting of pending.values()) waiting.reject(new Error('Lost the connection to the computer. Try again in a moment.'))
        pending.clear()
        if (!opened) {
          resolve('failed')
          return
        }
        onState('reconnecting')
        schedule()
      }
    })
  }

  const schedule = (): void => {
    if (retry !== undefined) return
    const pause = Math.min(RETRY_MIN_MS * 2 ** attempt, RETRY_MAX_MS) * (0.6 + Math.random() * 0.8)
    attempt += 1
    retry = setTimeout(() => {
      retry = undefined
      void open().then(result => {
        if (result === 'unpaired') onUnpaired()
        else if (result === 'failed') schedule()
      })
    }, pause)
  }

  // Come back at once when the device wakes or its network returns.
  const wake = (): void => {
    if (socket !== undefined || retry === undefined) return
    clearTimeout(retry)
    retry = undefined
    attempt = 0
    schedule()
  }
  window.addEventListener('online', wake)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') wake()
  })
  // A socket can die without a close event (sleep, a lost route): silence gives it away.
  setInterval(() => {
    if (socket !== undefined && Date.now() - heard > SILENCE_MS) socket.close()
  }, 5_000)

  const first = await open()
  if (first !== 'open') throw new ConnectError(first === 'unpaired' ? 'unpaired' : 'unreachable')

  const call = async <T,>(name: string, ...args: unknown[]): Promise<T> => new Promise<T>((resolve, reject) => {
    if (name === 'nodes.watchLoad') watchingLoad = args[0] === true
    if (socket === undefined || socket.readyState !== WebSocket.OPEN) {
      reject(new Error('Not connected to the computer right now. It reconnects by itself.'))
      return
    }
    const id = next++
    pending.set(id, { resolve: value => resolve(value as T), reject })
    socket.send(JSON.stringify({ id, method: name, args }))
  })
  const api = buildApi(call, listener => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  })
  // Links open on this device, not on the computer.
  return { ...api, openExternal: async link => void window.open(link, '_blank', 'noopener,noreferrer') }
}
