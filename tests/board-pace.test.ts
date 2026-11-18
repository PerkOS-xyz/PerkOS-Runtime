import { expect, it } from 'vitest'
import { boardPace, queueSummary, reviewPace, reviewRoundLine, slowCardLine } from '../src/shared/board-pace'
import type { StatFacts } from '../src/shared/stats'

const min = 60_000

it('shows a slow line at 30 minutes or more and strictly above twice a well-sampled typical', () => {
  const samples = Array.from({ length: 5 }, (_, i) => ({
    step: 'task.run_finished' as const, taskId: String(i), projectId: 'p', at: 0, ms: 8 * min,
  }))
  const stats = (n: number): StatFacts => ({
    nodeId: 'local', nodeName: 'PerkOS', from: 0, to: 1, agents: [], projects: [], reviews: [], tasks: [], steps: samples.slice(0, n),
  })
  const task = { status: 'In progress' as const, statusAt: 0 }
  const typical = boardPace([stats(5)], 'p')['In progress']
  expect(slowCardLine(task, typical, 30 * min)).toBe('In progress 30 min, typical 8 min')
  expect(slowCardLine(task, typical, 29 * min)).toBeUndefined()
  expect(slowCardLine(task, 16 * min, 32 * min)).toBeUndefined()
  expect(slowCardLine(task, boardPace([stats(4)], 'p')['In progress'], 60 * min)).toBeUndefined()
  expect(slowCardLine({ status: 'Review' }, typical, 60 * min)).toBeUndefined()
})

it('groups queues by computer and counts only online, idle agents on ready runtimes', () => {
  const task = { status: 'In progress', dispatchState: 'queued', ownerNode: 'studio', agentId: 'queued' } as const
  const tasks = [task, { ...task, ownerNode: 'mini' }, { ...task, dispatchState: 'working' as const, ownerNode: 'here', agentId: 'working' }]
  const ready = { id: 'ready', state: 'ready' }
  const agent = (id: string, runtime = 'ready') => ({ id, runtime })
  const computers = [
    { nodeId: 'here', short: 'PerkOS', local: true, offline: false, agents: [agent('free1'), agent('free2'), agent('working'), agent('other-project'), agent('unready', 'missing')], runtimes: [ready, { id: 'missing', state: 'needs-setup' }] },
    { nodeId: 'studio', short: 'Mac Studio', local: false, offline: false, agents: [agent('queued'), agent('remote-work')], busyAgents: new Set(['remote-work']), runtimes: [ready] },
    { nodeId: 'mini', short: 'Mac mini', local: false, offline: true, agents: [agent('idle')], runtimes: [ready] },
  ]
  expect(queueSummary(tasks, computers, [{ agentId: 'other-project' }])).toEqual({
    first: task, line: '2 queued: Mac Studio 1, Mac mini 1 · PerkOS has 2 free agents',
  })
  expect(queueSummary(tasks, computers.slice(1), [])?.line).toBe('2 queued: Mac Studio 1, Mac mini 1')
  expect(queueSummary(tasks.slice(-1), computers, [])).toBeUndefined()
})

it('shows the review round and cap, and times a round only with both timestamps', () => {
  expect(reviewPace({ reviewRounds: 1, statusAt: 0 }, 54 * min, 70 * min)).toBe('Round 2 of 3 · in Review 1 h 10 min (typical 54 min)')
  expect(reviewPace({ reviewRounds: 3 }, undefined, 70 * min)).toBe('Round 3 of 3')
  const record = { round: 1, agentName: 'Reviewer', nodeName: "Taylor's Mac mini", state: 'sent back' } as const
  const headline = 'Round 1 · Reviewer on Mac mini · sent back'
  expect(reviewRoundLine({ ...record, startedAt: 0, finishedAt: 4 * min })).toBe(`${headline} · 4 min`)
  expect(reviewRoundLine({ ...record, startedAt: 0 })).toBe(headline)
  expect(reviewRoundLine({ ...record, finishedAt: 4 * min })).toBe(headline)
})

it('uses the task’s review round limit when set', () => {
  expect(reviewPace({ reviewRounds: 1, reviewRoundLimit: 4 }, undefined, 70 * min)).toBe('Round 2 of 4')
})
