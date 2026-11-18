import { doneToday } from '../src/shared/board-stats'
import { expect, it } from 'vitest'
import { boardStats, statLines, took } from '../src/shared/board-stats'

const hour = 60 * 60_000
const review = (state: string) => ({ id: state, projectId: 'p', taskId: 't', round: 1, agentId: 'r', agentName: 'Reviewer', nodeId: 'n', nodeName: 'PerkOS', state, note: '', createdAt: 1, source: 's' }) as never
const done = (ms: number, reviews: unknown[] = [review('approved')]) => ({ status: 'Done' as const, createdAt: 1_000, updatedAt: 9 * hour, mergeRequest: { id: 'm', head: 'h', pr: 'p', summary: '', state: 'merged', reason: '', mergedAt: 1_000 + ms }, reviews: reviews as never[] })

it('says how long anything takes the way a person does', () => {
  expect(took(20_000)).toBe('1 min')
  expect(took(40 * 60_000)).toBe('40 min')
  expect(took(2 * hour)).toBe('2 h')
  expect(took(3 * hour + 20 * 60_000)).toBe('3 h 20 min')
  expect(took(72 * hour)).toBe('3 days')
})

it('counts a cycle from its board: what is done, how long it took and how the reviews went', () => {
  const tasks = [
    done(hour),
    done(2 * hour, [review('sent back'), review('failed'), review('approved')]),
    done(5 * hour, [review('sent back'), review('sent back'), review('approved')]),
    // Done by hand, without a review or a merge: its time is the last thing written on it.
    { status: 'Done' as const, createdAt: 1_000, updatedAt: 1_000 + 30 * 60_000 },
    { status: 'Review' as const, createdAt: 1_000, updatedAt: 2_000, reviews: [review('asked the person')] as never[] },
    { status: 'Backlog' as const, createdAt: 1_000, updatedAt: 2_000 },
  ]
  const stats = boardStats(tasks)
  expect(stats).toEqual({ tasks: 6, done: 4, typical: hour, firstTime: 1, reviewed: 3, reviews: { approved: 3, sentBack: 3, askedYou: 1, failed: 1 } })
  expect(statLines(stats)).toEqual([
    '4 of 6 tasks are Done.',
    'Half of the finished tasks took 1 h or less from added to Done.',
    '1 of 3 reviewed tasks was approved on the first review.',
    '8 reviews: 3 approved, 3 sent back, 1 asked you to look, 1 could not finish.',
  ])
})

it('says little about a cycle with nothing to count', () => {
  expect(statLines(boardStats([]))).toEqual(['No tasks in this cycle yet.'])
  expect(statLines(boardStats([{ status: 'Backlog', createdAt: 1, updatedAt: 1 }]))).toEqual(['0 of 1 task is Done.'])
})

it('counts only tasks that reached Done since local midnight', () => {
  const midnight = new Date(2026, 10, 17).getTime()
  expect(doneToday([
    { status: 'Done', statusAt: midnight - 1 },
    { status: 'Done', statusAt: midnight },
    { status: 'Done', statusAt: midnight + 1 },
    { status: 'Done' },
    { status: 'Done', statusAt: midnight + 3 },
    { status: 'Review', statusAt: midnight + 1 },
  ], midnight + 2)).toBe(2)
})
