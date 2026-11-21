import { expect, it, vi } from 'vitest'
import type { Task } from '../src/shared/contract'
import type { MergeOptions } from '../src/main/core/reviewer-merge'
import type { MergeCheckComputer } from '../src/main/core/merge-check-computer'
import { MERGE_TURN_WAIT_MS, MergeTurnWaitExpired } from '../src/main/core/merge-turn'
import { MERGE_TURN_TIMED_OUT } from '../src/shared/review-exits'
import { Work } from '../src/main/core/work'

it.each([true, false])('keeps merge checks off a hot computer (free linked computer: %s)', async linkedFree => {
  const task = {
    id: 'TASK-343', projectId: 'project', status: 'Review', dispatchState: 'awaiting_merge',
    approvedHead: 'head', mergeRequest: { state: 'merging' },
  } as Task
  const peer = { id: 'linked', name: 'Workshop', cpuBusy: 0 }
  const call = vi.fn(async () => linkedFree ? peer : undefined)
  const recordMerge = vi.fn()
  const runPeerMergeCheck = vi.fn(async () => true)
  const mergeCheckStops = new Map<string, Set<AbortController>>()
  const work = Object.assign(Object.create(Work.prototype), {
    ctx: {
      nodes: { self: () => ({ id: 'here', name: 'Studio' }), list: () => [{ id: peer.id, state: 'online' }], call },
      projects: { task: () => task, project: () => ({ folder: '/project', merger: { nodeId: 'here' } }), recordMerge },
      get: (name: string) => name === 'nodeLoad' ? { thermalPressure: true, read: () => ({ latest: null }) } : undefined,
    },
    braked: () => false, load: () => ({ agents: 0, checks: 0, reviews: 0 }),
    mergeCheckStops, waitingForMergeTurn: new Set(), mergeWaitNotifications: new Map(),
    peerMergeJobs: new Map(), mergeCheckTimes: new Map(),
    mergeOptions: () => ({}), workFinished: vi.fn(), runPeerMergeCheck,
  }) as {
    mergeCheckComputer(projectId: string, remote: boolean): Promise<MergeCheckComputer | undefined>
    inMergeLine<T>(task: Task, job: (options: MergeOptions) => Promise<T>): Promise<T>
  }
  expect(await work.mergeCheckComputer(task.projectId, false)).toBeUndefined()
  expect(await work.mergeCheckComputer(task.projectId, true)).toBeUndefined()
  const localChecks = vi.fn()
  const input = { base: 'base', head: 'head', tree: 'tree', full: true }
  const result = work.inMergeLine(task, async options => {
    if (!await options.peerChecks!(input, undefined)) localChecks()
  })
  if (linkedFree) {
    await result
    expect(runPeerMergeCheck).toHaveBeenCalledWith(peer, task, input, expect.any(Number), expect.any(AbortSignal))
    expect(recordMerge).not.toHaveBeenCalled()
  } else {
    const rejected = expect(result).rejects.toHaveProperty('name', 'AbortError')
    try {
      await vi.waitFor(() => expect(recordMerge).toHaveBeenCalledWith(task, {
        state: 'merging', reason: 'Waiting for the project merge turn while a computer cools.',
      }, undefined))
      expect(runPeerMergeCheck).not.toHaveBeenCalled()
    } finally {
      for (const stop of mergeCheckStops.get(task.id) ?? []) stop.abort()
      await rejected
    }
  }
  expect(call).toHaveBeenCalledWith(peer.id, 'tasks.mergeCheckComputer', [task.projectId], expect.anything())
  expect(localChecks).not.toHaveBeenCalled()
})

it('reports builder capacity using executing builds while queued work waits', () => {
  const load = { pressure: false, read: () => ({ latest: null }) }
  const work = { builderLimit: 3, ctx: { nodes: {}, get: () => load }, load: () => ({ agents: 1, queued: 9 }) } as unknown as Work
  expect(Work.prototype.builderStatus.call(work)).toMatchObject({ limit: 3, running: 1, queued: 9 })
  expect(Work.prototype.builderStatus.call(work).cores).toBeGreaterThan(0)
  // Memory pressure leaves no builder slot for a task another computer would send.
  load.pressure = true
  expect(Work.prototype.builderStatus.call(work)).toMatchObject({ limit: 0, running: 1, queued: 9, hold: { kind: 'pressure' } })
})

it('counts executing reviews once even while their dispatch is finishing', () => {
  const work = {
    reviewing: new Set(['task-review', 'still-preparing']),
    runs: new Map([
      ['review-record', { review: true, state: { state: 'working' } }],
      ['queued-review', { review: true, state: { state: 'queued' } }],
      ['agent', { state: { state: 'working' } }],
      ['queued-task', { state: { state: 'queued' } }],
    ]),
    merging: new Set(['merging']),
    mergeBusy: new Set(['merging', 'another-merge']),
  } as unknown as Work
  Object.assign(work, { builderLimit: 3, ctx: { nodes: {}, get: () => undefined }, load: () => Work.prototype.load.call(work) })
  expect(Work.prototype.builderStatus.call(work)).toMatchObject({ limit: 3, running: 1, queued: 1 })
  expect(Work.prototype.load.call(work)).toEqual({ agents: 1, checks: 0, reviews: 1, merges: 2, queued: 1 })
})

it('holds queued reviews for the gap while builder reservations and active merges stay busy', () => {
  const updater = { takingGap: false }
  const runs = new Map([['review', { review: true, state: { state: 'queued' } }]])
  const merging = new Set<string>()
  const mergeCheckStops = new Map<string, Set<AbortController>>()
  const waitingForMergeTurn = new Set<AbortController>()
  const work: Work = Object.assign(Object.create(Work.prototype), {
    ctx: { nodes: { updater } }, runs, merging, mergeCheckStops, waitingForMergeTurn, reviewing: new Set(), mergeBusy: new Set(),
    baseChecking: new Set(), shipping: new Map(), editOperations: new Set(), retryingPullRequests: new Set(), mergeWaitNotifications: new Map(), peerMergeJobs: new Map(),
  })

  expect(work.canTakeUpdateGap()).toBe(true)
  expect(work.computerBusy()).toBe(true)
  runs.set('builder', { review: false, state: { state: 'working' } })
  expect(work.canTakeUpdateGap()).toBe(false)
  expect(work.computerBusy()).toBe(true)
  runs.delete('builder')

  updater.takingGap = true
  expect(work.computerBusy()).toBe(false)
  runs.get('review')!.state.state = 'working'
  expect(work.computerBusy()).toBe(true)
  runs.get('review')!.state.state = 'queued'
  merging.add('approved-task')
  expect(work.computerBusy()).toBe(true)
  const merge = new AbortController()
  mergeCheckStops.set('approved-task', new Set([merge]))
  waitingForMergeTurn.add(merge)
  expect(work.computerBusy()).toBe(false)
  waitingForMergeTurn.delete(merge)
  expect(work.computerBusy()).toBe(true)
})

it('times out in the local merge queue and skips the expired job when its holder finishes', async () => {
  const work = Object.assign(Object.create(Work.prototype), {
    ctx: { nodes: { self: () => ({ id: 'here' }) }, projects: { task: () => undefined, project: () => undefined }, get: () => undefined, emit: vi.fn() },
    mergeLine: new Map(), mergeLineHolder: new Map(), mergeCheckStops: new Map(),
    waitingForMergeTurn: new Set(), mergeWaitNotifications: new Map(), mergeCheckTimes: new Map(), peerMergeJobs: new Map(),
    mergeOptions: () => ({}), mergeCheckComputer: async () => ({ id: 'here', name: 'Here', cpuBusy: 0 }),
  }) as { inMergeLine<T>(task: Task, job: (options: MergeOptions) => Promise<T>): Promise<T> }
  const task = (code: string) => ({ id: code, code, projectId: 'project' }) as Task
  let markReady!: () => void
  let releaseHolder!: () => void
  const ready = new Promise<void>(resolve => { markReady = resolve })
  const holder = new Promise<void>(resolve => { releaseHolder = resolve })
  const first = work.inMergeLine(task('TASK-343'), options => options.runAttempt!(() => {
    markReady()
    return holder
  }, () => {}))
  await ready

  const timeout = new AbortController()
  const clock = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeout.signal)
  const waiting = vi.fn()
  const run = vi.fn(async () => {})
  try {
    const second = work.inMergeLine(task('TASK-344'), options => options.runAttempt!(run, () => {}, waiting))
    expect(clock).toHaveBeenCalledWith(MERGE_TURN_WAIT_MS)
    expect(waiting).toHaveBeenCalledWith('Waiting for the project merge turn for 0s (held by TASK-343 for 0s).')
    const rejected = expect(second).rejects.toBeInstanceOf(MergeTurnWaitExpired)
    timeout.abort()
    await rejected
  } finally {
    clock.mockRestore()
    releaseHolder()
    await first
  }
  await work.inMergeLine(task('TASK-345'), options => options.runAttempt!(async () => {}, () => {}))
  expect(run).not.toHaveBeenCalled()
})

it.each([
  { state: 'online', minutesAgo: 6, approvalBy: 'person', bypass: false },
  { state: 'offline', minutesAgo: 4, approvalBy: 'person', bypass: false },
  { state: 'offline', minutesAgo: 6, approvalBy: 'person', bypass: true },
  { state: 'offline', minutesAgo: 6, approvalBy: 'reviewer', bypass: true },
] as const)('queues by approval after a turn timeout ($state, seen $minutesAgo minutes ago, $approvalBy approval)', async ({ state, minutesAgo, approvalBy, bypass }) => {
  const approved = (id: string, at: number) => ({
    id, code: id, projectId: 'project', pushRepo: 'a/b', status: 'Review', dispatchState: 'awaiting_merge',
    mergeApproval: { at }, approvalBy: 'person',
  }) as Task
  const earlier = approved('TASK-345', 1)
  earlier.approvalBy = approvalBy
  earlier.ownerNode = approvalBy === 'reviewer' ? 'legacy' : 'here'
  const later = approved('TASK-344', 2)
  const board = [later, earlier]
  let legacyHolding = true
  const take = vi.fn(async (expiresAt: number) => legacyHolding ? undefined : { lease: { version: 'turn', expiresAt } })
  const lastSeenAt = Date.now() - minutesAgo * 60_000
  const work = Object.assign(Object.create(Work.prototype), {
    ctx: {
      nodes: { self: () => ({ id: 'here', name: 'Studio' }), list: () => [{ id: 'legacy', name: 'Workshop', state, lastSeenAt }] },
      projects: { board: () => board, task: () => undefined, project: () => ({ merger: { nodeId: approvalBy === 'reviewer' ? 'here' : 'legacy' } }) },
      get: () => undefined, emit: vi.fn(),
    },
    mergeLine: new Map(), mergeLineHolder: new Map(), mergeCheckStops: new Map(),
    waitingForMergeTurn: new Set(), mergeWaitNotifications: new Map(), mergeCheckTimes: new Map(), peerMergeJobs: new Map(),
    mergeOptions: () => ({}), mergeCheckComputer: async () => ({ id: 'here', name: 'Studio', cpuBusy: 0 }),
    mergeTurnStore: () => ({ take, release: vi.fn(async () => {}) }),
  }) as { inMergeLine<T>(task: Task, job: (options: MergeOptions) => Promise<T>): Promise<T> }
  const merged: string[] = []
  const attempt = (task: Task, waiting = vi.fn()) => {
    const cutoff = new AbortController()
    const clock = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(cutoff.signal)
    const result = work.inMergeLine(task, options => options.runAttempt!(async () => {
      merged.push(task.id)
      task.status = 'Done'
    }, () => {}, waiting))
    clock.mockRestore()
    return { cutoff, result }
  }
  const timeout = async (task: Task, holder: string) => {
    const waiting = vi.fn()
    const { cutoff, result } = attempt(task, waiting)
    const rejected = expect(result).rejects.toBeInstanceOf(MergeTurnWaitExpired)
    try {
      await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith(expect.stringContaining('held by ' + holder)))
    } finally {
      cutoff.abort()
      await rejected
    }
  }
  await timeout(earlier, 'Workshop')
  legacyHolding = false
  earlier.mergeRequest = { state: 'retry', reason: MERGE_TURN_TIMED_OUT } as NonNullable<Task['mergeRequest']>
  take.mockClear()
  if (bypass) {
    const { cutoff, result } = attempt(later)
    const timer = setTimeout(() => cutoff.abort(), 1_000)
    try {
      await result
    } finally {
      clearTimeout(timer)
    }
    expect(take).toHaveBeenCalled()
    expect(merged).toEqual(['TASK-344'])
    expect(earlier.status).toBe('Review')
    return
  }
  await timeout(later, 'TASK-345')
  expect(take).not.toHaveBeenCalled()
  expect(merged).toEqual([])
  await attempt(earlier).result
  await attempt(later).result
  expect(merged).toEqual(['TASK-345', 'TASK-344'])
})
