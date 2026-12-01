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
import { AppMemoryWatch, computerProblems, diskLevel } from '../src/shared/computer-watch'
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
    at, diskFreeBytes, diskTotalBytes: 200e9, cores: 12, cpuBusy: 0, loadAverage: [0, 0, 0], memoryUsedBytes: 0, memoryFreePercent: 100,
    work: { agents: 0, checks: 0, reviews: 0, merges: 0, queued: 0 },
  }
}

it.each([
  [30, 200, undefined], [29, 100, 'warning'], [35, 250, 'warning'],
  [10, 200, 'warning'], [9, 50, 'critical'], [22, 500, 'critical'],
  [22, undefined, 'warning'], [9, undefined, 'critical'],
])('uses either available bytes or percentage at %s of %s GB', (free, total, level) => {
  expect(diskLevel({
    diskFreeBytes: free * 1e9, ...(total === undefined ? {} : { diskTotalBytes: total * 1e9 }),
  })).toBe(level)
})

const minuteMs = 60_000
const toMiB = (gb: number): number => gb * 1_000_000_000 / 1024 ** 2

it('stays quiet for healthy app memory and readings exactly at the limits', () => {
  const watch = new AppMemoryWatch()
  for (let minute = 0; minute <= 40; minute++) {
    watch.observe(now + minute * minuteMs, { window: toMiB(0.6), main: toMiB(1.8) })
    expect(watch.read(now + minute * minuteMs).warnings).toEqual([])
  }
  for (let minute = 41; minute <= 46; minute++) {
    watch.observe(now + minute * minuteMs, { window: toMiB(1.5), main: toMiB(2.5) })
    expect(watch.read(now + minute * minuteMs).warnings).toEqual([])
  }
})

it.each([
  ['window', 1.6, 1.5],
  ['main', 2.6, 2.5],
] as const)('warns once the %s process has been above its limit for five minutes', (process, high, limit) => {
  const watch = new AppMemoryWatch()
  const reading = { window: toMiB(0.6), main: toMiB(1.8), [process]: toMiB(high) }
  for (let minute = 0; minute < 5; minute++) {
    watch.observe(now + minute * minuteMs, reading)
    expect(watch.read(now + minute * minuteMs).warnings).toEqual([])
  }
  expect(watch.read(now + 5 * minuteMs).warnings).toEqual([])
  watch.observe(now + 5 * minuteMs, reading)
  expect(watch.read(now + 5 * minuteMs).warnings).toEqual([{ process, gb: high, reason: 'high' }])
  watch.observe(now + 6 * minuteMs, { ...reading, [process]: toMiB(limit) })
  const recovered = watch.read(now + 6 * minuteMs)
  expect(recovered.warnings).toEqual([])
  expect(recovered.recovered).toContain(process)
})

it('warns after 30 minutes of growth and clears after a drop', () => {
  const watch = new AppMemoryWatch()
  const at = (minute: number) => now + minute * minuteMs
  for (let minute = 0; minute < 30; minute++) {
    watch.observe(at(minute), { window: toMiB(0.3 + minute * 0.02), main: toMiB(1.8) })
    expect(watch.read(at(minute)).warnings).toEqual([])
  }
  watch.observe(at(30), { window: toMiB(0.9), main: toMiB(1.8) })
  expect(computerProblems(self, [], [], {}, at(30), watch.read(at(30)).warnings, 'Sparky PM')).toEqual([{
    kind: 'app-memory', nodeId: self.id, cause: 'window',
    text: 'The window process on Desk is using 0.90 GB of memory. The open view was Sparky PM. Its memory grew for 30 minutes without a drop.',
  }])
  watch.observe(at(31), { window: toMiB(0.9), main: toMiB(1.8) })
  expect(watch.read(at(31)).warnings).toHaveLength(1)
  watch.observe(at(32), { window: toMiB(0.8), main: toMiB(1.8) })
  expect(watch.read(at(32)).warnings).toEqual([])
  expect(watch.read(at(32)).recovered).toContain('window')
})

it('clears a main process growth warning on a drop before the high limit has held for five minutes', () => {
  const watch = new AppMemoryWatch()
  for (let minute = 0; minute <= 30; minute++) {
    watch.observe(now + minute * minuteMs, { window: undefined, main: toMiB(1.1 + minute * 0.05) })
  }
  expect(watch.read(now + 30 * minuteMs).warnings).toEqual([{ process: 'main', gb: 2.6, reason: 'growth' }])
  watch.observe(now + 31 * minuteMs, { window: undefined, main: toMiB(2.55) })
  expect(watch.read(now + 31 * minuteMs)).toEqual({ warnings: [], recovered: ['main'] })
})

it('starts growth over after a drop and restarts both streaks across a missing minute', () => {
  const watch = new AppMemoryWatch()
  for (let minute = 0; minute <= 35; minute++) {
    const main = minute < 18 ? 1 + minute * 0.03 : 0.8 + (minute - 18) * 0.03
    const window = minute === 30 ? undefined : toMiB(minute < 28 ? 0.6 : 1.8)
    watch.observe(now + minute * minuteMs, { window, main: toMiB(main) })
    expect(watch.read(now + minute * minuteMs).warnings).toEqual([])
  }
  expect(watch.read(now + 37 * minuteMs)).toEqual({ warnings: [], recovered: [] })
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
    expect(open()).toMatchObject([{ text: expect.stringContaining('Studio failed: HTTP 401') }])
    expect(ctx.health.diskAlerts()).toMatchObject([{ nodeId: peer.id, level: 'critical', text: expect.stringContaining('4.2 GB free') }])

    const lower = diskSample(3_700_000_000, now + 60_000)
    load.mockResolvedValue({ latest: lower, series: [low, lower] })
    await ctx.health.watchComputers(now + 60_000)
    expect(open()).toHaveLength(1)
    expect(ctx.health.diskAlerts()).toMatchObject([{ nodeId: peer.id, text: expect.stringContaining('3.7 GB') }])

    nodes.mockReturnValue([{ ...peer, state: 'offline' }])
    await ctx.health.watchComputers(now + 120_000)
    expect(open()).toHaveLength(1)
    const report = await ctx.health.report(Date.now() + 3 * 60 * 60_000)
    expect(report.problems.map(problem => problem.over)).toEqual([false])
    expect(report.computers).toContainEqual(expect.objectContaining({ nodeId: peer.id, disk: expect.objectContaining({ level: 'critical' }) }))

    nodes.mockReturnValue([{ ...node, state: 'online' }])
    await ctx.health.watchComputers(now + 180_000)
    expect(open()).toEqual([])
    expect(ctx.health.diskAlerts()).toHaveLength(1)

    const free = diskSample(40_000_000_000, now + 240_000)
    load.mockResolvedValue({ latest: free, series: [lower, free] })
    await ctx.health.watchComputers(now + 240_000)
    expect(ctx.health.diskAlerts()).toEqual([])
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
