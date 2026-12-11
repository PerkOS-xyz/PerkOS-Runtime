import { ProjectChat } from '../src/main/core/project-chat'
import { AutoUpdate } from '../src/main/core/auto-update'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { COMMAND_REFUSAL_MS } from '../src/shared/command-status'
import type { Task } from '../src/shared/contract'
import { runAgentAccess } from '../src/main/core/agent-access'
import { Bots } from '../src/main/core/bots'
import { Brakes } from '../src/main/core/brakes'
import { Chats } from '../src/main/core/chats'
import { MIGRATIONS, openDatabase, transactor } from '../src/main/core/db'
import { Health } from '../src/main/core/health'
import { Log } from '../src/main/core/log'
import { OpLog } from '../src/main/core/oplog'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { createApi } from '../src/main/api'
import { BY_ITSELF } from '../src/shared/initiator'
import { listenBoard } from '../src/main/core/board-queue'
import type { BotRuntime, RuntimeChatRequest } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { Scheduler, SHARED_CATCH_UP_MS, SHARED_HOLD_NOTICE, waitingFor } from '../src/main/core/scheduler'
import { ACCESS_CHECK_RETRY_MS, pickByName, Work } from '../src/main/core/work'
import * as router from '../src/main/plugins/router'
import { projectWithCheckout, sharedData, testCheckout } from './shared-data'

// Each case opens its own on-disk services while other checks can compete for I/O.
vi.setConfig({ testTimeout: 30_000, expect: { poll: { timeout: 5_000 } } })

let dataDir: string
/** How the fake agents answer; a test changes it. */
let answer: (request: RuntimeChatRequest, task: string) => Promise<string>
/** Each task name as its agent took it, in order. */
let took: string[]
const releases = new Map<string, () => void>()

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-scheduler-'))
  took = []
  releases.clear()
  // By default an agent works until the test lets it finish, or it is stopped.
  answer = async (request, task) => working(request, task)
})

/** An agent at work until the test releases it; stopping it ends the run, as a real runtime does. */
async function working(request: RuntimeChatRequest, task: string): Promise<string> {
  return new Promise((resolve, reject) => {
    releases.set(task, () => resolve(`${task}: done.`))
    request.signal?.addEventListener('abort', () => reject(new Error('Stopped.')), { once: true })
  })
}

/** Wait for this run to leave Work, even if its agent immediately takes another task. */
function finishRun(ctx: Context, task: Task): Promise<void> {
  return new Promise(resolve => {
    const off = ctx.on('work/changed', work => {
      if (work.some(run => run.taskId === task.id)) return
      off()
      resolve()
    })
    releases.get(task.name)!()
  })
}

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true })
})

const fake: BotRuntime = {
  id: 'fake',
  status: async () => ({ id: 'fake', label: 'Fake', where: 'In the test', local: true, state: 'ready', detail: 'Ready.', models: ['m'], defaultModel: 'm', actions: [] }),
  async *chat(request) {
    const prompt = request.messages.at(-1)?.content ?? ''
    const task = prompt.split('\n').find(line => line.startsWith('Your task:'))?.replace('Your task: ', '') ?? 'pick'
    took.push(task)
    yield { type: 'text', delta: await answer(request, task) }
  },
}

async function core(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Work, { github: async () => { throw new Error('Fake GitHub: unexpected call') }, dataDir, builderSpacingMs: 0 })
  ctx.work.setBuilderLimit(8)
  await ctx.plugin(Scheduler)
  ctx.effect(() => ctx.runtimes.add(fake))
  return ctx
}

const agent = { role: 'developer', runtime: 'fake', model: '', instructions: '' }

it('holds shared starts at five minutes and rereads ownership before starting again', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const ctx = await core()
  try {
    const peer = { id: 'peer', name: 'Peer', url: '', state: 'online' as const, linkedAt: Date.now(), queued: [] }
    const links = vi.spyOn(ctx.nodes, 'list').mockReturnValue([peer])
    ctx.emit('nodes/changed', links())
    const orgId = ctx.orgs.active()
    const shared = projectWithCheckout(ctx, dataDir, { orgId, name: 'Shared board' })
    const local = ctx.projects.create({ orgId, name: 'On this computer' })
    ctx.projects.setFolder(local.id, testCheckout(dataDir, join(dataDir, 'local-checkout')))
    ctx.projects.setRouter(shared.id, { nodeId: peer.id, name: peer.name, moves: false })
    const localBuilder = ctx.bots.create({ ...agent, name: 'Local builder' })
    const sharedBuilder = ctx.bots.create({ ...agent, name: 'Shared builder' })
    const assignment = { projectId: shared.id, agentId: sharedBuilder.id }
    const takenOver = ctx.projects.createTask({ ...assignment, name: 'Taken over' })
    const stillOwned = ctx.projects.createTask({ ...assignment, name: 'Still owned' })
    const localTask = ctx.projects.createTask({ projectId: local.id, agentId: localBuilder.id, name: 'Local task' })
    const refresh = vi.fn<Context['oplogSync']['refreshProject']>().mockResolvedValue(undefined)
    ctx.provide('oplogSync', { refreshProject: refresh })

    links.mockReturnValue([{ ...peer, state: 'offline' }])
    ctx.emit('nodes/changed', links())
    vi.setSystemTime(Date.now() + 299_999)
    expect(ctx.scheduler.sharedStartsHeld(ctx.projects.project(shared.id)!)).toBe(false)
    vi.setSystemTime(Date.now() + 1)
    ctx.projects.setAutoRun(shared.id, true)
    ctx.projects.setAutoRun(local.id, true)
    expect(await ctx.scheduler.look()).toEqual([localTask.id])
    expect(ctx.work.states().map(run => run.taskId)).toEqual([localTask.id])
    expect(refresh).not.toHaveBeenCalled()

    links.mockReturnValue([peer])
    ctx.emit('nodes/changed', links())
    expect(await ctx.scheduler.look()).toEqual([])
    expect(refresh).toHaveBeenCalledWith(shared.id)
    expect(ctx.scheduler.sharedStartsHeld(ctx.projects.project(shared.id)!)).toBe(true)

    refresh.mockImplementation(async () => {
      ctx.projects.reassign(takenOver.id, { ownerNode: peer.id, ownerName: peer.name })
      return peer.id
    })
    await ctx.scheduler.look()
    await expect.poll(() => took).toContain(stillOwned.name)
    expect(took).not.toContain(takenOver.name)
    expect(ctx.projects.task(takenOver.id)).toMatchObject({ status: 'Backlog', ownerNode: peer.id })
  } finally {
    await ctx.fiber.dispose()
    vi.useRealTimers()
  }
})

it('waits for the project record on a returning incoming-only link', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const ctx = await core()
  const peer = 'incoming'
  const api = createApi(ctx, { local: false, peer, asking: BY_ITSELF, pickFolder: async () => undefined, openExternal: async () => {} })
  try {
    ctx.emit('nodes/event', peer, { type: 'activity/link', online: true })
    const board = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Shared board' })
    ctx.projects.setRouter(board.id, { nodeId: peer, name: 'Incoming computer', moves: false })
    const bot = ctx.bots.create({ ...agent, name: 'Builder' })
    const waiting = ctx.projects.createTask({ projectId: board.id, agentId: bot.id, name: 'Waiting task' })
    const scope = 'project:' + board.id
    ctx.emit('nodes/event', peer, { type: 'activity/link', online: false })
    vi.setSystemTime(Date.now() + 300_000)
    ctx.projects.setAutoRun(board.id, true)
    ctx.emit('nodes/event', peer, { type: 'activity/link', online: true })
    const cursor = { ...ctx.oplog.vector(scope), [peer]: 2 }
    api.handlers['oplog.since']!(scope, cursor)
    const change = { scope, node: peer, entity: 'note', entityId: 'peer-note', value: 'Read from peer', at: new Date().toISOString(), base: null }
    api.handlers['oplog.apply']!(scope, [{ ...change, id: 'peer-1', seq: 1, lamport: 1, field: 'title' }])
    expect(await ctx.scheduler.look()).toEqual([])
    expect(ctx.work.states()).toEqual([])

    api.handlers['oplog.apply']!(scope, [{ ...change, id: 'peer-2', seq: 2, lamport: 2, field: 'text' }])
    expect(await ctx.scheduler.look()).toEqual([waiting.id])
  } finally {
    api.dispose()
    await ctx.fiber.dispose()
    vi.useRealTimers()
  }
})

/** A shared board whose only link was down for five minutes and is now back, with the hold in place. */
async function heldSharedBoard(ctx: Context) {
  await ctx.plugin(Log, { dataDir })
  const peer = { id: 'peer', name: 'Peer', url: '', state: 'online' as const, linkedAt: Date.now(), queued: [] }
  const links = vi.spyOn(ctx.nodes, 'list').mockReturnValue([peer])
  ctx.emit('nodes/changed', links())
  const board = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Shared board' })
  ctx.projects.setRouter(board.id, { nodeId: peer.id, name: peer.name, moves: false })
  const bot = ctx.bots.create({ ...agent, name: 'Builder' })
  const waiting = ctx.projects.createTask({ projectId: board.id, agentId: bot.id, name: 'Waiting task' })
  const refresh = vi.fn<Context['oplogSync']['refreshProject']>().mockResolvedValue(undefined)
  ctx.provide('oplogSync', { refreshProject: refresh })
  links.mockReturnValue([{ ...peer, state: 'offline' }])
  ctx.emit('nodes/changed', links())
  vi.setSystemTime(Date.now() + 300_000)
  ctx.projects.setAutoRun(board.id, true)
  expect(await ctx.scheduler.look()).toEqual([])
  links.mockReturnValue([peer])
  ctx.emit('nodes/changed', links())
  expect(await ctx.scheduler.look()).toEqual([])
  expect(ctx.projects.task(waiting.id)?.waitNotice).toBe(SHARED_HOLD_NOTICE)
  const journal = async () => (await ctx.log.query({ projectId: board.id, eventPrefix: 'scheduler.shared' })).entries
    .map(entry => ({ event: entry.event, reason: (entry.data as { reason?: string } | undefined)?.reason })).reverse()
  return { board, waiting, refresh, journal }
}

it('releases a shared hold when every online link refuses to share the project log', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const ctx = await core()
  try {
    const { board, waiting, refresh, journal } = await heldSharedBoard(ctx)
    expect(refresh).toHaveBeenCalledWith(board.id)
    expect(ctx.scheduler.sharedStartsHeld(ctx.projects.project(board.id)!)).toBe(true)

    refresh.mockResolvedValue(false)
    await ctx.scheduler.look()
    await expect.poll(() => took).toContain(waiting.name)
    expect(ctx.scheduler.sharedStartsHeld(ctx.projects.project(board.id)!)).toBe(false)
    expect(ctx.projects.task(waiting.id)?.waitNotice).toBeUndefined()
    expect(await journal()).toEqual([
      { event: 'scheduler.shared_hold', reason: 'no link up for 5 minutes' },
      { event: 'scheduler.shared_released', reason: 'no link shares this project' },
    ])
  } finally {
    await ctx.fiber.dispose()
    vi.useRealTimers()
  }
})

it('releases a shared hold that still waits ten minutes after a link came back', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const ctx = await core()
  try {
    const { board, waiting, journal } = await heldSharedBoard(ctx)
    vi.setSystemTime(Date.now() + SHARED_CATCH_UP_MS - 1)
    expect(await ctx.scheduler.look()).toEqual([])
    expect(ctx.scheduler.sharedStartsHeld(ctx.projects.project(board.id)!)).toBe(true)

    vi.setSystemTime(Date.now() + 1)
    expect(await ctx.scheduler.look()).toEqual([waiting.id])
    expect(ctx.projects.task(waiting.id)?.waitNotice).toBeUndefined()
    expect(await journal()).toEqual([
      { event: 'scheduler.shared_hold', reason: 'no link up for 5 minutes' },
      { event: 'scheduler.shared_released', reason: 'catch-up timed out' },
    ])
  } finally {
    await ctx.fiber.dispose()
    vi.useRealTimers()
  }
})

it('holds new builds, reviews and merge checks until free disk space returns', async () => {
  const ctx = await core()
  const reason = 'Low disk space: 8.0 GB free (4.0%)'
  let diskHold: string | undefined = reason
  ctx.provide('nodeLoad', { get diskHold() { return diskHold }, read: () => ({ series: [], latest: null }) })
  try {
    const bot = ctx.bots.create({ ...agent, name: 'Builder' })
    const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Low disk' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Wait for space', agentId: bot.id })
    ctx.projects.setAutoRun(project.id, true)

    expect(ctx.work.builderStatus()).toMatchObject({ limit: 0, hold: { kind: 'disk', reason } })
    expect(ctx.work.builderSlots(8, 0)).toBe(0)
    expect(() => ctx.work.start(task.id)).toThrow(reason)
    await expect(ctx.work.reviewAnswer(bot.id, 'Review')).rejects.toThrow(reason)
    await expect(ctx.work.mergeDecision(task.id, task.id, true)).rejects.toThrow(reason)
    await expect(ctx.work.mergeCheckComputer(project.id, true)).resolves.toBeUndefined()
    expect(await ctx.scheduler.look()).toEqual([])
    expect(ctx.projects.task(task.id)).toMatchObject({ status: 'Backlog', waitNotice: reason })
    expect(ctx.work.states()).toEqual([])

    diskHold = undefined
    await expect(ctx.work.mergeCheckComputer(project.id, true)).resolves.toMatchObject({ id: ctx.nodes.self().id })
    expect(await ctx.scheduler.look()).toEqual([task.id])
    await expect.poll(() => took).toContain(task.name)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('gathers 500 task writes in two seconds into at most three scheduler wakes', async () => {
  vi.useFakeTimers()
  const ctx = await core()
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Busy board' })
    const scope = 'project:' + project.id
    const taskIds = Array.from({ length: 500 }, (_, index) => 'task-' + index)
    ctx.oplog.writeBatch(scope, taskIds.map((id, index) => ({
      entity: 'task', id, fields: { name: id, status: 'Backlog', createdAt: index + 1 },
    })))
    await vi.advanceTimersByTimeAsync(2_000)
    const look = vi.spyOn(ctx.scheduler, 'look')
    const ids: string[] = []
    listenBoard(ctx, 'scheduler-test', { tasks: true }, 1_000, batch => {
      for (const { changes } of batch) for (const { id } of changes) ids.push(id!)
    })
    for (const id of taskIds) {
      ctx.oplog.write(scope, 'task', id, { waitNotice: 'Waiting for a computer' })
      await vi.advanceTimersByTimeAsync(4)
    }
    await vi.advanceTimersByTimeAsync(1_000)
    expect(look.mock.calls.length).toBeGreaterThan(0)
    expect(look.mock.calls.length).toBeLessThanOrEqual(3)
    expect(ids).toEqual(taskIds)
  } finally {
    await ctx.fiber.dispose()
    vi.useRealTimers()
  }
})

it('shares one snapshot and commits one batch for an 850-task scheduler pass', async () => {
  const ctx = await core()
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Waiting board' })
    const scope = 'project:' + project.id
    ctx.oplog.writeBatch(scope, Array.from({ length: 850 }, (_, index) => ({
      entity: 'task', id: 'waiting-' + index, fields: {
        name: 'Waiting ' + index, status: 'Backlog', createdAt: index + 1, ownerNode: ctx.nodes.self().id,
      },
    })))
    ctx.projects.setAutoRun(project.id, true)
    await ctx.work.reviewTasks()
    vi.spyOn(ctx.work, 'reviewBeforeDispatch').mockResolvedValue()
    const snapshot = vi.spyOn(ctx.projects, 'boardSnapshot')
    const board = vi.spyOn(ctx.projects, 'board')
    const task = vi.spyOn(ctx.projects, 'task')
    const current = vi.spyOn(ctx.projects, 'currentBoardTask')
    const write = vi.spyOn(ctx.oplog, 'writeBatch')
    const notice = vi.fn()
    ctx.on('board/changed', notice)

    expect(await ctx.scheduler.look()).toEqual([])
    expect(snapshot).toHaveBeenCalledOnce()
    expect(board).not.toHaveBeenCalled()
    expect(task).not.toHaveBeenCalled()
    expect(current).not.toHaveBeenCalled()
    expect(write).toHaveBeenCalledOnce()
    expect(write.mock.calls[0]?.[1]).toHaveLength(850)
    expect(notice).toHaveBeenCalledOnce()
    expect(ctx.projects.board(project.id).every(task => task.waitNotice?.includes('has no folder'))).toBe(true)
  } finally { await ctx.fiber.dispose() }
})

it('leaves a task assigned on a blank project waiting until a repository is selected', async () => {
  const ctx = await core()
  try {
    const bot = ctx.bots.create({ ...agent, name: 'Builder' })
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Blank' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Already assigned', agentId: bot.id })
    ctx.projects.setAutoRun(project.id, true)
    expect(await ctx.scheduler.look()).toEqual([])
    expect(ctx.projects.task(task.id)).toMatchObject({
      status: 'Backlog', agentId: bot.id, waitNotice: expect.stringContaining('has no folder for this project yet.'),
    })
    expect(ctx.work.states()).toEqual([])
    ctx.projects.setFolder(project.id, testCheckout(dataDir))
    expect(await ctx.scheduler.look()).toEqual([task.id])
    expect(ctx.projects.task(task.id)?.waitNotice).toBeUndefined()
  } finally { await ctx.fiber.dispose() }
})

it('keeps a queued build waiting if its project folder disappears before launch', async () => {
  const ctx = await core()
  try {
    const bot = ctx.bots.create({ ...agent, name: 'Builder' })
    const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Project' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Queued', agentId: bot.id })
    ctx.work.setBuilderLimit(0)
    ctx.work.start(task.id)
    rmSync(project.folder!, { recursive: true })
    ctx.work.setBuilderLimit(1)
    await expect.poll(() => ctx.projects.task(task.id)?.waitNotice).toContain('has no checked folder for this project')
    expect(ctx.work.states()).toMatchObject([{ taskId: task.id, state: 'queued' }])
    expect(took).toEqual([])
    ctx.projects.setFolder(project.id, testCheckout(dataDir))
    await expect.poll(() => took).toEqual(['Queued'])
  } finally { await ctx.fiber.dispose() }
})

it('runs Plan without a builder slot and waits for the bound builder without picking or moving', async () => {
  const ctx = await core()
  try {
    const planner = ctx.bots.create({ ...agent, name: 'Planner' })
    const builder = ctx.bots.create({ ...agent, name: 'Builder' })
    const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Seat board' })
    const nodeId = ctx.nodes.self().id
    const bind = (builderNode: string, builderId: string) => ctx.oplog.write(`project:${project.id}`, 'project', project.id, {
      boardColumnsEnabled: true,
      desk: { id: 'desk', version: 1, name: 'Desk', descriptor: { columns: [
        { id: 'plan', kind: 'plan', label: 'Plan', seat: 'planner' },
        { id: 'build', kind: 'build', label: 'Build', seat: 'builder' },
        { id: 'review', kind: 'review', label: 'Review', seat: 'reviewer' },
        { id: 'approve', kind: 'approve', label: 'Approve' },
        { id: 'done', kind: 'done', label: 'Done' },
      ] } },
      team: [
        { seat: 'planner', role: 'researcher', agentId: planner.id, agentName: planner.name, nodeId },
        { seat: 'builder', role: 'builder', agentId: builderId, agentName: builder.name, nodeId: builderNode },
      ],
    })
    bind('another-computer', builder.id)
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Seat work', prompt: 'Change the app' })
    const requests: string[] = []
    answer = async request => {
      requests.push(request.bot.id)
      return request.bot.id === planner.id
        ? JSON.stringify({ state: 'accepted', brief: { prompt: 'Update the app', acceptance: 'Run checks', files: ['src/app.ts'] } })
        : 'Build completed.'
    }
    const pick = vi.spyOn(ctx.work, 'pickAgent')
    ctx.work.setBuilderLimit(0)
    expect(await ctx.scheduler.look()).toEqual([])
    ctx.projects.setAutoRun(project.id, true)
    expect(await ctx.scheduler.look()).toEqual([task.id])
    await expect.poll(() => ctx.projects.task(task.id)?.planning?.state).toBe('accepted')
    await ctx.scheduler.look()
    expect(ctx.projects.task(task.id)?.waitNotice).toContain('computer assigned to the builder seat')
    await expect(ctx.work.assignAndStart(task.id)).rejects.toThrow('computer assigned to the builder seat')
    bind(nodeId, 'missing-builder')
    await ctx.scheduler.look()
    expect(ctx.projects.task(task.id)?.waitNotice).toContain('assigned builder is unavailable')
    bind(nodeId, builder.id)
    ctx.oplog.write(`project:${project.id}`, 'task', task.id, {
      ownerNode: nodeId, pin: { nodeId: 'stale-pin', agentId: planner.id }, placement: { at: Date.now() },
    })
    await ctx.scheduler.look()
    expect(ctx.projects.task(task.id)?.waitNotice).toContain('every builder slot is taken')
    expect(ctx.projects.task(task.id)).toMatchObject({ ownerNode: nodeId, pin: { nodeId: 'stale-pin' } })
    expect(ctx.work.builderStatus()).toMatchObject({ running: 0, queued: 0 })
    ctx.work.setBuilderLimit(1)
    await ctx.scheduler.look()
    await expect.poll(() => ctx.projects.task(task.id)?.status).toBe('Review')
    expect(ctx.projects.task(task.id)).toMatchObject({ agentId: builder.id, ownerNode: nodeId })
    expect(ctx.projects.task(task.id)?.pin).toBeUndefined()
    expect(ctx.projects.task(task.id)?.placement).toBeUndefined()
    expect(pick).not.toHaveBeenCalled()
    expect(requests).toEqual([planner.id, builder.id])
  } finally { await ctx.fiber.dispose() }
})

it('starts a received command-denial retry on a board with automatic starts off', async () => {
  const ctx = await core()
  try {
    const bot = ctx.bots.create({ ...agent, name: 'Replacement' })
    ctx.bots.observeCommand(bot.id, 'ran')
    const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Manual board' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Retry', agentId: bot.id })
    ctx.projects.record(task.id, { dispatchState: 'command_retry', commandAttempt: { id: 'on-another-computer', denied: true, ran: false } })
    answer = async () => 'Checked the work.'
    await ctx.scheduler.look()
    await expect.poll(() => ctx.projects.task(task.id)?.status).toBe('Review')
    expect(took).toEqual(['Retry'])
  } finally { await ctx.fiber.dispose() }
})

describe('a board that runs on its own', () => {
  it.each(['pending', 'draining', 'failed', 'off'] as const)('checks updates before dispatch (%s)', async mode => {
    const ctx = await core()
    const bot = ctx.bots.create({ ...agent, name: 'Codex' })
    const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Update first' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Next task', agentId: bot.id })
    ctx.projects.setAutoRun(project.id, true)
    ctx.nodes.updater = new AutoUpdate({
      verifyRelease: async () => undefined,
      port: 0, recoveryLog: join(dataDir, 'recovery.log'), root: dataDir, version: 'old', settleMs: mode === 'draining' ? 0 : undefined, enabled: mode !== 'off', busy: () => true,
      changed: () => {}, relaunch: () => {}, verifiedTree: () => 'abcdef123',
      run: async (_cwd, _command, args) => {
        if (mode === 'off') throw new Error('Disabled updater must not run')
        if (mode === 'failed') throw new Error('Network unavailable')
        if (args[0] === 'branch') return 'main'
        if (args[0] === 'ls-remote') return 'ref: refs/heads/main\tHEAD\nabcdef123\tHEAD'
        if (args[0] === 'rev-parse') return args[1] === 'HEAD' ? 'old' : 'abcdef123'
        return ''
      },
    })
    expect(await ctx.scheduler.look()).toEqual([task.id])
    if (mode === 'draining') expect(ctx.nodes.updater.status.updatingTo).toBe('abcdef1')
    if (mode === 'pending') expect(ctx.nodes.updater?.status.updatePending).toBe(true)
    if (mode === 'failed') expect(ctx.nodes.updater?.status.updateError).toContain('Network unavailable')
    await expect.poll(() => took).toContain('Next task')
    await ctx.fiber.dispose()
  })
  it('starts nothing until the person turns it on, then the ready tasks by priority, one at a time per agent', async () => {
    const ctx = await core()
    const claude = ctx.bots.create({ ...agent, name: 'Claude' })
    const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Launch day' })
    const task = (name: string, priority: Task['priority'] = 'Medium', parents?: string[]): Task => ctx.projects.createTask({ projectId: project.id, name, priority, agentId: claude.id, ...(parents === undefined ? {} : { parents }) })
    const menu = task('Write the menu', 'Low')
    const prices = task('Price the menu', 'High')
    const print = task('Print the menu', 'High', [menu.id, prices.id])
    expect(await ctx.scheduler.look()).toEqual([])
    expect(ctx.projects.project(project.id)?.autoRun).toBeUndefined()

    expect(ctx.projects.setAutoRun(project.id, true).autoRun).toBe(true)
    expect(await ctx.scheduler.look()).toEqual([prices.id])
    await expect.poll(() => took).toEqual(['Price the menu'])
    // Its agent is busy: the next one waits for it.
    expect(await ctx.scheduler.look()).toEqual([])
    releases.get('Price the menu')?.()
    await expect.poll(() => took, { timeout: 5000 }).toEqual(['Price the menu', 'Write the menu'])
    expect(ctx.projects.task(prices.id)?.status).toBe('Review')

    // Printing waits for both: one in Review is not Done yet.
    releases.get('Write the menu')?.()
    await expect.poll(() => ctx.projects.task(menu.id)?.status).toBe('Review')
    expect(waitingFor(ctx.projects.board(project.id)).get(print.id)?.map(each => each.name)).toEqual(['Write the menu', 'Price the menu'])
    await ctx.work.approve(menu.id)
    expect(await ctx.scheduler.look()).toEqual([])
    await ctx.work.approve(prices.id)
    await expect.poll(() => took, { timeout: 5000 }).toContain('Print the menu')
    await ctx.fiber.dispose()
  })

  it('starts no new task while Review is at its limit, except when the person starts one', async () => {
    const ctx = await core()
    const claude = ctx.bots.create({ ...agent, name: 'Claude' })
    const codex = ctx.bots.create({ ...agent, name: 'Codex' })
    const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Launch day' })
    expect(ctx.projects.project(project.id)?.reviewLimit).toBe(5)
    expect(() => ctx.projects.setReviewLimit(project.id, -1)).toThrow()
    expect(() => ctx.projects.setReviewLimit(project.id, 1.5)).toThrow()
    expect(() => ctx.projects.setReviewLimit(project.id, 100)).toThrow()
    expect(ctx.projects.setReviewLimit(project.id, 1).reviewLimit).toBe(1)
    const first = ctx.projects.createTask({ projectId: project.id, name: 'First', priority: 'High', agentId: claude.id })
    ctx.projects.createTask({ projectId: project.id, name: 'Second', agentId: codex.id })
    const third = ctx.projects.createTask({ projectId: project.id, name: 'Third', priority: 'Low', agentId: claude.id })
    ctx.projects.setAutoRun(project.id, true)
    // Both agents are free and Review is empty: two tasks start.
    await expect.poll(() => [...took].sort(), { timeout: 5000 }).toEqual(['First', 'Second'])
    releases.get('First')?.()
    await expect.poll(() => ctx.projects.task(first.id)?.status, { timeout: 5000 }).toBe('Review')

    // Review is full: Claude is free, and Third still waits.
    expect(await ctx.scheduler.look()).toEqual([])
    expect(ctx.projects.task(third.id)?.status).toBe('Backlog')
    expect([...took].sort()).toEqual(['First', 'Second'])

    // The person can still start it by hand.
    ctx.work.start(third.id)
    await expect.poll(() => [...took].sort(), { timeout: 5000 }).toEqual(['First', 'Second', 'Third'])
    ctx.work.stop(third.id)

    // No limit: the board runs as before.
    const fourth = ctx.projects.createTask({ projectId: project.id, name: 'Fourth', agentId: claude.id })
    expect(await ctx.scheduler.look()).toEqual([])
    ctx.projects.setReviewLimit(project.id, 0)
    await expect.poll(() => took, { timeout: 5000 }).toContain('Fourth')
    expect(ctx.projects.task(fourth.id)?.status).toBe('In progress')
    await ctx.fiber.dispose()
  })

  it.each([
    { inReview: 3, awaitingMerge: 2, starts: true },
    { inReview: 0, awaitingMerge: 10, starts: false },
  ])('starts=$starts with $inReview needing review and $awaitingMerge awaiting merge', async ({ inReview, awaitingMerge, starts }) => {
    const ctx = await core()
    try {
      const bot = ctx.bots.create({ ...agent, name: 'Codex' })
      const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Review and merge queues' })
      for (let index = 0; index < inReview + awaitingMerge; index++) {
        const task = ctx.projects.createTask({ projectId: project.id, name: `Finished task ${index}`, agentId: bot.id })
        ctx.projects.record(task.id, { status: 'Review', ...(index >= inReview ? { dispatchState: 'awaiting_merge' } : {}) })
      }
      const next = ctx.projects.createTask({ projectId: project.id, name: 'Next task', agentId: bot.id })
      ctx.projects.setAutoRun(project.id, true)
      expect(await ctx.scheduler.look()).toEqual(starts ? [next.id] : [])
      if (starts) await expect.poll(() => took).toEqual(['Next task'])
      else expect(ctx.projects.task(next.id)?.status).toBe('Backlog')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('journals the person count and limit when automatic starts are held and released', async () => {
    const ctx = await core()
    try {
      await ctx.plugin(Log, { dataDir })
      const bot = ctx.bots.create({ ...agent, name: 'Codex' })
      const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Waiting for the person' })
      ctx.projects.setReviewLimit(project.id, 1)
      const reviewNotice = 'Stopped after 3 reviewer rounds. The person needs to review this task.'
      const tasks = ['First', 'Second'].map(name => {
        const task = ctx.projects.createTask({ projectId: project.id, name, agentId: bot.id })
        ctx.projects.record(task.id, { status: 'Review', reviewNotice })
        return task
      })
      ctx.projects.setAutoRun(project.id, true)
      await ctx.scheduler.look()

      ctx.projects.record(tasks[0]!.id, { status: 'Done' })
      await ctx.scheduler.look()

      const { entries } = await ctx.log.query({ projectId: project.id, eventPrefix: 'scheduler.' })
      expect(entries.find(entry => entry.event === 'scheduler.held')?.data).toMatchObject({ held: true, inReview: 0, waitingForPerson: 2, personLimit: 2 })
      expect(entries.find(entry => entry.event === 'scheduler.released')?.data).toMatchObject({ held: false, inReview: 0, waitingForPerson: 1, personLimit: 2 })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('closes an open review hold at dispose', async () => {
    const ctx = await core()
    await ctx.plugin(Log, { dataDir })
    const log = vi.spyOn(ctx.log, 'write')
    const bot = ctx.bots.create({ ...agent, name: 'Codex' })
    const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Held work' })
    ctx.projects.setReviewLimit(project.id, 1)
    const review = ctx.projects.createTask({ projectId: project.id, name: 'Review', agentId: bot.id })
    const waiting = ctx.projects.createTask({ projectId: project.id, name: 'Waiting', agentId: bot.id })
    ctx.projects.record(review.id, { status: 'Review' })
    ctx.projects.setAutoRun(project.id, true)
    await ctx.scheduler.look()
    expect(log).toHaveBeenCalledWith('info', 'scheduler.held', expect.objectContaining({
      data: expect.objectContaining({ readyHeld: [waiting.code], limit: 1 }),
    }))
    await ctx.fiber.dispose()
    expect(log.mock.calls.filter(([, event]) => event === 'scheduler.released')).toEqual([
      ['info', 'scheduler.released', expect.objectContaining({ data: { heldMs: expect.any(Number), startedNow: [] } })],
    ])
  })

  it('refuses to send a task back while the computer updates, without leaving it half sent back', async () => {
    const ctx = await core()
    const claude = ctx.bots.create({ ...agent, name: 'Claude' })
    const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Launch day' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Menu', agentId: claude.id })
    ctx.projects.record(task.id, { status: 'Review', result: 'Result', reviewNotice: 'Waiting for you.' })
    ctx.nodes.updater = { updating: true, applying: true, beforeWork: async () => true } as never
    expect(() => ctx.work.sendBack(task.id, 'Add the prices.')).toThrow('This computer is updating')
    expect(ctx.projects.task(task.id)).toMatchObject({ status: 'Review', reviewNotice: 'Waiting for you.' })
    expect(ctx.projects.task(task.id)?.feedback).toBeUndefined()
    expect(took).toEqual([])
    // Once it is not updating, the same send back goes through.
    ctx.nodes.updater = undefined
    ctx.work.sendBack(task.id, 'Add the prices.')
    await expect.poll(() => took, { timeout: 5000 }).toEqual(['Menu'])
    expect(ctx.projects.task(task.id)?.feedback).toBe('Add the prices.')
    await ctx.fiber.dispose()
  })

  it('gives the reviewer its rounds again when the person sends a task back or starts it again', async () => {
    const ctx = await core()
    const claude = ctx.bots.create({ ...agent, name: 'Claude' })
    const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Launch day' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Menu', agentId: claude.id })
    const stopped = (): void => { ctx.projects.record(task.id, { status: 'Review', result: 'Result', reviewRounds: 3, reviewNotice: 'Stopped after 3 reviewer rounds. The person needs to review this task.' }) }

    // Sparky or a reviewer sending it back keeps the count: three rounds is the limit of one attempt.
    stopped()
    ctx.work.sendBack(task.id, 'Merge the latest main.')
    expect(ctx.projects.task(task.id)?.reviewRounds).toBe(3)
    await expect.poll(() => took, { timeout: 5000 }).toEqual(['Menu'])
    releases.get('Menu')?.()
    await expect.poll(() => ctx.projects.task(task.id)?.status, { timeout: 5000 }).toBe('Review')

    // The person sending it back starts a new attempt.
    stopped()
    ctx.work.sendBack(task.id, 'Add the prices.', 'person')
    expect(ctx.projects.task(task.id)?.reviewRounds).toBeUndefined()
    await expect.poll(() => took, { timeout: 5000 }).toEqual(['Menu', 'Menu'])
    releases.get('Menu')?.()
    await expect.poll(() => ctx.projects.task(task.id)?.status, { timeout: 5000 }).toBe('Review')

    // So does the person starting it by hand.
    ctx.projects.record(task.id, { status: 'Backlog', reviewRounds: 3 })
    await ctx.work.assignAndStart(task.id)
    expect(ctx.projects.task(task.id)?.reviewRounds).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('tries a failed task once more, then leaves it to the person, and never starts again what the person stopped', async () => {
    const ctx = await core()
    const claude = ctx.bots.create({ ...agent, name: 'Claude' })
    const codex = ctx.bots.create({ ...agent, name: 'Codex' })
    const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Launch day' })
    answer = async (request, task) => {
      if (task === 'Flaky') throw new Error('The model is down.')
      return working(request, task)
    }
    const flaky = ctx.projects.createTask({ projectId: project.id, name: 'Flaky', agentId: claude.id })
    const long = ctx.projects.createTask({ projectId: project.id, name: 'Long', agentId: codex.id })
    ctx.projects.setAutoRun(project.id, true)
    await expect.poll(() => ctx.projects.task(flaky.id)?.dispatchState, { timeout: 5000 }).toBe('failed')
    expect(took.filter(each => each === 'Flaky')).toHaveLength(2)
    expect(ctx.projects.task(flaky.id)).toMatchObject({ status: 'Backlog', failures: 2, error: expect.stringContaining('The model is down.') })

    await expect.poll(() => took).toContain('Long')
    ctx.work.stop(long.id)
    await expect.poll(() => ctx.projects.task(long.id)?.dispatchState).toBe('held')
    expect(await ctx.scheduler.look()).toEqual([])
    expect(took.filter(each => each === 'Long')).toHaveLength(1)

    // The person starts it again: it runs, and a success clears the count.
    answer = async (_request, task) => `${task}: done.`
    ctx.work.start(flaky.id)
    await expect.poll(() => ctx.projects.task(flaky.id)?.status).toBe('Review')
    expect(ctx.projects.task(flaky.id)?.failures).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('has Sparky pick the agent of a task given to this computer only, and leaves other computers\' tasks alone', async () => {
    const ctx = await core()
    ctx.bots.create({ ...agent, name: 'Claude', role: 'designer' })
    const codex = ctx.bots.create({ ...agent, name: 'Codex', role: 'backend developer' })
    const sparky = ctx.bots.list().find(bot => bot.name === 'Sparky')
    if (sparky !== undefined) ctx.bots.update(sparky.id, { ...sparky, runtime: 'fake' })
    const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Launch day' })
    const self = ctx.nodes.self()
    answer = async (_request, task) => (task === 'pick' ? 'Codex should take it.' : `${task}: done.`)
    const api = ctx.projects.createTask({ projectId: project.id, name: 'Add the booking API', ownerNode: self.id })
    expect(api).toMatchObject({ ownerNode: self.id, ownerName: self.name })
    expect(api.agentId).toBeUndefined()

    // Another computer's task arrives with the board: it is not this computer's to start.
    const scope = `project:${project.id}`
    const other = new OpLog(openDatabase(':memory:', MIGRATIONS), 'node-z', transactor(openDatabase(':memory:', MIGRATIONS)))
    other.write(scope, 'task', 'far', { name: 'Paint the sign', status: 'Backlog', priority: 'High', agentId: 'chef', ownerNode: 'node-z', createdAt: 1 })
    ctx.oplog.apply(scope, other.since(scope, {}))

    ctx.projects.setAutoRun(project.id, true)
    await expect.poll(() => ctx.projects.task(api.id)?.status, { timeout: 5000 }).toBe('Review')
    expect(ctx.projects.task(api.id)).toMatchObject({ agentId: codex.id, agentName: 'Codex' })
    expect(took).toEqual(['pick', 'Add the booking API'])
    expect(ctx.projects.task('far')?.status).toBe('Backlog')
    await ctx.fiber.dispose()
  })

  it.each([false, true])('keeps the no-builder notice with router enabled = %s', async enabled => {
    const ctx = await core()
    try {
      if (enabled) {
        await ctx.plugin(Brakes)
        await ctx.plugin(router, { dataDir })
      }
      const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'No builders' })
      const task = ctx.projects.createTask({ projectId: project.id, name: 'Needs a builder', ownerNode: ctx.nodes.self().id })
      ctx.projects.setAutoRun(project.id, true)
      expect(await ctx.scheduler.look()).toEqual([])
      const waiting = ctx.projects.task(task.id)!
      expect(waiting).toMatchObject({
        status: 'Backlog',
        waitNotice: 'No agent on this computer can build it: add a builder here or choose another computer.',
      })
      expect(waiting.agentId).toBeUndefined()
      expect(await ctx.scheduler.look()).toEqual([])
      expect(ctx.projects.task(task.id)?.waitNotice).toBe(waiting.waitNotice)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each([false, true])('waits for a compatible runtime with router enabled = %s', async enabled => {
    const ctx = await core()
    try {
      if (enabled) {
        await ctx.plugin(Brakes)
        await ctx.plugin(router, { dataDir })
      }
      const runtime = ctx.runtimes.get('fake')!
      ctx.effect(() => ctx.runtimes.add({ ...runtime, id: 'full-only', accessLevels: ['full'] }))
      const bot = ctx.bots.create({ ...agent, name: 'Full only', runtime: 'full-only' })
      const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Ask first' })
      ctx.projects.setAccess(project.id, 'full')
      const task = ctx.projects.createTask({ projectId: project.id, name: 'Needs a builder', agentId: bot.id })
      ctx.projects.setAccess(project.id, 'ask')
      ctx.projects.setAutoRun(project.id, true)
      expect(await ctx.scheduler.look()).toEqual([])
      const waiting = ctx.projects.task(task.id)!
      expect(waiting).toMatchObject({ status: 'Backlog', agentId: bot.id, waitNotice: expect.stringContaining('works only in projects with Full access. This project uses Ask first.') })
      expect(waiting.dispatchState).toBeUndefined()
      expect(await ctx.scheduler.look()).toEqual([])
      expect(ctx.projects.task(task.id)?.waitNotice).toBe(waiting.waitNotice)

      const replacement = ctx.bots.create({ ...agent, name: 'Compatible builder' })
      expect(await ctx.scheduler.look()).toEqual([task.id])
      expect(ctx.projects.task(task.id)?.agentId).toBe(replacement.id)
      expect(ctx.projects.task(task.id)?.waitNotice).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('routes to the free builder idle longest without asking Sparky', async () => {
    const ctx = await core()
    try {
      await ctx.plugin(Brakes)
      await ctx.plugin(Log, { dataDir })
      await ctx.plugin(router, { dataDir })
      const journal = vi.spyOn(ctx.log, 'write')
      const recent = ctx.bots.create({ ...agent, name: 'Recent' })
      const idle = ctx.bots.create({ ...agent, name: 'Idle' })
      const orgId = ctx.orgs.active()
      ctx.bots.create({ ...agent, name: 'Reviewer', role: 'reviewer', orgId })
      ctx.bots.create({ ...agent, name: 'Outside', orgId: ctx.orgs.create('Other business').id })
      const sparky = ctx.bots.list().find(bot => bot.name === 'Sparky')!
      ctx.bots.update(sparky.id, { ...sparky, runtime: 'fake' })
      answer = async (request, task) => task === 'pick' ? recent.name : working(request, task)
      const project = projectWithCheckout(ctx, dataDir, { orgId, name: 'Router' })
      const previous = ctx.projects.createTask({ projectId: project.id, name: 'Previous', agentId: recent.id })
      ctx.work.start(previous.id)
      await expect.poll(() => releases.has(previous.name)).toBe(true)
      await finishRun(ctx, previous)

      const task = ctx.projects.createTask({ projectId: project.id, name: 'Next', ownerNode: ctx.nodes.self().id })
      ctx.projects.setAutoRun(project.id, true)
      await ctx.scheduler.look()
      await expect.poll(() => took).toEqual(['Previous', 'Next'])
      expect(ctx.projects.task(task.id)?.agentId).toBe(idle.id)
      expect(journal).toHaveBeenCalledWith('info', 'router.picked', expect.objectContaining({
        taskId: task.id, agentId: idle.id, data: { rule: 'idle' },
      }))
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('waits without an agent when all builders are busy, then routes when one finishes', async () => {
    const ctx = await core()
    try {
      await ctx.plugin(Brakes)
      await ctx.plugin(router, { dataDir })
      const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Router' })
      const run = (name: string) => {
        const bot = ctx.bots.create({ ...agent, name })
        const task = ctx.projects.createTask({ projectId: project.id, name, agentId: bot.id })
        ctx.work.start(task.id)
        return { bot, task }
      }
      const first = run('First')
      const second = run('Second')
      await expect.poll(() => releases.size).toBe(2)
      const waiting = ctx.projects.createTask({ projectId: project.id, name: 'Waiting', ownerNode: ctx.nodes.self().id })
      ctx.projects.setAutoRun(project.id, true)
      expect(await ctx.scheduler.look()).toEqual([])
      expect(ctx.projects.task(waiting.id)).toMatchObject({ status: 'Backlog' })
      expect(ctx.projects.task(waiting.id)?.agentId).toBeUndefined()

      await finishRun(ctx, first.task)
      await ctx.scheduler.look()
      await expect.poll(() => took).toContain('Waiting')
      expect(ctx.projects.task(waiting.id)?.agentId).toBe(first.bot.id)
      expect(took).not.toContain('pick')

      const manual = ctx.projects.createTask({ projectId: project.id, name: 'Manual', ownerNode: ctx.nodes.self().id })
      await ctx.work.assignAndStart(manual.id)
      expect(ctx.projects.task(manual.id)).toMatchObject({ status: 'In progress', agentId: second.bot.id })
      expect(ctx.work.states().find(run => run.taskId === manual.id)?.state).toBe('queued')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('reads the teammate Sparky names first, as a whole word', () => {
    const team = [{ name: 'Claude' }, { name: 'Codex' }, { name: 'Ana' }]
    expect(pickByName('I would give it to Codex, not Claude.', team)?.name).toBe('Codex')
    expect(pickByName('Banana', team)).toBeUndefined()
    expect(pickByName('ana', team)?.name).toBe('Ana')
  })
})

it('leaves automatic dispatch for after a forced update turn', async () => {
  const ctx = await core()
  try {
    const bot = ctx.bots.create({ ...agent, name: 'Builder' })
    const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Update turn' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Wait for restart', agentId: bot.id })
    ctx.projects.setAutoRun(project.id, true)
    ctx.nodes.updater = { updating: true, holdingStarts: true, draining: true, applying: false, beforeWork: async () => true } as never
    expect(await ctx.scheduler.look()).toEqual([])
    ctx.work.start(task.id)
    expect(ctx.projects.task(task.id)?.dispatchState).toBe('after_update')
    expect(took).toEqual([])
  } finally { await ctx.fiber.dispose() }
})

it('waits for an eligible builder before starting a health fix', async () => {
  const ctx = await core()
  try {
    await ctx.plugin(Log, { dataDir })
    await ctx.plugin(Health, { dataDir, everyMs: 0 })
    await ctx.health.ready
    const excluded = ctx.bots.create({ ...agent, name: 'Personal builder' })
    const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Runtime' })
    const repo = 'PerkOS-xyz/PerkOS-Runtime'
    ctx.nodes.updateOrigin = `https://github.com/${repo}.git`
    const ownerNode = ctx.nodes.self().id
    ctx.projects.update(project.id, { excludedBuildAgents: [ownerNode + ':' + excluded.id] })
    const failures = ['First failure', 'Second failure', 'Third failure'].map(name => ctx.projects.createTask({ projectId: project.id, name, ownerNode }))
    for (const task of failures) {
      ctx.projects.record(task.id, { pushRepo: repo })
      ctx.log.write('warn', 'review.failed', { projectId: project.id, taskId: task.id, msg: 'Reviewer returned an invalid verdict.' })
    }
    for (const task of failures) ctx.projects.record(task.id, { status: 'Done' })

    const fixes = ctx.projects.board(project.id).filter(task => task.healthCause !== undefined)
    expect(fixes).toHaveLength(1)
    const [fix] = fixes
    expect(fix).toMatchObject({ ownerNode, status: 'Backlog', waitNotice: 'Kept out of building in Project settings' })
    expect(fix!.agentId).toBeUndefined()
    ctx.projects.setAutoRun(project.id, true)
    expect(await ctx.scheduler.look()).toEqual([])
    expect(ctx.projects.task(fix!.id)?.agentId).toBeUndefined()
    expect(ctx.work.states()).toEqual([])

    const eligible = ctx.bots.create({ ...agent, name: 'Project builder' })
    expect(await ctx.scheduler.look()).toEqual([fix!.id])
    await expect.poll(() => took).toEqual([fix!.name])
    expect(ctx.projects.task(fix!.id)?.agentId).toBe(eligible.id)
  } finally { await ctx.fiber.dispose() }
})

it('checks an agent once on creation and when its runtime or project access changes', async () => {
  const ctx = await core()
  const check = vi.spyOn(ctx.work, 'checkAgentAccess').mockImplementation(() => {})
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Build access' })
    ctx.projects.setFolder(project.id, dataDir)
    const builder = ctx.bots.create({ ...agent, name: 'Builder' })
    expect(check).toHaveBeenCalledExactlyOnceWith(builder.id, expect.objectContaining({ id: project.id }))
    check.mockClear()
    ctx.bots.update(builder.id, { name: 'Renamed' })
    expect(check).not.toHaveBeenCalled()
    ctx.bots.update(builder.id, { runtime: 'codex' })
    expect(check).toHaveBeenCalledExactlyOnceWith(builder.id, expect.objectContaining({ id: project.id }))
    check.mockClear()
    ctx.projects.setAccess(project.id, 'full')
    expect(check.mock.calls.filter(([id]) => id === builder.id)).toEqual([[builder.id, expect.objectContaining({ id: project.id, access: 'full' })]])
  } finally {
    check.mockRestore()
    await ctx.fiber.dispose()
  }
})

it('assigns a build to the next agent when the last access check failed for editing or commands', async () => {
  const ctx = await core()
  try {
    const blocked = ctx.bots.create({ ...agent, name: 'Blocked' })
    const commandBlocked = ctx.bots.create({ ...agent, name: 'Command blocked' })
    const available = ctx.bots.create({ ...agent, name: 'Available' })
    const passed = { read: true, edit: true, run: true, commit: false, github: false }
    ctx.bots.saveAccessCheck(blocked.id, { at: Date.now(), folderReady: true, passed: { ...passed, edit: false } })
    ctx.bots.saveAccessCheck(commandBlocked.id, { at: Date.now(), folderReady: true, passed: { ...passed, run: false } })
    ctx.bots.saveAccessCheck(available.id, { at: Date.now(), folderReady: true, passed })
    const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Build access' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Needs a builder', ownerNode: ctx.nodes.self().id })
    ctx.projects.setAutoRun(project.id, true)
    expect(await ctx.scheduler.look()).toEqual([task.id])
    expect(ctx.projects.task(task.id)?.agentId).toBe(available.id)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('backs off failed access checks while a ready task waits for the agent', async () => {
  vi.useFakeTimers()
  const ctx = await core()
  const probe = vi.mocked(runAgentAccess)
  try {
    const orgId = ctx.orgs.active()
    const other = projectWithCheckout(ctx, dataDir, { orgId, name: 'Other project' })
    const project = projectWithCheckout(ctx, dataDir, { orgId, name: 'Access check project' })
    const passed = { read: true, edit: true, run: true, commit: true, github: true }
    const builder = ctx.bots.create({ ...agent, name: 'Builder' })
    const idle = ctx.bots.create({ ...agent, name: 'Idle' })
    ctx.bots.create({ ...agent, name: 'Healthy' })
    await vi.advanceTimersByTimeAsync(0)
    probe.mockClear()
    const failed = () => ({ at: Date.now(), folderReady: true, passed: { ...passed, edit: false } })
    const parent = ctx.projects.createTask({ projectId: project.id, name: 'Parent', agentId: builder.id })
    const manualWait = `Waiting for a builder. ${builder.name}: Access check failed for editing files.`
    const unrelated = ctx.projects.createTask({ projectId: other.id, name: 'Other project', agentId: builder.id })
    ctx.projects.record(unrelated.id, { waitNotice: manualWait })
    const localApi = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => {} })
    const waitFor = async (task: Task) => (await localApi.handlers['tasks.buildWaits']!(task.projectId) as Record<string, unknown>)[task.id]
    ctx.projects.createTask({ projectId: project.id, name: 'Not ready yet', agentId: idle.id, parents: [parent.id] })
    ctx.bots.saveAccessCheck(idle.id, { ...failed(), projectId: project.id })
    ctx.projects.setAutoRun(project.id, true)
    for (let index = 0; index < 6; index += 1) probe.mockImplementationOnce(async () => failed())
    probe.mockImplementationOnce(async () => ({ at: Date.now(), folderReady: true, passed }))
    ctx.work.checkAgentAccess(builder.id, project)
    for (const [index, minutes] of [5, 10, 20, 40, 60, 60].entries()) {
      await vi.advanceTimersByTimeAsync(minutes * 60_000 - 1)
      expect(probe).toHaveBeenCalledTimes(index + 1)
      expect(ctx.bots.get(builder.id)?.accessCheck?.passed.edit).toBe(false)
      expect(await waitFor(parent)).toMatchObject({ ownerNode: ctx.nodes.self().id, accessCheckRetryAt: Date.now() + 1 })
      expect(await waitFor(unrelated)).toBeUndefined()
      expect(ctx.work.accessCheckRetryAt({ ...ctx.projects.task(parent.id)!, ownerNode: 'other-owner' })).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1)
      expect(probe).toHaveBeenCalledTimes(index + 2)
      expect(probe.mock.calls[index + 1]?.[0]?.id).toBe(project.id)
    }
    expect(ctx.bots.get(builder.id)?.accessCheck?.passed.edit).toBe(true)
    expect(await waitFor(parent)).toBeUndefined()
    await vi.advanceTimersByTimeAsync(ACCESS_CHECK_RETRY_MS)
    expect(probe).toHaveBeenCalledTimes(7)
    expect(ctx.bots.get(idle.id)?.accessCheck?.passed.edit).toBe(false)
    expect(ctx.projects.task(parent.id)?.status).toBe('In progress')
  } finally {
    await ctx.fiber.dispose()
    vi.useRealTimers()
  }
})

it('retries access waits already on cards within the builder slot limit', async () => {
  vi.useFakeTimers()
  const ctx = await core()
  try {
    const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Access waits' })
    const agents = ['First', 'Second'].map(name => ctx.bots.create({ ...agent, name }))
    const probe = vi.mocked(runAgentAccess)
    await vi.advanceTimersByTimeAsync(0)
    probe.mockClear()
    const passed = { read: true, edit: true, run: true, commit: true, github: true }
    for (const builder of agents) {
      const task = ctx.projects.createTask({ projectId: project.id, name: builder.name, agentId: builder.id })
      ctx.bots.saveAccessCheck(builder.id, { at: Date.now(), folderReady: true, projectId: project.id, passed: { ...passed, edit: false } })
      ctx.projects.record(task.id, { waitNotice: `Waiting for a builder. ${builder.name}: Access check failed for editing files.` })
    }
    let finish!: () => void
    probe.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ at: Date.now(), folderReady: true, passed })
    }))
    probe.mockImplementationOnce(async () => ({ at: Date.now(), folderReady: true, passed }))
    ctx.work.setBuilderLimit(1)
    await vi.advanceTimersByTimeAsync(ACCESS_CHECK_RETRY_MS)
    expect(probe).toHaveBeenCalledTimes(1)
    expect(ctx.work.builderStatus()).toMatchObject({ running: 1, queued: 0, limit: 1 })
    await ctx.scheduler.look()
    expect(probe).toHaveBeenCalledTimes(1)
    expect(ctx.work.busy(agents[0]!.id)).toBe(true)
    finish()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(probe).toHaveBeenCalledTimes(2)
    expect(ctx.work.builderStatus().running).toBe(0)
    expect(agents.every(builder => ctx.bots.get(builder.id)?.accessCheck?.passed.edit)).toBe(true)
  } finally {
    await ctx.fiber.dispose()
    vi.useRealTimers()
  }
})

it('names the excluded builders and starts the waiting build when its project refusal expires', async () => {
  vi.useFakeTimers()
  const ctx = await core()
  try {
    await ctx.plugin(router, { dataDir })
    const blocked = ctx.bots.create({ ...agent, name: 'Edit blocked' })
    const refused = ctx.bots.create({ ...agent, name: 'Command refused' })
    const orgId = ctx.orgs.active()
    const project = projectWithCheckout(ctx, dataDir, { orgId, name: 'Build access' })
    const other = projectWithCheckout(ctx, dataDir, { orgId, name: 'Other project' })
    const ownerNode = ctx.nodes.self().id
    const waiting = ctx.projects.createTask({ projectId: project.id, name: 'Waiting for access', ownerNode })
    const elsewhere = ctx.projects.createTask({ projectId: other.id, name: 'Can build elsewhere', ownerNode, agentId: blocked.id })
    const passed = { read: true, edit: false, run: true, commit: true, github: true }
    ctx.bots.saveAccessCheck(blocked.id, { at: Date.now(), folderReady: true, projectId: project.id, passed })
    ctx.bots.observeCommand(refused.id, 'denied', project.id)
    ctx.projects.setAutoRun(project.id, true)
    expect(await ctx.scheduler.look()).toEqual([])
    expect(ctx.projects.task(waiting.id)?.waitNotice).toBe('Waiting for a builder. Edit blocked: Access check failed for editing files. Command refused: Permission to run commands was denied.')
    expect((await ctx.work.pickAgent(elsewhere.id)).agentId).toBe(blocked.id)

    await vi.advanceTimersByTimeAsync(COMMAND_REFUSAL_MS - 1)
    expect(ctx.projects.task(waiting.id)?.status).toBe('Backlog')
    await vi.advanceTimersByTimeAsync(1)
    expect(ctx.projects.task(waiting.id)).toMatchObject({ agentId: refused.id, status: 'In progress' })
    expect(ctx.projects.task(waiting.id)?.waitNotice).toBeUndefined()
  } finally {
    await ctx.fiber.dispose()
    vi.useRealTimers()
  }
})

it('keeps the slot wait when healthy builders are busy and every slot is taken', async () => {
  const ctx = await core()
  try {
    ctx.work.setBuilderLimit(1)
    const healthy = ctx.bots.create({ ...agent, name: 'Healthy' })
    const blocked = ctx.bots.create({ ...agent, name: 'Edit blocked' })
    const refused = ctx.bots.create({ ...agent, name: 'Command refused' })
    const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Builder slots and access' })
    const active = ctx.projects.createTask({ projectId: project.id, name: 'Occupies the slot', agentId: healthy.id })
    ctx.work.start(active.id)
    await expect.poll(() => took).toContain(active.name)
    const cards = [
      ctx.projects.createTask({ projectId: project.id, name: 'Unassigned', ownerNode: ctx.nodes.self().id }),
      ctx.projects.createTask({ projectId: project.id, name: 'Assigned', agentId: refused.id }),
      ctx.projects.createTask({ projectId: project.id, name: 'Assigned to a busy builder', agentId: healthy.id }),
    ]
    ctx.bots.saveAccessCheck(blocked.id, { at: Date.now(), folderReady: true,
      passed: { read: true, edit: false, run: true, commit: true, github: true } })
    ctx.bots.observeCommand(refused.id, 'denied', project.id)
    ctx.projects.setAutoRun(project.id, true)

    expect(await ctx.scheduler.look()).toEqual([])
    const notices = () => cards.map(card => ctx.projects.task(card.id)?.waitNotice)
    const slotWait = 'Waits: every builder slot is taken (1 of 1 working)'
    expect(notices()).toEqual([slotWait, slotWait, slotWait])
    ctx.work.setBuilderLimit(2)
    expect(await ctx.scheduler.look()).toEqual([])
    const accessWait = 'Waiting for a builder. Edit blocked: Access check failed for editing files. Command refused: Permission to run commands was denied.'
    // An assigned card names only its own builder; one waiting for a busy healthy builder names none.
    expect(notices()).toEqual([accessWait, 'Waiting for a builder. Command refused: Permission to run commands was denied.', undefined])
    ctx.work.setBuilderLimit(1)
    expect(await ctx.scheduler.look()).toEqual([])
    expect(notices()).toEqual([slotWait, slotWait, slotWait])
  } finally {
    await ctx.fiber.dispose()
  }
})

describe('waiting task rebalancing', () => {
  it('holds new local builds while the computer is excluded, then resumes them when included', async () => {
    const ctx = await core()
    try {
      const bot = ctx.bots.create({ ...agent, name: 'Builder' })
      const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Excluded local computer' })
      const task = ctx.projects.createTask({ projectId: project.id, name: 'Wait here', agentId: bot.id })
      ctx.projects.update(project.id, { excludedBuildNodes: [ctx.nodes.self().id] })
      ctx.projects.setAutoRun(project.id, true)
      expect(await ctx.scheduler.look()).toEqual([])
      expect(ctx.projects.task(task.id)).toMatchObject({ status: 'Backlog', waitNotice: 'Left out in Project settings' })
      expect(ctx.work.states()).toEqual([])

      ctx.projects.update(project.id, { excludedBuildNodes: [] })
      expect(await ctx.scheduler.look()).toEqual([task.id])
      expect(ctx.projects.task(task.id)?.waitNotice).toBeUndefined()
    } finally { await ctx.fiber.dispose() }
  })

  it.each([false, true])('starts on a free local builder with router moves = %s', async moves => {
    const ctx = await core()
    try {
      const busy = ctx.bots.create({ ...agent, name: 'Busy' })
      const free = ctx.bots.create({ ...agent, name: 'Free' })
      const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Local balance' })
      const call = vi.spyOn(ctx.nodes, 'call').mockRejectedValue(new Error('Unexpected peer call'))
      if (moves) {
        ctx.projects.setRouter(project.id, { nodeId: 'studio', name: 'Studio', moves })
        vi.spyOn(ctx.nodes, 'list').mockReturnValue([{ id: 'studio', name: 'Studio', url: '', state: 'online', linkedAt: 0, queued: [] }])
      }
      const task = ctx.projects.createTask({ projectId: project.id, name: 'Next', agentId: busy.id })
      vi.spyOn(ctx.work, 'busy').mockImplementation(id => id === busy.id)
      const start = vi.spyOn(ctx.work, 'start').mockImplementation(() => {})
      ctx.projects.setAutoRun(project.id, true)
      expect(await ctx.scheduler.look()).toEqual([task.id])
      expect(ctx.projects.task(task.id)).toMatchObject({ agentId: free.id, ownerNode: ctx.nodes.self().id })
      expect(call).not.toHaveBeenCalled()
      expect(start).toHaveBeenCalledWith(task.id, { kind: 'sparky' })
    } finally {
      vi.restoreAllMocks()
      await ctx.fiber.dispose()
    }
  })

  it('skips a free excluded local builder when rebalancing a waiting task', async () => {
    const ctx = await core()
    try {
      const busy = ctx.bots.create({ ...agent, name: 'Busy' })
      const free = ctx.bots.create({ ...agent, name: 'Free' })
      const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Local balance' })
      const task = ctx.projects.createTask({ projectId: project.id, name: 'Next', agentId: busy.id })
      ctx.projects.update(project.id, { excludedBuildAgents: [ctx.nodes.self().id + ':' + free.id] })
      vi.spyOn(ctx.work, 'busy').mockImplementation(id => id === busy.id)
      ctx.projects.setAutoRun(project.id, true)

      expect(await ctx.scheduler.look()).toEqual([])
      expect(ctx.projects.task(task.id)).toMatchObject({ agentId: busy.id, status: 'Backlog' })
      expect(ctx.work.states()).toEqual([])

      ctx.projects.update(project.id, { excludedBuildAgents: [] })
      expect(await ctx.scheduler.look()).toEqual([task.id])
      expect(ctx.projects.task(task.id)?.agentId).toBe(free.id)
    } finally { await ctx.fiber.dispose() }
  })

  it.each([
    { mode: 'cpu', expected: 'studio' },
    { mode: 'disk', expected: 'linux' },
    { mode: 'no-folder', expected: 'linux' },
    { mode: 'excluded', expected: 'linux' },
    { mode: 'excluded-agent', expected: 'linux' },
    { mode: 'excluded-assignee', expected: undefined },
    { mode: 'access', expected: 'linux' },
    { mode: 'pinned', expected: undefined },
    { mode: 'fallback', expected: 'studio' },
    { mode: 'runtime', expected: 'linux' },
    { mode: 'merger-runtime', expected: 'studio' },
    { mode: 'off', expected: undefined },
    { mode: 'started', expected: undefined },
    { mode: 'folder', expected: undefined },
    { mode: 'unrecorded-folder', expected: undefined },
    { mode: 'blocked', expected: undefined },
    { mode: 'full', expected: undefined },
    { mode: 'reviewers', expected: undefined },
    { mode: 'offline', expected: undefined },
    { mode: 'other-business', expected: undefined },
    { mode: 'occupied', expected: undefined },
  ])('balances safely with $mode', async ({ mode, expected }) => {
    const ctx = await core()
    try {
      await ctx.plugin(Log, { dataDir })
      await ctx.plugin(ProjectChat)
      const journal = vi.spyOn(ctx.log, 'write')
      const busy = ctx.bots.create({ ...agent, name: 'Busy' })
      const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Balance' })
      expect(ctx.projects.project(project.id)?.rebalanceWaiting).toBe(true)
      const task = ctx.projects.createTask({ projectId: project.id, name: 'Ready', agentId: busy.id })
      ctx.projects.setMerger(project.id, { nodeId: 'merger', agentId: 'merger-agent', name: 'Merger' })
      const nodes = ['merger', 'studio', 'linux'].map(id => ({ id, name: id, url: '', state: 'online' as const, linkedAt: 0, queued: [] }))
      vi.spyOn(ctx.nodes, 'list').mockReturnValue(mode === 'offline' ? [] : nodes)
      vi.spyOn(ctx.work, 'busy').mockImplementation(id => mode !== 'disk' && id === busy.id)
      const low = 'Low disk space: 8.0 GB free'
      if (mode === 'disk') vi.spyOn(ctx.work, 'diskHold', 'get').mockReturnValue(low)
      const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(async (id, method) => {
        if (method === 'projects.folderReady') return mode !== 'no-folder' || id !== 'studio'
        if (method === 'bots.list') return [{ ...busy, orgId: mode === 'other-business' ? 'elsewhere' : busy.orgId, id: id + '-agent', name: id + ' builder', runtime: mode === 'access' && id === 'studio' ? 'grok' : (mode === 'runtime' && id === 'studio') || (mode === 'merger-runtime' && id !== 'merger') ? 'other' : 'fake', role: mode === 'reviewers' ? 'reviewer' : 'developer' }]
        if (method === 'orgs.list') return { orgs: ctx.orgs.list() }
        if (method === 'tasks.work') return mode === 'occupied' ? [{ agentId: id + '-agent', state: 'working' }] : []
        if (method === 'nodes.builderStatus') return { cores: 12, limit: mode === 'disk' && id === 'studio' ? 0 : 4, running: mode === 'full' ? 4 : id === 'linux' ? 2 : 0 }
        if (method === 'nodes.load') {
          if (mode === 'fallback' || mode === 'excluded' || mode === 'excluded-agent') throw new Error('No load sampler')
          return { latest: { at: Date.now(), cpuBusy: id === 'merger' ? 0 : id === 'studio' ? 10 : 40 }, series: [] }
        }
        throw new Error('Unexpected call ' + method)
      })
      if (mode === 'pinned') ctx.projects.updateTask(task.id, { pin: true })
      if (mode === 'excluded') ctx.projects.update(project.id, { excludedBuildNodes: ['studio'] })
      if (mode === 'excluded-agent') ctx.projects.update(project.id, { excludedBuildAgents: ['studio:studio-agent'] })
      if (mode === 'excluded-assignee') ctx.projects.update(project.id, { excludedBuildAgents: [ctx.nodes.self().id + ':' + busy.id] })
      if (mode === 'off') ctx.projects.setRebalanceWaiting(project.id, false)
      if (mode === 'started') {
        ctx.work.start(task.id)
        ctx.work.stop(task.id)
        ctx.projects.record(task.id, { status: 'Backlog', dispatchState: null, failures: null })
      }
      if (mode === 'folder') ctx.projects.record(task.id, { worktree: join(dataDir, 'existing-work') })
      if (mode === 'unrecorded-folder') mkdirSync(join(dataDir, 'worktrees', project.id, task.id), { recursive: true })
      if (mode === 'blocked') {
        const parent = ctx.projects.createTask({ projectId: project.id, name: 'Wait' })
        ctx.projects.updateTask(task.id, { parents: [parent.id] })
      }
      ctx.projects.setAutoRun(project.id, true)
      await ctx.scheduler.look()
      const moved = ctx.projects.task(task.id)!
      expect(moved.ownerNode).toBe(expected ?? ctx.nodes.self().id)
      const moves = journal.mock.calls.filter(call => call[1] === 'task.rebalanced')
      const notes = ctx.oplog.list('project:' + project.id, 'chat-note')
      if (mode === 'excluded') {
        expect(call.mock.calls.some(([id]) => id === 'studio')).toBe(false)
        expect(moves[0]?.[2]?.data).toMatchObject({ skipped: [{ nodeId: 'studio', reason: 'Left out in Project settings' }] })
      }
      if (mode === 'excluded-agent') {
        expect(moves[0]?.[2]?.data).toMatchObject({ skipped: [{
          nodeId: 'studio', agentId: 'studio-agent', reason: 'Kept out of building in Project settings',
        }] })
      }
      if (mode === 'excluded-assignee') {
        expect(moved).toMatchObject({ agentId: busy.id, status: 'Backlog' })
        expect(call).not.toHaveBeenCalled()
      }
      if (expected) {
        const why = mode === 'disk' ? low : 'Busy was busy'
        const line = 'Moved from Busy on ' + ctx.nodes.self().name + ': ' + why
        expect(moved.rebalanceNotice).toBe(line)
        expect(moves).toHaveLength(1)
        expect((await ctx.log.query({ eventPrefix: 'task.rebalanced' })).entries).toHaveLength(1)
        expect(moves[0]![2]?.data).toMatchObject({ from: { agentId: busy.id }, to: { ownerNode: expected }, why })
        expect(notes).toHaveLength(1)
        expect(notes[0]!.fields.text).toContain('to ' + expected + ' builder on ' + expected + ': ' + why + '.')
        await ctx.scheduler.look()
        expect(journal.mock.calls.filter(call => call[1] === 'task.rebalanced')).toHaveLength(1)
      } else {
        expect(moves).toHaveLength(0)
        expect(notes).toHaveLength(0)
      }
    } finally {
      vi.restoreAllMocks()
      await ctx.fiber.dispose()
    }
  })
})

it('holds new tasks under memory pressure and starts when it passes', async () => {
  const ctx = await core()
  const load = { pressure: true }
  ctx.provide('nodeLoad', load)
  try {
    const bot = ctx.bots.create({ ...agent, name: 'Codex' })
    const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Memory' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Next task', agentId: bot.id })
    ctx.projects.setAutoRun(project.id, true)
    expect(await ctx.scheduler.look()).toEqual([])
    expect(ctx.projects.task(task.id)?.status).toBe('Backlog')
    expect(took).toEqual([])
    load.pressure = false
    expect(await ctx.scheduler.look()).toEqual([task.id])
    await expect.poll(() => took).toContain('Next task')
    load.pressure = true
    expect(await ctx.scheduler.look()).toEqual([])
    expect(ctx.projects.task(task.id)?.status).toBe('In progress')
    expect(ctx.work.states()).toHaveLength(1)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('keeps ready tasks in Backlog once builder slots are reserved and records each wait once', async () => {
  const ctx = await core()
  try {
    // Drive dispatch explicitly so background looks cannot take the newly freed slot.
    const look = ctx.scheduler.look.bind(ctx.scheduler)
    vi.spyOn(ctx.scheduler, 'look').mockResolvedValue([])
    ctx.work.setBuilderLimit(1)
    await ctx.plugin(Log, { dataDir })
    const journal = vi.spyOn(ctx.log, 'write')
    const writes = vi.spyOn(ctx.oplog, 'writeBatch')
    const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Slots' })
    const tasks = ([['First', 'High'], ['Second', 'Medium'], ['Third', 'Low']] as const).map(([name, priority]) => {
      const bot = ctx.bots.create({ ...agent, name })
      return ctx.projects.createTask({ projectId: project.id, name, priority, agentId: bot.id })
    })
    ctx.projects.setAutoRun(project.id, true)
    expect(await look()).toEqual([tasks[0]!.id])
    await expect.poll(() => took).toContain('First')
    for (const task of tasks.slice(1)) expect(ctx.projects.task(task.id)).toMatchObject({
      status: 'Backlog', waitNotice: 'Waits: every builder slot is taken (1 of 1 working)',
    })
    await look()
    await look()
    expect(writes.mock.calls.flatMap(([, records]) => records).filter(({ fields }) => typeof fields.waitNotice === 'string')).toHaveLength(2)
    expect(journal.mock.calls.filter(([, event]) => event === 'scheduler.slot_wait')).toHaveLength(2)
    await finishRun(ctx, tasks[0]!)
    expect(ctx.work.builderStatus()).toMatchObject({ running: 0, queued: 0 })
    expect(await look()).toEqual([tasks[1]!.id])
    await expect.poll(() => took, { timeout: 5_000 }).toContain('Second')
    expect(ctx.projects.task(tasks[0]!.id)?.status).toBe('Review')
    expect(ctx.projects.task(tasks[1]!.id)?.waitNotice).toBeUndefined()
    // A person may still put another task in the queue above the limit.
    ctx.work.start(tasks[2]!.id, { kind: 'person' })
    expect(ctx.projects.task(tasks[2]!.id)).toMatchObject({ status: 'In progress', dispatchState: 'queued' })
    expect(ctx.projects.task(tasks[2]!.id)?.waitNotice).toBeUndefined()
    expect(ctx.work.builderStatus()).toMatchObject({ running: 1, queued: 1 })
  } finally {
    await ctx.fiber.dispose()
    vi.restoreAllMocks()
  }
})

it('clears a slot notice when capacity is free but the assigned agent is busy', async () => {
  const ctx = await core()
  try {
    ctx.work.setBuilderLimit(1)
    const bot = ctx.bots.create({ ...agent, name: 'Busy' })
    const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Other wait' })
    ctx.projects.setRebalanceWaiting(project.id, false)
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Waiting', agentId: bot.id })
    ctx.projects.record(task.id, { waitNotice: 'Waits: every builder slot is taken (1 of 1 working)' })
    vi.spyOn(ctx.work, 'busy').mockReturnValue(true)
    ctx.projects.setAutoRun(project.id, true)
    expect(await ctx.scheduler.look()).toEqual([])
    expect(ctx.projects.task(task.id)).toMatchObject({ status: 'Backlog' })
    expect(ctx.projects.task(task.id)?.waitNotice).toBeUndefined()
    ctx.projects.record(task.id, { waitNotice: 'Old slot wait' })
    ctx.projects.reassign(task.id, { ownerNode: 'elsewhere', ownerName: 'Elsewhere', agentId: 'other', agentName: 'Other' })
    expect(ctx.projects.task(task.id)?.waitNotice).toBeUndefined()
  } finally {
    vi.restoreAllMocks()
    await ctx.fiber.dispose()
  }
})

it('reserves capacity across local reassignments without widening the busy-agent condition', async () => {
  const ctx = await core()
  try {
    ctx.work.setBuilderLimit(1)
    const busy = ctx.bots.create({ ...agent, name: 'Busy' })
    ctx.bots.create({ ...agent, name: 'Free one' })
    ctx.bots.create({ ...agent, name: 'Free two' })
    const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Local moves' })
    const tasks = ['One', 'Two'].map(name => ctx.projects.createTask({ projectId: project.id, name, agentId: busy.id }))
    vi.spyOn(ctx.work, 'busy').mockImplementation(id => id === busy.id)
    const start = vi.spyOn(ctx.work, 'start').mockImplementation(() => {})
    ctx.projects.setAutoRun(project.id, true)
    expect(await ctx.scheduler.look()).toEqual([tasks[0]!.id])
    expect(start).toHaveBeenCalledTimes(1)
    expect(ctx.projects.task(tasks[1]!.id)).toMatchObject({ status: 'Backlog', waitNotice: 'Waits: every builder slot is taken (1 of 1 working)' })
    // A different wait replaces the stale capacity notice when capacity opens.
    const parent = ctx.projects.createTask({ projectId: project.id, name: 'Parent', agentId: busy.id })
    ctx.projects.updateTask(tasks[1]!.id, { parents: [parent.id] })
    await ctx.scheduler.look()
    expect(ctx.projects.task(tasks[1]!.id)?.waitNotice).toBeUndefined()
  } finally {
    vi.restoreAllMocks()
    await ctx.fiber.dispose()
  }
})


it.each(['Backlog', 'In progress'] as const)('returns a crossed %s assignment to its pin even without auto run', async status => {
  const ctx = await core()
  try {
    await ctx.plugin(Log, { dataDir })
    const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Return' })
    const bot = ctx.bots.create({ ...agent, name: 'Builder' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Crossed', agentId: bot.id, status })
    ctx.oplog.write('project:' + project.id, 'task', task.id, { pin: { nodeId: 'other', agentId: 'remote-agent' } })
    vi.spyOn(ctx.nodes, 'call').mockImplementation(async (_id, method) => method === 'projects.folderReady')
    const write = vi.spyOn(ctx.oplog, 'write')
    const start = vi.spyOn(ctx.work, 'start')
    await ctx.scheduler.look()
    expect(ctx.projects.task(task.id)).toMatchObject({ ownerNode: 'other', agentId: 'remote-agent', pin: { nodeId: 'other' } })
    expect(write.mock.calls.filter(call => call[2] === task.id)).toHaveLength(1)
    expect(start).not.toHaveBeenCalled()
  } finally { vi.restoreAllMocks(); await ctx.fiber.dispose() }
})

it('leaves a task with a local run alone when its pin crosses computers', async () => {
  const ctx = await core()
  try {
    const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Running' })
    const bot = ctx.bots.create({ ...agent, name: 'Builder' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Running', agentId: bot.id })
    ctx.work.start(task.id)
    ctx.oplog.write('project:' + project.id, 'task', task.id, { pin: { nodeId: 'other' } })
    await ctx.scheduler.look()
    expect(ctx.projects.task(task.id)?.ownerNode).toBe(ctx.nodes.self().id)
  } finally { await ctx.fiber.dispose() }
})
