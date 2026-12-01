import { setTimeout as delay } from 'node:timers/promises'
import type { Task } from '../../shared/contract'
import { mergeElapsed, mergeTurnWaitNotice } from '../../shared/merges'
import { MAX_CHECK_MINUTES } from '../../shared/review'
import { MERGE_TURN_COOLING, MERGE_TURN_LOW_DISK, MERGE_TURN_MEMORY, MERGE_TURN_OVERRUN, MERGE_TURN_STOP, MERGE_TURN_STOP_ACTION, MERGE_TURN_TIMED_OUT, MERGE_TURN_WAIT_MINUTES, MERGE_TURN_WAITING } from '../../shared/review-exits'
import { untilStopped } from './merge-check-computer'
import type { CheckSlot } from './check-line'

export const MERGE_TURN_WAIT_MS = MERGE_TURN_WAIT_MINUTES * 60_000
export const MERGE_TURN_POLL_MS = 5_000
export const MERGE_TURN_LEASE_MS = (MAX_CHECK_MINUTES + 10) * 60_000
export const MERGE_TURN_LOCAL = 'The shared merge turn is unavailable. Continuing in this computer’s project merge queue.'
export const MERGE_COOLING_NOTICE = MERGE_TURN_COOLING
export const MERGE_MEMORY_NOTICE = MERGE_TURN_MEMORY
export const MERGE_CHECK_LINE_NOTICE = `${MERGE_TURN_WAITING} for a free check line`
export const MERGE_DISK_NOTICE = MERGE_TURN_LOW_DISK
const MERGE_TURN_DEFERRED = `${MERGE_TURN_WAITING} again after releasing it.`
const MERGE_TURN_IDLE_MS = 5 * 60_000
const STORE_FAILURE_LIMIT = 3
// Give requests already sent to GitHub time to settle before another computer takes over.
const STOP_MARGIN_MS = 2 * 60_000

export class MergeTurnWaitExpired extends Error {
  constructor(notice = MERGE_TURN_TIMED_OUT) { super(notice) }
}

export class MergeTurnDeferred extends MergeTurnWaitExpired {
  /** Set when a held turn gave way: such a deferral counts toward MERGE_TURN_OVERRUN_LIMIT for its head. */
  held = false
  /** The computer the held turn was budgeted for. */
  computer: string | undefined
  /** @param counts - false for a deferral that hands the checks to another computer rather than stalling. */
  constructor(readonly reason: string, readonly counts = true) { super(`${MERGE_TURN_DEFERRED} ${reason}`) }

  stoppedNotice(): string {
    return `${MERGE_TURN_STOP}${this.computer ?? 'this computer'}. The last try gave up the turn: ${this.reason} ${MERGE_TURN_STOP_ACTION}`
  }
}

export function isMergeTurnDeferred(notice: string | undefined): boolean {
  return notice?.startsWith(MERGE_TURN_DEFERRED) === true
}

export class MergeTurnOverrun extends MergeTurnWaitExpired {
  constructor(private readonly computer: string, private readonly durationMs: number) {
    super(`${MERGE_TURN_OVERRUN}${computer} exceeded the project merge turn limit after ${mergeElapsed(durationMs)}. The merge will try again.`)
  }

  stoppedNotice(): string {
    return `${MERGE_TURN_STOP}${this.computer}. The last try ran for ${mergeElapsed(this.durationMs)}. ${MERGE_TURN_STOP_ACTION}`
  }
}

export interface MergeTurnHolder {
  code: string
  startedAt: number
}

export type RunReservedMergeCheck = <T>(checks: (slot: CheckSlot) => Promise<T>) => Promise<T>

export interface MergeTurnBudget {
  computer: string
  limitMs: number
  fullTime?: boolean
  runCheck?: RunReservedMergeCheck
  releaseCheckSlot?: () => void
  /** Why the turn must give way. Read only until the checks start or the merge finishes. */
  holdReason?: () => string | undefined
  /** Called once holdReason is no longer read. */
  holdsEnded?: () => void
}

export type MergeTurnNotice = (notice: string, wait?: NonNullable<Task['mergeTurnWait']>) => void

export function mergeTurnWaiting(since: number, holder: string | MergeTurnHolder): [string, NonNullable<Task['mergeTurnWait']>] {
  const wait = typeof holder === 'string' ? { since, holder } : { since, holder: holder.code, holderSince: holder.startedAt }
  return [mergeTurnWaitNotice(wait.holder), wait]
}

export interface MergeTurnLease {
  version: string
  expiresAt: number
}

export interface MergeTurnStore {
  take(expiresAt: number, signal: AbortSignal, heldBy?: (holder: string | MergeTurnHolder | undefined) => void): Promise<{ lease: MergeTurnLease; expired?: MergeTurnLease } | undefined>
  observe?(signal: AbortSignal): Promise<string | MergeTurnHolder | undefined>
  release(lease: MergeTurnLease, signal?: AbortSignal): Promise<void>
}

export interface MergeTurn {
  signal: AbortSignal
  assertHeld(): void
  progress?(next?: string): void
  expiresAt?: number
  runCheck?: RunReservedMergeCheck
  /** The checks started or returned: heat or memory pressure no longer takes the turn away. */
  stopHolds?(): void
}

type TurnEvent = 'merge.turn_taken' | 'merge.turn_released' | 'merge.turn_expired'

export async function withMergeTurn<T>(
  store: MergeTurnStore | undefined, stop: AbortSignal, validate: () => void,
  waiting: MergeTurnNotice, journal: (event: TurnEvent, lease: MergeTurnLease) => void,
  run: (turn?: MergeTurn) => Promise<T>,
  { pollMs = MERGE_TURN_POLL_MS, startedAt = performance.now(), since = Date.now(), canTake = () => true, prepare, acquired, released, waitingHolder, probing, storeError }: {
    pollMs?: number
    startedAt?: number
    since?: number
    canTake?: () => boolean
    prepare?: (signal: AbortSignal) => Promise<MergeTurnBudget | undefined>
    acquired?: (startedAt: number, expiresAt: number) => void
    released?: () => void
    waitingHolder?: () => string | MergeTurnHolder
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
  let holder: string | MergeTurnHolder | undefined
  const showWaiting = () => {
    const current = holder ?? waitingHolder?.()
    if (current) waiting(...mergeTurnWaiting(since, current))
  }
  let failures = 0
  for (;;) {
    validateWait()
    const waitSignal = AbortSignal.any([stop, cutoffWait])
    if (prepare) probing?.()
    const budget = prepare && canTake() ? await prepare(waitSignal).catch(error => {
      validateWait()
      throw error
    }) : undefined
    try {
      validateWait()
      const started = Date.now()
      // A fraction of a millisecond here once made the release throw and left a turn no computer could read.
      const limitMs = budget && Math.max(1, Math.ceil(budget.limitMs))
      const margin = limitMs ? Math.min(5_000, Math.floor(limitMs / 10)) : STOP_MARGIN_MS
      // Give a full-time retry its full check budget before the lease enters its release margin.
      const expiresAt = started + (limitMs ?? MERGE_TURN_LEASE_MS) + (budget?.fullTime ? margin : 0)
      const deadline = performance.now() + expiresAt - started - margin
      let taken: Awaited<ReturnType<MergeTurnStore['take']>>
      const reportHolder = (current: string | MergeTurnHolder | undefined) => {
        holder = current
      }
      const blocked = budget?.holdReason?.()
      if (blocked) waiting(blocked, { since })
      if (!blocked && canTake() && (!prepare || budget)) {
        if (store) {
          probing?.()
          const ticker = setInterval(showWaiting, pollMs)
          ticker.unref()
          try {
            taken = await store.take(expiresAt, waitSignal, reportHolder)
            failures = 0
          } catch (error) {
            validateWait()
            storeError?.('take', error)
            failures += 1
          } finally {
            clearInterval(ticker)
          }
        }
        if (!store || failures >= STORE_FAILURE_LIMIT) {
          validateWait()
          if (store) waiting(MERGE_TURN_LOCAL)
          if (!budget) return run()
          taken = { lease: { version: '', expiresAt } }
        }
      } else if (store?.observe) {
        const ticker = setInterval(showWaiting, pollMs)
        ticker.unref()
        try {
          reportHolder(await store.observe(waitSignal))
        } catch { // Silent: the holder lookup is informational. Keep waiting if the attempt is still valid.
          validateWait()
        } finally {
          clearInterval(ticker)
        }
      }
      if (taken) {
        const { lease, expired } = taken
        const remaining = () => Math.min(deadline - performance.now(), lease.expiresAt - margin - Date.now())
        const cutoff = new AbortController()
        const timer = setTimeout(() => cutoff.abort(), Math.max(0, Math.ceil(remaining())))
        timer.unref()
        let idleTimer: ReturnType<typeof setTimeout> | undefined
        // An idle turn counts as an overrun, so it stops after MERGE_TURN_OVERRUN_LIMIT with a notice.
        const progress = () => {
          if (!budget || cutoff.signal.aborted) return
          clearTimeout(idleTimer)
          idleTimer = setTimeout(() => cutoff.abort(), MERGE_TURN_IDLE_MS)
          idleTimer.unref()
        }
        const signal = AbortSignal.any([stop, cutoff.signal])
        let holding = budget?.holdReason !== undefined
        const checkHold = () => {
          const reason = holding ? budget?.holdReason?.() : undefined
          if (reason) cutoff.abort(new MergeTurnDeferred(reason))
        }
        const holds = holding ? setInterval(checkHold, pollMs) : undefined
        holds?.unref()
        // Pressure must not stop checks already running, nor release the turn while GitHub merges.
        const stopHolds = () => {
          if (!holding) return
          holding = false
          clearInterval(holds)
          budget?.holdsEnded?.()
        }
        const reserved = budget?.runCheck
        const runCheck: RunReservedMergeCheck | undefined = reserved && (checks => reserved(slot => {
          stopHolds()
          return checks(slot)
        }))
        const gaveWay = (deferred: MergeTurnDeferred) => {
          if (budget && deferred.counts) {
            deferred.held = true
            deferred.computer ??= budget.computer
          }
          return deferred
        }
        const assertHeld = () => {
          if (remaining() <= 0) cutoff.abort()
          checkHold()
          signal.throwIfAborted()
        }
        try {
          if (expired) journal('merge.turn_expired', expired)
          if (lease.version || budget) journal('merge.turn_taken', lease)
          validateWait()
          if (canTake()) {
            const runStarted = performance.now()
            try {
              assertHeld()
              acquired?.(started, lease.expiresAt)
              progress()
              const merge = run({ signal, assertHeld, progress, expiresAt: lease.expiresAt - margin, runCheck, stopHolds })
              return await (budget ? untilStopped(merge, cutoff.signal) : merge)
            } catch (error) {
              if (error instanceof MergeTurnDeferred && !stop.aborted) gaveWay(error)
              if (!cutoff.signal.aborted || stop.aborted) throw error
              if (cutoff.signal.reason instanceof MergeTurnDeferred) throw gaveWay(cutoff.signal.reason)
              if (budget) {
                const overrun = new MergeTurnOverrun(budget.computer, Math.round(performance.now() - runStarted))
                waiting(overrun.message)
                throw overrun
              }
              waitStarted = performance.now()
              since = Date.now()
              cutoffWait = AbortSignal.timeout(MERGE_TURN_WAIT_MS)
              continue
            }
          }
        } finally {
          clearTimeout(timer)
          clearTimeout(idleTimer)
          stopHolds()
          if (cutoff.signal.aborted && (lease.version || budget)) journal('merge.turn_expired', lease)
          let leaseReleased = true
          if (store && lease.version && Date.now() < lease.expiresAt) {
            // A late release cannot clear a successor's turn.
            const releaseSignal = budget ? AbortSignal.timeout(Math.max(0, Math.ceil(lease.expiresAt - Date.now()))) : undefined
            const release = store.release(lease, releaseSignal)
            leaseReleased = await (releaseSignal ? untilStopped(release, releaseSignal) : release).then(() => true).catch(error => {
              storeError?.('release', error)
              return false
            })
          }
          if (leaseReleased) {
            if (lease.version || budget) journal('merge.turn_released', lease)
            released?.()
          }
        }
      }
    } finally {
      budget?.releaseCheckSlot?.()
    }
    validateWait()
    showWaiting()
    try {
      await delay(Math.min(pollMs, remainingWait()), undefined, { signal: waitSignal })
    } catch (error) {
      validateWait()
      throw error
    }
  }
}
