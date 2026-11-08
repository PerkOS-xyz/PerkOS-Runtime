/**
 * `window.perkos` for another device: the same API as the window's IPC,
 * over a WebSocket to the computer that serves this page. A device pairs
 * once with the computer's one-time code and keeps its token here.
 */
import { buildApi } from '../../../shared/client'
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

/**
 * Connect to the computer.
 * @param token - this device's token.
 * @param onLost - called when an open connection drops.
 * @returns the API, once connected.
 */
export async function connect(token: string, onLost: () => void): Promise<PerkosApi> {
  const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?token=${encodeURIComponent(token)}`
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  const listeners = new Set<(event: CoreEvent) => void>()
  let next = 1
  const socket = new WebSocket(url)
  await new Promise<void>((resolve, reject) => {
    let opened = false
    socket.onopen = () => {
      opened = true
      resolve()
    }
    socket.onclose = () => {
      for (const waiting of pending.values()) waiting.reject(new Error('Lost the connection to the computer.'))
      pending.clear()
      if (opened) {
        onLost()
        return
      }
      void fetch(`/auth?token=${encodeURIComponent(token)}`, { cache: 'no-store' })
        .then(response => reject(new ConnectError(response.status === 401 ? 'unpaired' : 'unreachable')))
        .catch(() => reject(new ConnectError('unreachable')))
    }
  })
  socket.onmessage = message => {
    let data: { event?: CoreEvent; id?: number; result?: unknown; error?: string }
    try {
      data = JSON.parse(String(message.data)) as typeof data
    } catch {
      return
    }
    if (data.event !== undefined) {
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
  const call = async <T,>(name: string, ...args: unknown[]): Promise<T> => new Promise<T>((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) {
      reject(new Error('Not connected to the computer.'))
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
