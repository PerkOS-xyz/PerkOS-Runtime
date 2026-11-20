import { expect, it } from 'vitest'
import { computerProblems } from '../src/shared/computer-watch'
import type { NodeLoadSample, NodeView, Task } from '../src/shared/contract'

const now = 100 * 60_000
const self = { id: 'self', name: 'Desk', versionDate: '2026-01-01', keepLatest: true, behindSince: now - 60 * 60_000 }
const node: NodeView = { id: 'other', name: 'Studio', state: 'offline', lastSeenAt: now - 9 * 60_000, versionDate: '2026-02-01', linkedAt: 0, url: '', queued: [] }
const tasks = [{ id: 'task', ownerNode: 'other', status: 'In progress', code: 'TASK-12' }] as Task[]

it('waits ten minutes and requires open work, naming its task codes', () => {
  expect(computerProblems(self, [node], [tasks], {}, now)).toEqual([])
  const offline = { ...node, lastSeenAt: now - 10 * 60_000 }
  expect(computerProblems(self, [offline], [tasks], {}, now)).toEqual([expect.objectContaining({ kind: 'offline', text: expect.stringContaining('TASK-12') })])
  expect(computerProblems(self, [offline], [[]], {}, now)).toEqual([])
})

it.each([
  [{ keepLatest: false }, 'off'],
  [{ updateError: 'failed to build' }, 'failed'],
  [{ updateBlocked: 'not on main' as const }, 'blocked'],
  [{ behindSince: now - 90 * 60_000 }, 'overdue'],
])('explains why this computer is behind: %s', (status, cause) => {
  expect(computerProblems({ ...self, ...status }, [node], [], {}, now)).toEqual([expect.objectContaining({ kind: 'behind', cause })])
})

it('stays quiet until an update has been pending for ninety minutes', () => {
  const pending = { ...self, updatingTo: 'new' }
  expect(computerProblems(pending, [node], [], {}, now)).toEqual([])
  expect(computerProblems(pending, [node], [], {}, now + 30 * 60_000)).toEqual([
    expect.objectContaining({ kind: 'behind', cause: 'overdue' }),
  ])
})

it('requires ten continuous minutes above eighty percent', () => {
  const series = Array.from({ length: 301 }, (_, index) => ({
    at: now - 600_000 + index * 2000, cores: 12,
    app: index === 300 ? { cpuPercent: 7.08, memoryBytes: 0 } : { cpuUnit: 'percentOfOneCore', cpuPercent: 85, memoryBytes: 0 },
    work: { agents: 1, checks: 2, reviews: 3, merges: 0, queued: 4 },
  })) as NodeLoadSample[]
  expect(computerProblems(self, [], [], { self: series }, now)).toEqual([
    expect.objectContaining({ kind: 'busy', text: expect.stringMatching(/85 percent of one core.*2 checks/) }),
  ])
  series[150]!.app!.cpuPercent = 79
  expect(computerProblems(self, [], [], { self: series }, now)).toEqual([])
})
