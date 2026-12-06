import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LENDING_ACTIONS, type LendingGrantDraft } from '../src/shared/contract'
import { LendingGrants } from '../src/main/core/lending-grant'
import { NodeKey } from '../src/main/core/node-key'
import { LendingDesk } from '../src/main/plugins/lending/desk'
import type { LendingSandbox } from '../src/main/plugins/lending/sandbox'
import type { LendingSeats } from '../src/main/plugins/lending/seat'

const key = () => new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'perkos-desk-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

it('keeps a queued task and its claim across restarts and never queues a replay twice', () => {
  const lender = key()
  const borrower = key()
  const draft: LendingGrantDraft = {
    seat: { id: 'guest', modelRoute: 'builtin/local' }, may: [...LENDING_ACTIONS],
    limits: { until: Date.now() + 60_000, taskLimit: 3, tokenBudget: 10, minuteBudget: 10, concurrent: 1,
      maxBundleBytes: 60, maxPatchBytes: 100, maxTaskMinutes: 5 },
    network: { egress: [] }, terms: { outputOwner: 'borrower', deletionPromise: 'Delete workspace.' },
  }
  const grants = new LendingGrants(join(dir, 'grants.json'), vi.fn())
  const { id } = grants.issue(lender, borrower.jwk, 'Borrower', draft)
  const desk = () => new LendingDesk(dir, grants, vi.fn())
  const args = { grantId: id, taskId: 'task', counter: 1, text: 'Do the work.', acceptance: 'It passes.', files: ['src/main.ts'] }
  const call = (method: Parameters<LendingDesk['call']>[0], fields: Record<string, unknown> = {}) =>
    desk().call(method, { ...args, ...fields }, borrower.thumbprint, lender.thumbprint)

  expect(() => call('lend.submit', { files: ['../secret'] })).toThrow('project-relative files')
  expect(() => call('lend.submit', { files: ['x'.repeat(61)] })).toThrow('bundle limit')
  expect(() => call('lend.submit', { files: undefined, bundleHash: '1'.repeat(64), bundleBytes: 61 })).toThrow('bundle limit')
  expect(call('lend.submit', { files: undefined, bundleHash: '1'.repeat(64), bundleBytes: 60 })).toMatchObject({ state: 'queued' })
  expect(() => call('lend.submit')).toThrow('no longer current')
  expect(() => call('lend.submit', { taskId: 'another' })).toThrow('already has a queued or active task')
  expect(call('lend.events')).toEqual([{ state: 'queued', at: expect.any(Number) }])

  const next = { ...args, counter: 2 }
  expect(call('lend.submit', next)).toMatchObject({ counter: 2 })
  expect(() => call('lend.status')).toThrow('no longer current')
  const question = desk().ask(next, 'Which directory?', lender.thumbprint)
  expect(call('lend.status', next)).toMatchObject({ counter: 2, state: 'waiting for an answer' })
  expect(call('lend.ask', next)).toEqual(question)
  expect(() => call('lend.answer', { ...next, questionId: 'older' })).toThrow('no longer current')
  const answer = { ...next, questionId: question.id, text: 'Use src.' }
  expect(call('lend.answer', answer)).toMatchObject({ state: 'queued' })
  expect(call('lend.answer', answer)).toMatchObject({ state: 'queued' })
  expect(call('lend.ask', next)).toBeNull()
  expect(desk().cancel(next, lender.thumbprint)).toMatchObject({ state: 'cancelled' })
  expect(call('lend.cancel', next)).toMatchObject({ state: 'cancelled' })
  expect(call('lend.submit', next)).toMatchObject({ state: 'cancelled' })
  expect(call('lend.events', next)).toMatchObject([
    { state: 'queued' }, { state: 'waiting for an answer' }, { state: 'queued' }, { state: 'cancelled' },
  ])
  expect(grants.list()[0]?.usage.tasks).toBe(0)
  expect(call('lend.submit', { taskId: 'another' })).toMatchObject({ state: 'queued' })
  const clock = vi.spyOn(Date, 'now').mockReturnValue(draft.limits.until)
  try {
    expect(() => call('lend.status', next)).toThrow('does not allow')
    expect(call('lend.cancel', next)).toMatchObject({ counter: 2, state: 'cancelled' })
    expect(call('lend.cancel', { taskId: 'another' })).toMatchObject({ state: 'cancelled' })
    expect(() => call('lend.submit', { taskId: 'another', counter: 2 })).toThrow('does not allow')
  } finally {
    clock.mockRestore()
  }
})

it('acknowledges cancellation before submission and keeps the latest accepted claim separate', () => {
  const lender = key()
  const borrower = key()
  const grants = new LendingGrants(join(dir, 'grants.json'), vi.fn())
  const { id } = grants.issue(lender, borrower.jwk, 'Borrower', {
    seat: { id: 'guest', modelRoute: 'builtin/local' }, may: [...LENDING_ACTIONS],
    limits: { until: Date.now() + 60_000, taskLimit: 3, tokenBudget: 10, minuteBudget: 10, concurrent: 1,
      maxBundleBytes: 60, maxPatchBytes: 100, maxTaskMinutes: 5 },
    network: { egress: [] }, terms: { outputOwner: 'borrower', deletionPromise: 'Delete workspace.' },
  })
  const call = (method: Parameters<LendingDesk['call']>[0], counter: number, holder = borrower.thumbprint) =>
    new LendingDesk(dir, grants, vi.fn()).call(method, {
      grantId: id, taskId: 'task', counter, text: 'Update the docs.', acceptance: 'Explain the change.', files: ['docs.md'],
    }, holder, lender.thumbprint)

  expect(() => call('lend.cancel', 6, key().thumbprint)).toThrow('does not allow')
  expect(call('lend.cancel', 1)).toEqual({ grantId: id, taskId: 'task', counter: 1, state: 'cancelled' })
  expect(call('lend.status', 1)).toMatchObject({ state: 'cancelled' })
  expect(call('lend.submit', 1)).toMatchObject({ state: 'cancelled' })
  expect(call('lend.submit', 2)).toMatchObject({ state: 'queued' })
  expect(call('lend.cancel', 4)).toMatchObject({ counter: 4, state: 'cancelled' })
  expect(call('lend.submit', 2)).toMatchObject({ state: 'queued' })
  expect(call('lend.submit', 3)).toMatchObject({ counter: 3, state: 'cancelled' })
  expect(call('lend.submit', 4)).toMatchObject({ counter: 4, state: 'cancelled' })
  expect(call('lend.cancel', 4)).toMatchObject({ counter: 4, state: 'cancelled' })
  expect(call('lend.cancel', 1)).toMatchObject({ counter: 1, state: 'cancelled' })
  expect(call('lend.status', 2)).toMatchObject({ state: 'queued' })
  expect(call('lend.submit', 5)).toMatchObject({ counter: 5, state: 'queued' })
  expect(() => call('lend.submit', 4)).toThrow('no longer current')
})

it('acknowledges cancellation when a full history already precludes submission', () => {
  const lender = key()
  const borrower = key()
  const grants = new LendingGrants(join(dir, 'grants.json'), vi.fn())
  const { id } = grants.issue(lender, borrower.jwk, 'Borrower', {
    seat: { id: 'guest', modelRoute: 'builtin/local' }, may: [...LENDING_ACTIONS],
    limits: { until: Date.now() + 60_000, taskLimit: 3, tokenBudget: 10, minuteBudget: 10, concurrent: 1,
      maxBundleBytes: 60, maxPatchBytes: 100, maxTaskMinutes: 5 },
    network: { egress: [] }, terms: { outputOwner: 'borrower', deletionPromise: 'Delete workspace.' },
  })
  const history = Array.from({ length: 1024 }, (_, index) => ({
    grantId: id, taskId: `task-${index}`, counter: 1, events: [{ state: 'cancelled', at: Date.now() }],
  }))
  writeFileSync(join(dir, `tasks-${id}.json`), JSON.stringify(history))
  const desk = new LendingDesk(dir, grants, vi.fn())
  const ref = { grantId: id, taskId: 'new-task', counter: 1 }
  expect(desk.call('lend.cancel', ref, borrower.thumbprint, lender.thumbprint)).toEqual({ ...ref, state: 'cancelled' })
  expect(() => desk.call('lend.submit', { ...ref, text: 'Task', acceptance: 'Test', files: ['source'] },
    borrower.thumbprint, lender.thumbprint)).toThrow('task history limit')
})

it('checks each task method against the specific actions in its grant', () => {
  const lender = key()
  const borrower = key()
  const grants = new LendingGrants(join(dir, 'grants.json'), vi.fn())
  const { id } = grants.issue(lender, borrower.jwk, 'Borrower', {
    seat: { id: 'guest', modelRoute: 'builtin/local' }, may: ['submit'],
    limits: { until: Date.now() + 60_000, taskLimit: 1, tokenBudget: 1, minuteBudget: 1, concurrent: 1,
      maxBundleBytes: 50, maxPatchBytes: 50, maxTaskMinutes: 1 },
    network: { egress: [] }, terms: { outputOwner: 'lender', deletionPromise: 'Delete at the end.' },
  })
  const desk = new LendingDesk(dir, grants, vi.fn())
  const args = { grantId: id, taskId: 'task', counter: 1, text: 'Task', acceptance: 'Test', files: ['source'] }
  desk.call('lend.submit', args, borrower.thumbprint, lender.thumbprint)
  expect(() => desk.call('lend.submit', args, borrower.thumbprint, key().thumbprint)).toThrow('does not allow')
  for (const method of ['lend.status', 'lend.events', 'lend.ask', 'lend.answer', 'lend.cancel', 'lend.result'] as const) {
    expect(() => desk.call(method, args, borrower.thumbprint, lender.thumbprint), method).toThrow('does not allow')
  }
  expect(desk.call('lend.end', args, borrower.thumbprint, lender.thumbprint)).toEqual({ ended: true })
})

it('requires signed caps at checkout handoff and cancels the running claim without overwriting its status', async () => {
  const lender = key()
  const borrower = key()
  const grants = new LendingGrants(join(dir, 'grants.json'), vi.fn())
  const draft: LendingGrantDraft = {
    seat: { id: 'guest', modelRoute: 'test' }, may: [...LENDING_ACTIONS],
    limits: { until: Date.now() + 60_000, taskLimit: 2, tokenBudget: 10, minuteBudget: 10, concurrent: 1,
      maxBundleBytes: 100, maxPatchBytes: 100, maxTaskMinutes: 1 },
    network: { egress: [] }, terms: { outputOwner: 'borrower', deletionPromise: 'Delete the workspace.' },
  }
  const stop = new AbortController()
  const run = vi.fn(() => new Promise((_, reject) => {
    stop.signal.addEventListener('abort', () => reject(stop.signal.reason), { once: true })
  }))
  const cancel = vi.fn(() => stop.abort(new Error('cancelled')))
  const context = vi.fn(() => ({ prompt: 'Guest instructions' }))
  const desk = new LendingDesk(dir, grants, vi.fn(), { context } as unknown as LendingSeats,
    { run, cancel, running: () => false } as unknown as LendingSandbox)
  const call = (method: Parameters<LendingDesk['call']>[0], ref: { grantId: string; taskId: string; counter: number }) =>
    desk.call(method, { text: 'Task', acceptance: 'Test', files: ['src'], ...ref }, borrower.thumbprint, lender.thumbprint)
  const legacy = { grantId: grants.issue(lender, borrower.jwk, 'Borrower', draft).id, taskId: 'task', counter: 1 }
  call('lend.submit', legacy)
  await expect(desk.run(legacy, lender.thumbprint, dir, vi.fn())).rejects.toThrow('explicit CPU, memory and disk limits')
  expect(run).not.toHaveBeenCalled()

  const sandbox = { cpus: 1, memoryMiB: 512, diskMiB: 256 }
  const grant = grants.issue(lender, borrower.jwk, 'Borrower', { ...draft, sandbox })
  const ref = { ...legacy, grantId: grant.id }
  call('lend.submit', ref)
  const running = desk.run(ref, lender.thumbprint, dir, vi.fn())
  expect(run).toHaveBeenCalledWith(grant, dir, expect.any(Number), expect.any(Function))
  expect(call('lend.status', ref)).toMatchObject({ state: 'running' })
  expect(() => call('lend.submit', { ...ref, counter: 2 })).toThrow('Cancel the active task')
  expect(call('lend.cancel', ref)).toMatchObject({ state: 'cancelled' })
  await expect(running).rejects.toThrow('cancelled')
  expect(cancel).toHaveBeenCalledWith(grant.id)
  expect(call('lend.status', ref)).toMatchObject({ state: 'cancelled' })
})

it.each(['signing', 'verification', 'write'] as const)('persists revocation and stops the sandbox even if journal %s fails', async failure => {
  const lender = key()
  const borrower = key()
  const file = join(dir, 'grants.json')
  const stop = new AbortController()
  const run = vi.fn(() => new Promise((_, reject) => {
    stop.signal.addEventListener('abort', () => reject(stop.signal.reason), { once: true })
  }))
  const cancel = vi.fn((_grantId: string) => stop.abort(new Error('revoked while running')))
  const grants = new LendingGrants(file, (record, notices) => {
    if (notices.includes('ended')) {
      expect(new LendingGrants(file, vi.fn()).list()[0]?.endedAt).toBe(record.endedAt)
      cancel(record.grant.id)
    }
  })
  const desk = new LendingDesk(dir, grants, vi.fn(), { context: vi.fn() } as unknown as LendingSeats,
    { run, cancel, running: () => false } as unknown as LendingSandbox)
  const report = vi.fn(() => expect(stop.signal.aborted).toBe(true))
  desk.configureJournal(() => lender, report)
  const grant = grants.issue(lender, borrower.jwk, 'Borrower', {
    seat: { id: 'guest', modelRoute: 'test' }, may: [...LENDING_ACTIONS],
    limits: { until: Date.now() + 60_000, taskLimit: 2, tokenBudget: 10, minuteBudget: 10, concurrent: 1,
      maxBundleBytes: 100, maxPatchBytes: 100, maxTaskMinutes: 1 },
    sandbox: { cpus: 1, memoryMiB: 128, diskMiB: 16 },
    network: { egress: [] }, terms: { outputOwner: 'borrower', deletionPromise: 'Delete the workspace.' },
  })
  const ref = { grantId: grant.id, taskId: 'task', counter: 1 }
  desk.call('lend.submit', { ...ref, text: 'Task', acceptance: 'Test', files: ['fixture'] }, borrower.thumbprint, lender.thumbprint)
  const running = desk.run(ref, lender.thumbprint, dir, vi.fn())
  const rejected = expect(running).rejects.toThrow('revoked while running')
  const originalSign = lender.sign.bind(lender)
  const sign = vi.spyOn(lender, 'sign').mockImplementation((...args) => {
    if (failure === 'signing') throw new Error('journal signer unavailable')
    // The revocation rename has completed by the time the journal entry is signed.
    if (failure === 'write') mkdirSync(file + '.tmp')
    return originalSign(...args)
  })
  try {
    if (failure === 'verification') {
      const stored = JSON.parse(readFileSync(file, 'utf8'))
      stored[0].journal.head = 'corrupt'
      writeFileSync(file, JSON.stringify(stored))
      grants.endLink(borrower.jwk, 'lent')
    } else if (failure === 'write') {
      grants.end(grant.id)
      rmSync(file + '.tmp', { recursive: true, force: true })
    } else grants.end(grant.id)
    expect(cancel).toHaveBeenCalledWith(grant.id)
    expect(report).toHaveBeenCalledExactlyOnceWith(grant.id, expect.any(Error))
    expect(() => new LendingGrants(file, vi.fn()).authorize(grant.id, borrower.thumbprint, 'submit')).toThrow('does not allow')
  } finally {
    sign.mockRestore()
    cancel(grant.id)
    await rejected
  }
})
