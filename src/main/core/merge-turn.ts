import { setTimeout as delay } from 'node:timers/promises'
import { MAX_CHECK_MINUTES } from '../../shared/review'
import { MERGE_TURN_TIMED_OUT, MERGE_TURN_WAIT_MINUTES, MERGE_TURN_WAITING } from '../../shared/review-exits'

export const MERGE_TURN_WAIT_MS = MERGE_TURN_WAIT_MINUTES * 60_000
export const MERGE_TURN_POLL_MS = 5_000
export const MERGE_TURN_LEASE_MS = (MAX_CHECK_MINUTES + 10) * 60_000
export const MERGE_TURN_LOCAL = 'The shared merge turn is unavailable. Continuing in this computer’s project merge queue.'
const STORE_FAILURE_LIMIT = 3
// Give requests already sent to GitHub time to settle before another computer takes over.
const STOP_MARGIN_MS = 2 * 60_000

export class MergeTurnWaitExpired extends Error {
  constructor() { super(MERGE_TURN_TIMED_OUT) }
}

export function mergeTurnWaiting(startedAt: number, holder?: string): string {
  const seconds = Math.max(0, Math.floor((performance.now() - startedAt) / 1_000))
  const elapsed = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
  return `${MERGE_TURN_WAITING} for ${elapsed} (${holder ? `held by ${holder}` : 'holder unknown'}).`
}

export interface MergeTurnLease {
  version: string
  expiresAt: number
}

export interface MergeTurnStore {
  take(expiresAt: number, signal: AbortSignal, heldBy?: (taskCode: string | undefined) => void): Promise<{ lease: MergeTurnLease; expired?: MergeTurnLease } | undefined>
  release(lease: MergeTurnLease): Promise<void>
}

export interface MergeTurn {
  signal: AbortSignal
  assertHeld(): void
}

type TurnEvent = 'merge.turn_taken' | 'merge.turn_released' | 'merge.turn_expired'

export async function withMergeTurn<T>(
  store: MergeTurnStore | undefined, stop: AbortSignal, validate: () => void,
  waiting: (notice: string) => void, journal: (event: TurnEvent, lease: MergeTurnLease) => void,
  run: (turn?: MergeTurn) => Promise<T>,
  { pollMs = MERGE_TURN_POLL_MS, startedAt = performance.now(), canTake = () => true, probing, storeError }: {
    pollMs?: number
    startedAt?: number
    canTake?: () => boolean
    probing?: () => void
    storeError?: (operation: 'take' | 'release', error: unknown) => void
  } = {},
): Promise<T> {
  let waitStarted = startedAt
  let cutoffWait = AbortSignal.timeout(Math.max(0, Math.ceil(waitStarted + MERGE_TURN_WAIT_MS - performance.now())))
  const remainingWait = () => waitStarted + MERGE_TURN_WAIT_MS - performance.now()
  const validateWait = () => {
    stop.throwIfAborted()
    if (cutoffWait.aborted || remainingWait() <= 0) throw new MergeTurnWaitExpired()
    validate()
  }
  let holder: string | undefined
  let failures = 0
  for (;;) {
    validateWait()
    const waitSignal = AbortSignal.any([stop, cutoffWait])
    const expiresAt = Date.now() + MERGE_TURN_LEASE_MS
    const deadline = performance.now() + MERGE_TURN_LEASE_MS - STOP_MARGIN_MS
    let taken: Awaited<ReturnType<MergeTurnStore['take']>>
    if (canTake()) {
      if (!store) return run()
      probing?.()
      const ticker = setInterval(() => waiting(mergeTurnWaiting(waitStarted, holder)), pollMs)
      ticker.unref()
      try {
        taken = await store.take(expiresAt, waitSignal, code => { holder = code })
        failures = 0
      } catch (error) {
        validateWait()
        holder = undefined
        storeError?.('take', error)
        // A failed store operation waits before falling back. A held turn resets the error count.
        failures += 1
      } finally {
        clearInterval(ticker)
      }
      if (failures >= STORE_FAILURE_LIMIT && canTake()) {
        validateWait()
        waiting(MERGE_TURN_LOCAL)
        return run()
      }
    }
    if (taken && store) {
      const { lease, expired } = taken
      const remaining = () => Math.min(deadline - performance.now(), lease.expiresAt - STOP_MARGIN_MS - Date.now())
      const cutoff = new AbortController()
      const timer = setTimeout(() => cutoff.abort(), Math.max(0, Math.ceil(remaining())))
      timer.unref()
      const signal = AbortSignal.any([stop, cutoff.signal])
      const assertHeld = () => {
        if (remaining() <= 0) cutoff.abort()
        signal.throwIfAborted()
      }
      try {
        if (expired) journal('merge.turn_expired', expired)
        journal('merge.turn_taken', lease)
        validateWait()
        if (canTake()) {
          try {
            assertHeld()
            return await run({ signal, assertHeld })
          } catch (error) {
            if (!cutoff.signal.aborted || stop.aborted) throw error
            waitStarted = performance.now()
            cutoffWait = AbortSignal.timeout(MERGE_TURN_WAIT_MS)
            continue
          }
        }
      } finally {
        clearTimeout(timer)
        if (Date.now() < lease.expiresAt) {
          // A late release cannot clear a successor's turn.
          const released = await store.release(lease).then(() => true).catch(error => {
            storeError?.('release', error)
            return false
          })
          if (released) journal('merge.turn_released', lease)
        }
      }
    }
    validateWait()
    waiting(mergeTurnWaiting(waitStarted, holder))
    try {
      await delay(Math.min(pollMs, remainingWait()), undefined, { signal: waitSignal })
    } catch (error) {
      validateWait()
      throw error
    }
  }
}
