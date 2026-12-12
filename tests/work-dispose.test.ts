import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { checkLine } from '../src/main/core/check-line'
import { Log } from '../src/main/core/log'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import * as mergePolicy from '../src/main/core/reviewer-merge'
import { Runtimes } from '../src/main/core/runtimes'
import * as shipping from '../src/main/core/ship'
import { Work, reviewSource } from '../src/main/core/work'
import { projectWithCheckout, sharedData } from './shared-data'

let ctx: Context
let dir: string
let disposed: boolean
const unhandled: unknown[] = []
const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }

async function dispose(): Promise<void> {
  disposed = true
  await ctx.fiber.dispose()
}

async function flush(): Promise<void> {
  await setImmediate()
  await setImmediate()
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

beforeEach(async () => {
  unhandled.length = 0
  process.on('unhandledRejection', onUnhandled)
  disposed = false
  dir = mkdtempSync(join(tmpdir(), 'perkos-work-dispose-'))
  ctx = new Context()
  await ctx.plugin(Log, { dataDir: dir })
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir: dir })
  await ctx.plugin(Bots, { dataDir: dir })
  await ctx.plugin(Chats, { dataDir: dir })
  await sharedData(ctx, dir)
  await ctx.plugin(Projects, { dataDir: dir })
  await ctx.plugin(Work, { dataDir: dir, mergeCheckMs: 3_600_000, tidyMs: 0 })
})

afterEach(async () => {
  try {
    if (!disposed) await dispose()
    await flush()
  } finally {
    process.off('unhandledRejection', onUnhandled)
    vi.restoreAllMocks()
    rmSync(dir, { recursive: true, force: true })
  }
})

const shipment = {
  kind: 'pr' as const, head: 'shipped-head',
  pr: { url: 'https://github.com/a/b/pull/1', number: 1, state: 'OPEN' as const, title: 'Change' },
}

function createTask() {
  const bot = ctx.bots.create({ name: 'Author', role: '', runtime: 'fake', model: '', instructions: '' })
  const project = projectWithCheckout(ctx, dir, { orgId: ctx.orgs.active(), name: 'Disposal' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Change', agentId: bot.id })
  return { project, task }
}

function approveReview(): void {
  const { project, task } = createTask()
  ctx.projects.setReview(project.id, 'reviewer')
  ctx.projects.record(task.id, { status: 'Review', worktree: dir, pushRepo: 'a/b', branch: 'task', reviewAttempt: 'review' })
  const review = {
    id: 'review', projectId: project.id, taskId: task.id, round: 1, agentId: 'reviewer', agentName: 'Reviewer',
    nodeId: ctx.nodes.self().id, nodeName: 'Here', source: reviewSource(ctx.projects.task(task.id)!),
    prompt: 'Review', state: 'queued' as const, note: '', createdAt: Date.now(),
  }
  ctx.projects.createReview(review)
  ctx.projects.recordReview(review, { state: 'approved', finishedAt: Date.now() })
}

it.each(['notice', 'rejection'])('drops a merge %s after disposal', async outcome => {
  const result = deferred<string>()
  const journal = vi.spyOn(ctx.log, 'write')
  const record = vi.spyOn(ctx.projects, 'record')
  vi.spyOn(shipping, 'shipTask').mockResolvedValue(shipment)
  const merge = vi.spyOn(mergePolicy, 'mergeReviewedTask').mockReturnValue(result.promise)
  approveReview()
  await expect.poll(() => merge.mock.calls.length).toBe(1)
  await dispose()
  journal.mockClear()
  record.mockClear()
  const [, , , , , , stillApproved, , options] = merge.mock.calls[0]!
  expect(stillApproved?.()).toBe(false)
  options?.checkTurn?.waiting?.('OTHER')
  options?.checkTurn?.ready?.()
  options?.retried?.('Retry', 1)
  options?.failed?.([])
  if (outcome === 'notice') result.resolve('Waiting for you: test')
  else result.reject(new Error('Merge failed'))
  await flush()
  expect(unhandled).toEqual([])
  expect(record).not.toHaveBeenCalled()
  expect(journal.mock.calls.filter(([, event]) => event.startsWith('merge.'))).toEqual([])
})

it.each(['shipment', 'rejection'])('drops approval %s after disposal', async outcome => {
  const result = deferred<typeof shipment>()
  const journal = vi.spyOn(ctx.log, 'write')
  const record = vi.spyOn(ctx.projects, 'record')
  const ship = vi.spyOn(shipping, 'shipTask').mockReturnValue(result.promise)
  const merge = vi.spyOn(mergePolicy, 'mergeReviewedTask')
  approveReview()
  await expect.poll(() => ship.mock.calls.length).toBe(1)
  await dispose()
  journal.mockClear()
  record.mockClear()
  if (outcome === 'shipment') result.resolve(shipment)
  else result.reject(new Error('Approval failed'))
  await flush()
  expect(unhandled).toEqual([])
  expect(merge).not.toHaveBeenCalled()
  expect(record).not.toHaveBeenCalled()
  expect(journal.mock.calls.filter(([, event]) => event.startsWith('merge.'))).toEqual([])
})

function heldRuntime() {
  const ready = deferred<void>()
  const entered = vi.fn(() => ready.resolve())
  const result = deferred<string>()
  ctx.runtimes.add({
    id: 'fake',
    status: async () => ({ id: 'fake', label: 'Fake', where: 'In the test', local: true, state: 'ready', detail: 'Ready.', models: ['m'], defaultModel: 'm', actions: [] }),
    async *chat() { entered(); yield { type: 'text', delta: await result.promise } },
  })
  return { entered, ready: ready.promise, result }
}

it('drops a late runtime error and removes the run after disposal', async () => {
  const { entered, ready, result } = heldRuntime()
  const { task } = createTask()
  const work = ctx.work
  const record = vi.spyOn(ctx.projects, 'record')
  work.start(task.id)
  await ready
  expect(entered).toHaveBeenCalledOnce()
  await dispose()
  record.mockClear()
  result.reject(new Error('Runtime failed'))
  await flush()
  expect(unhandled).toEqual([])
  expect(record).not.toHaveBeenCalled()
  expect(work.states()).toEqual([])
})

it('drops a chat reply after disposal without handing off to teammates', async () => {
  const { entered, ready, result } = heldRuntime()
  const { task } = createTask()
  const chats = ctx.chats
  const next = vi.fn(() => [])
  chats.converse({ id: 'shared', botId: task.agentId!, shared: true, next }, 'Hello')
  await ready
  expect(entered).toHaveBeenCalledOnce()
  await dispose()
  result.resolve('Late reply')
  await flush()
  expect(chats.history('shared')).toEqual([expect.objectContaining({ role: 'user', content: 'Hello' })])
  expect(next).not.toHaveBeenCalled()
  expect(unhandled).toEqual([])
})

it('aborts active merge checks and releases the shared check line', async () => {
  const entered = vi.fn()
  const next = vi.fn(async () => undefined)
  const fallback = deferred<void>()
  let signal: AbortSignal | undefined
  vi.spyOn(shipping, 'shipTask').mockResolvedValue(shipment)
  vi.spyOn(mergePolicy, 'mergeReviewedTask').mockImplementation(async (...args) => {
    const turn = args[8]?.checkTurn
    if (!turn?.signal) throw new Error('Expected merge check signal')
    signal = turn.signal
    await checkLine.run(turn, async () => {
      entered()
      await Promise.race([fallback.promise, new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }))])
    })
    return 'Waiting for you: stopped'
  })
  approveReview()
  try {
    await expect.poll(() => entered.mock.calls.length).toBe(1)
    await dispose()
    expect(signal?.aborted).toBe(true)
    await flush()
    const following = checkLine.run({ code: 'NEXT' }, next)
    await flush()
    expect(next).toHaveBeenCalledOnce()
    await following
    expect(unhandled).toEqual([])
  } finally {
    fallback.resolve()
    await flush()
  }
})
