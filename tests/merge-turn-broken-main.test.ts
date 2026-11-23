import { expect, it, vi } from 'vitest'
import type { Task } from '../src/shared/contract'
import type { MergeTurnStore } from '../src/main/core/merge-turn'
import { Work } from '../src/main/core/work'

const failingTest = 'tests/knowledge-sphere.test.jsx'
const failure = `Merge checks failed in tests this task did not change: ${failingTest}`

function approved(number: number, approvalBy: Task['approvalBy'] = 'reviewer'): Task {
  return {
    id: String(number), code: `TASK-${number}`, name: `Task ${number}`, prompt: '', priority: 'Medium',
    projectId: 'project', status: 'Review', dispatchState: 'awaiting_merge', approvalBy,
    createdAt: number, updatedAt: number,
    reviewedAt: number, approvedHead: `head-${number}`, pushRepo: 'owner/repo',
    pr: `https://github.com/owner/repo/pull/${number}`,
  }
}

function setup(board: Task[], paths: Record<string, string[]> = {}) {
  const notices = new Map<string, Record<string, unknown>>()
  const notify = vi.fn((_project: string, text: string, _action: unknown, key: string) => {
    notices.set(key, { ...notices.get(key), key, text })
  })
  const turns: string[] = []
  const release = vi.fn(async () => {})
  const changedAt = new Map<string, string>()
  const work: Work = Object.assign(Object.create(Work.prototype), {
    ctx: {
      get: (name: string) => name === 'coordinator' ? { notify } : undefined,
      projects: { board: () => board, project: () => ({}), task: (id: string) => board.find(task => task.id === id) },
      nodes: { self: () => ({ id: 'self', name: 'Self' }) },
      oplog: {
        changedAt: () => changedAt,
        list: () => [...notices].map(([id, fields]) => ({ id, fields })),
        write: (_scope: string, kind: string, id: string, fields: Record<string, unknown>) => {
          if (kind === 'task') {
            const task = board.find(task => task.id === id)
            if (task) task.mergeTurn = fields.mergeTurn as Task['mergeTurn'] ?? undefined
            return
          }
          notices.set(id, { ...notices.get(id), ...fields })
        },
      },
    },
    github: vi.fn(async (args: string[]) => JSON.stringify(
      (paths[args[1]!.split('/')[4]!] ?? []).map(filename => ({ filename })),
    )),
    mergeTurnStore: (_repo: string, _project: string, code: string): MergeTurnStore => ({
      take: async expiresAt => {
        turns.push(code)
        return { lease: { version: code, expiresAt } }
      },
      release,
    }),
    mergeCheckStops: new Map(),
    mergeLineHolder: new Map(), waitingForMergeTurn: new Set(), mergeWaitNotifications: new Map(),
    workFinished: () => {},
    mergeCheckComputer: async () => undefined,
    recentMergeCheckTime: async () => undefined,
  })
  return { work, release, turns, notices, changedAt }
}

it('releases the lease and leaves approval order immediately when only untouched tests failed', async () => {
  const holder = approved(616)
  const next = approved(620)
  const { work, release } = setup([holder, next])
  await expect(work['inMergeLine'](holder, async options => {
    await options.runAttempt!(async () => {}, () => {})
    expect(release).toHaveBeenCalledOnce()
    options.waitingToRetry!(failure + '. Retrying in 10 minutes.')
    throw new Error('The merge should have returned to the board scheduler')
  })).rejects.toThrow(failure)

  holder.reviewNotice = failure
  expect(work['earlierMerge'](next, next.reviewedAt!)).toBeUndefined()
  expect(work['mergeCheckStops'].size).toBe(0)
})

it('gives the next lease to the repair and keeps one project notice as more tasks report the failure', async () => {
  const holder = { ...approved(616), reviewNotice: failure }
  const next = approved(620)
  const repair = approved(649, 'person')
  const board = [holder, next]
  const { work, turns, notices, changedAt } = setup(board, { '649': [failingTest] })
  changedAt.set(holder.id, new Date().toISOString())

  await work['refreshBrokenMain']('project', board)
  expect([...notices.values()]).toEqual([expect.objectContaining({ text: expect.stringContaining('No approved task') })])
  board.push(repair)
  const alsoBlocked = approved(650, 'person')
  alsoBlocked.mergeRequest = {
    id: 'blocked', head: alsoBlocked.approvedHead!, pr: alsoBlocked.pr!, summary: '',
    state: 'blocked', reason: failure, blockedAt: Date.now(),
  }
  board.push(alsoBlocked)
  await work['refreshBrokenMain']('project', board)

  expect(work['earlierMerge'](next, next.reviewedAt!)).toBe(repair)
  expect(work['earlierMerge'](repair, repair.reviewedAt!)).toBeUndefined()
  await expect(work['inMergeLine'](repair, options => options.runAttempt!(
    async () => 'Merged by Self', () => {},
  ))).resolves.toBe('Merged by Self')
  expect(turns).toEqual(['TASK-649'])
  expect([...notices.values()]).toEqual([expect.objectContaining({
    text: expect.stringMatching(/tests\/knowledge-sphere\.test\.jsx.*TASK-649/),
  })])

  Object.assign(repair, { status: 'Done', statusAt: Date.now(), mergeChecks: { pr: repair.pr, passed: 1 } })
  await work['refreshBrokenMain']('project', board)
  expect(work['earlierMerge'](next, next.reviewedAt!)).toBeUndefined()
  expect([...notices.values()]).toEqual([expect.objectContaining({ ok: true })])
  await expect(work['inMergeLine'](next, options => options.runAttempt!(
    async () => 'Merged by Self', () => {},
  ))).resolves.toBe('Merged by Self')
  expect(turns).toEqual(['TASK-649', 'TASK-620'])
})
