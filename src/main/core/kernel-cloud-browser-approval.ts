import { randomBytes } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import type { CloudReservationRequest } from './kernel-cloud-grant'

type Subject = CloudReservationRequest & { bindingId: string; deviceId: string; deviceEpoch: number }

export type CloudBrowserRequest =
  | { action: 'start'; body: { subject: Subject; code: string; collectorSecret: string } }
  | { action: 'collect'; body: { collectorSecret: string } }

export interface CloudBrowserApproval {
  browserOrigin: string
  deviceId: string
  deviceEpoch: number
  request(request: CloudBrowserRequest, expectedWallet: string, signal: AbortSignal): Promise<unknown>
}

const SESSION_MS = 5 * 60_000
const HANDLE_MS = 60_000
const POLL_MS = 1000
const unavailable = () => new Error('The Cloud approval could not be collected. Open the reservation in Runtime again.')

function exact<T extends string>(value: unknown, keys: readonly T[]): value is Record<T, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

function expiresAt(value: unknown, now: number, last: number): number {
  const expires = typeof value === 'string' ? Date.parse(value) : NaN
  if (!Number.isFinite(expires) || new Date(expires).toISOString() !== value || expires <= now || expires > last) throw unavailable()
  return expires
}

/** The desktop opens only its configured approval page. The collector secret stays in this process. */
export function createCloudBrowserApproval({ browserOrigin, deviceId, deviceEpoch, request }: CloudBrowserApproval,
  bindingId: string, openUrl: (address: string) => void) {
  const origin = URL.parse(browserOrigin)
  const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
  if (origin?.protocol !== 'https:' || origin.origin !== browserOrigin || !identifier.test(bindingId) ||
    !identifier.test(deviceId) || !Number.isSafeInteger(deviceEpoch) || deviceEpoch < 1) {
    throw new Error('The enrolled Cloud approval is invalid.')
  }
  const page = new URL('/cloud-reservation', origin)
  return async (plan: CloudReservationRequest, caller: AbortSignal): Promise<string> => {
    const signal = AbortSignal.any([caller, AbortSignal.timeout(SESSION_MS)])
    try {
      signal.throwIfAborted()
      const subject: Subject = { ...structuredClone(plan), bindingId, deviceId, deviceEpoch }
      const code = 'crb_' + randomBytes(32).toString('base64url')
      const collectorSecret = 'crs_' + randomBytes(32).toString('base64url')
      const started = await request({ action: 'start', body: { subject, code, collectorSecret } }, subject.accountId, signal)
      signal.throwIfAborted()
      const now = Date.now()
      if (!exact(started, ['expiresAt'])) throw unavailable()
      const sessionEnd = expiresAt(started.expiresAt, now, now + SESSION_MS)
      const url = new URL(page)
      url.hash = code
      openUrl(url.href)
      while (Date.now() < sessionEnd) {
        signal.throwIfAborted()
        const collected = await request({ action: 'collect', body: { collectorSecret } }, subject.accountId, signal)
        signal.throwIfAborted()
        if (exact(collected, ['status']) && collected.status === 'pending') {
          await pause(Math.max(1, Math.min(POLL_MS, sessionEnd - Date.now())), undefined, { signal })
          continue
        }
        if (!exact(collected, ['status', 'handle', 'expiresAt']) || collected.status !== 'approved' ||
          typeof collected.handle !== 'string' || !/^pcra_[A-Za-z0-9_-]{43}$/.test(collected.handle)) throw unavailable()
        const received = Date.now()
        expiresAt(collected.expiresAt, received, Math.min(sessionEnd, received + HANDLE_MS))
        return collected.handle
      }
      throw unavailable()
    } catch {
      caller.throwIfAborted()
      throw unavailable()
    }
  }
}

export type ArchivedExportApprovalSelection = {
  bindingId: string; intentKey: string; sourceReceiptId: string; taskId: string; taskRevision: number
}

/** Accept exactly the browser page constructed for this request and the configured sign-in origin. */
export function archivedExportApprovalUrl(reply: unknown, browserOrigin: string, code: string): string {
  const denied = () => new Error('PerkOS could not open approval for this archived export.')
  const origin = URL.parse(browserOrigin)
  if (origin?.protocol !== 'https:' || origin.origin !== browserOrigin || !/^exb_[A-Za-z0-9_-]{43}$/.test(code)) throw denied()
  const url = new URL('/cloud-archive-export', origin)
  url.hash = code
  if (!exact(reply, ['approvalUrl', 'expiresAt']) || reply.approvalUrl !== url.href) throw denied()
  const now = Date.now()
  try { expiresAt(reply.expiresAt, now, now + SESSION_MS) } catch { throw denied() }
  return url.href
}
