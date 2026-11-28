import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Coordinator } from '../src/main/core/coordinator'
import { Health } from '../src/main/core/health'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Roster } from '../src/main/core/roster'
import { Runtimes } from '../src/main/core/runtimes'
import { Work } from '../src/main/core/work'
import { computerProblems } from '../src/shared/computer-watch'
import type { NodeLoadSample, NodeView, Task } from '../src/shared/contract'
import { sharedData } from './shared-data'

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

it('reports a linked computer’s last update failure until its error clears', () => {
  const linked = { ...node, versionDate: self.versionDate }
  const failed = { ...linked, updateError: 'HTTP 401\r\nMore details' }
  expect(computerProblems(self, [failed], [], {}, now)).toEqual([expect.objectContaining({
    kind: 'update-failed', nodeId: node.id,
    text: 'The last update on Studio failed: HTTP 401. Open Nodes on that computer and update it there.',
  })])
  expect(computerProblems(self, [linked], [], {}, now)).toEqual([])
})

it('shows one update failure notice for this computer even when it is behind', () => {
  expect(computerProblems({ ...self, updateError: 'No space left on device' }, [node], [], {}, now)).toEqual([
    expect.objectContaining({ kind: 'update-failed', nodeId: self.id, text: expect.stringContaining('No space left on device') }),
  ])
})

function diskSample(diskFreeBytes: number, at = now): NodeLoadSample {
  return {
    at, diskFreeBytes, cores: 12, cpuBusy: 0, loadAverage: [0, 0, 0], memoryUsedBytes: 0, memoryFreePercent: 100,
    work: { agents: 0, checks: 0, reviews: 0, merges: 0, queued: 0 },
  }
}

it('reports the latest disk reading only when it is below 5 GB', () => {
  const samples = { self: [diskSample(5_000_000_000)], other: [diskSample(6_000_000_000, now - 2000), diskSample(4_200_000_000)] }
  expect(computerProblems(self, [node], [], samples, now)).toEqual([expect.objectContaining({
    kind: 'low-disk', nodeId: node.id,
    text: 'Studio has 4.2 GB of free disk space. An update needs more free space.',
  })])
  samples.other.push(diskSample(6_000_000_000, now + 2000))
  expect(computerProblems(self, [node], [], samples, now + 2000)).toEqual([])
})

it('keeps peer warnings open on a project without peer-owned work until recovery is reported', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-computer-watch-'))
  const ctx = new Context()
  try {
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    await ctx.plugin(Chats, { dataDir })
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    await ctx.plugin(Work, { dataDir })
    await ctx.plugin(Roster)
    await ctx.plugin(Coordinator)
    await ctx.plugin(Health, { dataDir, everyMs: 0 })
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Desk project', goal: '' })
    const open = () => ctx.coordinator.messages(project.id).filter(message => message.ok !== true)
    const peer: NodeView = { ...node, state: 'online', updateError: 'HTTP 401\nMore details' }
    const nodes = vi.spyOn(ctx.nodes, 'list').mockReturnValue([peer])
    const low = diskSample(4_200_000_000)
    const load = vi.spyOn(ctx.nodes, 'call').mockResolvedValue({ latest: low, series: [low] })
    await ctx.health.watchComputers(now)
    expect(open().map(message => message.text)).toEqual(expect.arrayContaining([
      expect.stringContaining('Studio failed: HTTP 401'), expect.stringContaining('Studio has 4.2 GB'),
    ]))
    expect(open()).toHaveLength(2)
    const diskNotice = open().find(message => message.text.includes('4.2 GB'))!.id

    const lower = diskSample(3_700_000_000, now + 60_000)
    load.mockResolvedValue({ latest: lower, series: [low, lower] })
    await ctx.health.watchComputers(now + 60_000)
    expect(open()).toHaveLength(2)
    expect(open()).toContainEqual(expect.objectContaining({ id: diskNotice, text: expect.stringContaining('3.7 GB') }))

    nodes.mockReturnValue([{ ...peer, state: 'offline' }])
    await ctx.health.watchComputers(now + 120_000)
    expect(open()).toHaveLength(2)
    expect((await ctx.health.report(Date.now() + 3 * 60 * 60_000)).problems.map(problem => problem.over)).toEqual([false, false])

    nodes.mockReturnValue([{ ...node, state: 'online' }])
    await ctx.health.watchComputers(now + 180_000)
    expect(open().map(message => message.id)).toEqual([diskNotice])

    const free = diskSample(6_000_000_000, now + 240_000)
    load.mockResolvedValue({ latest: free, series: [lower, free] })
    await ctx.health.watchComputers(now + 240_000)
    expect(open()).toEqual([])
  } finally {
    await ctx.fiber.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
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
