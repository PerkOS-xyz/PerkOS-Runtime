import { expect, it, vi } from 'vitest'
import { buildSuiteMinutes, checkBudget, checkLoad, findCheckComputer, recentSuiteTimes, typicalCheckTime } from '../src/main/core/merge-check-computer'
import type { Log } from '../src/main/core/log'
import { MergeTurnWaitExpired, withMergeTurn, type MergeTurnHolder, type MergeTurnStore } from '../src/main/core/merge-turn'
import type { NodeLoad, Task } from '../src/shared/contract'
import { formatMergeTurnWait, mergeTurnLine } from '../src/shared/merges'
import { mergeAgainAfter, MERGE_TURN_RETRY_MS } from '../src/shared/review-exits'

function load(cpuBusy: number, agents = 0): NodeLoad {
  return { series: [], latest: {
    at: Date.now(), cpuBusy, loadAverage: [1, 1, 1], cores: 8, memoryUsedBytes: 0, memoryFreePercent: 50,
    work: { agents, checks: 0, reviews: 0, merges: 0, queued: 0 },
  } }
}

it('picks the fastest free computer and ignores busy, overloaded and older peers', async () => {
  const reports = new Map([
    ['busy', { load: load(10, 2), typicalMs: 10_000 }],
    ['overloaded', { load: load(99), typicalMs: 5_000 }],
    ['slower', { load: load(30), typicalMs: 80_000 }],
    ['fast', { load: load(15), typicalMs: 40_000 }],
  ])
  const local = { id: 'local', name: 'Local', cpuBusy: 20, typicalMs: 100_000 }
  const probe = async (id: string) => {
    const report = reports.get(id)
    if (!report) throw new Error('Unknown call')
    const cpuBusy = checkLoad(report.load)
    return cpuBusy === undefined ? undefined : { name: id, cpuBusy, typicalMs: report.typicalMs }
  }
  expect((await findCheckComputer(Promise.resolve(local), [...reports.keys(), 'old'], probe))?.id).toBe('fast')
  expect(await findCheckComputer(Promise.resolve(local), ['old'], probe)).toEqual(local)
})

it('gives recent suites a margin inside the project cap', async () => {
  const entry = (taskId: string, durationMs: number, data = {}) => ({
    taskId, data: { tree: 'tree', kind: 'merge', status: 'passed', durationMs, ...data },
  })
  const query = vi.fn(async () => ({ entries: [
    entry('recent', 20_000), entry('recent', 60_000),
    entry('previous', 90_000), entry('old', 70_000),
    entry('failed', 800_000, { status: 'failed' }), entry('reused', 1, { reused: true }),
  ] }))
  const typical = await typicalCheckTime({ query } as unknown as Log, 'project')
  expect(query).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'project', eventPrefix: 'check.finished' }))
  expect(typical).toBe(80_000)
  expect(checkBudget(typical, 5)).toBe(120_000)
  expect(checkBudget(500_000, 5)).toBe(300_000)
  expect(checkBudget(3_600_000, 60)).toBeLessThan(3_600_000)
})

it('sets the build suite limit from recent runs on this computer', async () => {
  const minute = 60_000
  const entry = (minutes: number, data = {}) => ({ data: {
    kind: 'build', label: 'Tests', command: 'npm test', status: 'passed', durationMs: minutes * minute, ...data,
  } })
  const query = vi.fn(async () => ({ entries: [
    entry(2, { reused: true }), entry(3, { status: 'failed', setupError: 'Error: Cannot find package' }),
    entry(20, { status: 'skipped', timedOut: true }), entry(1, { label: 'Typecheck' }),
    entry(23), entry(24, { kind: 'merge' }), entry(29), entry(1, { command: 'pnpm test' }),
    entry(2, { ownFailedFiles: [] }),
  ] }))
  const { typicalMs, stoppedMs } = await recentSuiteTimes({ query } as unknown as Log, 'project', 'npm test')
  expect(typicalMs).toBe(24 * minute)
  expect(stoppedMs).toBe(20 * minute)
  expect(buildSuiteMinutes(typicalMs, 20)).toBe(36)
  expect(buildSuiteMinutes(undefined, 20)).toBe(20)
  expect(buildSuiteMinutes(55 * minute, 20)).toBe(60)
})

it('excludes a whole suite when any of its checks was reused', async () => {
  const entry = (taskId: string, tree: string, durationMs: number, reused = false) => ({
    taskId, data: { tree, kind: 'merge', status: 'passed', durationMs, reused },
  })
  const query = vi.fn(async () => ({ entries: [
    entry('recent', 'mixed-tree', 2_000),
    entry('recent', 'mixed-tree', 0, true),
    entry('recent', 'mixed-tree', 3_000),
    entry('recent', 'fresh-tree', 90_000),
    entry('previous', 'mixed-tree', 70_000),
  ] }))
  expect(await typicalCheckTime({ query } as unknown as Log, 'project')).toBe(90_000)
})

it('keeps the turn in whole milliseconds when past check times carry a fraction', async () => {
  // A check time read from the journal, such as 243633 ms, gives a limit of 365449.5 ms.
  expect(checkBudget(243_633, 60)).toBe(365_450)
  expect(Number.isInteger(checkBudget(5902.976844999939, 60))).toBe(true)
  const store: MergeTurnStore = {
    take: vi.fn(async expiresAt => ({ lease: { version: 'turn', expiresAt } })),
    release: vi.fn(async () => {}),
  }
  const journal = vi.fn()
  const deadlines: Array<number | undefined> = []
  const merged = await withMergeTurn(store, new AbortController().signal, () => {}, vi.fn(), journal,
    async turn => { deadlines.push(turn?.expiresAt); return 'merged' },
    { prepare: async () => ({ computer: 'Studio', limitMs: 365_449.5 }) })
  expect(merged).toBe('merged')
  expect(Number.isInteger(vi.mocked(store.take).mock.calls[0]?.[0])).toBe(true)
  expect(deadlines.map(Number.isInteger)).toEqual([true])
  // The turn is given back: a fraction once made this step throw and left the turn taken.
  expect(store.release).toHaveBeenCalledOnce()
  expect(journal.mock.calls.map(([event]) => event)).toEqual(['merge.turn_taken', 'merge.turn_released'])
})

it('releases an overlong turn and preserves the holder and waiting card notices', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] })
  try {
    const started = Date.now()
    const lease = { version: 'first', expiresAt: started + 2_000 }
    let held = false
    const holder: MergeTurnHolder = { code: 'TASK-403', startedAt: started }
    const store: MergeTurnStore = {
      take: vi.fn(async (expiresAt, _signal, observed) => {
        if (held) { observed?.(holder); return undefined }
        held = true
        return { lease: expiresAt === lease.expiresAt ? lease : { version: 'next', expiresAt } }
      }),
      release: vi.fn(async () => { held = false }),
    }
    const task = { dispatchState: 'awaiting_merge', approvedHead: 'approved' } as Task
    const setHolding = (reviewNotice: string) => { task.reviewNotice = reviewNotice }
    const abort = new AbortController()
    const first = withMergeTurn(store, abort.signal, () => {}, setHolding, vi.fn(),
      () => new Promise(() => {}), { prepare: async () => ({ computer: 'Omarchy', limitMs: 2_000 }) })
    const rejected = expect(first).rejects.toBeInstanceOf(MergeTurnWaitExpired)
    await vi.advanceTimersByTimeAsync(1_100)
    expect(held).toBe(true)
    const waiting = { ...task, mergeRequest: { state: 'merging' } } as Task
    const stopWaiting = new AbortController()
    const queued = withMergeTurn(store, stopWaiting.signal, () => {}, (reason, wait) => {
      waiting.mergeRequest!.reason = reason
      waiting.mergeTurnWait = wait
    },
      vi.fn(), async () => 'queued', { prepare: async () => ({ computer: 'Studio', limitMs: 2_000 }) })
    const cancelled = expect(queued).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(0)
    expect(mergeTurnLine(waiting)).toBe('Waiting for the project merge turn (held by TASK-403).')
    expect(waiting.mergeTurnWait).toEqual({ since: started + 1_100, holder: 'TASK-403', holderSince: started })
    expect(formatMergeTurnWait(mergeTurnLine(waiting), waiting.mergeTurnWait, Date.now()))
      .toBe('Waiting for the project merge turn for 0s (held by TASK-403 for 1s).')
    stopWaiting.abort()
    await cancelled
    await vi.advanceTimersByTimeAsync(750)
    await rejected
    expect(store.release).toHaveBeenCalledWith(lease, expect.any(AbortSignal))
    expect(held).toBe(false)
    expect(mergeTurnLine(task)).toMatch(/Omarchy exceeded the project merge turn limit after 1s/)
    expect(mergeAgainAfter(task.reviewNotice, 0)).toBe(MERGE_TURN_RETRY_MS)
    expect(task.approvedHead).toBe('approved')
    const next = withMergeTurn(store, abort.signal, () => {}, vi.fn(), vi.fn(), async () => 'next')
    await expect(next).resolves.toBe('next')
  } finally {
    vi.useRealTimers()
  }
})
