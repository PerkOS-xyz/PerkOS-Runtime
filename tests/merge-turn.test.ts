// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { CheckLine, checkLine } from '../src/main/core/check-line'
import { MERGE_MEMORY_NOTICE, MERGE_TURN_POLL_MS, MergeTurnDeferred, withMergeTurn } from '../src/main/core/merge-turn'
import { Work } from '../src/main/core/work'
import { MergeStallWatch, mergeStallForBoard } from '../src/main/merge-stall'
import { SparkyDesk } from '../src/main/core/sparky-desk'
// @ts-expect-error The Node test tsconfig has no JSX setting. Vitest loads the renderer component.
import { ProjectBoard } from '../src/renderer/src/work/ProjectBoard'
import type { Project, Task } from '../src/shared/contract'
import { formatMergeTurnWait } from '../src/shared/merges'
import { isMergeTurnWaiting, MERGE_RUNNING, MERGE_TURN_COOLING, MERGE_TURN_LOW_DISK, MERGE_TURN_MEMORY, MERGE_TURN_RETRY_MS, reviewExit } from '../src/shared/review-exits'

const approved = (code: string, ownerNode: string, at: number): Task => ({
  id: code, code, name: code, ownerNode, projectId: 'project', status: 'Review', dispatchState: 'awaiting_merge',
  approvalBy: 'reviewer', approvedHead: 'head', reviewedAt: at, createdAt: at, updatedAt: at, priority: 'Medium',
  prompt: '', pushRepo: 'team/project',
})

it('waits outside the project turn on a busy computer while another computer merges', async () => {
  const first = approved('TASK-850', 'omarchy', 1)
  // Person approval on the merger: a reviewer approval on its owner checks with a linked computer before the turn.
  const second = { ...approved('TASK-849', 'studio', 2), approvalBy: 'person' as const }
  const board = [first, second]
  const peer = { id: 'workshop', name: 'Workshop', cpuBusy: 0, reserve: true }
  const project = { id: 'project', folder: '/project', merger: { nodeId: 'studio' } }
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
    await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith(expect.stringContaining('Omarchy (waiting for checks on TASK-845)'), { since: expect.any(Number) }))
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

it.each(['the checks start', 'the merge finishes'])('keeps the turn under pressure once %s', async moment => {
  vi.useFakeTimers()
  try {
    let hold: string | undefined
    const store = { take: vi.fn(async expiresAt => ({ lease: { version: 'turn', expiresAt } })), release: vi.fn(async () => {}) }
    const ended = vi.fn()
    const result = withMergeTurn(store, new AbortController().signal, () => {}, () => {}, () => {}, async turn => {
      const work = async () => {
        hold = MERGE_MEMORY_NOTICE
        await new Promise(resolve => setTimeout(resolve, 3 * MERGE_TURN_POLL_MS))
        expect(turn?.signal.aborted).toBe(false)
        turn?.assertHeld()
        return 'merged'
      }
      if (moment === 'the checks start') return turn!.runCheck!(work)
      turn?.stopHolds?.()
      return work()
    }, { prepare: async () => ({
      computer: 'Omarchy', limitMs: 15 * 60_000, holdReason: () => hold, holdsEnded: ended,
      runCheck: <T>(checks: (slot: { workers: number }) => Promise<T>) => checks({ workers: 1 }),
    }) })
    await vi.advanceTimersByTimeAsync(3 * MERGE_TURN_POLL_MS)
    await expect(result).resolves.toBe('merged')
    expect(ended).toHaveBeenCalledOnce()
    expect(store.release).toHaveBeenCalledOnce()
  } finally { vi.useRealTimers() }
})

const linkedComputers = (reserve: boolean, answer: string | undefined) => {
  const task = { ...approved('TASK-859', 'studio', 1), approvalBy: 'person' as const }
  const board = [task]
  const peer = { id: 'workshop', name: 'Workshop', cpuBusy: 0, ...(reserve ? { reserve: true } : {}) }
  const take = vi.fn(async (expiresAt: number) => ({ lease: { version: 'turn', expiresAt } }))
  const release = vi.fn(async () => {})
  const call = vi.fn(async (_id: string, method: string, args: unknown[]) => {
    if (method === 'tasks.mergeCheckComputer') return peer
    if (args[3]) return answer
    // A computer on the previous version answers a reservation with nothing.
    if (typeof args[2] === 'number' && args[2] < 0) return reserve ? 'running' : undefined
    return undefined
  })
  const oplog = { write: vi.fn() }
  const work: Work = Object.assign(Object.create(Work.prototype), {
    ctx: {
      nodes: { self: () => ({ id: 'studio', name: 'Studio' }), list: () => [{ ...peer, state: 'online' }], call },
      projects: { board: () => board, task: (taskId: string) => board.find(card => card.id === taskId), project: () => ({ id: 'project', folder: '/project', merger: { nodeId: 'studio' } }) },
      oplog, get: () => undefined,
    },
    mergeLineHolder: new Map(), mergeCheckStops: new Map(), waitingForMergeTurn: new Set(), mergeWaitNotifications: new Map(),
    workFinished: vi.fn(), mergeOptions: () => ({}), mergeCheckComputer: async () => undefined,
    recentMergeCheckTime: async () => undefined, mergeTurnStore: () => ({ take, release }),
  })
  const input = { base: 'a'.repeat(40), head: 'b'.repeat(40), tree: 'c'.repeat(40), full: false }
  const check = () => work['inMergeLine'](task, options => options.runAttempt!(turn => options.peerChecks!(input, turn), () => {}))
  return { task, work, call, take, oplog, check }
}

it('runs merge checks on this computer after they failed on a linked computer under the turn', async () => {
  const previous = checkLine.setting
  checkLine.choose(1)
  try {
    const { task, work, call, check } = linkedComputers(true, 'checks-failed')
    await expect(check()).rejects.toMatchObject({ held: false, message: expect.stringContaining('Merge checks failed on Workshop.') })
    expect(call).toHaveBeenCalledWith('workshop', 'tasks.peerMergeCheck', [task.id, expect.any(String), expect.any(Number), expect.anything()], expect.anything())
    call.mockClear()
    // The retry skips the computer whose checks failed and runs them here, which reports the failure.
    await expect(check()).resolves.toBe(false)
    expect(call.mock.calls.filter(([id]) => id === 'workshop')).toEqual([])
    expect(work['mergeCheckSkips']?.has(task.id)).toBe(false)
  } finally { checkLine.choose(previous) }
})

it.each(['failed', 'passed', undefined])('runs merge checks on this computer without counting a stall after a reserved linked computer answers %s', async answer => {
  const previous = checkLine.setting
  checkLine.choose(1)
  try {
    const { task, work, call, check } = linkedComputers(true, answer)
    await expect(check()).rejects.toMatchObject({ held: false, counts: false, message: expect.stringContaining('Merge checks could not run on Workshop.') })
    call.mockClear()
    // The retry picks this computer, not the same linked computer again.
    await expect(check()).resolves.toBe(false)
    expect(call.mock.calls.filter(([id]) => id === 'workshop')).toEqual([])
    expect(work['mergeCheckSkips']?.has(task.id)).toBe(false)
  } finally { checkLine.choose(previous) }
})

it('counts pressure on a reserved linked computer as a stall', async () => {
  const { check } = linkedComputers(true, 'pressure')
  await expect(check()).rejects.toMatchObject({ held: true, computer: 'Workshop', message: expect.stringContaining('Waiting for merge checks on Workshop.') })
})

it('falls back from an unreserved computer that only sends a passing verdict and records the holder', async () => {
  const { task, call, take, oplog, check } = linkedComputers(false, 'passed')
  await expect(check()).resolves.toBe(false)
  expect(take).toHaveBeenCalledOnce()
  expect(call.mock.calls.some(([, method, args]) => method === 'tasks.peerMergeCheck' && (args as number[])[2]! < 0)).toBe(false)
  expect(call).toHaveBeenCalledWith('workshop', 'tasks.peerMergeCheck', [task.id, expect.any(String), expect.any(Number), expect.anything()], expect.anything())
  expect(oplog.write).toHaveBeenCalledWith(expect.anything(), expect.anything(), task.id, { mergeTurn: expect.objectContaining({ computer: 'Studio' }) })
})

it('takes the turn for a checked merge without a free check line and rechecks only in a free slot', async () => {
  const task = approved('TASK-859', 'studio', 1)
  const take = vi.fn(async (expiresAt: number) => ({ lease: { version: 'turn', expiresAt } }))
  const work: Work = Object.assign(Object.create(Work.prototype), {
    ctx: {
      nodes: { self: () => ({ id: 'studio', name: 'Studio' }), list: () => [], call: vi.fn() },
      projects: { board: () => [task], task: () => task, project: () => ({ id: 'project', folder: '/project' }) },
      oplog: { write: vi.fn() }, get: () => undefined,
    },
    mergeLineHolder: new Map(), mergeCheckStops: new Map(), waitingForMergeTurn: new Set(), mergeWaitNotifications: new Map(),
    workFinished: vi.fn(), mergeOptions: () => ({}), mergeCheckComputer: async () => undefined,
    recentMergeCheckTime: async () => undefined, mergeTurnStore: () => ({ take, release: async () => {} }),
  })
  const previous = checkLine.setting
  checkLine.choose(1)
  let free!: () => void
  const busy = checkLine.run({ code: 'TASK-845', kind: 'build' }, () => new Promise<void>(resolve => { free = resolve }))
  try {
    const result = await work['inMergeLine'](task, options => options.runAttempt!(async turn => {
      await expect(turn!.runCheck!(async () => 'rechecked')).rejects.toThrow(MergeTurnDeferred)
      return 'merged'
    }, () => {}, undefined, false, undefined, undefined, false, true))
    expect(result).toBe('merged')
    expect(take).toHaveBeenCalledOnce()
  } finally {
    free()
    await busy
    checkLine.choose(previous)
  }
})

it('stops checks for a linked computer under pressure only before they start', () => {
  let pressure: object | undefined
  const work: Work = Object.assign(Object.create(Work.prototype), { ctx: { get: () => pressure }, peerMergeJobs: new Map() })
  const job = (started: boolean, reserved = false) => ({ stop: new AbortController(), result: 'running', merge: true, started, ...(reserved && { progress: 0 }) })
  const waiting = job(false), running = job(true), reserved = job(false, true)
  work['peerMergeJobs'].set(JSON.stringify(['coordinator', 'waiting']), waiting as never)
  work['peerMergeJobs'].set(JSON.stringify(['coordinator', 'running']), running as never)
  work['peerMergeJobs'].set(JSON.stringify(['coordinator', 'reserved']), reserved as never)
  pressure = { thermalPressure: true }
  expect(work.peerMergeCheck('coordinator', 'TASK-859', 'running', Date.now() + 60_000)).toBe('running')
  expect(running.stop.signal.aborted).toBe(false)
  expect(work.peerMergeCheck('coordinator', 'TASK-859', 'waiting', Date.now() + 60_000)).toBeUndefined()
  expect(waiting.stop.signal.aborted).toBe(true)
  // A caller that reserved learns it was pressure, so it counts the stall instead of moving the checks.
  expect(work.peerMergeCheck('coordinator', 'TASK-859', 'reserved', Date.now() + 60_000)).toBe('pressure')
  expect(reserved.stop.signal.aborted).toBe(true)
  pressure = undefined
  expect(work.peerMergeCheck('coordinator', 'TASK-859', 'reserved', Date.now() + 60_000)).toBe('pressure')
})

it('does not count a recheck that waits for a busy check line as an overrun', async () => {
  const task = approved('TASK-859', 'studio', 1)
  const work: Work = Object.assign(Object.create(Work.prototype), {
    ctx: {
      nodes: { self: () => ({ id: 'studio', name: 'Studio' }), list: () => [], call: vi.fn() },
      projects: { board: () => [task], task: () => task, project: () => ({ id: 'project', folder: '/project' }) },
      oplog: { write: vi.fn() }, get: () => undefined,
    },
    mergeLineHolder: new Map(), mergeCheckStops: new Map(), waitingForMergeTurn: new Set(), mergeWaitNotifications: new Map(),
    workFinished: vi.fn(), mergeOptions: () => ({}), mergeCheckComputer: async () => undefined,
    recentMergeCheckTime: async () => undefined,
    mergeTurnStore: () => ({ take: async (expiresAt: number) => ({ lease: { version: 'turn', expiresAt } }), release: async () => {} }),
  })
  const previous = checkLine.setting
  checkLine.choose(1)
  let free!: () => void
  const busy = checkLine.run({ code: 'TASK-845', kind: 'build' }, () => new Promise<void>(resolve => { free = resolve }))
  try {
    await expect(work['inMergeLine'](task, options => options.runAttempt!(turn => turn!.runCheck!(async () => 'rechecked'),
      () => {}, undefined, false, undefined, undefined, false, true))).rejects.toMatchObject({ counts: false, held: false })
  } finally {
    free()
    await busy
    checkLine.choose(previous)
  }
})

const since = Date.parse('2026-11-30T12:00:00Z')
const pr = 'https://github.com/a/b/pull/42'
const project: Project = {
  id: 'project', orgId: 'org', name: 'Board', goal: '', review: 'person', mergeAfterApproval: true,
  merger: { nodeId: 'studio', agentId: 'merger', name: 'Studio' }, createdAt: since, updatedAt: since,
}
const waiting: Task = {
  id: 'waiting', projectId: project.id, name: 'Waiting task', code: 'TASK-806', prompt: '', priority: 'Medium',
  status: 'Review', dispatchState: 'awaiting_merge', approvalBy: 'person', pr, approvedHead: 'head', createdAt: since, updatedAt: since,
  mergeApproval: { at: since },
  mergeRequest: { id: 'request', head: 'head', pr, state: 'merging', summary: '',
    reason: 'Waiting for the project merge turn (held by TASK-868).' },
  mergeTurnWait: { since, holder: 'TASK-868', holderSince: since - 60_000 },
}
const holder: Task = {
  id: 'holder', projectId: project.id, name: 'Holding task', code: 'TASK-868', prompt: '', priority: 'Medium',
  status: 'Review', dispatchState: 'awaiting_merge', createdAt: since, updatedAt: since,
  mergeTurn: { startedAt: since - 60_000, expiresAt: since + 600_000, computer: 'Studio' },
}

it.each(['full', 'compact'])('updates elapsed time on the %s board and in the dialog without a board update', async density => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  vi.setSystemTime(since + 172_000)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('perkos', { projects: { list: async () => [project] },
    coordination: { get: async () => ({ messages: [] }) }, onEvent: () => () => {} })
  const node = document.body.appendChild(document.createElement('div'))
  const root = createRoot(node)
  try {
    await act(async () => root.render(createElement(ProjectBoard, {
      project, tasks: [waiting, holder], crews: [], agents: [], work: [], open: { version: 1, taskIds: [waiting.id] }, onEdit: () => {},
    })))
    if (density === 'compact') {
      await act(async () => node.querySelector<HTMLButtonElement>('[aria-label="Compact view"]')!.click())
    }
    const card = node.querySelector(density === 'compact' ? '.board-compact-task .board-card-live' : '.merge-approval [role="status"]')
    const dialog = node.querySelector('.task-dialog-actions [role="status"]')
    const before = 'Waiting for the project merge turn for 2m 52s (held by TASK-868 for 3m 52s).'
    expect(card?.textContent).toBe(before)
    const holderLines = [...node.querySelectorAll('.board-card-live')].map(status => status.textContent)
    expect(holderLines.filter(line => line?.startsWith('Merge turn held by TASK-868'))).toEqual([])
    expect(dialog?.textContent).toBe('PerkOS will merge this pull request. ' + before)
    await act(async () => vi.advanceTimersByTimeAsync(3_000))
    const after = 'Waiting for the project merge turn for 2m 55s (held by TASK-868 for 3m 55s).'
    expect(card?.textContent).toBe(after)
    expect(dialog?.textContent).toBe('PerkOS will merge this pull request. ' + after)
  } finally {
    await act(async () => root.unmount())
    node.remove()
    localStorage.clear()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
})

it.each([' while a computer cools.', ' while memory pressure passes.', ' due to low disk space. 2 GB free.'])('shows elapsed time during a machine hold%s', reason => {
  expect(formatMergeTurnWait('Waiting for the project merge turn' + reason, { since }, since + 172_000))
    .toBe('Waiting for the project merge turn for 2m 52s' + reason)
})

it.each([
  waiting,
  { ...waiting, mergeTurnWait: undefined, mergeRequest: { ...waiting.mergeRequest!,
    reason: 'Waiting for the project merge turn for 31m 0s (held by TASK-868 for 32m 0s).' } },
])('classifies saved and legacy waits and detects a stall after a restart', task => {
  const notice = task.mergeRequest!.reason
  expect(isMergeTurnWaiting(notice)).toBe(true)
  expect(MERGE_RUNNING.test(notice)).toBe(true)
  expect(reviewExit(notice)).toMatchObject({ kind: 'none' })
  const now = since + 31 * 60_000
  const watch = new MergeStallWatch()
  watch.observe([task], now)
  expect(watch.current(now)).toMatchObject({ since, text: expect.stringContaining('TASK-868 holds the merge turn.') })
})

it('ignores a mismatched wait timestamp and reads the holder from the notice', () => {
  const now = since + 31 * 60_000
  const task = { ...waiting, mergeApproval: undefined, mergeTurnWait: { since: since - 60_000, holder: 'TASK-999' } }
  const notice = task.mergeRequest!.reason
  expect(formatMergeTurnWait(notice, task.mergeTurnWait, now)).toBe(notice)
  expect(mergeStallForBoard([task], now)).toBeUndefined()
  expect(mergeStallForBoard([{ ...task, mergeApproval: { at: since } }], now))
    .toMatchObject({ since, text: expect.stringContaining('TASK-868 holds the merge turn.') })

  const legacyWait = { ...task, mergeRequest: { ...waiting.mergeRequest!,
    reason: 'Waiting for the project merge turn for 31m 0s (held by TASK-868 for 32m 0s).' } }
  expect(formatMergeTurnWait(legacyWait.mergeRequest.reason, legacyWait.mergeTurnWait, now)).toBe(legacyWait.mergeRequest.reason)
  expect(mergeStallForBoard([legacyWait], now)).toMatchObject({ since, text: expect.stringContaining('TASK-868 holds the merge turn.') })
})

it.each([
  ['cooling', MERGE_TURN_COOLING],
  ['memory', MERGE_TURN_MEMORY],
  ['low-disk', MERGE_TURN_LOW_DISK],
  ['low-disk with a figure', MERGE_TURN_LOW_DISK + ' 2 GB free.'],
])('uses the saved wait timestamp for a %s notice', (_hold, reason) => {
  const task = { ...waiting, mergeApproval: undefined, mergeTurnWait: { since },
    mergeRequest: { ...waiting.mergeRequest!, reason } }
  expect(mergeStallForBoard([task], since + 31 * 60_000)).toMatchObject({ since })
})

it.each([MERGE_TURN_COOLING, MERGE_TURN_MEMORY, MERGE_TURN_LOW_DISK + ' 2 GB free.'])(
  'does not use an earlier holder wait for a legacy machine hold: %s', reason => {
    const now = since + 31 * 60_000
    const task = { ...waiting, mergeApproval: undefined, mergeRequest: { ...waiting.mergeRequest!, reason } }
    expect(formatMergeTurnWait(reason, task.mergeTurnWait, now)).toBe(reason)
    expect(mergeStallForBoard([task], now)).toBeUndefined()
    expect(mergeStallForBoard([{ ...task, mergeApproval: { at: since } }], now)?.text)
      .toContain('The merge turn cannot be read.')
  },
)
