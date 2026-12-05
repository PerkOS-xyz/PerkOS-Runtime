import { expect, it, vi } from 'vitest'
import { BorrowerAttempts, type BorrowerAttemptTransport, type BorrowerClaimAuthority } from '../src/main/plugins/lending/borrower-attempt'
import type { LendingTaskRef, LendingTaskState } from '../src/shared/contract'
import { TASK_LEASE_RENEW_MS } from '../src/shared/routing'

const first = { taskId: 'task-a', grantId: 'grant-a', counter: 3 }
const second = { taskId: 'task-b', grantId: 'grant-b', counter: 8 }
const borrower = 'borrower-node'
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
  const claims = new Map([first, second].map(({ taskId, counter }) => [taskId, { ownerNode: borrower, counter }]))
  const currentClaim = (taskId: string) => claims.get(taskId)
  const renewLease = vi.fn<BorrowerClaimAuthority['renewLease']>().mockReturnValue(true)
  const applyResult = vi.fn<BorrowerClaimAuthority['applyResult']>().mockReturnValue(true)
  const send = vi.fn<BorrowerAttemptTransport>()
  const now = vi.fn(() => 10_000)
  const attempts = new BorrowerAttempts(send, { currentClaim, renewLease, applyResult }, now)
  return { claims, renewLease, applyResult, send, now, attempts }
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
  expect(renewLease).toHaveBeenCalledExactlyOnceWith(first.taskId, {
    ownerNode: borrower, counter: first.counter, renewedAt: 24_000, expiresAt: 24_000 + 2 * TASK_LEASE_RENEW_MS,
  })

  now.mockReturnValue(45_000)
  send.mockResolvedValueOnce({ ...status(first, 'waiting for an answer'), renewedAt: 1 })
  await expect(attempts.poll(first.taskId)).resolves.toBe('waiting for an answer')
  expect(renewLease).toHaveBeenLastCalledWith(first.taskId, {
    ownerNode: borrower, counter: first.counter, renewedAt: 45_000, expiresAt: 45_000 + 2 * TASK_LEASE_RENEW_MS,
  })
})

const claimChanges = [
  ['owner', { ownerNode: 'replacement-node' }],
  ['counter', { counter: first.counter + 1 }],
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
  expect(applyResult).toHaveBeenCalledExactlyOnceWith(first, { ownerNode: borrower, counter: first.counter }, patch)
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
  expect(send).toHaveBeenLastCalledWith('lend.cancel', first)
  expect(firstSignal?.aborted).toBe(true)
  expect(secondSignal?.aborted).toBe(false)

  late.resolve(patch)
  secondReply.resolve(status(second, 'running'))
  await expect(pollingFirst).resolves.toBeUndefined()
  await expect(pollingSecond).resolves.toBe('running')
  expect(applyResult).not.toHaveBeenCalled()
  expect(renewLease).toHaveBeenCalledExactlyOnceWith(second.taskId, expect.objectContaining({ counter: second.counter }))
  cancelled.resolve(status(first, 'cancelled'))
  await recovering

  await expect(attempts.poll(first.taskId)).resolves.toBeUndefined()
  send.mockResolvedValueOnce(status(second, 'done')).mockResolvedValueOnce(patch)
  await expect(attempts.poll(second.taskId)).resolves.toBe('done')
  expect(applyResult).toHaveBeenCalledExactlyOnceWith(second, { ownerNode: borrower, counter: second.counter }, patch)
  expect(send.mock.calls.filter(([method]) => method === 'lend.cancel')).toEqual([['lend.cancel', first]])
})

it('uses the recovered attempt reference even after a new claim is assigned to the same task', async () => {
  const { attempts, claims, send, renewLease } = fixture()
  const late = deferred<unknown>()
  send.mockReturnValueOnce(late.promise)
  const old = attempts.start(first.grantId, first.taskId, work)

  const replacement = { ...first, counter: first.counter + 1 }
  claims.set(first.taskId, { ownerNode: borrower, counter: replacement.counter })
  send.mockResolvedValueOnce(status(first, 'cancelled'))
  await attempts.recover(first.taskId)
  expect(send).toHaveBeenLastCalledWith('lend.cancel', first)

  send.mockResolvedValueOnce(status(replacement, 'queued'))
  await expect(attempts.start(replacement.grantId, replacement.taskId, work)).resolves.toBe('queued')
  late.resolve(status(first, 'queued'))
  await expect(old).resolves.toBeUndefined()
  expect(renewLease).toHaveBeenCalledExactlyOnceWith(first.taskId, expect.objectContaining({ counter: replacement.counter }))

  send.mockResolvedValueOnce(status(replacement, 'running'))
  await expect(attempts.poll(first.taskId)).resolves.toBe('running')
  expect(send).toHaveBeenLastCalledWith('lend.status', replacement, expect.any(AbortSignal))
})
