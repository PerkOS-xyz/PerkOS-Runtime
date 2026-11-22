import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { Log } from '../src/main/core/log'
import { Orgs } from '../src/main/core/orgs'
import { watchOutsideWaits } from '../src/main/core/outside-waits'
import { Projects } from '../src/main/core/projects'
import type { Task } from '../src/shared/contract'
import { waitingFor } from '../src/shared/tasks'
import { sharedData } from './shared-data'

let ctx: Context
let dataDir: string
let endpoint: Task
let task: Task

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-outside-waits-'))
  ctx = new Context()
  await ctx.plugin(Log, { dataDir })
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  const orgId = ctx.orgs.active()
  const api = ctx.projects.create({ orgId, name: 'API' })
  const console = ctx.projects.create({ orgId, name: 'Console' })
  endpoint = ctx.projects.createTask({ projectId: api.id, name: 'Endpoint', status: 'Review' })
  task = ctx.projects.createTask({ projectId: console.id, name: 'Connect', ownerNode: ctx.nodes.self().id,
    outsideWaits: [{ projectId: api.id, task: endpoint.id }] })
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  watchOutsideWaits(ctx)
})

afterEach(async () => {
  await ctx.fiber.dispose()
  vi.useRealTimers()
  rmSync(dataDir, { recursive: true, force: true })
})

const tick = () => vi.advanceTimersByTime(20_000)
const waits = () => ctx.projects.task(task.id, task.projectId)?.outsideWaits
const blockers = () => waitingFor(ctx.projects.board(task.projectId)).get(task.id)

it('refreshes status and journals the last completion once', () => {
  const write = vi.spyOn(ctx.log, 'write')
  const second = ctx.projects.createTask({ projectId: endpoint.projectId, name: 'Docs', status: 'Review' })
  ctx.projects.updateTask(task.id, { outsideWaits: [endpoint, second].map(wait => ({ projectId: wait.projectId, task: wait.id })) })
  const completions = () => write.mock.calls.filter(([, event]) => event === 'task.outside_wait_done')
  ctx.projects.record(endpoint.id, { status: 'Done' })
  tick()
  expect(waits()?.map(wait => wait.status)).toEqual(['Done', 'Review'])
  expect(blockers()).toHaveLength(1)
  expect(completions()).toEqual([])
  ctx.projects.record(second.id, { status: 'Done' })
  tick()
  tick()
  expect(blockers()).toEqual([])
  expect(completions()).toEqual([['info', 'task.outside_wait_done', expect.objectContaining({
    taskId: task.id, data: { label: `API ${second.code}` },
  })]])
})

it.each(['deleted task', 'missing project', 'remote owner', 'completed waiter'] as const)('refreshes waits with a %s', scenario => {
  if (scenario === 'deleted task') ctx.projects.removeTask(endpoint.id)
  else if (scenario === 'missing project') ctx.projects.remove(endpoint.projectId)
  else {
    ctx.oplog.write(`project:${task.projectId}`, 'task', task.id, scenario === 'remote owner' ? { ownerNode: 'peer' } : { status: 'Done' })
    ctx.projects.record(endpoint.id, { status: 'Done' })
  }
  const write = vi.spyOn(ctx.oplog, 'write')
  tick()
  expect(waits()?.[0]?.status).toBe(scenario === 'deleted task' ? undefined : scenario === 'missing project' ? 'unknown' : 'Review')
  if (scenario === 'missing project') expect(blockers()).toHaveLength(1)
  if (scenario === 'deleted task') expect(blockers()).toEqual([])
  if (scenario === 'remote owner' || scenario === 'completed waiter') expect(write).not.toHaveBeenCalled()
})
