import { setTimeout as delay } from 'node:timers/promises'
import { MAX_CHECK_MINUTES } from '../../shared/review'
import { MERGE_TURN_WAITING } from '../../shared/review-exits'

export const MERGE_TURN_LEASE_MS = (MAX_CHECK_MINUTES + 10) * 60_000
export const MERGE_TURN_LOCAL = 'The shared merge turn is unavailable. Continuing in this computer’s project merge queue.'
const STORE_FAILURE_LIMIT = 3
// Give requests already sent to GitHub time to settle before another computer takes over.
const STOP_MARGIN_MS = 2 * 60_000

export interface MergeTurnLease {
  version: string
  expiresAt: number
}

export interface MergeTurnStore {
  take(expiresAt: number, signal: AbortSignal): Promise<{ lease: MergeTurnLease; expired?: MergeTurnLease } | undefined>
  release(lease: MergeTurnLease): Promise<void>
}

export interface MergeTurn {
  signal: AbortSignal
  assertHeld(): void
}

type TurnEvent = 'merge.turn_taken' | 'merge.turn_released' | 'merge.turn_expired'

export async function withMergeTurn<T>(
  store: MergeTurnStore, stop: AbortSignal, validate: () => void,
  waiting: (notice: string) => void, journal: (event: TurnEvent, lease: MergeTurnLease) => void,
  run: (turn?: MergeTurn) => Promise<T>,
  { pollMs = 5_000, canTake = () => true, storeError }: {
    pollMs?: number
    canTake?: () => boolean
    storeError?: (operation: 'take' | 'release', error: unknown) => void
  } = {},
): Promise<T> {
  let announced = false
  let failures = 0
  for (;;) {
    stop.throwIfAborted()
    validate()
    const expiresAt = Date.now() + MERGE_TURN_LEASE_MS
    const deadline = performance.now() + MERGE_TURN_LEASE_MS - STOP_MARGIN_MS
    let taken: Awaited<ReturnType<MergeTurnStore['take']>>
    if (canTake()) {
      try {
        taken = await store.take(expiresAt, stop)
        failures = 0
      } catch (error) {
        stop.throwIfAborted()
        storeError?.('take', error)
        // A failed store operation waits before falling back. A held turn resets the error count.
        failures += 1
      }
      if (failures >= STORE_FAILURE_LIMIT && canTake()) {
        stop.throwIfAborted()
        validate()
        waiting(MERGE_TURN_LOCAL)
        return run()
      }
    }
    if (taken) {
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
        stop.throwIfAborted()
        validate()
        if (canTake()) {
          try {
            assertHeld()
            announced = false
            return await run({ signal, assertHeld })
          } catch (error) {
            if (!cutoff.signal.aborted || stop.aborted) throw error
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
    stop.throwIfAborted()
    if (!announced) {
      announced = true
      waiting(MERGE_TURN_WAITING)
    }
    await delay(pollMs, undefined, { signal: stop })
  }
}
