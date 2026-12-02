import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { MERGE_COOLING_NOTICE, MERGE_DISK_NOTICE, MERGE_TURN_POLL_MS, type MergeTurnStore } from '../src/main/core/merge-turn'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { Work } from '../src/main/core/work'
import { diskFreeLine, diskLevel } from '../src/shared/computer-watch'
import { mergeTurnWaitNotice } from '../src/shared/merges'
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

async function pressureWork(approvalBy: 'person' | 'reviewer' = 'reviewer') {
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
  ctx.projects.record(task.id, { dispatchState: 'awaiting_merge', approvalBy,
    pr: 'https://github.com/a/b/pull/1', approvedHead: 'head', pushRepo: 'a/b', mergeApproval: { at: since } })
  const current = () => ctx!.projects.task(task.id)!
  if (approvalBy === 'person') {
    ctx.projects.setMerger(project.id, { nodeId: ctx.nodes.self().id, agentId: 'merger', name: 'Merger' })
    ctx.projects.recordMerge(current(), { id: 'card', head: 'head', pr: current().pr!, state: 'merging', summary: '', reason: '' })
  }
  const scope = `project:${project.id}`
  const vector = ctx.oplog.vector(scope)
  const ops = (field: string) => ctx!.oplog.since(scope, vector)
    .filter(op => op.entity === 'task' && op.entityId === task.id && op.field === field).map(op => op.value)
  const store: MergeTurnStore = { take: vi.fn(async () => undefined), release: async () => {} }
  const mergeCheckStops = new Map<string, Set<AbortController>>()
  const work: Work = Object.assign(Object.create(Work.prototype), {
    ctx, mergeLine: new Map(), mergeLineHolder: new Map(), mergeCheckStops,
    waitingForMergeTurn: new Set(), mergeWaitNotifications: new Map(), workFinished: vi.fn(),
    mergeTurnStore: () => store, mergeCheckComputer: async () => ({ id: ctx!.nodes.self().id, name: 'Here', cpuBusy: 0 }),
    recentMergeCheckTime: async () => undefined,
  })
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  vi.setSystemTime(since)
  const stop = () => { for (const controller of mergeCheckStops.get(task.id) ?? []) controller.abort() }
  return { work, current, since, ops, store, stop }
}

it.each(['cooling', 'low disk space'])('writes a %s merge wait once across ten minutes of polls', async hold => {
  const { work, current, since, ops, store, stop } = await pressureWork()
  const saved = hold === 'cooling' ? MERGE_COOLING_NOTICE : MERGE_DISK_NOTICE
  let calls = 0
  let freeBytes = 9_000_000_000
  if (hold === 'cooling') work['mergePressure'] = () => { calls++; return MERGE_COOLING_NOTICE }
  else Object.defineProperty(work, 'diskHold', { get: () => {
    const disk = { diskFreeBytes: freeBytes - calls++ * 10_000_000, diskTotalBytes: 100_000_000_000 }
    return diskLevel(disk) === 'critical' ? diskFreeLine(disk.diskFreeBytes, disk.diskTotalBytes) : undefined
  } })
  const merged = work['inMergeLine'](current(), options => options.runAttempt!(async () => 'merged', () => {}, options.waitingToRetry))
  const stopped = expect(merged).rejects.toBeDefined()
  try {
    await vi.advanceTimersByTimeAsync(600_000)
    expect(calls).toBeGreaterThan(100)
    expect(store.take).not.toHaveBeenCalled()
    expect(ops('reviewNotice')).toEqual([saved])
    expect(ops('mergeTurnWait')).toEqual([{ since }])
    if (hold === 'low disk space') {
      freeBytes = 12_000_000_000
      await vi.advanceTimersByTimeAsync(MERGE_TURN_POLL_MS)
      expect(store.take).toHaveBeenCalledOnce()
      expect(ops('reviewNotice')).toEqual([saved, mergeTurnWaitNotice(ctx!.nodes.self().name)])
    }
  } finally {
    stop()
    await stopped
  }
})

it.each(['person', 'reviewer'] as const)('clears the %s cooling wait before local checks begin', async approvalBy => {
  const { work, current, since, ops, stop } = await pressureWork(approvalBy)
  let hot = true
  work['mergePressure'] = () => hot ? MERGE_COOLING_NOTICE : undefined
  const notice = () => approvalBy === 'person' ? current().mergeRequest?.reason : current().reviewNotice
  const checks = work['inMergeLine'](current(), async options => {
    expect(await options.peerChecks!({ base: 'base', head: 'head', tree: 'tree', full: false }, undefined)).toBe(false)
    expect(notice()).toBe(approvalBy === 'person' ? '' : undefined)
    expect(current().mergeTurnWait).toBeUndefined()
  })
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(notice()).toBe(MERGE_COOLING_NOTICE)
    expect(current().mergeTurnWait).toEqual({ since })
    hot = false
    await vi.advanceTimersByTimeAsync(MERGE_TURN_POLL_MS)
    await checks
    expect(ops('mergeTurnWait')).toEqual([{ since }, null])
  } finally {
    stop()
    await checks.catch(() => {})
  }
})

it.each(['person', 'reviewer'] as const)('clears the %s cooling wait before a linked computer starts the checks', async approvalBy => {
  const { work, current, since, ops, stop } = await pressureWork(approvalBy)
  let linked = false
  const self = ctx!.nodes.self()
  work['mergeCheckComputer'] = async () => linked ? { id: 'linked', name: 'Linked', cpuBusy: 0 } : { id: self.id, name: 'Here', cpuBusy: 0 }
  work['mergePressure'] = () => MERGE_COOLING_NOTICE
  const notice = () => approvalBy === 'person' ? current().mergeRequest?.reason : current().reviewNotice
  const atStart: { notice?: string; wait?: unknown }[] = []
  const result = { checks: [{ command: 'npm test', executedCommand: 'npm test', exitCode: 0, testTotals: 'Tests  1 passed', tree: 'tree' }] }
  work['runPeerCheck'] = vi.fn(async () => {
    atStart.push({ notice: notice(), wait: current().mergeTurnWait })
    return result
  })
  const checks = work['inMergeLine'](current(), async options => {
    expect(await options.peerChecks!({ base: 'base', head: 'head', tree: 'tree', full: false }, undefined)).toEqual({ name: 'Linked', result })
  })
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(notice()).toBe(MERGE_COOLING_NOTICE)
    expect(current().mergeTurnWait).toEqual({ since })
    linked = true
    await vi.advanceTimersByTimeAsync(MERGE_TURN_POLL_MS)
    await checks
    expect(atStart).toEqual([{ notice: approvalBy === 'person' ? '' : undefined, wait: undefined }])
    expect(ops('mergeTurnWait')).toEqual([{ since }, null])
  } finally {
    stop()
    await checks.catch(() => {})
  }
})
