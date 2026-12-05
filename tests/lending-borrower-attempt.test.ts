import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { LendingGrants } from '../src/main/core/lending-grant'
import { NodeKey } from '../src/main/core/node-key'
import {
  BorrowerAttempts, type BorrowerAttemptRecord, type BorrowerAttemptStorage, type BorrowerAttemptTransport,
  type BorrowerClaimAuthority,
} from '../src/main/plugins/lending/borrower-attempt'
import { LendingDesk, type TaskMethod } from '../src/main/plugins/lending/desk'
import { LENDING_ACTIONS, type LendingTaskRef, type LendingTaskState } from '../src/shared/contract'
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

function lenderFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-borrower-attempt-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const key = () => new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
  const lender = key()
  const holder = key()
  const grants = new LendingGrants(join(dir, 'grants.json'), vi.fn())
  const grant = grants.issue(lender, holder.jwk, 'Synthetic borrower', {
    seat: { id: 'guest', modelRoute: 'builtin/local' }, may: [...LENDING_ACTIONS],
    limits: { until: Date.now() + 60_000, taskLimit: 2, tokenBudget: 10, minuteBudget: 10, concurrent: 1,
      maxBundleBytes: 100, maxPatchBytes: 100, maxTaskMinutes: 1 },
    network: { egress: [] }, terms: { outputOwner: 'borrower', deletionPromise: 'Delete the workspace.' },
  })
  const ref = { ...first, grantId: grant.id }
  const desk = new LendingDesk(dir, grants, vi.fn())
  const call = async (method: TaskMethod, args: Readonly<LendingTaskRef>) =>
    desk.call(method, args, holder.thumbprint, lender.thumbprint)
  const complete = () => writeFileSync(join(dir, `tasks-${grant.id}.json`), JSON.stringify([
    { ...ref, events: [{ state: 'done', at: Date.now() }], result: patch },
  ]))
  return { ref, grant, grants, call, complete }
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
  { ...status(first, 'running'), renewedAt: 0 },
  { ...status(first, 'running'), renewedAt: 1.5 },
])('rejects an invalid status without renewing the lease', async response => {
  const { attempts, send, renewLease, applyResult } = fixture()
  send.mockResolvedValueOnce(response)

  await expect(attempts.start(first.grantId, first.taskId, work)).rejects.toThrow('status response is invalid')
  expect(renewLease).not.toHaveBeenCalled()
  expect(applyResult).not.toHaveBeenCalled()
})

it('waits for a valid patch and applies it once while the claim is current', async () => {
  const { attempts, send, renewLease, applyResult, history, reopen } = fixture()
  send.mockResolvedValueOnce(status(first, 'queued'))
  await attempts.start(first.grantId, first.taskId, work)
  renewLease.mockClear()

  send.mockResolvedValueOnce(status(first, 'done')).mockResolvedValueOnce(null)
  await expect(attempts.poll(first.taskId)).resolves.toBe('result-pending')
  expect(history.get(first.taskId)?.at(-1)).toMatchObject({ phase: 'submitted' })
  expect(applyResult).not.toHaveBeenCalled()
  send.mockResolvedValueOnce(status(first, 'done')).mockResolvedValueOnce({ patch: 'incomplete response' })
  await expect(attempts.poll(first.taskId)).rejects.toThrow('result response is invalid')
  expect(applyResult).not.toHaveBeenCalled()

  send.mockResolvedValueOnce(status(first, 'done')).mockResolvedValueOnce(patch)
  await expect(reopen().poll(first.taskId)).resolves.toBe('done')
  expect(history.get(first.taskId)?.at(-1)).toMatchObject({ phase: 'finished', state: 'done', recovered: false })
  await expect(attempts.poll(first.taskId)).resolves.toBeUndefined()
  expect(applyResult).toHaveBeenCalledExactlyOnceWith(first, firstClaim, patch)
  expect(renewLease).not.toHaveBeenCalled()
})

it.each(['expiry', 'budget'] as const)('applies a patch authorized by the real lender after %s blocks status', async limit => {
  const { attempts, send, applyResult, renewLease } = fixture()
  const { ref, grant, grants, call, complete } = lenderFixture()
  send.mockImplementation(call)
  await expect(attempts.start(ref.grantId, ref.taskId, work)).resolves.toBe('queued')
  renewLease.mockClear()

  if (limit === 'expiry') {
    vi.useFakeTimers({ toFake: ['Date'] })
    onTestFinished(() => { vi.useRealTimers() })
    vi.setSystemTime(grant.limits.until)
  } else {
    grants.recordUsage(grant.id, { tasks: 0, minutes: 0, tokens: grant.limits.tokenBudget })
  }
  const refusal = limit === 'expiry' ? 'does not allow' : 'used its budget'
  await expect(call('lend.status', ref)).rejects.toThrow(refusal)
  await expect(attempts.poll(ref.taskId)).rejects.toThrow(refusal)
  expect(send).toHaveBeenLastCalledWith('lend.result', ref, expect.any(AbortSignal))
  expect(applyResult).not.toHaveBeenCalled()

  complete()
  await expect(attempts.poll(ref.taskId)).resolves.toBe('done')
  expect(send).toHaveBeenLastCalledWith('lend.result', ref, expect.any(AbortSignal))
  expect(applyResult).toHaveBeenCalledExactlyOnceWith(ref, firstClaim, patch)
  expect(renewLease).not.toHaveBeenCalled()
})

it.each(claimChanges)('discards the fallback result if the claim %s changes while it is fetched', async (_field, change) => {
  const { attempts, claims, send, renewLease, applyResult } = fixture()
  send.mockResolvedValueOnce(status(first, 'queued'))
  await attempts.start(first.grantId, first.taskId, work)
  renewLease.mockClear()

  const requested = deferred<void>()
  const reply = deferred<unknown>()
  send.mockRejectedValueOnce(new Error('This lending grant has used its budget.')).mockImplementationOnce(() => {
    requested.resolve()
    return reply.promise
  })
  const polling = attempts.poll(first.taskId)
  await Promise.race([requested.promise, polling])
  expect(send).toHaveBeenLastCalledWith('lend.result', first, expect.any(AbortSignal))
  Object.assign(claims.get(first.taskId)!, change)
  reply.resolve(patch)

  await expect(polling).resolves.toBeUndefined()
  expect(applyResult).not.toHaveBeenCalled()
  expect(renewLease).not.toHaveBeenCalled()
})

it('checks the claim again after a status refusal before requesting the final result', async () => {
  const { attempts, claims, send, renewLease, applyResult } = fixture()
  send.mockResolvedValueOnce(status(first, 'queued'))
  await attempts.start(first.grantId, first.taskId, work)
  renewLease.mockClear()

  const reply = deferred<void>()
  send.mockImplementationOnce(async () => {
    await reply.promise
    throw new Error('This lending grant does not allow the call.')
  })
  const polling = attempts.poll(first.taskId)
  claims.set(first.taskId, { ...firstClaim, counter: firstClaim.counter + 1 })
  reply.resolve()

  await expect(polling).resolves.toBeUndefined()
  expect(send).toHaveBeenLastCalledWith('lend.status', first, expect.any(AbortSignal))
  expect(applyResult).not.toHaveBeenCalled()
  expect(renewLease).not.toHaveBeenCalled()
})

it('keeps the attempt open until the final result is authorized and available', async () => {
  const { attempts, send, renewLease, applyResult, history } = fixture()
  send.mockResolvedValueOnce(status(first, 'queued'))
  await attempts.start(first.grantId, first.taskId, work)
  renewLease.mockClear()

  const refused = new Error('This lending grant does not allow the call.')
  send.mockRejectedValueOnce(refused).mockRejectedValueOnce(refused)
  await expect(attempts.poll(first.taskId)).rejects.toBe(refused)
  send.mockRejectedValueOnce(refused).mockResolvedValueOnce(null)
  await expect(attempts.poll(first.taskId)).resolves.toBe('result-pending')
  expect(history.get(first.taskId)?.at(-1)).toMatchObject({ phase: 'submitted' })
  expect(applyResult).not.toHaveBeenCalled()
  expect(renewLease).not.toHaveBeenCalled()
})

it('does not request a final result after a network failure or invalid status', async () => {
  const { attempts, send, applyResult, renewLease } = fixture()
  send.mockResolvedValueOnce(status(first, 'queued'))
  await attempts.start(first.grantId, first.taskId, work)
  renewLease.mockClear()
  send.mockRejectedValueOnce(new Error('Network unavailable')).mockResolvedValueOnce(status(second, 'done'))

  await expect(attempts.poll(first.taskId)).rejects.toThrow('Network unavailable')
  await expect(attempts.poll(first.taskId)).rejects.toThrow('status response is invalid')
  expect(send.mock.calls.map(([method]) => method)).toEqual(['lend.submit', 'lend.status', 'lend.status'])
  expect(applyResult).not.toHaveBeenCalled()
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
  send.mockRejectedValueOnce(new Error('The task or its claim is no longer current.'))
  await expect(restarted.recover(first.taskId)).rejects.toThrow('no longer current')
  send.mockResolvedValueOnce(status(first, 'queued'))
  await expect(restarted.recover(first.taskId)).rejects.toThrow('cancellation is still pending')
  send.mockResolvedValueOnce(status(second, 'cancelled'))
  await expect(restarted.recover(first.taskId)).rejects.toThrow('status response is invalid')
  expect(history.get(first.taskId)?.at(-1)).toMatchObject({ phase: 'cancel-pending' })
  send.mockResolvedValueOnce(status(first, 'cancelled'))
  await restarted.recover(first.taskId)
  await restarted.recover(first.taskId)
  expect(send.mock.calls.filter(([method]) => method === 'lend.cancel')).toEqual([
    ['lend.cancel', first], ['lend.cancel', first], ['lend.cancel', first], ['lend.cancel', first], ['lend.cancel', first],
  ])
  expect(history.get(first.taskId)).toEqual([
    { ref: first, claim: firstClaim, body: work, phase: 'finished', state: 'cancelled', recovered: true },
  ])
})

it('recovers through the real lender before a delayed submission reaches it', async () => {
  const { attempts, send, renewLease, applyResult, history, reopen } = fixture()
  const { ref, call } = lenderFixture()
  const delayed = deferred<void>()
  let submitted: unknown
  send.mockImplementation(async (method, args) => {
    if (method !== 'lend.submit') return call(method, args)
    await delayed.promise
    submitted = await call(method, args)
    return submitted
  })

  const starting = attempts.start(ref.grantId, ref.taskId, work)
  await expect(call('lend.status', ref)).rejects.toThrow('no longer current')
  await reopen().recover(ref.taskId)
  expect(history.get(ref.taskId)?.at(-1)).toMatchObject({ phase: 'finished', state: 'cancelled', recovered: true })
  delayed.resolve()

  await expect(starting).resolves.toBeUndefined()
  expect(submitted).toEqual(status(ref, 'cancelled'))
  await expect(call('lend.status', ref)).resolves.toEqual(status(ref, 'cancelled'))
  expect(renewLease).not.toHaveBeenCalled()
  expect(applyResult).not.toHaveBeenCalled()
})
