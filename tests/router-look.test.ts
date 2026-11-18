import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { projectScope, TASK } from '../src/main/core/board'
import { Brakes } from '../src/main/core/brakes'
import { Chats } from '../src/main/core/chats'
import { Log } from '../src/main/core/log'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { Work } from '../src/main/core/work'
import * as router from '../src/main/plugins/router'
import type { NodeView } from '../src/shared/contract'
import { BY_ITSELF } from '../src/shared/initiator'
import type { LogEntry } from '../src/shared/logs'
import { ROUTING_VERSION, type RouterStatus } from '../src/shared/routing'
import { sharedData } from './shared-data'

const remote = 'linked'
const advance = vi.advanceTimersByTimeAsync
let ctx: Context
let dataDir: string
let projectId: string
let entries: LogEntry[]

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-router-look-'))
  ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Brakes)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Work, { dataDir })
  await ctx.plugin(Log, { dataDir })
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  entries = []
  ctx.on('log/entry', entry => { if (entry.event.startsWith('router.')) entries.push(entry) })
  projectId = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Shadow' }).id
  ctx.projects.setAutoRun(projectId, true)
  vi.spyOn(ctx.nodes, 'list').mockReturnValue([
    { id: remote, name: 'Linked', url: '', linkedAt: 0, state: 'online', queued: [] },
    { id: 'offline', name: 'Offline', url: '', linkedAt: 0, state: 'offline', queued: [] },
  ] satisfies NodeView[])
  await ctx.plugin(router)
})

afterEach(async () => {
  await ctx.fiber.dispose()
  vi.useRealTimers()
  vi.restoreAllMocks()
  rmSync(dataDir, { recursive: true, force: true })
})

function chooseRouter() {
  const { id: nodeId, name } = ctx.nodes.self()
  ctx.projects.setRouter(projectId, { nodeId, name })
}

function status(): RouterStatus {
  return {
    version: ROUTING_VERSION, at: Date.now(), nodeId: remote, name: 'Linked',
    stopped: false, updating: false, updatePending: false, takes: true,
    limit: 1, working: 0, queued: 0,
    builders: [{ id: 'free', name: 'Free', runtime: 'fake', free: true }],
    projects: { [projectId]: { folder: true, held: false, builders: ['free'] } },
  }
}

function fullOwner() {
  const read = ctx.router.status.bind(ctx.router)
  return vi.spyOn(ctx.router, 'status').mockImplementation(() => ({ ...read(), limit: 1, working: 1 }))
}

function task(ownerNode = ctx.nodes.self().id, parents?: string[]) {
  return ctx.projects.createTask({ projectId, ownerNode, name: 'Waiting task', ...(parents === undefined ? {} : { parents }) })
}

function lines(event: string) {
  return entries.filter(entry => entry.event === event)
}

it('looks only on the named routing computer for automatic projects', async () => {
  const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => status())
  const local = vi.spyOn(ctx.router, 'status')
  await advance(300)
  ctx.projects.setRouter(projectId, { nodeId: remote, name: 'Linked' })
  await advance(15_000)
  expect(call).not.toHaveBeenCalled()
  chooseRouter()
  ctx.projects.setAutoRun(projectId, false)
  await advance(300)
  expect(local).not.toHaveBeenCalled()
  ctx.projects.setAutoRun(projectId, true)
  await advance(300)
  expect(local).toHaveBeenCalledTimes(1)
  expect(call).toHaveBeenCalledExactlyOnceWith(remote, 'router.status', [], BY_ITSELF)
  expect(ctx.router.overview().projects).toEqual([projectId])
})

it('journals a move once and leaves the board and shared log unchanged over ten looks', async () => {
  chooseRouter()
  const local = fullOwner()
  const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => status())
  const waiting = task()
  const board = structuredClone(ctx.projects.board(projectId))
  const scope = projectScope(projectId)
  const vector = ctx.oplog.vector(scope)
  const write = vi.spyOn(ctx.oplog, 'write')
  await advance(300)
  expect(lines('router.would_move')).toMatchObject([{
    taskId: waiting.id, data: { taskId: waiting.id, from: waiting.ownerNode,
      to: { nodeId: remote, agentId: 'free' }, rule: 'only candidate',
      text: expect.stringContaining('no free slot'), candidates: [{ nodeId: remote, agentId: 'free' }] },
  }])
  await advance(9 * 15_000)
  expect(lines('router.would_move')).toHaveLength(1)
  expect(local).toHaveBeenCalledTimes(10)
  expect(call).toHaveBeenCalledTimes(10)
  expect(ctx.router.overview()).toMatchObject({ lastLook: { ready: 1, unanswered: [] }, decisionsLastHour: 1 })
  expect(ctx.projects.board(projectId)).toEqual(board)
  expect(ctx.oplog.vector(scope)).toEqual(vector)
  expect(write).not.toHaveBeenCalled()
})

it('drops four-second answers, reports the second miss once, and resets on recovery', async () => {
  chooseRouter()
  fullOwner()
  task()
  const late = async () => {
    await new Promise(resolve => setTimeout(resolve, 4_000))
    return status()
  }
  const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(late)
  await advance(3_300)
  expect(ctx.router.overview().lastLook).toMatchObject({ durationMs: 3_000, unanswered: [remote] })
  expect(ctx.router.overview().lastLook?.statuses[remote]).toBeUndefined()
  expect(lines('router.unreachable')).toHaveLength(0)
  await advance(14_710)
  expect(lines('router.unreachable')).toMatchObject([{ data: { nodeId: remote } }])
  await advance(15_000)
  expect(lines('router.unreachable')).toHaveLength(1)
  expect(lines('router.would_move')).toHaveLength(0)
  call.mockImplementationOnce(async () => status())
  await advance(15_000)
  expect(lines('router.would_move')).toHaveLength(1)
  await advance(30_000)
  expect(lines('router.unreachable')).toHaveLength(2)
  await advance(1_000)
})

it.each(['emergency stop', 'moves off'])('skips status and journaling with %s', async gate => {
  chooseRouter()
  const local = fullOwner()
  const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => status())
  task()
  if (gate === 'emergency stop') ctx.brakes.stop()
  else ctx.projects.setRebalanceWaiting(projectId, false)
  await advance(30_000)
  expect(entries).toEqual([])
  expect(call).not.toHaveBeenCalled()
  expect(local).not.toHaveBeenCalled()
})

it('journals a review hold with counts once', async () => {
  chooseRouter()
  ctx.projects.setReviewLimit(projectId, 1)
  ctx.projects.record(task().id, { status: 'Review' })
  task()
  const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => status())
  await advance(30_000)
  expect(entries).toMatchObject([{ event: 'router.held', projectId, data: { held: true, inReview: 1, limit: 1 } }])
  expect(call).not.toHaveBeenCalled()
})

it('coalesces ten board changes in one second', async () => {
  chooseRouter()
  const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => status())
  for (let i = 0; i < 10; i++) {
    task()
    await advance(100)
  }
  expect(call).not.toHaveBeenCalled()
  await advance(4_000)
  expect(call).toHaveBeenCalledTimes(1)
})

it('journals how long a remote task waited after its last parent finished', async () => {
  chooseRouter()
  const parent = task()
  const child = task(remote, [parent.id])
  vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => ({ ...status(), working: 1 }))
  await advance(1_000)
  ctx.projects.record(parent.id, { status: 'Done' })
  await advance(3_000)
  ctx.oplog.write(projectScope(projectId), TASK, child.id, { status: 'In progress', statusAt: Date.now() })
  await advance(3_000)
  expect(lines('router.started')).toMatchObject([{ taskId: child.id, data: { waitedMs: 3_000, wouldMove: false } }])
})

it('journals a kept task only after two minutes and once per reason', async () => {
  chooseRouter()
  const waiting = task(remote)
  vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => status())
  await advance(119_999)
  expect(lines('router.kept')).toHaveLength(0)
  await advance(30_001)
  expect(lines('router.kept')).toMatchObject([{ taskId: waiting.id, data: { reason: 'owner can start it' } }])
})

it('drops decisions from a slow look', async () => {
  chooseRouter()
  task()
  const local = ctx.router.status.bind(ctx.router)
  vi.spyOn(ctx.router, 'status').mockImplementation(() => {
    vi.setSystemTime(Date.now() + 5_001)
    return local()
  })
  vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => status())
  await advance(300)
  expect(entries).toMatchObject([{ event: 'router.slow', data: { durationMs: 5_001 } }])
  expect(ctx.router.overview().lastLook).toBeUndefined()
})
