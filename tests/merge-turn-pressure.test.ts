import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { MERGE_COOLING_NOTICE, MERGE_DISK_NOTICE, type MergeTurnStore } from '../src/main/core/merge-turn'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import type { MergeOptions } from '../src/main/core/reviewer-merge'
import { Runtimes } from '../src/main/core/runtimes'
import { Work } from '../src/main/core/work'
import type { Task } from '../src/shared/contract'
import { sharedData } from './shared-data'

// The merge turn polls with node:timers/promises, which fake timers do not reach: route it through the global timer.
vi.mock('node:timers/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:timers/promises')>(),
  setTimeout: <T>(ms: number, value?: T, options?: { signal?: AbortSignal }) => new Promise<T>((resolve, reject) => {
    const signal = options?.signal
    if (signal?.aborted) return reject(signal.reason)
    const timer = globalThis.setTimeout(() => resolve(value as T), ms)
    signal?.addEventListener('abort', () => {
      globalThis.clearTimeout(timer)
      reject(signal.reason)
    }, { once: true })
  }),
}))

let dir: string | undefined
let ctx: Context | undefined
afterEach(async () => {
  vi.useRealTimers()
  await ctx?.fiber.dispose()
  ctx = undefined
  if (dir) rmSync(dir, { recursive: true, force: true })
})

it.each([
  { hold: 'cooling', notices: () => MERGE_COOLING_NOTICE, saved: MERGE_COOLING_NOTICE },
  { hold: 'low disk space', notices: (call: number) => `${MERGE_DISK_NOTICE} ${call} GB free.`, saved: `${MERGE_DISK_NOTICE} 0 GB free.` },
])('writes a $hold merge wait once across ten minutes of polls', async ({ notices, saved }) => {
  dir = mkdtempSync(join(tmpdir(), 'perkos-merge-pressure-writes-'))
  ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir: dir })
  await ctx.plugin(Bots, { dataDir: dir })
  await sharedData(ctx, dir)
  await ctx.plugin(Projects, { dataDir: dir })
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Merge' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Wait for a cool computer', status: 'Review' })
  const since = Date.now()
  const approved = ctx.projects.record(task.id, { dispatchState: 'awaiting_merge', approvalBy: 'reviewer',
    pushRepo: 'a/b', mergeApproval: { at: since } })
  const scope = `project:${project.id}`
  const vector = ctx.oplog.vector(scope)
  const ops = (field: string) => ctx!.oplog.since(scope, vector)
    .filter(op => op.entity === 'task' && op.entityId === task.id && op.field === field).map(op => op.value)
  const store: MergeTurnStore = { take: vi.fn(async () => undefined), release: async () => {} }
  let calls = 0
  const mergeCheckStops = new Map<string, Set<AbortController>>()
  const work = Object.assign(Object.create(Work.prototype), {
    ctx, mergeLine: new Map(), mergeLineHolder: new Map(), mergeCheckStops,
    waitingForMergeTurn: new Set(), mergeWaitNotifications: new Map(), workFinished: vi.fn(),
    mergeTurnStore: () => store, mergeCheckComputer: async () => ({ id: ctx!.nodes.self().id, name: 'Here', cpuBusy: 0 }),
    recentMergeCheckTime: async () => undefined, mergePressure: () => notices(calls++),
  }) as { inMergeLine<T>(task: Task, job: (options: MergeOptions) => Promise<T>): Promise<T> }
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  vi.setSystemTime(since)
  const merged = work.inMergeLine(approved, options => options.runAttempt!(async () => 'merged', () => {}, options.waitingToRetry))
  const stopped = expect(merged).rejects.toBeDefined()
  try {
    await vi.advanceTimersByTimeAsync(600_000)
    expect(calls).toBeGreaterThan(100)
    expect(store.take).not.toHaveBeenCalled()
    expect(ops('reviewNotice')).toEqual([saved])
    expect(ops('mergeTurnWait')).toEqual([{ since }])
  } finally {
    for (const stop of mergeCheckStops.get(task.id) ?? []) stop.abort()
    await stopped
  }
})
