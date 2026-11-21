import { setTimeout as delay } from 'node:timers/promises'
import { MAX_CHECK_MINUTES } from '../../shared/review'
import { MERGE_TURN_WAITING } from '../../shared/review-exits'

const LEASE_MS = (MAX_CHECK_MINUTES + 10) * 60_000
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
  run: (turn: MergeTurn) => Promise<T>,
  { pollMs = 5_000, canTake = () => true }: { pollMs?: number; canTake?: () => boolean } = {},
): Promise<T> {
  let announced = false
  for (;;) {
    stop.throwIfAborted()
    validate()
    const expiresAt = Date.now() + LEASE_MS
    const deadline = performance.now() + LEASE_MS - STOP_MARGIN_MS
    // Silent: An unreadable turn waits for the next poll. An ambiguous write may have acquired
    // a turn, which will expire even if we did not receive the reply.
    const taken = canTake() ? await store.take(expiresAt, stop).catch(() => undefined) : undefined
    if (taken) {
      const { lease, expired } = taken
      const remaining = () => Math.min(deadline - performance.now(), expiresAt - STOP_MARGIN_MS - Date.now())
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
          const released = await store.release(lease).then(() => true, () => false)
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
