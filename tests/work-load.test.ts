import { expect, it, vi } from 'vitest'
import type { Task } from '../src/shared/contract'
import { NOTHING_TO_MERGE, type MergeOptions } from '../src/main/core/reviewer-merge'
import type { MergeCheckComputer } from '../src/main/core/merge-check-computer'
import { MERGE_TURN_WAIT_MS, MergeTurnWaitExpired } from '../src/main/core/merge-turn'
import { MERGE_TURN_TIMED_OUT } from '../src/shared/review-exits'
import { Work } from '../src/main/core/work'

it('only admits a combined peer check when the first head is approved for the task', () => {
  const approvedHead = 'a'.repeat(40)
  const head = 'b'.repeat(40)
  const task = { id: 'task', projectId: 'project', pushRepo: 'a/b', approvedHead, status: 'Review', dispatchState: 'awaiting_merge' }
  const freeForMergeChecks = vi.fn(() => undefined)
  const work: Work = Object.assign(Object.create(Work.prototype), {
    ctx: { projects: { task: () => task, project: () => ({ folder: '/project', merger: { nodeId: 'peer' } }) } },
    peerMergeJobs: new Map(), freeForMergeChecks,
  })
  const input = { base: 'c'.repeat(40), tree: 'd'.repeat(40), full: false }
  const expiresAt = Date.now() + 60_000
  expect(work.peerMergeCheck('peer', task.id, 'token', expiresAt, { ...input, head: approvedHead, heads: [head, approvedHead] })).toBeUndefined()
  expect(freeForMergeChecks).not.toHaveBeenCalled()
  work.peerMergeCheck('peer', task.id, 'token', expiresAt, { ...input, head, heads: [approvedHead, head] })
  expect(freeForMergeChecks).toHaveBeenCalledExactlyOnceWith(true)
})

it.each([
  { scenario: 'first', expected: ['earlier', 'later'] },
  { scenario: 'queued', expected: [] },
  { scenario: 'reviewer owned elsewhere', expected: ['later'] },
  { scenario: 'hot', expected: [] },
  { scenario: 'removed', expected: [] },
  { scenario: 'missing approval time', expected: [] },
  { scenario: 'offline reviewer', expected: ['later'] },
  { scenario: 'offline merger', expected: [] },
  { scenario: 'disposed during checks', expected: ['earlier', 'later'] },
])('offers train followers and reuses the local checked result when $scenario', async ({ scenario, expected }) => {
  const approved = (id: string, at: number) => ({
    id, code: id, projectId: 'project', pushRepo: 'a/b', status: 'Review', dispatchState: 'awaiting_merge',
    approvedHead: id, approvalBy: 'person', reviewedAt: at,
  }) as Task
  const task = approved('leader', 10)
  const earlier = approved('earlier', 20)
  const later = approved('later', 30)
  earlier.approvalBy = 'reviewer'
  earlier.ownerNode = scenario === 'offline reviewer' ? 'offline' : 'online'
  earlier.reviewNotice = MERGE_TURN_TIMED_OUT
  if (scenario === 'queued') earlier.reviewedAt = 5
  if (scenario === 'missing approval time') delete task.reviewedAt

  const board = [later, earlier, task]
  if (scenario === 'removed') board.pop()
  const testedTrains = new Map()
  let disposed = false
  const work = Object.assign(Object.create(Work.prototype), {
    ctx: {
      nodes: {
        self: () => ({ id: 'here' }),
        list: () => [{ id: 'offline', state: 'offline' }, { id: 'online', state: 'online' }], reachable: () => new Set(['offline', 'online']),
      },
      projects: {
        board: () => board, task: (id: string) => board.find(card => card.id === id),
        project: () => ({ review: 'reviewer', mergeAfterApproval: true, merger: { nodeId: scenario === 'offline merger' ? 'offline' : 'here' } }),
        owns: () => scenario !== 'reviewer owned elsewhere' && scenario !== 'offline reviewer',
      },
      get: () => ({ thermalPressure: scenario === 'hot' }),
    },
    gone: () => disposed, testedTrains, trainAdvance: vi.fn(), mergeCheckStops: new Map(), waitingForMergeTurn: new Set(), mergeOptions: () => ({}),
  }) as { inMergeLine<T>(task: Task, job: (options: MergeOptions) => Promise<T>): Promise<T> }

  await work.inMergeLine(task, async options => {
    expect(options.groupFollowers!()).toEqual(expected)
    disposed = scenario === 'disposed during checks'
    const group = { base: 'base', heads: ['leader', 'earlier'], tree: 'tree', passed: true }
    options.groupChecked!(group)
    expect(options.groupProof!('earlier')).toEqual(disposed ? undefined : expect.objectContaining({
      base: group.base, heads: group.heads, tree: group.tree,
    }))
    options.groupChecked!({ ...group, passed: false })
    expect(options.groupProof!('earlier')).toBeUndefined()
  })
})

it.each([true, false])('keeps merge checks off a hot computer (free linked computer: %s)', async linkedFree => {
  const task = {
    id: 'TASK-343', projectId: 'project', status: 'Review', dispatchState: 'awaiting_merge',
    approvedHead: 'head', mergeRequest: { state: 'merging' },
  } as Task
  const peer = { id: 'linked', name: 'Workshop', cpuBusy: 0 }
  const call = vi.fn(async () => linkedFree ? peer : undefined)
  const recordMerge = vi.fn()
  const runPeerCheck = vi.fn(async () => ({ checks: [{ command: 'npm test', executedCommand: 'npm test', exitCode: 0, testTotals: null, tree: 'tree' }] }))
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
    mergeOptions: () => ({}), workFinished: vi.fn(), runPeerCheck,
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
    expect(runPeerCheck).toHaveBeenCalledWith(peer, task, input, expect.any(Number), expect.any(AbortSignal))
    expect(recordMerge).not.toHaveBeenCalled()
  } else {
    const rejected = expect(result).rejects.toHaveProperty('name', 'AbortError')
    try {
      await vi.waitFor(() => expect(recordMerge).toHaveBeenCalledWith(task, {
        state: 'merging', reason: 'Waiting for the project merge turn while a computer cools.',
      }, undefined, undefined, { since: expect.any(Number) }))
      expect(runPeerCheck).not.toHaveBeenCalled()
    } finally {
      for (const stop of mergeCheckStops.get(task.id) ?? []) stop.abort()
      await rejected
    }
  }
  expect(call).toHaveBeenCalledWith(peer.id, 'tasks.mergeCheckComputer', [task.projectId], expect.anything())
  expect(localChecks).not.toHaveBeenCalled()
})

it('reports builder capacity using executing builds while queued work waits', () => {
  const load = { pressure: false }
  const work: Work = Object.assign(Object.create(Work.prototype), {
    builderLimit: 3, ctx: { nodes: {}, get: () => load }, load: () => ({ agents: 1, queued: 9 }),
    mergeCheckStops: new Map(), peerMergeJobs: new Map(),
  })
  expect(Work.prototype.builderStatus.call(work)).toMatchObject({ limit: 3, running: 1, queued: 9 })
  expect(Work.prototype.builderStatus.call(work).cores).toBeGreaterThan(0)
  // Memory pressure leaves no builder slot for a task another computer would send.
  load.pressure = true
  expect(Work.prototype.builderStatus.call(work)).toMatchObject({ limit: 0, running: 1, queued: 9, hold: { kind: 'pressure' } })
})

it('counts executing reviews once even while their dispatch is finishing', () => {
  const work: Work = Object.assign(Object.create(Work.prototype), {
    accessChecks: new Map(),
    reviewing: new Set(['task-review', 'still-preparing']),
    runs: new Map([
      ['review-record', { review: true, state: { state: 'working' } }],
      ['queued-review', { review: true, state: { state: 'queued' } }],
      ['agent', { state: { state: 'working' } }],
      ['queued-task', { state: { state: 'queued' } }],
    ]),
    merging: new Set(['merging']),
    mergeBusy: new Set(['merging', 'another-merge']),
    mergeCheckStops: new Map(), peerMergeJobs: new Map(),
  })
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
    ctx: { nodes: { self: () => ({ id: 'here', name: 'Here' }) }, projects: { task: () => undefined, project: () => undefined }, oplog: { write: vi.fn() }, get: () => undefined, emit: vi.fn() },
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
    expect(waiting).toHaveBeenCalledWith('Waiting for the project merge turn (held by TASK-343).', {
      since: expect.any(Number), holder: 'TASK-343', holderSince: expect.any(Number),
    })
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

const cooling = 'Waiting for the project merge turn while a computer cools.'

it.each([
  { state: 'online', minutesAgo: 6, approvalBy: 'person', bypass: false },
  { state: 'offline', minutesAgo: 4, approvalBy: 'person', bypass: false },
  { state: 'offline', minutesAgo: 6, approvalBy: 'person', bypass: true },
  { state: 'offline', minutesAgo: 6, approvalBy: 'reviewer', bypass: true },
  { state: 'online', minutesAgo: 6, approvalBy: 'person', notice: cooling, bypass: true },
  { state: 'online', minutesAgo: 4, approvalBy: 'person', notice: cooling, bypass: true },
  { state: 'online', minutesAgo: 6, approvalBy: 'person', notice: 'Running merge checks', bypass: false },
  { state: 'online', minutesAgo: 6, approvalBy: 'reviewer', notice: cooling, bypass: true },
  { state: 'online', minutesAgo: 4, approvalBy: 'reviewer', notice: cooling, bypass: true },
  { state: 'online', minutesAgo: 6, approvalBy: 'reviewer', notice: 'Running merge checks', bypass: false },
  { state: 'online', minutesAgo: undefined, approvalBy: 'reviewer', notice: cooling, bypass: true },
  { state: 'online', minutesAgo: undefined, approvalBy: 'reviewer', notice: 'Waiting for checks on TASK-845', bypass: true },
  { state: 'online', minutesAgo: undefined, approvalBy: 'reviewer', notice: NOTHING_TO_MERGE, bypass: true },
] as const)('queues by approval after a turn timeout ($state, $minutesAgo minutes ago, $approvalBy approval, $notice)', async (row) => {
  const { state, minutesAgo, approvalBy, bypass } = row
  const notice = 'notice' in row ? row.notice : undefined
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
  const lastSeenAt = minutesAgo === undefined ? undefined : Date.now() - minutesAgo * 60_000
  const changedAt = (_scope: string, entity: string, field: string) => {
    const noticeField = approvalBy === 'person' ? entity === 'merge-request' && field === 'reason' : entity === 'task' && field === 'reviewNotice'
    return noticeField && lastSeenAt !== undefined ? new Map([[earlier.id, new Date(lastSeenAt).toISOString()]]) : new Map()
  }
  const work = Object.assign(Object.create(Work.prototype), {
    ctx: {
      nodes: { self: () => ({ id: 'here', name: 'Studio' }), list: () => [{ id: 'legacy', name: 'Workshop', state, lastSeenAt }] },
      projects: { board: () => board, task: () => undefined, project: () => ({ merger: { nodeId: approvalBy === 'reviewer' ? 'here' : 'legacy' } }) },
      oplog: { changedAt, write: vi.fn() },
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
      await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith(expect.stringContaining('held by ' + holder), {
        since: expect.any(Number), holder,
      }))
    } finally {
      cutoff.abort()
      await rejected
    }
  }
  await timeout(earlier, 'Workshop')
  legacyHolding = false
  if (notice !== undefined && approvalBy === 'reviewer') earlier.reviewNotice = notice
  else earlier.mergeRequest = { state: 'retry', reason: notice ?? MERGE_TURN_TIMED_OUT } as NonNullable<Task['mergeRequest']>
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
