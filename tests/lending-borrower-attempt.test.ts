import { expect, it, vi } from 'vitest'
import {
  BorrowerAttempts, type BorrowerAttemptRecord, type BorrowerAttemptStorage, type BorrowerAttemptTransport,
  type BorrowerClaimAuthority,
} from '../src/main/plugins/lending/borrower-attempt'
import type { LendingTaskRef, LendingTaskState } from '../src/shared/contract'
import { TASK_LEASE_RENEW_MS } from '../src/shared/routing'

const first = { taskId: 'task-a', grantId: 'grant-a', counter: 0 }
const second = { taskId: 'task-b', grantId: 'grant-b', counter: 0 }
const borrower = 'borrower-node'
const firstClaim = { ownerNode: borrower, counter: 3, runId: 'run-a' }
const secondClaim = { ownerNode: borrower, counter: 8, runId: 'run-b' }
const work = { text: 'Build the fixture', acceptance: 'The fixture passes', files: ['fixture.ts'] }
const patch = { patch: 'Zml4dHVyZQ==', unfinished: false }

function status(ref: LendingTaskRef, state: LendingTaskState) {
  return { ...ref, state }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function fixture() {
  const claims = new Map([[first.taskId, { ...firstClaim }], [second.taskId, { ...secondClaim }]])
  const currentClaim = (taskId: string) => claims.get(taskId)
  const renewLease = vi.fn<BorrowerClaimAuthority['renewLease']>().mockReturnValue(true)
  const applyResult = vi.fn<BorrowerClaimAuthority['applyResult']>().mockReturnValue(true)
  const send = vi.fn<BorrowerAttemptTransport>()
  const now = vi.fn(() => 10_000)
  const history = new Map<string, BorrowerAttemptRecord[]>()
  const storage: BorrowerAttemptStorage = {
    latest: taskId => structuredClone(history.get(taskId)?.at(-1)),
    save(attempt) {
      const records = history.get(attempt.ref.taskId) ?? []
      records[attempt.ref.counter] = structuredClone(attempt)
      history.set(attempt.ref.taskId, records)
    },
  }
  const reopen = () => new BorrowerAttempts(send, { currentClaim, renewLease, applyResult }, storage, now)
  return { claims, renewLease, applyResult, send, now, attempts: reopen(), history, reopen }
}

it('captures the claim before sending and renews with the borrower clock after a valid response', async () => {
  const { attempts, send, renewLease, now } = fixture()
  const reply = deferred<unknown>()
  send.mockReturnValueOnce(reply.promise)

  const started = attempts.start(first.grantId, first.taskId, work)
  expect(send).toHaveBeenCalledExactlyOnceWith('lend.submit', { ...work, ...first }, expect.any(AbortSignal))
  expect(renewLease).not.toHaveBeenCalled()
  expect(now).not.toHaveBeenCalled()

  now.mockReturnValue(24_000)
  reply.resolve({ ...status(first, 'queued'), renewedAt: 9_000_000 })
  await expect(started).resolves.toBe('queued')
  expect(renewLease).toHaveBeenCalledExactlyOnceWith(first.taskId, firstClaim, {
    ownerNode: borrower, counter: firstClaim.counter, renewedAt: 24_000, expiresAt: 24_000 + 2 * TASK_LEASE_RENEW_MS,
  })

  now.mockReturnValue(45_000)
  send.mockResolvedValueOnce({ ...status(first, 'waiting for an answer'), renewedAt: 1 })
  await expect(attempts.poll(first.taskId)).resolves.toBe('waiting for an answer')
  expect(renewLease).toHaveBeenLastCalledWith(first.taskId, firstClaim, {
    ownerNode: borrower, counter: firstClaim.counter, renewedAt: 45_000, expiresAt: 45_000 + 2 * TASK_LEASE_RENEW_MS,
  })
})

const claimChanges = [
  ['owner', { ownerNode: 'replacement-node' }],
  ['counter', { counter: firstClaim.counter + 1 }],
  ['runId', { runId: 'replacement-run' }],
] as const

it.each(claimChanges)('ignores a valid submit response after the claim %s changes', async (_field, change) => {
  const { attempts, claims, send, renewLease, applyResult } = fixture()
  const reply = deferred<unknown>()
  send.mockReturnValueOnce(reply.promise)
  const started = attempts.start(first.grantId, first.taskId, work)

  // Reuse the authority's mutable object to exercise the captured snapshot.
  Object.assign(claims.get(first.taskId)!, change)
  reply.resolve(status(first, 'queued'))

  await expect(started).resolves.toBeUndefined()
  await expect(attempts.poll(first.taskId)).resolves.toBeUndefined()
  expect(renewLease).not.toHaveBeenCalled()
  expect(applyResult).not.toHaveBeenCalled()
  expect(send).toHaveBeenCalledOnce()
})

it.each(claimChanges)('ignores a patch if the claim %s changes after a valid done status', async (_field, change) => {
  const { attempts, claims, send, renewLease, applyResult } = fixture()
  send.mockResolvedValueOnce(status(first, 'queued'))
  await attempts.start(first.grantId, first.taskId, work)
  renewLease.mockClear()

  const requested = deferred<void>()
  const reply = deferred<unknown>()
  send.mockResolvedValueOnce(status(first, 'done')).mockImplementationOnce(() => {
    requested.resolve()
    return reply.promise
  })
  const polling = attempts.poll(first.taskId)
  await requested.promise
  expect(send).toHaveBeenLastCalledWith('lend.result', first, expect.any(AbortSignal))

  claims.set(first.taskId, { ...claims.get(first.taskId)!, ...change })
  reply.resolve(patch)
  await expect(polling).resolves.toBeUndefined()
  expect(renewLease).not.toHaveBeenCalled()
  expect(applyResult).not.toHaveBeenCalled()
})

it('does not fetch a patch if the claim changes before the done status arrives', async () => {
  const { attempts, claims, send, renewLease, applyResult } = fixture()
  send.mockResolvedValueOnce(status(first, 'queued'))
  await attempts.start(first.grantId, first.taskId, work)
  renewLease.mockClear()

  const reply = deferred<unknown>()
  send.mockReturnValueOnce(reply.promise)
  const polling = attempts.poll(first.taskId)
  claims.delete(first.taskId)
  reply.resolve(status(first, 'done'))

  await expect(polling).resolves.toBeUndefined()
  expect(send).toHaveBeenLastCalledWith('lend.status', first, expect.any(AbortSignal))
  expect(renewLease).not.toHaveBeenCalled()
  expect(applyResult).not.toHaveBeenCalled()
})

it.each([
  { ...status(first, 'running'), taskId: second.taskId },
  { ...status(first, 'running'), grantId: second.grantId },
  { ...status(first, 'running'), counter: first.counter + 1 },
  { ...first, state: 'unknown' },
  { ...status(first, 'running'), renewedAt: 'invalid' },
])('rejects an invalid status without renewing the lease', async response => {
  const { attempts, send, renewLease, applyResult } = fixture()
  send.mockResolvedValueOnce(response)

  await expect(attempts.start(first.grantId, first.taskId, work)).rejects.toThrow('status response is invalid')
  expect(renewLease).not.toHaveBeenCalled()
  expect(applyResult).not.toHaveBeenCalled()
})

it('waits for a valid patch and applies it once while the claim is current', async () => {
  const { attempts, send, renewLease, applyResult } = fixture()
  send.mockResolvedValueOnce(status(first, 'queued'))
  await attempts.start(first.grantId, first.taskId, work)
  renewLease.mockClear()

  send.mockResolvedValueOnce(status(first, 'done')).mockResolvedValueOnce(null)
  await expect(attempts.poll(first.taskId)).resolves.toBe('done')
  send.mockResolvedValueOnce(status(first, 'done')).mockResolvedValueOnce({ patch: 'incomplete response' })
  await expect(attempts.poll(first.taskId)).rejects.toThrow('result response is invalid')
  expect(applyResult).not.toHaveBeenCalled()

  send.mockResolvedValueOnce(status(first, 'done')).mockResolvedValueOnce(patch)
  await expect(attempts.poll(first.taskId)).resolves.toBe('done')
  await expect(attempts.poll(first.taskId)).resolves.toBeUndefined()
  expect(applyResult).toHaveBeenCalledExactlyOnceWith(first, firstClaim, patch)
  expect(renewLease).not.toHaveBeenCalled()
})

it('recovers only the requested task and ignores its late patch while another loan continues', async () => {
  const { attempts, send, renewLease, applyResult } = fixture()
  send.mockResolvedValueOnce(status(first, 'queued')).mockResolvedValueOnce(status(second, 'queued'))
  await attempts.start(first.grantId, first.taskId, work)
  await attempts.start(second.grantId, second.taskId, work)
  renewLease.mockClear()

  const requested = deferred<AbortSignal | undefined>()
  const late = deferred<unknown>()
  send.mockResolvedValueOnce(status(first, 'done')).mockImplementationOnce((_method, _ref, signal) => {
    requested.resolve(signal)
    return late.promise
  })
  const pollingFirst = attempts.poll(first.taskId)
  const firstSignal = await requested.promise
  const secondReply = deferred<unknown>()
  send.mockReturnValueOnce(secondReply.promise)
  const pollingSecond = attempts.poll(second.taskId)
  const secondSignal = send.mock.lastCall?.[2]
  const cancelled = deferred<unknown>()
  send.mockReturnValueOnce(cancelled.promise)

  const recovering = attempts.recover(first.taskId)
  await Promise.resolve()
  expect(send).toHaveBeenLastCalledWith('lend.cancel', first)
  expect(firstSignal?.aborted).toBe(true)
  expect(secondSignal?.aborted).toBe(false)

  late.resolve(patch)
  secondReply.resolve(status(second, 'running'))
  await expect(pollingFirst).resolves.toBeUndefined()
  await expect(pollingSecond).resolves.toBe('running')
  expect(applyResult).not.toHaveBeenCalled()
  expect(renewLease).toHaveBeenCalledExactlyOnceWith(second.taskId, secondClaim, expect.objectContaining({ counter: secondClaim.counter }))
  cancelled.resolve(status(first, 'cancelled'))
  await recovering

  await expect(attempts.poll(first.taskId)).resolves.toBeUndefined()
  send.mockResolvedValueOnce(status(second, 'done')).mockResolvedValueOnce(patch)
  await expect(attempts.poll(second.taskId)).resolves.toBe('done')
  expect(applyResult).toHaveBeenCalledExactlyOnceWith(second, secondClaim, patch)
  expect(send.mock.calls.filter(([method]) => method === 'lend.cancel')).toEqual([['lend.cancel', first]])
})

it('gives a new run of the same local owner and counter its own remote reference and retains history', async () => {
  const { attempts, claims, send, renewLease, applyResult, history, reopen } = fixture()
  const requested = deferred<void>()
  const late = deferred<unknown>()
  send.mockResolvedValueOnce(status(first, 'done')).mockImplementationOnce(() => {
    requested.resolve()
    return late.promise
  })
  const old = attempts.start(first.grantId, first.taskId, work)
  await requested.promise

  const replacement = { ...first, counter: first.counter + 1 }
  const newClaim = { ...firstClaim, runId: 'run-a-again' }
  claims.set(first.taskId, newClaim)
  send.mockResolvedValueOnce(status(first, 'cancelled'))
  await attempts.recover(first.taskId)
  expect(send).toHaveBeenLastCalledWith('lend.cancel', first)

  const restarted = reopen()
  send.mockResolvedValueOnce(status(replacement, 'queued'))
  await expect(restarted.start(replacement.grantId, replacement.taskId, work)).resolves.toBe('queued')
  expect(send).toHaveBeenLastCalledWith('lend.submit', { ...work, ...replacement }, expect.any(AbortSignal))
  late.resolve(patch)
  await expect(old).resolves.toBeUndefined()
  expect(renewLease).toHaveBeenCalledExactlyOnceWith(first.taskId, newClaim, expect.objectContaining({ counter: firstClaim.counter }))
  expect(applyResult).not.toHaveBeenCalled()
  expect(history.get(first.taskId)).toEqual([
    { ref: first, claim: firstClaim, body: work, phase: 'finished', state: 'cancelled', recovered: true },
    { ref: replacement, claim: newClaim, body: work, phase: 'submitted' },
  ])

  send.mockResolvedValueOnce(status(replacement, 'done')).mockResolvedValueOnce(patch)
  await expect(restarted.poll(first.taskId)).resolves.toBe('done')
  expect(applyResult).toHaveBeenCalledExactlyOnceWith(replacement, newClaim, patch)
  await expect(restarted.start(first.grantId, first.taskId, work)).resolves.toBeUndefined()
  expect(send.mock.calls.filter(([method]) => method === 'lend.submit')).toHaveLength(2)
})

it.each(['start', 'poll'] as const)('replays the stored submission with %s after losing the response', async retry => {
  const { attempts, send, renewLease, history, reopen } = fixture()
  const body = structuredClone(work)
  const offline = new Error('network response lost')
  send.mockImplementationOnce(async () => {
    expect(history.get(first.taskId)).toEqual([{ ref: first, claim: firstClaim, body: work, phase: 'submitting' }])
    throw offline
  })
  await expect(attempts.start(first.grantId, first.taskId, body)).rejects.toBe(offline)
  expect(renewLease).not.toHaveBeenCalled()
  body.files.push('later.ts')
  body.text = 'Edited after sending'

  const restarted = reopen()
  send.mockResolvedValueOnce(status(first, 'running'))
  const retried = retry === 'start' ? restarted.start(first.grantId, first.taskId, body) : restarted.poll(first.taskId)
  await expect(retried).resolves.toBe('running')
  expect(send.mock.calls.map(([method, args]) => [method, args])).toEqual([
    ['lend.submit', { ...work, ...first }],
    ['lend.submit', { ...work, ...first }],
  ])
  expect(history.get(first.taskId)).toEqual([{ ref: first, claim: firstClaim, body: work, phase: 'submitted' }])
  expect(renewLease).toHaveBeenCalledOnce()

  send.mockResolvedValueOnce(status(first, 'running'))
  await expect(reopen().poll(first.taskId)).resolves.toBe('running')
  expect(send).toHaveBeenLastCalledWith('lend.status', first, expect.any(AbortSignal))
})

it('persists a failed cancellation for retry and discards the recovered attempt’s late result', async () => {
  const { attempts, claims, send, applyResult, history, reopen } = fixture()
  const requested = deferred<void>()
  const late = deferred<unknown>()
  send.mockResolvedValueOnce(status(first, 'done')).mockImplementationOnce(() => {
    requested.resolve()
    return late.promise
  })
  const started = attempts.start(first.grantId, first.taskId, work)
  await requested.promise

  const offline = new Error('network unavailable during cancellation')
  send.mockImplementationOnce(async () => {
    expect(history.get(first.taskId)?.at(-1)).toMatchObject({ phase: 'cancel-pending' })
    throw offline
  })
  await expect(attempts.recover(first.taskId)).rejects.toBe(offline)
  late.resolve(patch)
  await expect(started).resolves.toBeUndefined()
  expect(applyResult).not.toHaveBeenCalled()

  const restarted = reopen()
  claims.set(first.taskId, { ...firstClaim, runId: 'new-run' })
  await expect(restarted.poll(first.taskId)).resolves.toBeUndefined()
  await expect(restarted.start(first.grantId, first.taskId, work)).rejects.toThrow('Recover the previous')
  send.mockResolvedValueOnce(status(second, 'cancelled'))
  await expect(restarted.recover(first.taskId)).rejects.toThrow('status response is invalid')
  expect(history.get(first.taskId)?.at(-1)).toMatchObject({ phase: 'cancel-pending' })
  send.mockResolvedValueOnce(status(first, 'cancelled'))
  await restarted.recover(first.taskId)
  await restarted.recover(first.taskId)
  expect(send.mock.calls.filter(([method]) => method === 'lend.cancel')).toEqual([
    ['lend.cancel', first], ['lend.cancel', first], ['lend.cancel', first],
  ])
  expect(history.get(first.taskId)).toEqual([
    { ref: first, claim: firstClaim, body: work, phase: 'finished', state: 'cancelled', recovered: true },
  ])
})
