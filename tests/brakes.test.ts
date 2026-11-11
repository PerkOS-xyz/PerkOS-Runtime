import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { Brakes, PAUSED } from '../src/main/core/brakes'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Roster } from '../src/main/core/roster'
import { Runtimes } from '../src/main/core/runtimes'
import { Work } from '../src/main/core/work'
import { reviewExit } from '../src/shared/review-exits'
import { sharedData } from './shared-data'

const machines: Array<{ ctx: Context; dir: string }> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const { ctx, dir } of machines.splice(0)) { await ctx.fiber.dispose(); rmSync(dir, { recursive: true, force: true }) }
})

async function machine(): Promise<Context> {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-brakes-'))
  const ctx = new Context()
  machines.push({ ctx, dir })
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir: dir })
  await ctx.plugin(Bots, { dataDir: dir })
  await ctx.plugin(Chats, { dataDir: dir })
  await sharedData(ctx, dir)
  await ctx.plugin(Brakes)
  await ctx.plugin(Projects, { dataDir: dir })
  await ctx.plugin(Work, { dataDir: dir, github: async () => { throw new Error('Fake GitHub: unexpected call') } })
  await ctx.plugin(Roster)
  return ctx
}

function board(ctx: Context) {
  const agent = ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'builtin', model: '', instructions: '' })
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Project', goal: '' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Change', prompt: 'x', agentId: agent.id })
  return { project, task }
}

it('stops everything, refuses to start work, and says who stopped it', async () => {
  const ctx = await machine(); const { task } = board(ctx)
  const changed = vi.fn()
  ctx.on('brakes/changed', changed)
  const stopAll = vi.spyOn(ctx.work, 'stopAll')
  expect(ctx.brakes.state()).toEqual({ stopped: false })
  const state = ctx.brakes.stop()
  expect(state).toMatchObject({ stopped: true, by: ctx.nodes.self().name })
  expect(stopAll).toHaveBeenCalledWith(PAUSED)
  expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ stopped: true }))
  expect(() => ctx.work.start(task.id)).toThrow('Everything is stopped. Press Resume first.')
  await expect(ctx.work.approve(task.id)).rejects.toThrow('Everything is stopped')
  expect(ctx.work.repairReview(task.id, { version: 'v', count: 0, done: [], times: [], note: '' })).toBe(false)
})

it('stops when another computer stops everything, through the shared log', async () => {
  const ctx = await machine()
  const stopAll = vi.spyOn(ctx.work, 'stopAll')
  ctx.oplog.write('global', 'control', 'emergency-stop', { stopped: true, by: 'Mac Studio', at: 1 })
  expect(stopAll).toHaveBeenCalledTimes(1)
  expect(ctx.brakes.state()).toEqual({ stopped: true, by: 'Mac Studio', at: 1 })
  // The same stop seen again does not stop twice.
  ctx.oplog.write('global', 'control', 'emergency-stop', { by: 'Mac Studio' })
  expect(stopAll).toHaveBeenCalledTimes(1)
})

it('lets the paused tasks go on after Resume, and only those', async () => {
  const ctx = await machine(); const { project, task } = board(ctx)
  const other = ctx.projects.createTask({ projectId: project.id, name: 'Stopped by the person', prompt: 'x', ownerNode: ctx.nodes.self().id })
  ctx.brakes.stop()
  ctx.projects.record(task.id, { status: 'Backlog', dispatchState: 'held', error: PAUSED })
  ctx.projects.record(other.id, { status: 'Backlog', dispatchState: 'held', error: 'Stopped before it was done.' })
  expect(ctx.brakes.resume()).toMatchObject({ stopped: false })
  expect(ctx.projects.task(task.id)).toMatchObject({ status: 'Backlog' })
  expect(ctx.projects.task(task.id)?.dispatchState).toBeUndefined()
  expect(ctx.projects.task(task.id)?.error).toBeUndefined()
  expect(ctx.projects.task(other.id)?.dispatchState).toBe('held')
  expect(reviewExit(PAUSED).kind).toBe('retry')
})
