import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Coordinator } from '../src/main/core/coordinator'
import { Log } from '../src/main/core/log'
import { Orgs } from '../src/main/core/orgs'
import { watchOutsideWaits } from '../src/main/core/outside-waits'
import { Projects } from '../src/main/core/projects'
import { PARENT_STUCK_MS, Repair } from '../src/main/core/repair'
import { Roster } from '../src/main/core/roster'
import { Runtimes } from '../src/main/core/runtimes'
import { Work } from '../src/main/core/work'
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
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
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
  // A peer on an earlier version can delete a task without consulting its waiters.
  if (scenario === 'deleted task') ctx.oplog.write(`project:${endpoint.projectId}`, 'task', endpoint.id, { deleted: true })
  else if (scenario === 'missing project') ctx.projects.remove(endpoint.projectId)
  else {
    ctx.oplog.write(`project:${task.projectId}`, 'task', task.id, scenario === 'remote owner' ? { ownerNode: 'peer' } : { status: 'Done' })
    ctx.projects.record(endpoint.id, { status: 'Done' })
  }
  const write = vi.spyOn(ctx.oplog, 'write')
  tick()
  expect(waits()?.[0]?.status).toBe(scenario === 'deleted task' || scenario === 'missing project' ? 'unknown' : 'Review')
  if (scenario === 'deleted task') expect(waits()?.[0]?.blockedBy).toBe('deleted')
  if (scenario === 'missing project' || scenario === 'deleted task') expect(blockers()).toHaveLength(1)
  if (scenario === 'remote owner' || scenario === 'completed waiter') expect(write).not.toHaveBeenCalled()
})

it('keeps a wait on closed work and lets the person remove it', () => {
  ctx.projects.record(endpoint.id, { status: 'Done', completion: { kind: 'closed-without-merge' } })
  tick()
  expect(waits()?.[0]).toMatchObject({ status: 'unknown', blockedBy: 'closed-without-merge' })
  expect(blockers()).toHaveLength(1)
  ctx.projects.updateTask(task.id, { outsideWaits: [] })
  tick()
  expect(blockers()).toEqual([])
})

it('asks the person about a cross-project stop from the waiting task’s owner and settles the question when it ends', async () => {
  await ctx.plugin(Runtimes)
  await ctx.plugin(Chats, { dataDir })
  await ctx.plugin(Work, { dataDir })
  await ctx.plugin(Roster)
  await ctx.plugin(Coordinator)
  await ctx.plugin(Repair, { everyMs: 0 })
  const peer = ctx.projects.createTask({ projectId: task.projectId, name: 'Peer task', outsideWaits: [{ projectId: endpoint.projectId, task: endpoint.id }] })
  ctx.oplog.write(`project:${peer.projectId}`, 'task', peer.id, { ownerNode: 'peer' })
  const open = () => ctx.coordinator.messages(task.projectId).filter(message => message.kind === 'question' && message.ok !== true)
  const start = Date.now()
  ctx.projects.record(endpoint.id, { status: 'Backlog', dispatchState: 'held', error: 'API needs an agent' })
  vi.setSystemTime(start + PARENT_STUCK_MS - 1)
  await ctx.repair.pass()
  expect(open()).toEqual([])

  vi.setSystemTime(start + PARENT_STUCK_MS)
  expect(waits()?.[0]?.status).toBe('Review')
  await ctx.repair.pass()
  expect(open()).toEqual([expect.objectContaining({
    to: 'person', taskId: task.id, text: expect.stringContaining(`API ${endpoint.code}`), detail: expect.stringContaining('remove this dependency'),
  })])
  const [question] = open()
  await ctx.repair.pass()
  expect(open().map(message => message.id)).toEqual([question?.id])
  ctx.projects.record(endpoint.id, { dispatchState: null, error: null })
  await ctx.repair.pass()
  expect(open()).toEqual([])
  expect(ctx.coordinator.messages(task.projectId).find(message => message.id === question?.id)?.ok).toBe(true)
})
