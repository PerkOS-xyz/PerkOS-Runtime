import type { LendingDeskCalls, LendingPatchPayload, LendingSubmission, LendingTaskRef, LendingTaskState, LendingTaskStatus } from '../../../shared/contract'
import { taskLease, type TaskLease } from '../../../shared/routing'

type AttemptMethod = 'lend.submit' | 'lend.status' | 'lend.result' | 'lend.cancel'
type BorrowerClaim = Readonly<Pick<TaskLease, 'ownerNode' | 'counter'> & { runId: string }>
// Omit the reference from each submission variant so files and bundles stay distinct.
type SubmissionBody<T = LendingSubmission> = T extends LendingTaskRef ? Omit<T, keyof LendingTaskRef> : never

/** A returned `done` means the claim authority has accepted the result. */
export type BorrowerAttemptState = LendingTaskState | 'result-pending'

export interface BorrowerAttemptTransport {
  /** Authenticate the lender and verify each result against the referenced grant and its patch limit. */
  <M extends AttemptMethod>(method: M, args: Readonly<LendingDeskCalls[M]['args']>, signal?: AbortSignal): Promise<unknown>
}

export interface BorrowerClaimAuthority {
  currentClaim(taskId: string): BorrowerClaim | undefined
  /** Compare the expected claim, including the runId, and commit synchronously. */
  renewLease(taskId: string, claim: BorrowerClaim, lease: Readonly<TaskLease>): boolean
  /** Compare the full claim and apply synchronously. Return true on successful or previously recorded application. */
  applyResult(ref: Readonly<LendingTaskRef>, claim: BorrowerClaim, result: LendingPatchPayload): boolean
}

export type BorrowerAttemptRecord = Readonly<{
  claim: BorrowerClaim
  ref: Readonly<LendingTaskRef>
  body: Readonly<SubmissionBody>
} & (
  { phase: 'submitting' | 'submitted' | 'cancel-pending' }
  | { phase: 'finished'; state: LendingTaskState; recovered: boolean }
)>

export interface BorrowerAttemptStorage {
  /** Return the attempt with the highest remote counter for this task, including finished attempts. */
  latest(taskId: string): BorrowerAttemptRecord | undefined
  /** Persist atomically by remote reference, retaining the other attempt records. */
  save(attempt: BorrowerAttemptRecord): void
}

const activeStates = new Set<LendingTaskState>(['queued', 'running', 'waiting for an answer'])
const terminalStates = new Set<LendingTaskState>(['done', 'failed', 'cancelled', 'rejected'])

function sameClaim(expected: BorrowerClaim, current: BorrowerClaim | undefined): boolean {
  return current?.ownerNode === expected.ownerNode && current.counter === expected.counter
    && current.runId === expected.runId
}

function readState(response: unknown, ref: Readonly<LendingTaskRef>): LendingTaskState {
  const status = response as Partial<LendingTaskStatus> | null | undefined
  if (status?.grantId !== ref.grantId || status.taskId !== ref.taskId || status.counter !== ref.counter
    || status.state === undefined || (!activeStates.has(status.state) && !terminalStates.has(status.state))
    || (status.renewedAt !== undefined && (!Number.isSafeInteger(status.renewedAt) || status.renewedAt < 1))) {
    throw new Error('The lending status response is invalid for this attempt.')
  }
  return status.state
}

function readResult(response: unknown): LendingPatchPayload {
  const result = response as Partial<LendingPatchPayload> | undefined
  // The transport verifies the patch encoding and grant size limit.
  if (typeof result?.patch !== 'string' || typeof result.unfinished !== 'boolean') {
    throw new Error('The lending result response is invalid.')
  }
  return { patch: result.patch, unfinished: result.unfinished, ...(result.receipt === undefined ? {} : { receipt: result.receipt }) }
}

/** A single caller drives polling and recovery for a store. */
export class BorrowerAttempts {
  private readonly updates = new Map<string, AbortController>()
  private readonly cancellations = new Map<string, Promise<void>>()

  constructor(private readonly send: BorrowerAttemptTransport, private readonly authority: BorrowerClaimAuthority,
    private readonly storage: BorrowerAttemptStorage,
    private readonly now: () => number = Date.now) {}

  async start(grantId: string, taskId: string, body: SubmissionBody): Promise<BorrowerAttemptState | undefined> {
    const current = this.authority.currentClaim(taskId)
    if (current === undefined) return
    const latest = this.storage.latest(taskId)
    if (latest !== undefined && latest.phase !== 'finished') {
      if (latest.phase === 'cancel-pending' || latest.ref.grantId !== grantId || !sameClaim(latest.claim, current)) {
        throw new Error('Recover the previous lending attempt before starting a new one.')
      }
      return this.update(latest)
    }
    if (latest !== undefined && sameClaim(latest.claim, current)) return
    const counter = (latest?.ref.counter ?? -1) + 1
    if (!Number.isSafeInteger(counter)) throw new Error('The lending attempt counter is exhausted.')
    const attempt: BorrowerAttemptRecord = {
      claim: { ...current }, ref: { grantId, taskId, counter }, body: structuredClone(body), phase: 'submitting',
    }
    this.storage.save(attempt)
    return this.update(attempt)
  }

  /** Retry an unacknowledged submission, or check the state of an acknowledged attempt. */
  async poll(taskId: string): Promise<BorrowerAttemptState | undefined> {
    const attempt = this.storage.latest(taskId)
    if (attempt !== undefined) return this.update(attempt)
  }

  async recover(taskId: string): Promise<void> {
    const pending = this.cancellations.get(taskId)
    if (pending !== undefined) return pending
    const attempt = this.storage.latest(taskId)
    if (attempt === undefined || attempt.phase === 'finished') return
    if (attempt.phase !== 'cancel-pending') this.storage.save({ ...attempt, phase: 'cancel-pending' })

    const cancellation = Promise.resolve().then(async () => {
      // An older lender may refuse an unknown reference even while its submit is in flight.
      const state = readState(await this.send('lend.cancel', attempt.ref), attempt.ref)
      if (!terminalStates.has(state)) throw new Error('The lending cancellation is still pending.')
      this.storage.save({ ...attempt, phase: 'finished', state, recovered: true })
    })
    this.cancellations.set(taskId, cancellation)
    const update = this.updates.get(taskId)
    this.updates.delete(taskId)
    try {
      update?.abort()
      await cancellation
    } finally {
      this.cancellations.delete(taskId)
    }
  }

  private current(attempt: BorrowerAttemptRecord): boolean {
    const { ref, claim } = attempt
    const latest = this.storage.latest(ref.taskId)
    return latest?.ref.counter === ref.counter && latest.ref.grantId === ref.grantId
      && (latest.phase === 'submitting' || latest.phase === 'submitted')
      && sameClaim(claim, this.authority.currentClaim(ref.taskId))
  }

  private async update(attempt: BorrowerAttemptRecord): Promise<BorrowerAttemptState | undefined> {
    const { ref, claim } = attempt
    if (this.updates.has(ref.taskId) || !this.current(attempt)) return
    const controller = new AbortController()
    this.updates.set(ref.taskId, controller)
    try {
      let response: unknown
      if (attempt.phase === 'submitting') {
        response = await this.send('lend.submit', { ...structuredClone(attempt.body), ...ref }, controller.signal)
      } else {
        try {
          response = await this.send('lend.status', ref, controller.signal)
        } catch (error) {
          // The desk uses a general refusal for expiry. The result call rechecks authorization independently.
          if (!(error instanceof Error) || (error.message !== 'This lending grant does not allow the call.'
            && error.message !== 'This lending grant has used its budget.')) throw error
          if (!this.current(attempt)) return
          return await this.deliver(attempt, controller.signal)
        }
      }
      if (!this.current(attempt)) return
      const state = readState(response, ref)
      if (attempt.phase === 'submitting' && (activeStates.has(state) || state === 'done')) {
        this.storage.save({ ...attempt, phase: 'submitted' })
      }
      if (activeStates.has(state)) {
        if (this.authority.renewLease(ref.taskId, claim, taskLease(claim.ownerNode, claim.counter, this.now()))) return state
        return
      }
      if (state === 'done') return await this.deliver(attempt, controller.signal)
      this.storage.save({ ...attempt, phase: 'finished', state, recovered: false })
      return state
    } catch (error) {
      if (this.current(attempt)) throw error
    } finally {
      if (this.updates.get(ref.taskId) === controller) this.updates.delete(ref.taskId)
    }
  }

  private async deliver(attempt: BorrowerAttemptRecord, signal: AbortSignal): Promise<BorrowerAttemptState | undefined> {
    const { ref, claim } = attempt
    const response = await this.send('lend.result', ref, signal)
    if (!this.current(attempt)) return
    if (response === null) return 'result-pending'
    if (!this.authority.applyResult(ref, claim, readResult(response))) return
    this.storage.save({ ...attempt, phase: 'finished', state: 'done', recovered: false })
    return 'done'
  }
}
