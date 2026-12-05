import type { LendingDeskCalls, LendingPatchPayload, LendingSubmission, LendingTaskRef, LendingTaskState, LendingTaskStatus } from '../../../shared/contract'
import { taskLease, type TaskLease } from '../../../shared/routing'

type AttemptMethod = 'lend.submit' | 'lend.status' | 'lend.result' | 'lend.cancel'
type BorrowerClaim = Readonly<Pick<TaskLease, 'ownerNode' | 'counter'>>
// Omit the reference from each submission variant so files and bundles stay distinct.
type SubmissionBody<T = LendingSubmission> = T extends LendingTaskRef ? Omit<T, keyof LendingTaskRef> : never

export interface BorrowerAttemptTransport {
  <M extends AttemptMethod>(method: M, args: Readonly<LendingDeskCalls[M]['args']>, signal?: AbortSignal): Promise<unknown>
}

export interface BorrowerClaimAuthority {
  currentClaim(taskId: string): BorrowerClaim | undefined
  /** Compare the expected owner and counter and commit synchronously. Return false if the claim is no longer valid. */
  renewLease(taskId: string, lease: Readonly<TaskLease>): boolean
  /** Apply synchronously only if the expected claim still holds. */
  applyResult(ref: Readonly<LendingTaskRef>, claim: BorrowerClaim, result: LendingPatchPayload): boolean
}

type Attempt = {
  claim: BorrowerClaim
  ref: Readonly<LendingTaskRef>
  controller: AbortController
  busy: boolean
}

const activeStates = new Set<LendingTaskState>(['queued', 'running', 'waiting for an answer'])
const terminalStates = new Set<LendingTaskState>(['done', 'failed', 'cancelled', 'rejected'])

function readState(response: unknown, ref: Readonly<LendingTaskRef>): LendingTaskState {
  const status = response as Partial<LendingTaskStatus> | null | undefined
  if (status?.grantId !== ref.grantId || status.taskId !== ref.taskId || status.counter !== ref.counter
    || status.state === undefined || (!activeStates.has(status.state) && !terminalStates.has(status.state))
    || (status.renewedAt !== undefined && !Number.isFinite(status.renewedAt))) {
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
  return { patch: result.patch, unfinished: result.unfinished }
}

/** The caller drives polling. Each task has at most one outstanding attempt. */
export class BorrowerAttempts {
  private readonly attempts = new Map<string, Attempt>()

  constructor(private readonly send: BorrowerAttemptTransport, private readonly authority: BorrowerClaimAuthority,
    private readonly now: () => number = Date.now) {}

  async start(grantId: string, taskId: string, body: SubmissionBody): Promise<LendingTaskState | undefined> {
    if (this.attempts.has(taskId)) throw new Error('This task already has a lending attempt.')
    const current = this.authority.currentClaim(taskId)
    if (current === undefined) return
    const { ownerNode, counter } = current
    const attempt: Attempt = {
      claim: { ownerNode, counter }, ref: { grantId, taskId, counter }, controller: new AbortController(), busy: false,
    }
    this.attempts.set(taskId, attempt)
    return this.update(attempt, body)
  }

  /** A done attempt stays registered while the lender has no patch available. */
  async poll(taskId: string): Promise<LendingTaskState | undefined> {
    const attempt = this.attempts.get(taskId)
    if (attempt !== undefined) return this.update(attempt)
  }

  async recover(taskId: string): Promise<void> {
    const attempt = this.attempts.get(taskId)
    if (attempt === undefined) return
    this.attempts.delete(taskId)
    attempt.controller.abort()
    // Cancel the original reference even when the task already has a new claim.
    await this.send('lend.cancel', attempt.ref)
  }

  private current(attempt: Attempt): boolean {
    const { ref, claim } = attempt
    if (this.attempts.get(ref.taskId) !== attempt) return false
    const current = this.authority.currentClaim(ref.taskId)
    return current?.ownerNode === claim.ownerNode && current.counter === claim.counter
  }

  private async update(attempt: Attempt, body?: SubmissionBody): Promise<LendingTaskState | undefined> {
    if (attempt.busy || !this.current(attempt)) return
    const { ref, claim, controller: { signal } } = attempt
    attempt.busy = true
    try {
      const response = body === undefined ? await this.send('lend.status', ref, signal)
        : await this.send('lend.submit', { ...body, ...ref }, signal)
      if (!this.current(attempt)) return
      const state = readState(response, ref)
      if (activeStates.has(state)) {
        if (this.authority.renewLease(ref.taskId, taskLease(claim.ownerNode, claim.counter, this.now()))) return state
        return
      }
      if (state === 'done') {
        const response = await this.send('lend.result', ref, signal)
        if (!this.current(attempt)) return
        if (response === null) return state
        if (!this.authority.applyResult(ref, claim, readResult(response))) return
      }
      if (this.attempts.get(ref.taskId) === attempt) this.attempts.delete(ref.taskId)
      return state
    } catch (error) {
      if (this.current(attempt)) throw error
    } finally {
      attempt.busy = false
    }
  }
}
