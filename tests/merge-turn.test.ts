import { expect, it, vi } from 'vitest'
import { CheckLine, checkLine } from '../src/main/core/check-line'
import { MERGE_TURN_POLL_MS, MergeTurnDeferred, withMergeTurn } from '../src/main/core/merge-turn'
import { Work } from '../src/main/core/work'
import { mergeStallForBoard } from '../src/main/merge-stall'
import { SparkyDesk } from '../src/main/core/sparky-desk'
import type { Project, Task } from '../src/shared/contract'
import { MERGE_TURN_RETRY_MS } from '../src/shared/review-exits'

const approved = (code: string, ownerNode: string, at: number): Task => ({
  id: code, code, name: code, ownerNode, projectId: 'project', status: 'Review', dispatchState: 'awaiting_merge',
  approvalBy: 'reviewer', approvedHead: 'head', reviewedAt: at, createdAt: at, updatedAt: at, priority: 'Medium',
  prompt: '', pushRepo: 'team/project',
})

it('waits outside the project turn on a busy computer while another computer merges', async () => {
  const first = approved('TASK-850', 'omarchy', 1)
  const second = approved('TASK-849', 'studio', 2)
  const board = [first, second]
  const peer = { id: 'workshop', name: 'Workshop', cpuBusy: 0 }
  const project = { id: 'project', folder: '/project' }
  const peerLine = new CheckLine({ cores: () => 4, load: () => 0 })
  let freePeer!: () => void
  const peerReserved = new Promise<void>(resolve => { freePeer = resolve })
  const take = vi.fn(async (expiresAt: number) => ({ lease: { version: 'turn', expiresAt } }))
  const release = vi.fn(async () => {})
  const merged = vi.fn((task: Task) => { task.status = 'Done' })
  const call = vi.fn(async (_id: string, method: string, args: unknown[]) => {
    if (method === 'tasks.mergeCheckComputer') return peer
    if (args[2] === 0) { freePeer(); return undefined }
    if (typeof args[2] === 'number' && args[2] < 0) {
      return new Promise(resolve => {
        void peerLine.run({ code: second.code!, kind: 'merge' }, async () => { resolve('running'); await peerReserved })
      })
    }
  })
  const work = (id: string): Work => Object.assign(Object.create(Work.prototype), {
    ctx: {
      nodes: { self: () => ({ id, name: id === 'omarchy' ? 'Omarchy' : 'Studio' }), list: () => id === 'studio' ? [{ ...peer, state: 'online' }] : [], call },
      projects: { board: () => board, task: (taskId: string) => board.find(task => task.id === taskId), project: () => project },
      oplog: { write: vi.fn() }, get: () => undefined,
    },
    mergeLineHolder: new Map(), mergeCheckStops: new Map(), waitingForMergeTurn: new Set(), mergeWaitNotifications: new Map(),
    workFinished: vi.fn(), mergeOptions: () => ({}), mergeCheckComputer: async () => undefined,
    recentMergeCheckTime: async () => undefined, mergeTurnStore: () => ({ take, release }),
  })

  const previous = checkLine.setting
  checkLine.choose(1)
  let freeLocal!: () => void
  const busy = checkLine.run({ code: 'TASK-845', kind: 'build' }, () => new Promise<void>(resolve => { freeLocal = resolve }))
  const omarchy = work('omarchy')
  const waiting = vi.fn((notice: string) => { first.reviewNotice = notice })
  const queued = omarchy['inMergeLine'](first, options => options.runAttempt!(async () => { merged(first) }, () => {}, waiting))
  const stopped = expect(queued).rejects.toHaveProperty('name', 'AbortError')
  try {
    await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith(expect.stringContaining('Omarchy (waiting for checks on TASK-845)')))
    expect(take).not.toHaveBeenCalled()
    await work('studio')['inMergeLine'](second, options => options.runAttempt!(async () => {
      expect(peerLine.runningCodes()).toEqual([second.code])
      merged(second)
    }, () => {}))
    expect(take).toHaveBeenCalledOnce()
    expect(release).toHaveBeenCalledOnce()
    expect(merged).toHaveBeenCalledExactlyOnceWith(second)
  } finally {
    freePeer()
    freeLocal()
    for (const stop of omarchy['mergeCheckStops'].get(first.id) ?? []) stop.abort()
    await Promise.all([busy, stopped])
    checkLine.choose(previous)
  }
})

it.each(['a computer cools', 'memory pressure passes'])('gives up a held turn while %s', async condition => {
  vi.useFakeTimers()
  try {
    let hold: string | undefined
    const store = { take: vi.fn(async expiresAt => ({ lease: { version: 'turn', expiresAt } })), release: vi.fn(async () => {}) }
    const ready = vi.fn()
    const result = withMergeTurn(store, new AbortController().signal, () => {}, () => {}, () => {}, async turn => {
      ready(turn?.signal)
      return new Promise<void>(() => {})
    }, { prepare: async () => ({ computer: 'Omarchy', limitMs: 15 * 60_000, holdReason: () => hold }) })
    const retry = expect(result).rejects.toThrow(new MergeTurnDeferred(`Waiting for the project merge turn while ${condition}.`).message)
    await vi.advanceTimersByTimeAsync(0)
    expect(ready).toHaveBeenCalledOnce()
    hold = `Waiting for the project merge turn while ${condition}.`
    await vi.advanceTimersByTimeAsync(MERGE_TURN_POLL_MS)
    await retry
    expect(ready.mock.calls[0]![0].aborted).toBe(true)
    expect(store.release).toHaveBeenCalledOnce()
  } finally { vi.useRealTimers() }
})

it('lets the next approval go first and lets the stalled approval retry after its delay', () => {
  const now = Date.now()
  const project = { id: 'project', review: 'reviewer' as const }
  const stalled = {
    ...approved('TASK-850', 'omarchy', now - 5 * 60_000), reviewedBy: 'Reviewer',
    reviewNotice: new MergeTurnDeferred('No progress for five minutes. Waiting for GitHub.').message,
  }
  const next = approved('TASK-849', 'studio', now)
  const work: Work = Object.assign(Object.create(Work.prototype), {
    ctx: { projects: { board: () => [stalled, next], owns: () => true }, nodes: { self: () => ({ id: 'omarchy' }) } },
    merging: new Set(), mergeBusy: new Set(), mergeCheckStops: new Map(), shipping: new Map(),
  })
  const dates = new Map([[stalled.id, new Date(now).toISOString()]])
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  try {
    expect(work['earlierMerge'](next, now)).toBeUndefined()
    expect(work['mergeAgainSince'](project as Parameters<Work['mergeAgainSince']>[0], stalled, dates)).toBeUndefined()
    clock.mockReturnValue(now + MERGE_TURN_RETRY_MS)
    expect(work['mergeAgainSince'](project as Parameters<Work['mergeAgainSince']>[0], stalled, dates)).toBe(now)
  } finally { clock.mockRestore() }
})

it('names the stalled merge line and its holder in the stall report and in Sparky after 30 minutes', () => {
  const now = Date.now()
  const start = now - 30 * 60_000
  const holder = { ...approved('TASK-850', 'omarchy', start), mergeTurn: { startedAt: now - 60_000, expiresAt: now + 60_000, computer: 'Omarchy' } }
  const waiting = { ...approved('TASK-849', 'studio', start), reviewNotice: 'Waiting for checks on TASK-845' }
  const board: Task[] = [holder, waiting]
  const project = { id: 'project', name: 'Runtime changes' } as Project
  const self = { id: 'studio', name: 'Studio' }
  const sparky: SparkyDesk = Object.assign(Object.create(SparkyDesk.prototype), {
    ctx: {
      projects: { board: () => board }, nodes: { self: () => self, list: () => [], builderWait: () => undefined },
      bots: { get: () => undefined }, get: () => undefined, oplog: { changedAt: () => new Map() },
    },
  })
  const stalled = () => sparky.snapshot(project).groups.flatMap(group => group.items).find(item => item.name === 'Merge turn stalled')
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 1)
  try {
    expect(mergeStallForBoard([holder], now + 1)).toBeUndefined()
    expect(mergeStallForBoard(board, now - 1)).toBeUndefined()
    expect(mergeStallForBoard(board, now + 1)?.text).toMatch(/^1 approved task has been waiting for the merge turn since .*\. No merge recorded\. TASK-850 holds the merge turn on Omarchy\.$/)
    expect(stalled()).toMatchObject({ reason: expect.stringContaining('TASK-850 holds the merge turn on Omarchy.'), personAction: 'Check the project merge turn.' })
    board.push({ ...approved('TASK-848', 'studio', start), status: 'Done', mergeRequest: { state: 'merged', mergedAt: now - 60_000 } } as Task)
    expect(mergeStallForBoard(board, now + 1)).toBeUndefined()
    expect(stalled()).toBeUndefined()
  } finally { clock.mockRestore() }
})
