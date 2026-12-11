import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createApi, NOT_FOR_AN_AGENT, VIEW_ONLY, type ApiHost } from '../src/main/api'
import { projectScope } from '../src/main/core/board'
import { Bots } from '../src/main/core/bots'
import { Brakes } from '../src/main/core/brakes'
import { Chats } from '../src/main/core/chats'
import { Log } from '../src/main/core/log'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Roster } from '../src/main/core/roster'
import { Runtimes } from '../src/main/core/runtimes'
import { Scheduler } from '../src/main/core/scheduler'
import { Work } from '../src/main/core/work'
import { linkGrants } from '../src/main/link-permission'
import * as router from '../src/main/plugins/router'
import { handoverOperationId } from '../src/main/plugins/router/handover-receipt'
import { LINK_ACTIONS, type Task } from '../src/shared/contract'
import { AT_THE_WINDOW, BY_ITSELF } from '../src/shared/initiator'
import { EXPIRED_TASK_LEASE_RULE, TASK_LEASE, TASK_LEASE_TAKEOVER_MS } from '../src/shared/routing'
import { projectWithCheckout, sharedData, testCheckout } from './shared-data'

const device: ApiHost = { local: false, pickFolder: async () => undefined, openExternal: async () => {} }
const peer: ApiHost = { ...device, peer: 'routing-computer', asking: BY_ITSELF }
const target = { ownerNode: 'destination', ownerName: 'Destination', agentId: 'destination-builder', agentName: 'Destination builder' }
const why = { rule: 'free slots', text: 'The destination had a free slot.' }

let dataDir: string
let testDir: string
let ctx: Context
let projectId: string
let builderId: string
let task: Task

async function computer(dataDir: string): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Log, { dataDir })
  await ctx.plugin(Brakes)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Work, { dataDir, builderSpacingMs: 0 })
  await ctx.plugin(Roster)
  return ctx
}

beforeEach(async () => {
  testDir = mkdtempSync(join(tmpdir(), 'perkos-handover-'))
  dataDir = join(testDir, 'data')
  ctx = await computer(dataDir)
  ctx.oplog.write('global', 'node', target.ownerNode, {
    name: target.ownerName,
    agents: [{ id: target.agentId, name: target.agentName, role: 'developer', runtime: 'fake', accessLevels: ['ask', 'full'] }],
  })
  await ctx.plugin(router, { dataDir })
  ctx.work.setBuilderLimit(1)
  const orgId = ctx.orgs.active()
  builderId = ctx.bots.create({ name: 'Local builder', role: 'developer', runtime: 'fake', model: '', instructions: '', orgId }).id
  vi.spyOn(ctx.nodes, 'call').mockImplementation(async (_id, method) => method === 'projects.folderReady')
  projectId = projectWithCheckout(ctx, dataDir, { orgId, name: 'Routed project' }).id
  ctx.projects.setAutoRun(projectId, true)
  ctx.projects.setRouter(projectId, { nodeId: peer.peer!, name: 'Router' })
  task = ctx.projects.createTask({ projectId, name: 'Waiting task', agentId: builderId })
})

afterEach(async () => {
  await ctx.fiber.dispose()
  rmSync(testDir, { recursive: true, force: true })
})

function patch(fields: Record<string, unknown>) {
  ctx.oplog.write(projectScope(projectId), 'task', task.id, fields)
}

function request(host: ApiHost = peer) {
  return createApi(ctx, host).handlers['router.handover']!(task.id, target, why)
}

it('keeps the saved routing policy through takeover and hand-back, and ignores an obsolete hand-back', () => {
  const original = { nodeId: peer.peer!, name: 'Router', moves: true, settings: { mergerBuilds: 'never' as const } }
  ctx.projects.setRouter(projectId, original)
  const self = ctx.nodes.self()
  ctx.projects.takeOverRouter(projectId, original.nodeId, { nodeId: self.id, name: self.name })
  const takeover = ctx.projects.routerTakeover(projectId)!
  const temporary = { ...original, nodeId: self.id, name: self.name }
  expect(ctx.projects.router(projectId)).toEqual(temporary)

  ctx.projects.handBackRouter(projectId, takeover.id)
  expect(ctx.projects.router(projectId)).toEqual(original)
  expect(ctx.projects.routerTakeover(projectId)).toBeUndefined()
  expect(ctx.projects.routerHandback(projectId)).toEqual({ id: takeover.id, formerNodeId: self.id, formerName: self.name })

  ctx.projects.setRouter(projectId, temporary)
  ctx.projects.handBackRouter(projectId, takeover.id)
  expect(ctx.projects.router(projectId)).toEqual(temporary)
  expect(ctx.projects.routerHandback(projectId)).toBeUndefined()
})

it('refuses an incompatible destination and accepts it under Full access', async () => {
  ctx.oplog.write('global', 'node', target.ownerNode, {
    agents: [{ id: target.agentId, name: target.agentName, role: 'developer', runtime: 'fake', accessLevels: ['full'] }],
  })
  expect(await request()).toEqual({ moved: false, reason: 'The destination agent cannot work at this project’s access level.' })
  expect(ctx.projects.task(task.id)?.agentId).toBe(builderId)
  ctx.projects.setAccess(projectId, 'full')
  expect(await request()).toMatchObject({ moved: false })
  ctx.oplog.write('global', 'node', target.ownerNode, { fullAccessProjects: [projectId] })
  expect(await request()).toEqual({ moved: true })
  expect(ctx.projects.task(task.id)?.agentId).toBe(target.agentId)
})

it.each([
  ['edit', 'Access check failed for editing files.'],
  ['run', 'Access check failed for running the project check.'],
] as const)('refuses handover when %s is denied and accepts once both checks pass', async (capability, reason) => {
  const passed = { read: true, edit: true, run: true, commit: false, github: false }
  const announce = (checks: typeof passed) => ctx.oplog.write('global', 'node', target.ownerNode, {
    agents: [{
      id: target.agentId, name: target.agentName, role: 'builder', runtime: 'claude-code',
      accessCheck: { at: Date.now(), folderReady: true, passed: checks },
    }],
  })
  announce({ ...passed, [capability]: false })
  expect(await request()).toEqual({ moved: false, reason })
  expect(ctx.projects.task(task.id)?.agentId).toBe(builderId)

  announce(passed)
  expect(await request()).toEqual({ moved: true })
  expect(ctx.projects.task(task.id)?.agentId).toBe(target.agentId)
})

it('refuses a linked destination without a ready folder', async () => {
  vi.mocked(ctx.nodes.call).mockResolvedValue(false)
  expect(await request()).toEqual({ moved: false, reason: 'no folder' })
  expect(ctx.projects.task(task.id)?.agentId).toBe(builderId)
})

it('assigns an ownerless task to this computer and still will not hand an owned task to itself', () => {
  const self = ctx.nodes.self()
  const here = { ownerNode: self.id, ownerName: self.name, agentId: builderId, agentName: 'Local builder' }
  expect(ctx.router.handover(task.id, here, why)).toEqual({ moved: false, reason: 'same computer' })
  patch({ ownerNode: null, ownerName: null, agentId: null, agentName: null })
  expect(ctx.projects.task(task.id)?.ownerNode).toBeUndefined()
  expect(ctx.router.handover(task.id, here, why)).toEqual({ moved: true })
  const assigned = ctx.projects.task(task.id)
  expect(assigned).toMatchObject({
    ownerNode: self.id, agentId: builderId, agentName: 'Local builder',
    rebalanceNotice: `Assigned to ${self.name}, Local builder: ${why.text}`,
    route: { moves: 1, last: [expect.objectContaining({ from: '', fromName: 'no computer', to: self.id, text: why.text })] },
  })
  expect(ctx.router.handover(task.id, target, why)).toEqual({ moved: false, reason: 'moved lately' })
})

it('rechecks the owner, silence and start state before reclaiming a task', () => {
  const self = ctx.nodes.self()
  const start = Date.now()
  const owner = { nodeId: 'laptop', name: 'Laptop', at: start }
  const link = { id: owner.nodeId, name: owner.name, url: '', linkedAt: start, state: 'offline' as const, queued: [] }
  const nodes = vi.spyOn(ctx.nodes, 'list').mockReturnValue([link])
  const reason = { ...why, text: 'Laptop has not answered for at least five minutes.' }
  const reclaim = () => ctx.router.reclaim(task.id, target, reason, owner)
  patch({ ownerNode: owner.nodeId, ownerName: owner.name })
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(start + 299_999)
    expect(ctx.router.handover(task.id, target, reason)).toEqual({ moved: false, reason: 'not the owner' })
    expect(reclaim()).toEqual({ moved: false, reason: 'router moves are off here' })
    ctx.projects.setRouter(projectId, { nodeId: self.id, name: self.name, moves: true })
    expect(reclaim()).toEqual({ moved: false, reason: 'owner has not been silent for five minutes' })
    vi.setSystemTime(start + 300_000)

    nodes.mockReturnValue([{ ...link, state: 'online', lastSeenAt: Date.now() }])
    expect(reclaim()).toEqual({ moved: false, reason: 'owner has not been silent for five minutes' })
    nodes.mockReturnValue([link])
    patch({ ownerNode: 'other' })
    expect(reclaim()).toEqual({ moved: false, reason: 'owner changed' })
    patch({ ownerNode: owner.nodeId, firstStartedAt: Date.now() })
    expect(reclaim()).toEqual({ moved: false, reason: 'started before' })
    patch({ firstStartedAt: null, pin: { nodeId: owner.nodeId } })
    expect(reclaim()).toEqual({ moved: false, reason: 'pinned' })
    expect(ctx.projects.task(task.id)?.ownerNode).toBe(owner.nodeId)

    patch({ pin: null })
    expect(reclaim()).toEqual({ moved: true })
    expect(ctx.projects.task(task.id)).toMatchObject({
      ...target,
      rebalanceNotice: `Moved from Laptop to Destination, Destination builder: ${reason.text}`,
      route: { moves: 1, last: [expect.objectContaining({ from: owner.nodeId, fromName: owner.name })] },
    })
  } finally {
    vi.useRealTimers()
  }
})

it.each(['pushed branch', 'main'] as const)('recovers from %s and stops the former owner on sync', async startingPoint => {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
  const origin = join(dataDir, 'origin.git')
  git(dataDir, 'init', '-q', '--bare', '-b', 'main', origin)
  const destination = testCheckout(dataDir, join(dataDir, 'destination'), origin)
  git(destination, 'push', '-q', 'origin', 'main')
  const main = git(destination, 'rev-parse', 'HEAD')
  const owner = await computer(join(dataDir, 'owner'))
  const holdBuild = (computer: Context) => {
    const entered = vi.fn<(signal: AbortSignal) => void>()
    computer.effect(() => computer.runtimes.add({
      id: 'fake',
      status: async () => ({ id: 'fake', label: 'Fake', where: 'Test', local: true, state: 'ready', detail: 'Ready.', models: ['m'], defaultModel: 'm', actions: [] }),
      async *chat(request) {
        entered(request.signal)
        await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }))
      },
    }))
    return entered
  }
  try {
    const self = ctx.nodes.self()
    ctx.projects.setAutoRun(projectId, false)
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Shared repository' })
    ctx.projects.setFolder(project.id, destination)
    ctx.projects.setAutoRun(project.id, true)
    ctx.projects.setRouter(project.id, { nodeId: self.id, name: self.name, moves: true })
    const scope = projectScope(project.id)
    const sync = (from: Context, to: Context) => to.oplog.apply(scope, from.oplog.since(scope, to.oplog.vector(scope)))
    owner.projects.adopt(ctx.projects.project(project.id)!, self.id)
    linkGrants.set(owner.root, nodeId => nodeId === self.id ? {
      agents: 'all', projects: 'all', may: [...LINK_ACTIONS], completed: 0, givenAt: 1, givenBy: 'Test project owner',
    } : undefined)
    sync(ctx, owner)
    const source = join(dataDir, 'source')
    git(dataDir, 'clone', '-q', origin, source)
    owner.projects.setFolder(project.id, source)
    const builder = owner.bots.create({ name: 'Original builder', role: 'developer', runtime: 'fake', model: '', instructions: '' })
    const originalRun = holdBuild(owner)
    const recoveredRun = holdBuild(ctx)
    const item = owner.projects.createTask({ projectId: project.id, name: 'Recover me', agentId: builder.id, pin: true })
    owner.work.start(item.id)
    // The fixture prepares a real Git worktree before the original builder starts.
    await expect.poll(() => originalRun.mock.calls.length, { timeout: 8_000 }).toBe(1)
    const active = owner.projects.task(item.id)!
    const { worktree, branch } = active
    if (worktree === undefined || branch === undefined) throw new Error('Expected the original task checkout.')
    writeFileSync(join(worktree, 'partial.txt'), 'Work in progress\n')
    git(worktree, 'add', 'partial.txt')
    git(worktree, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'First part')
    const pushed = startingPoint === 'pushed branch'
    const expectedHead = pushed ? git(worktree, 'rev-parse', 'HEAD') : main
    if (pushed) git(worktree, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`)
    writeFileSync(join(worktree, 'local-only.txt'), 'Unpublished work\n')
    sync(owner, ctx)

    const counter = active.ownerCounter!
    const loss = vi.fn()
    owner.on('task/ownership-lost', loss)
    const reason = { rule: EXPIRED_TASK_LEASE_RULE, text: 'The task lease was last renewed at least 30 minutes ago.' }
    const to = { ownerNode: self.id, ownerName: self.name, agentId: builderId, agentName: 'Local builder' }
    await ctx.roster.announce()
    const takeoverAt = Date.now() + TASK_LEASE_TAKEOVER_MS
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(takeoverAt)
    expect(ctx.router.reclaimStarted(item.id, to, reason, { nodeId: owner.nodes.self().id, counter })).toEqual({ moved: true })
    const backlog = ctx.projects.task(item.id)!
    expect(backlog).toMatchObject({ ...to, status: 'Backlog', ownerCounter: counter + 1 })
    expect(backlog.worktree).toBeUndefined()
    expect(backlog.dispatchState).toBeUndefined()
    expect(backlog.pin).toBeUndefined()
    expect(originalRun.mock.calls[0]?.[0].aborted).toBe(false)

    sync(ctx, owner)
    expect(loss).toHaveBeenCalledWith(project.id, item.id)
    expect(originalRun.mock.calls[0]?.[0].aborted).toBe(true)
    await expect.poll(() => owner.work.states()).toEqual([])
    expect(owner.projects.task(item.id)).toMatchObject({ status: 'Backlog', ownerCounter: counter + 1, ownerNode: self.id })
    expect(() => owner.projects.renewTaskLease(active)).toThrow('This computer lost the task.')

    await ctx.plugin(Scheduler)
    expect(await ctx.scheduler.look()).toEqual([item.id])
    // Restoring the checkout fetches a real test branch before the worker enters.
    await expect.poll(() => recoveredRun.mock.calls.length, { timeout: 8_000 }).toBe(1)
    const resumed = ctx.projects.task(item.id)!
    expect(resumed).toMatchObject({ status: 'In progress', worktree: expect.any(String), branch, diffStart: main, ownerCounter: counter + 1 })
    expect(git(resumed.worktree!, 'rev-parse', 'HEAD')).toBe(expectedHead)
    expect(existsSync(join(resumed.worktree!, 'partial.txt'))).toBe(pushed)
    expect(existsSync(join(resumed.worktree!, 'local-only.txt'))).toBe(false)
    expect(resumed.worktree).not.toBe(worktree)
    ctx.work.stop(item.id)
    await expect.poll(() => ctx.work.states()).toEqual([])
  } finally {
    vi.useRealTimers()
    await owner.fiber.dispose()
  }
}, 22_000)

it.each([false, true])('verifies a signed reclaim after restart with the lease compacted early: %s', async compactBeforeReclaim => {
  const owner = await computer(join(dataDir, 'owner'))
  try {
    const self = ctx.nodes.self()
    const from = owner.nodes.self().id
    const scope = projectScope(projectId)
    ctx.projects.setRouter(projectId, { nodeId: self.id, name: self.name, moves: true })
    owner.projects.adopt(ctx.projects.project(projectId)!, self.id)
    linkGrants.set(owner.root, id => id === self.id ? {
      projects: 'all', agents: 'all', may: [...LINK_ACTIONS], completed: 0, givenAt: 1, givenBy: 'Test project owner',
    } : undefined)
    const sync = (source: Context, destination: Context) =>
      destination.oplog.apply(scope, source.oplog.since(scope, destination.oplog.vector(scope)))
    sync(ctx, owner)
    const task = owner.projects.createTask({ projectId, ownerNode: from, name: 'Task with a signed lease' })
    const active = owner.projects.recordBuild(task.id, { status: 'In progress', dispatchState: 'working' })
    owner.projects.renewTaskLease(active)
    const lease = owner.oplog.since(scope, {}).findLast(op => op.field === TASK_LEASE)!
    sync(owner, ctx)
    await ctx.roster.announce()
    const to = { ownerNode: self.id, ownerName: self.name, agentId: builderId, agentName: 'Local builder' }
    const why = { rule: EXPIRED_TASK_LEASE_RULE, text: 'The task lease was last renewed at least 30 minutes ago.' }
    const reclaim = () => ctx.router.reclaimStarted(task.id, to, why, { nodeId: from, counter: active.ownerCounter! })
    expect(reclaim()).toEqual({ moved: false, reason: 'task lease is no longer expired' })
    expect(ctx.projects.task(task.id)).toMatchObject({ status: 'In progress', ownerNode: from })

    if (compactBeforeReclaim) {
      for (const node of [ctx, owner]) {
        expect(await node.oplog.compact(Date.now() + 31 * 24 * 60 * 60_000)).toBeGreaterThan(0)
        expect(node.oplog.since(scope, {}).some(op => op.id === lease.id)).toBe(false)
      }
    }
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + TASK_LEASE_TAKEOVER_MS)
    expect(reclaim()).toEqual({ moved: true })
    const moved = ctx.projects.task(task.id)!
    const receipt = moved.route!.last.at(-1)!.receipt!
    expect(moved.route?.last).toMatchObject([{ from, to: self.id, receipt: expect.stringMatching(/^[a-f0-9]{64}$/) }])
    expect(moved.route?.last.at(-1)).not.toHaveProperty('reclaim')
    expect(ctx.oplog.get(scope, 'task', task.id, 'route')).toMatchObject({ route: { last: [{
      reclaim: { lease: lease.id, agentId: builderId },
    }] } })
    expect(ctx.oplog.routerReclaimReceipt(scope, task.id, receipt)).toBe(true)
    if (compactBeforeReclaim) {
      sync(ctx, owner)
      expect(owner.oplog.routerReclaimReceipt(scope, task.id, receipt)).toBe(true)
    }
    expect(ctx.projects.taskLease(moved)).toBeNull()
    expect(ctx.projects.task(task.id)).toMatchObject({ ...to, status: 'Backlog', ownerCounter: active.ownerCounter! + 1 })
    expect(reclaim()).toEqual({ moved: false, reason: 'owner changed' })

    ctx.projects.setRouter(projectId, { nodeId: 'replacement', name: 'Replacement router', moves: true })
    expect(await ctx.oplog.compact(Date.now() + 31 * 24 * 60 * 60_000)).toBeGreaterThan(0)
    expect(ctx.oplog.since(scope, {}).some(op => op.id === lease.id)).toBe(false)
    await ctx.fiber.dispose()
    ctx = await computer(dataDir)
    await ctx.plugin(router, { dataDir })
    const write = vi.spyOn(ctx.oplog, 'write')
    expect(ctx.oplog.routerReclaimReceipt(scope, task.id, receipt)).toBe(true)
    expect(ctx.oplog.routerReclaimReceipt(scope, task.id, '0'.repeat(64))).toBe(false)
    expect(ctx.oplog.routerReclaimReceipt(scope, 'different-task', receipt)).toBe(false)
    expect(ctx.oplog.routerReclaimReceipt(projectScope('different-project'), task.id, receipt)).toBe(false)
    expect(write).not.toHaveBeenCalled()
    expect(ctx.projects.task(task.id, projectId)).toMatchObject({ ...to, status: 'Backlog', ownerCounter: active.ownerCounter! + 1 })
  } finally {
    vi.useRealTimers()
    await owner.fiber.dispose()
  }
})

it('moves a ready task in one write and journals where it went and why', async () => {
  const self = ctx.nodes.self()
  const parent = ctx.projects.createTask({ projectId, name: 'Parent' })
  ctx.projects.record(parent.id, { status: 'Done' })
  patch({ waitNotice: 'Waiting for a slot', parents: [parent.id] })
  const write = vi.spyOn(ctx.oplog, 'write')
  const journal = vi.spyOn(ctx.log, 'write')
  const notice = `Moved from ${self.name} to Destination, Destination builder: ${why.text}`

  expect(await request()).toEqual({ moved: true })
  expect(write).toHaveBeenCalledTimes(1)
  expect(write).toHaveBeenCalledWith(projectScope(projectId), 'task', task.id, expect.objectContaining({
    ...target, waitNotice: null, rebalanceNotice: notice, route: {
      moves: 1, at: expect.any(Number), runtime: 'fake', last: [
        { at: expect.any(Number), from: self.id, fromName: self.name, to: target.ownerNode, toName: target.ownerName, agentName: target.agentName, ...why },
      ],
    },
  }))
  expect(write.mock.calls[0]![3]).not.toHaveProperty('pin')
  expect(ctx.projects.task(task.id)).toMatchObject({ ...target, rebalanceNotice: notice, route: { moves: 1, runtime: 'fake' } })
  expect(ctx.projects.task(task.id)?.waitNotice).toBeUndefined()
  expect(journal).toHaveBeenCalledWith('info', 'router.handed_over', expect.objectContaining({
    taskId: task.id, data: { task: task.id, from: self.id, to: target.ownerNode, rule: why.rule, reason: why.text },
  }))

  await ctx.plugin(Scheduler)
  expect(await ctx.scheduler.look()).toEqual([])
  expect(() => ctx.work.start(task.id)).toThrow('Destination does this task')
  expect(ctx.work.states()).toEqual([])
})

it('recovers the exact signed handover after a lost response and a restart', async () => {
  const counter = task.ownerCounter!
  const from = ctx.nodes.self().id
  const allow = () => linkGrants.set(ctx.root, id => id === peer.peer ? {
    projects: [projectId], agents: 'all', may: [...LINK_ACTIONS], completed: 0, givenAt: 1, givenBy: 'Owner',
  } : undefined)
  ctx.projects.setRouter(projectId, { nodeId: peer.peer!, name: 'Router', moves: true })
  allow()
  const id = handoverOperationId(projectId, task.id, from, counter, peer.peer!, target)
  const operation = { id, projectId, counter }
  const send = (to = target, details = operation, receiptOnly = false, deadline = Date.now() + 5_000) =>
    createApi(ctx, peer).handlers['router.handover']!(task.id, to, {
      ...why, expectedAgentId: builderId, deadline, operation: { ...details, ...(receiptOnly ? { receiptOnly: true } : {}) },
    })

  const at = Date.now() - 301_000
  patch({ route: { moves: 0, at, last: [{ ...why, at, from, to: target.ownerNode, receipt: id }] } })
  expect(await send(target, operation, true)).toEqual({ moved: false, reason: 'handover receipt unavailable' })
  const firstWrite = vi.spyOn(ctx.oplog, 'write')
  await send() // The transport discards this response.
  expect(firstWrite).toHaveBeenCalledOnce()
  expect(ctx.projects.task(task.id)).toMatchObject({ ...target, ownerCounter: counter + 1, route: { moves: 1 } })
  const archived = await ctx.oplog.compact(Date.now() + 31 * 24 * 60 * 60_000)
  expect(archived).toBeGreaterThan(0)
  expect(ctx.oplog.since(projectScope(projectId), {}).some(op => op.field === 'route')).toBe(false)
  await ctx.fiber.dispose()

  ctx = await computer(dataDir)
  await ctx.plugin(router, { dataDir })
  allow()
  const write = vi.spyOn(ctx.oplog, 'write')
  const folder = vi.spyOn(ctx.projects, 'computerFolderReady').mockResolvedValue(false)
  expect(await send(target, operation, true, 0)).toEqual({ moved: true })
  expect(await send(target, operation, false, 0)).toEqual({ moved: true })
  expect(folder).not.toHaveBeenCalled()
  expect(await send({ ...target, agentId: 'different' }, operation, true)).toMatchObject({ moved: false, reason: 'invalid handover identity' })
  expect(await send(target, { ...operation, projectId: 'different' }, true)).toMatchObject({ moved: false, reason: 'invalid handover identity' })
  linkGrants.delete(ctx.root)
  expect(await send(target, operation, true)).toMatchObject({ moved: false, reason: 'router handover is no longer authorized' })
  allow()
  ctx.projects.setRouter(projectId, { nodeId: 'replacement', name: 'Replacement', moves: true })
  expect(await send(target, operation, true)).toMatchObject({ moved: false, reason: 'only the project router may ask by itself' })
  expect(write.mock.calls.filter(([, entity]) => entity === 'task')).toEqual([])
  expect(ctx.projects.task(task.id)).toMatchObject({ ...target, ownerCounter: counter + 1, route: { moves: 1 } })
})

it.each(['same owner', 'new owner'] as const)('proves a first placement for a %s using the exact signed generation', async kind => {
  const self = ctx.nodes.self()
  ctx.projects.setRouter(projectId, { nodeId: peer.peer!, name: 'Router', moves: true })
  const allow = () => linkGrants.set(ctx.root, id => id === peer.peer ? {
    projects: [projectId], agents: 'all', may: [...LINK_ACTIONS], completed: 0, givenAt: 1, givenBy: 'Owner',
  } : undefined)
  allow()

  const placed = ctx.projects.createTask({ projectId, name: 'Awaiting first placement' })
  const scope = projectScope(projectId)
  const counter = placed.ownerCounter!
  const at = placed.placement!.at
  const destination = kind === 'same owner' ? { ownerNode: self.id, ownerName: self.name }
    : { ownerNode: target.ownerNode, ownerName: target.ownerName }
  const generation = () => ctx.oplog.routerPlacementRequest(scope, placed.id, self.id, counter)!.generation
  const operationFor = (placementGeneration: string) => ({
    id: handoverOperationId(projectId, placed.id, self.id, counter, peer.peer!, destination, placementGeneration),
    projectId, counter, placementGeneration,
  })
  const send = (operation: ReturnType<typeof operationFor>, read = false) =>
    createApi(ctx, peer).handlers['router.handover']!(placed.id, destination, read
      ? { rule: 'handover receipt', text: '', deadline: 0, operation: { ...operation, receiptOnly: true } }
      : { rule: 'placed', text: 'capacity', expectedPlacementAt: at, expectedAgentId: null, operation })

  const old = operationFor(generation())
  ctx.oplog.write(scope, 'task', placed.id, { placement: null })
  ctx.oplog.write(scope, 'task', placed.id, { placement: { at } })
  const active = operationFor(generation())
  expect(active.placementGeneration).not.toBe(old.placementGeneration)
  expect(ctx.projects.task(placed.id)?.placement?.at).toBe(at)
  const write = vi.spyOn(ctx.oplog, 'write')
  expect(await send(old)).toEqual({ moved: false, reason: 'placement changed' })
  expect(await send(active, true)).toEqual({ moved: false, reason: 'handover receipt unavailable' })
  expect(write).not.toHaveBeenCalled()

  expect(await send(active)).toEqual({ moved: true, placementReceipt: active.id })
  expect(write).toHaveBeenCalledOnce()
  const nextCounter = kind === 'same owner' ? counter : counter + 1
  expect(ctx.projects.task(placed.id)).toMatchObject({ ...destination, ownerCounter: nextCounter })
  expect(ctx.projects.task(placed.id)?.placement).toBeUndefined()
  expect(ctx.projects.task(placed.id)?.route).toBeUndefined()
  const placedAgain = kind === 'same owner' ? ctx.oplog.write(scope, 'task', placed.id, { placement: { at } })[0]?.id : undefined
  expect(await ctx.oplog.compact(Date.now() + 31 * 24 * 60 * 60_000)).toBeGreaterThan(0)
  expect(ctx.oplog.since(scope, {}).some(op => op.field === 'placement')).toBe(false)
  await ctx.fiber.dispose()

  ctx = await computer(dataDir)
  await ctx.plugin(router, { dataDir })
  allow()
  const afterRestart = vi.spyOn(ctx.oplog, 'write')
  const folder = vi.spyOn(ctx.projects, 'computerFolderReady').mockResolvedValue(false)
  expect(await send(active, true)).toEqual({ moved: true, placementReceipt: active.id })
  expect(await send(old, true)).toEqual({ moved: false, reason: 'handover receipt unavailable' })
  linkGrants.delete(ctx.root)
  expect(await send(active, true)).toEqual({ moved: false, reason: 'router handover is no longer authorized' })
  expect(afterRestart).not.toHaveBeenCalled()
  expect(folder).not.toHaveBeenCalled()
  expect(ctx.projects.task(placed.id)).toMatchObject({ ...destination, ownerCounter: nextCounter })
  expect(ctx.oplog.routerPlacementRequest(scope, placed.id, destination.ownerNode, nextCounter)?.generation).toBe(placedAgain)
})

it('refuses a handover when the link is revoked during the folder check', async () => {
  ctx.projects.setRouter(projectId, { nodeId: peer.peer!, name: 'Router', moves: true })
  linkGrants.set(ctx.root, () => ({
    projects: [projectId], agents: 'all', may: [...LINK_ACTIONS], completed: 0, givenAt: 1, givenBy: 'Owner',
  }))
  const counter = task.ownerCounter!
  const id = handoverOperationId(projectId, task.id, ctx.nodes.self().id, counter, peer.peer!, target)
  vi.spyOn(ctx.projects, 'computerFolderReady').mockImplementation(async () => {
    linkGrants.delete(ctx.root)
    return true
  })
  const write = vi.spyOn(ctx.oplog, 'write')
  const result = await createApi(ctx, peer).handlers['router.handover']!(task.id, target, {
    ...why, operation: { id, projectId, counter },
  })
  expect(result).toEqual({ moved: false, reason: 'router handover is no longer authorized' })
  expect(write).not.toHaveBeenCalled()
  expect(ctx.projects.task(task.id)).toMatchObject({ ownerNode: ctx.nodes.self().id, ownerCounter: counter })
})

it.each([
  [{ deadline: 0 }, 'handover expired'],
  [{ expectedAgentId: 'old-agent' }, 'agent changed'],
] as const)('refuses an automated request with stale details %j', async (details, reason) => {
  const write = vi.spyOn(ctx.oplog, 'write')
  const api = createApi(ctx, peer)
  expect(await api.handlers['router.handover']!(task.id, target, { ...why, ...details })).toEqual({ moved: false, reason })
  expect(write).not.toHaveBeenCalled()
})

it('clears the old agent, retains the original runtime and keeps the latest three moves', () => {
  const at = Date.now() - 301_000
  const last = [3, 2, 1].map(offset => ({
    at: at - offset, from: 'first', fromName: 'First', to: 'second', toName: 'Second', ...why,
  }))
  patch({ route: { moves: 1, at, runtime: 'original', last } })
  const { ownerNode, ownerName } = target
  const write = vi.spyOn(ctx.oplog, 'write')
  expect(ctx.router.handover(task.id, { ownerNode, ownerName }, why)).toEqual({ moved: true })
  expect(write.mock.calls[0]![3]).toMatchObject({ agentId: null, agentName: null })
  const moved = ctx.projects.task(task.id)!
  expect(moved.agentId).toBeUndefined()
  expect(moved.agentName).toBeUndefined()
  expect(moved.route).toMatchObject({ moves: 2, runtime: 'original', last: [
    last[1], last[2], expect.objectContaining({ to: ownerNode, ...why }),
  ] })
})

it.each([
  ['not the owner', () => patch({ ownerNode: 'elsewhere' })],
  ['not waiting in Backlog', () => patch({ status: 'In progress' })],
  ['not waiting in Backlog', () => patch({ dispatchState: 'queued' })],
  ['waiting for a parent', () => patch({ parents: [ctx.projects.createTask({ projectId, name: 'Parent' }).id] })],
  ['pinned', () => patch({ pin: { nodeId: ctx.nodes.self().id } })],
  ['started before', () => patch({ branch: 'existing-branch' })],
  ['moved twice', () => patch({ route: { moves: 2, at: Date.now() - 301_000, last: [] } })],
  ['moved lately', () => patch({ route: { moves: 1, at: Date.now() - 120_000, last: [] } })],
  ['emergency stop', () => ctx.brakes.stop()],
  ['board does not run on its own', () => ctx.projects.setAutoRun(projectId, false)],
  ['moving waiting tasks is off', () => ctx.projects.setRebalanceWaiting(projectId, false)],
] as const)('refuses without writing when the reason is %s', async (reason, arrange) => {
  arrange()
  const write = vi.spyOn(ctx.oplog, 'write')
  const journal = vi.spyOn(ctx.log, 'write')
  expect(await request()).toEqual({ moved: false, reason })
  expect(write).not.toHaveBeenCalled()
  expect(journal).toHaveBeenCalledWith('info', 'router.handover_refused', expect.objectContaining({
    taskId: task.id, data: { task: task.id, from: ctx.projects.task(task.id)?.ownerNode, to: target.ownerNode, rule: why.rule, reason },
  }))
})

it.each([
  ['another peer', { ...peer, peer: 'another-computer' }],
  ['a peer without attribution', { ...peer, asking: undefined }],
  ['a local window', { ...device, local: true }],
  ['a remote window', { ...peer, asking: AT_THE_WINDOW }],
  ['a forwarded coordinator', { ...peer, asking: { for: { kind: 'coordinator', name: 'Program' }, scope: 'coordinate' } }],
] satisfies Array<[string, ApiHost]>)('refuses a call from %s', (_caller, host) => {
  const write = vi.spyOn(ctx.oplog, 'write')
  expect(request(host)).toEqual({ moved: false, reason: 'only the project router may ask by itself' })
  expect(write).not.toHaveBeenCalled()
})

it.each([
  ['a paired device', { ...device, scope: 'view' }, VIEW_ONLY],
  ['a paired coordinator', { ...device, scope: 'coordinate' }, 'only the project router may ask by itself'],
  ['an agent run', { ...peer, asking: { for: { kind: 'agent', agentId: 'builder' } } }, NOT_FOR_AN_AGENT],
] satisfies Array<[string, ApiHost, string]>)('rejects a call from %s', (_caller, host, reason) => {
  const write = vi.spyOn(ctx.oplog, 'write')
  expect(() => request(host)).toThrow(reason)
  expect(write).not.toHaveBeenCalled()
})

it('drops an old queue entry if ownership changes while dispatch is waiting', async () => {
  let resume!: () => void
  const waiting = new Promise<void>(resolve => { resume = resolve })
  const beforeWork = vi.fn(async () => { await waiting; return false })
  ctx.nodes.updater = { beforeWork } as never
  ctx.work.start(task.id)
  try {
    await expect.poll(() => beforeWork.mock.calls.length).toBeGreaterThan(0)
    expect(ctx.work.states()).toMatchObject([{ taskId: task.id, state: 'queued' }])
    expect(await request()).toEqual({ moved: false, reason: 'not waiting in Backlog' })
    // Simulate a stale local queue entry surviving an ownership write.
    ctx.projects.reassign(task.id, target)
  } finally {
    resume()
  }
  await expect.poll(() => ctx.work.states()).toEqual([])
  expect(ctx.projects.task(task.id)).toMatchObject({ ...target, status: 'Backlog' })
})

it('refuses an old-owner start that was waiting for agent selection', async () => {
  patch({ agentId: null, agentName: null })
  const pickAgent = ctx.work.pickAgent.bind(ctx.work)
  let resume!: () => void
  const waiting = new Promise<void>(resolve => { resume = resolve })
  const pick = vi.spyOn(ctx.work, 'pickAgent').mockImplementation(async id => {
    const chosen = await pickAgent(id)
    await waiting
    return chosen
  })
  const starting = ctx.work.assignAndStart(task.id)
  try {
    expect(pick).toHaveBeenCalledWith(task.id)
    expect(await request()).toEqual({ moved: true })
  } finally {
    resume()
  }
  await expect(starting).rejects.toThrow('Destination does this task')
  expect(ctx.work.states()).toEqual([])
})

it('starts an arriving task with a local builder when its agent ID belongs elsewhere', async () => {
  const journal = vi.spyOn(ctx.log, 'write')
  const entered = vi.fn()
  ctx.effect(() => ctx.runtimes.add({
    id: 'fake',
    status: async () => ({ id: 'fake', label: 'Fake', where: 'Test', local: true, state: 'ready', detail: 'Ready.', models: ['m'], defaultModel: 'm', actions: [] }),
    async *chat(request) {
      entered()
      await new Promise<void>(resolve => request.signal?.addEventListener('abort', () => resolve(), { once: true }))
    },
  }))
  patch({ agentId: target.agentId, agentName: target.agentName })
  await ctx.plugin(Scheduler)
  expect(await ctx.scheduler.look()).toEqual([task.id])
  await expect.poll(() => entered.mock.calls.length).toBeGreaterThan(0)
  expect(ctx.projects.task(task.id)).toMatchObject({ agentId: builderId, agentName: 'Local builder', status: 'In progress', dispatchState: 'working' })
  expect(journal).toHaveBeenCalledWith('info', 'router.picked', expect.objectContaining({ taskId: task.id, agentId: builderId, data: { rule: 'id' } }))
  ctx.work.stop(task.id)
  await expect.poll(() => ctx.work.states()).toEqual([])
})
