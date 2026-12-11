import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createApi } from '../src/main/api'
import { ProjectChat } from '../src/main/core/project-chat'
import { Scheduler } from '../src/main/core/scheduler'
import { Bots } from '../src/main/core/bots'
import { projectScope, TASK } from '../src/main/core/board'
import { Brakes } from '../src/main/core/brakes'
import { Chats } from '../src/main/core/chats'
import { Log } from '../src/main/core/log'
import { OpLog } from '../src/main/core/oplog'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Roster } from '../src/main/core/roster'
import { Runtimes } from '../src/main/core/runtimes'
import { Work } from '../src/main/core/work'
import * as router from '../src/main/plugins/router'
import { HandoverQueries, type HandoverOperation } from '../src/main/plugins/router/handover-receipt'
import { linkGrants } from '../src/main/link-permission'
import { LINK_ACTIONS, type NodeView, type Project } from '../src/shared/contract'
import { BY_ITSELF } from '../src/shared/initiator'
import type { LogEntry } from '../src/shared/logs'
import { EXPIRED_TASK_LEASE_RULE, ROUTING_VERSION, TASK_LEASE, TASK_LEASE_TAKEOVER_MS, taskLease, type RouterStatus } from '../src/shared/routing'
import { projectWithCheckout, sharedData } from './shared-data'

const remote = 'linked'
const advance = vi.advanceTimersByTimeAsync
let ctx: Context
let dataDir: string
let projectId: string
let entries: LogEntry[]

async function computer(dataDir: string): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Brakes)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Work, { dataDir, builderSpacingMs: 0 })
  await ctx.plugin(Log, { dataDir })
  return ctx
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-router-look-'))
  ctx = await computer(dataDir)
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  entries = []
  ctx.on('log/entry', entry => { if (entry.event.startsWith('router.')) entries.push(entry) })
  projectId = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Shadow' }).id
  vi.spyOn(ctx.projects, 'computerFolderReady').mockResolvedValue(true)
  ctx.projects.setAutoRun(projectId, true)
  vi.spyOn(ctx.nodes, 'list').mockReturnValue([
    { id: remote, name: 'Linked', url: '', linkedAt: 0, state: 'online', queued: [] },
    { id: 'offline', name: 'Offline', url: '', linkedAt: 0, state: 'offline', queued: [] },
  ] satisfies NodeView[])
  await ctx.plugin(Roster)
  await ctx.plugin(router, { dataDir })
})

afterEach(async () => {
  await ctx.fiber.dispose()
  vi.useRealTimers()
  vi.restoreAllMocks()
  rmSync(dataDir, { recursive: true, force: true })
})

function chooseRouter(moves = false, settings?: NonNullable<Project['router']>['settings']) {
  const { id: nodeId, name } = ctx.nodes.self()
  ctx.projects.setRouter(projectId, { nodeId, name, moves, ...(settings === undefined ? {} : { settings }) })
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

it('refuses handover until a shared project is reread after isolation', async () => {
  await ctx.plugin(Scheduler)
  const self = ctx.nodes.self()
  ctx.projects.setRouter(projectId, { nodeId: remote, name: 'Linked', moves: true })
  const waiting = task()
  const links = vi.mocked(ctx.nodes.list)
  links.mockReturnValue(ctx.nodes.list().map(link => ({ ...link, state: 'offline' })))
  ctx.emit('nodes/changed', links())
  vi.setSystemTime(Date.now() + 300_000)

  const to = { ownerNode: remote, ownerName: 'Linked' }
  const why = { rule: 'only candidate', text: 'A free slot on Linked' }
  expect(ctx.router.handover(waiting.id, to, why)).toEqual({ moved: false, reason: 'waiting for shared project sync' })
  ctx.emit('nodes/event', remote, { type: 'activity/link', online: true })
  const api = createApi(ctx, { local: false, peer: remote, asking: BY_ITSELF, pickFolder: async () => undefined, openExternal: async () => {} })
  try {
    await expect(api.handlers['router.handover']!(waiting.id, to, why)).resolves.toEqual({ moved: false, reason: 'waiting for shared project sync' })
    expect(ctx.projects.task(waiting.id)?.ownerNode).toBe(self.id)
    expect(lines('router.handed_over')).toEqual([])
  } finally {
    api.dispose()
  }
})

it('gives a router task a local owner, then places it once without using a move', async () => {
  chooseRouter(true)
  const self = ctx.nodes.self()
  vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => status())
  const waiting = ctx.projects.createTask({ projectId, name: 'Router decides' }, { kind: 'person' })
  expect(waiting).toMatchObject({ ownerNode: self.id, ownerName: self.name, placement: { at: Date.now() } })
  expect(waiting.agentId).toBeUndefined()
  expect(waiting.pin).toBeUndefined()
  const write = vi.spyOn(ctx.oplog, 'write')
  await advance(300)
  const placed = ctx.projects.task(waiting.id)!
  expect(placed.ownerNode).toBe(remote)
  expect(placed.agentId).toBeUndefined()
  expect(placed.placement).toBeUndefined()
  expect(placed.route?.moves ?? 0).toBe(0)
  expect(lines('router.placed')).toMatchObject([{ taskId: waiting.id, data: { computer: remote, reason: 'capacity' } }])
  expect(write).toHaveBeenCalledOnce()
  await advance(30_000)
  expect(write).toHaveBeenCalledOnce()
  expect(lines('router.placed')).toHaveLength(1)
})

it.each(['old owner', 'upgraded owner with old data', 'lost response'] as const)('places a remote task with %s', async mode => {
  const ownerDir = join(dataDir, 'owner')
  const owner = await computer(ownerDir)
  try {
    await owner.plugin(Roster)
    await owner.plugin(router, { dataDir: ownerDir })
    expect(owner.router.status().placementReceipts).toBe(true)
    chooseRouter(true)
    const self = ctx.nodes.self()
    const other = owner.nodes.self()
    const scope = projectScope(projectId)
    const sync = (from: Context, to: Context) => to.oplog.apply(scope, from.oplog.since(scope, to.oplog.vector(scope)))
    owner.projects.adopt(ctx.projects.project(projectId)!)
    sync(ctx, owner)
    const historicalTaskId = mode === 'upgraded owner with old data' ? randomUUID() : undefined
    if (historicalTaskId !== undefined) {
      // Recreate the exact persisted placement of a pre-claim owner before upgrading.
      const reader = new OpLog(owner.db.database, self.id, owner.db.transaction)
      const lamport = owner.oplog.since(scope, {}).at(-1)?.lamport ?? 0
      const seq = owner.oplog.vector(scope)[other.id] ?? 0
      const at = Date.now()
      const fields = { createdAt: at, name: 'Old pending task', status: 'Backlog', ownerNode: other.id,
        ownerName: other.name, placement: { at } }
      const old = Object.entries(fields).map(([field, value], index) => ({
        scope, entity: TASK, entityId: historicalTaskId, id: randomUUID(), node: other.id, lamport: lamport + index + 1,
        seq: seq + index + 1, field, value, base: null, at: new Date(at).toISOString(),
      }))
      const touched: Parameters<OpLog['apply']>[2] = []
      expect(reader.apply(scope, old, touched, undefined, other.id).applied).toBe(old.length)
      owner.emit('oplog/changed', scope, touched)
    }
    const waiting = historicalTaskId === undefined ? owner.projects.createTask({ projectId, name: 'First remote placement' })
      : owner.projects.task(historicalTaskId, projectId)!
    expect(waiting.placement).toBeDefined()
    sync(owner, ctx)
    const links = [{ ...ctx.nodes.list()[0]!, id: other.id, name: other.name }]
    vi.mocked(ctx.nodes.list).mockReturnValue(links)
    const localStatus = () => ({ ...status(), nodeId: self.id, name: self.name })
    vi.spyOn(ctx.router, 'status').mockImplementation(localStatus)
    vi.spyOn(owner.projects, 'computerFolderReady').mockResolvedValue(true)
    linkGrants.set(owner.root, nodeId => nodeId === self.id ? {
      projects: [projectId], agents: 'all', may: [...LINK_ACTIONS], completed: 0, givenAt: 1, givenBy: 'Project owner',
    } : undefined)

    const pending = new HandoverQueries(dataDir)
    let advertisePlacement = mode !== 'old owner'
    let restarted = false
    const answer: typeof ctx.nodes.call = async (_id, method, args, asking) => {
      if (method === 'router.status') return {
        ...status(), nodeId: other.id, takes: false, handoverReceipts: true,
        placementReceipts: advertisePlacement ? true : undefined,
      }
      const { operation } = args[2] as { operation?: HandoverOperation }
      if (operation?.receiptOnly && !restarted) return undefined
      const api = createApi(owner, { local: false, peer: self.id, asking, pickFolder: async () => undefined, openExternal: async () => {} })
      try {
        const result = await api.handlers[method]!(...args)
        if (operation && !restarted) {
          expect(pending.read()).toMatchObject([{ taskId: waiting.id, operation }])
          expect(result).toMatchObject({ moved: true, placementReceipt: operation.id })
          throw new Error('Lost placement response')
        }
        return result
      } finally {
        api.dispose()
      }
    }

    const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(answer)
    if (mode === 'lost response') {
      const proof = vi.spyOn(ctx.oplog, 'routerPlacementRequest').mockReturnValue(undefined)
      await advance(15_000)
      expect(call.mock.calls.filter(([, method]) => method === 'router.handover')).toEqual([])
      expect(lines('router.placement_waiting')).toMatchObject([{ taskId: waiting.id }])
      expect(owner.projects.task(waiting.id)?.placement).toBeDefined()
      proof.mockRestore()
      await advance(15_000)
    } else await advance(300)
    const placements = call.mock.calls.filter(([, method]) => method === 'router.handover')
    expect(placements[0]?.[2][2]).toMatchObject({ rule: 'placed', expectedPlacementAt: waiting.placement!.at })
    expect(owner.projects.task(waiting.id)).toMatchObject({ ownerNode: self.id, ownerCounter: (waiting.ownerCounter ?? 0) + 1 })
    expect(owner.projects.task(waiting.id)?.placement).toBeUndefined()
    expect(owner.projects.task(waiting.id)?.route).toBeUndefined()
    if (mode !== 'lost response') {
      expect(placements).toHaveLength(1)
      expect(placements[0]?.[2][2]).not.toHaveProperty('operation')
      expect(placements[0]?.[2][2]).toMatchObject(historicalTaskId === undefined ? {} : { expectedLegacyPlacementId: expect.any(String) })
      expect(pending.read()).toEqual([])
      return
    }

    const [record] = pending.read()
    expect(record?.operation.placementGeneration).toBeDefined()
    expect(ctx.projects.task(waiting.id)?.placement).toBeDefined()
    await ctx.fiber.dispose()
    ctx = await computer(dataDir)
    ctx.on('log/entry', entry => { if (entry.event.startsWith('router.')) entries.push(entry) })
    restarted = true
    advertisePlacement = false
    vi.spyOn(ctx.nodes, 'list').mockReturnValue(links)
    const resumed = vi.spyOn(ctx.nodes, 'call').mockImplementation(answer)
    await ctx.plugin(Roster)
    await ctx.plugin(router, { dataDir })
    vi.spyOn(ctx.router, 'status').mockImplementation(localStatus)
    const handovers = () => resumed.mock.calls.filter(([, method]) => method === 'router.handover')
    await advance(300)
    expect(handovers()).toEqual([])
    expect(pending.read()).toEqual([record])
    advertisePlacement = true
    await advance(15_000)
    expect(handovers()).toEqual([[other.id, 'router.handover', [waiting.id, expect.objectContaining({ ownerNode: self.id }),
      expect.objectContaining({ deadline: 0, operation: { ...record!.operation, receiptOnly: true } })], BY_ITSELF]])
    expect(pending.read()).toEqual([])
    expect(lines('router.handover_confirmed')).toHaveLength(1)
    await advance(15_000)
    expect(handovers()).toHaveLength(1)
    sync(owner, ctx)
    expect(ctx.projects.task(waiting.id)?.ownerNode).toBe(self.id)
    expect(ctx.projects.task(waiting.id)?.placement).toBeUndefined()
  } finally {
    await owner.fiber.dispose()
  }
})

it('keeps a task local when the destination cannot confirm its advertised folder', async () => {
  chooseRouter(true)
  const self = ctx.nodes.self()
  vi.mocked(ctx.projects.computerFolderReady).mockRestore()
  const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(async (_id, method) =>
    method === 'projects.folderReady' ? false : status())
  const waiting = ctx.projects.createTask({ projectId, name: 'Router decides' })
  await advance(300)
  expect(call).toHaveBeenCalledWith(remote, 'projects.folderReady', [projectId, ctx.projects.folderOrigin(projectId)], BY_ITSELF)
  expect(ctx.projects.task(waiting.id)).toMatchObject({ ownerNode: self.id, placement: waiting.placement })
  expect(lines('router.placed')).toEqual([])
})

it.each(['answers later', 'is stopped'])('retries a start after a busy folder check unless the task %s', async outcome => {
  const api = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => {} })
  const call = vi.spyOn(ctx.nodes, 'call')
  let answers = false
  call.mockImplementation(async (_id, method) => method === 'projects.folderReady' && !answers
    ? new Promise(() => {})
    : true)
  try {
    const waiting = task(remote)
    const started = expect(api.handlers['tasks.start']!(waiting.id)).rejects.toThrow(
      /^Linked is busy and hasn’t confirmed its project folder yet\. The start will retry automatically\.$/)
    await advance(19_999)
    expect(call.mock.calls.filter(([, method]) => method === 'projects.folderReady')).toHaveLength(2)
    expect(call.mock.calls.some(([, method]) => method === 'tasks.start')).toBe(false)
    await advance(1)
    await started
    await expect(api.handlers['tasks.buildWaits']!(projectId)).resolves.toMatchObject({
      [waiting.id]: { ownerNode: remote, notice: expect.stringContaining('will retry automatically') },
    })
    if (outcome === 'is stopped') await api.handlers['tasks.stop']!(waiting.id)
    answers = true
    await advance(5_000)
    expect(call.mock.calls.filter(([, method]) => method === 'tasks.start')).toHaveLength(outcome === 'is stopped' ? 0 : 1)
  } finally {
    api.dispose()
  }
})

it('shows the Folders notice as soon as the remote computer rules out its checkout', async () => {
  const api = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => {} })
  const call = vi.spyOn(ctx.nodes, 'call').mockResolvedValue(false)
  try {
    const waiting = task(remote)
    await expect(api.handlers['tasks.start']!(waiting.id)).rejects.toThrow(/has no checked folder.*Choose it in the project’s Folders/)
    await advance(25_000)
    expect(call.mock.calls).toEqual([[remote, 'projects.folderReady', [projectId, ctx.projects.folderOrigin(projectId)], BY_ITSELF]])
  } finally {
    api.dispose()
  }
})

it.each([false, true])('skips an excluded remote computer (has parent: %s)', async hasParent => {
  chooseRouter(true, { excluded: [remote] })
  const parent = hasParent ? task(remote) : undefined
  const waiting = ctx.projects.createTask({ projectId, name: 'Router decides', parents: parent ? [parent.id] : [] })
  vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => status())
  await advance(300)
  expect(ctx.projects.task(waiting.id)).toMatchObject({
    ownerNode: ctx.nodes.self().id, placement: waiting.placement,
  })
  expect(lines('router.placed')).toEqual([])
})


it.each([ROUTING_VERSION, ROUTING_VERSION - 1])('skips a computer left out in Project settings with status version %s', async version => {
  chooseRouter(true)
  fullOwner()
  const handlers = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => {} }).handlers
  expect(handlers['projects.update']!(projectId, { excludedBuildNodes: [remote, remote] })).toMatchObject({ excludedBuildNodes: [remote] })
  const waiting = ctx.projects.createTask({ projectId, name: 'Router decides' })
  const assigned = task()
  const calls = vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => ({ ...status(), version }))
  await advance(300)
  expect(ctx.router.overview().projects[0]?.whyNot[remote]).toBe('Left out in Project settings')
  expect(ctx.projects.task(waiting.id)?.placement).toEqual(waiting.placement)
  expect(ctx.projects.task(assigned.id)?.ownerNode).toBe(ctx.nodes.self().id)
  expect(calls.mock.calls.every(([, method]) => method === 'router.status')).toBe(true)
  expect(lines('router.placed')).toEqual([])
  expect(lines('router.moved')).toEqual([])
  expect(handlers['projects.update']!(projectId, { excludedBuildNodes: [] })).not.toHaveProperty('excludedBuildNodes')
})

it('skips excluded agents reported by a peer with the original routing status shape', async () => {
  chooseRouter(true)
  fullOwner()
  const self = ctx.nodes.self()
  const handlers = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => {} }).handlers
  const builder = ctx.bots.create({ name: 'Assigned', role: 'builder', runtime: 'fake', model: '', instructions: '' })
  const existingExclusion = self.id + ':' + builder.id
  const excludedBuildAgents = [remote + ':free', existingExclusion]
  expect(handlers['projects.update']!(projectId, { excludedBuildAgents: [...excludedBuildAgents, ...excludedBuildAgents] }))
    .toMatchObject({ excludedBuildAgents })
  const waiting = task()
  const assigned = ctx.projects.createTask({ projectId, ownerNode: self.id, agentId: builder.id, name: 'Keep assignment' })
  const calls = vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => status())
  await advance(300)
  expect(ctx.router.overview().projects[0]).toMatchObject({
    whyNot: { [remote]: 'Kept out of building in Project settings' },
    skippedBuilders: { [remote]: ['Free'] },
  })
  expect(lines('router.moved')).toEqual([])
  expect(calls.mock.calls.every(([, method]) => method === 'router.status')).toBe(true)

  expect(handlers['projects.update']!(projectId, { excludedBuildAgents: [existingExclusion] }))
    .toMatchObject({ excludedBuildAgents: [existingExclusion] })
  vi.spyOn(ctx.roster, 'list').mockReturnValue([{ nodeId: remote, name: 'Linked', busy: 0,
    agents: [{ id: 'free', name: 'Free', runtime: 'fake', role: 'builder' }],
  }])
  await advance(15_000)
  expect(ctx.projects.task(waiting.id)?.ownerNode).toBe(remote)
  expect(ctx.projects.task(assigned.id)).toMatchObject({ ownerNode: self.id, agentId: builder.id })
})

it('blocks moves into an excluded computer and still routes its ready work out', async () => {
  chooseRouter(false, { excluded: [remote] })
  const self = ctx.nodes.self()
  const local = fullOwner()
  const incoming = task()
  const outgoing = task(remote)
  vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => ({ ...status(), working: 1 }))
  await advance(300)
  expect(lines('router.would_move')).toEqual([])

  local.mockImplementation(() => ({ ...status(), nodeId: self.id, name: self.name }))
  await advance(15_000)
  expect(lines('router.would_move')).toMatchObject([
    { taskId: outgoing.id, data: { from: remote, to: { nodeId: self.id } } },
  ])
  expect(ctx.projects.task(incoming.id)?.ownerNode).toBe(self.id)
})

it('routes only to a builder listed for that computer', async () => {
  chooseRouter(false, { builders: [remote + ':listed'] })
  const self = ctx.nodes.self()
  const available = () => {
    const snapshot = status()
    snapshot.builders.push({ id: 'listed', name: 'Listed', runtime: 'fake', free: true })
    snapshot.projects[projectId]!.builders.push('listed')
    return snapshot
  }
  vi.spyOn(ctx.router, 'status').mockImplementation(() => ({ ...available(), nodeId: self.id }))
  vi.spyOn(ctx.nodes, 'list').mockReturnValue([
    ...ctx.nodes.list(), { id: 'other', name: 'Other', url: '', linkedAt: 0, state: 'online', queued: [] },
  ])
  vi.spyOn(ctx.nodes, 'call').mockImplementation(async id => ({ ...available(), nodeId: id, working: id === 'other' ? 1 : 0 }))
  const waiting = task('other')
  await advance(300)
  expect(lines('router.would_move')).toMatchObject([
    { taskId: waiting.id, data: { to: { nodeId: remote, agentId: 'listed' }, candidates: [{ nodeId: remote }] } },
  ])
})

it.each(['never', 'any'] as const)('routes with the merger policy %s', async mergerBuilds => {
  chooseRouter(false, { mergerBuilds })
  ctx.projects.setMerger(projectId, { nodeId: remote, agentId: 'free', name: 'Linked' })
  fullOwner()
  const waiting = task()
  vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => status())
  await advance(300)
  if (mergerBuilds === 'never') {
    expect(lines('router.would_move')).toEqual([])
    return
  }

  const other = { id: 'other', name: 'Other', url: '', linkedAt: 0, state: 'online' as const, queued: [] }
  vi.spyOn(ctx.nodes, 'list').mockReturnValue([...ctx.nodes.list(), other])
  vi.mocked(ctx.nodes.call).mockImplementation(async id => ({ ...status(), nodeId: id }))
  ctx.projects.record(waiting.id, { status: 'Done' })
  const next = task()
  await advance(15_000)
  expect(lines('router.would_move')).toMatchObject([
    { taskId: waiting.id, data: { to: { nodeId: remote }, rule: 'only candidate' } },
    { taskId: next.id, data: { to: { nodeId: remote }, rule: 'id' } },
  ])
})

it('advertises a local opt-out and skips that computer as a destination', async () => {
  chooseRouter()
  const self = ctx.nodes.self()
  const localStatus = ctx.router.status.bind(ctx.router)
  vi.spyOn(ctx.router, 'status').mockImplementation(() => ({ ...status(), nodeId: self.id, takes: localStatus().takes }))
  const handlers = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => {} }).handlers
  handlers['router.setTakes']!(false)
  expect(handlers['router.status']!()).toMatchObject({ takes: false })
  const waiting = task(remote)
  vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => ({ ...status(), working: 1 }))
  await advance(300)
  expect(lines('router.would_move')).toEqual([])

  handlers['router.setTakes']!(true)
  await advance(15_000)
  expect(lines('router.would_move')).toMatchObject([{ taskId: waiting.id, data: { to: { nodeId: self.id } } }])
})

it('places with a waiting parent even while the routing board is held for Review', async () => {
  chooseRouter(true)
  ctx.projects.setReviewLimit(projectId, 1)
  ctx.projects.createTask({ projectId, name: 'Review task', status: 'Review', ownerNode: ctx.nodes.self().id })
  const parent = task(remote)
  const waiting = ctx.projects.createTask({ projectId, name: 'Router child', parents: [parent.id] })
  vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => status())
  await advance(300)
  expect(ctx.projects.task(parent.id)?.status).toBe('Backlog')
  expect(ctx.projects.task(waiting.id)).toMatchObject({ ownerNode: remote, status: 'Backlog' })
  expect(ctx.projects.task(waiting.id)?.placement).toBeUndefined()
  expect(lines('router.held')).toHaveLength(1)
  expect(lines('router.placed')).toMatchObject([{ taskId: waiting.id, data: { computer: remote, reason: 'parent' } }])
})

it('clears a placement on the same computer without adding route history', async () => {
  chooseRouter(true)
  const self = ctx.nodes.self()
  vi.spyOn(ctx.router, 'status').mockImplementation(() => ({ ...status(), nodeId: self.id, name: self.name }))
  vi.spyOn(ctx.nodes, 'call').mockResolvedValue(undefined)
  const waiting = ctx.projects.createTask({ projectId, name: 'Stay here' })
  await advance(300)
  const placed = ctx.projects.task(waiting.id)!
  expect(placed.ownerNode).toBe(self.id)
  expect(placed.placement).toBeUndefined()
  expect(placed.route).toBeUndefined()
  expect(lines('router.placed')).toHaveLength(1)
})

it.each([false, undefined])('leaves an unassigned draft ownerless with moves %s', moves => {
  if (moves !== undefined) chooseRouter(moves)
  const waiting = ctx.projects.createTask({ projectId, name: 'Nobody yet' })
  expect(waiting.ownerNode).toBeUndefined()
  expect(waiting.placement).toBeUndefined()
})

it('keeps the placement under emergency stop', async () => {
  chooseRouter(true)
  const waiting = ctx.projects.createTask({ projectId, name: 'Router waits' })
  const call = vi.spyOn(ctx.nodes, 'call')
  ctx.brakes.stop()
  await advance(30_000)
  expect(call).not.toHaveBeenCalled()
  expect(ctx.projects.task(waiting.id)?.placement).toEqual(waiting.placement)
})

it('starts on its owner after 45 seconds when the router is away', async () => {
  ctx.projects.setRouter(projectId, { nodeId: remote, name: 'Linked', moves: true })
  const builder = ctx.bots.create({ name: 'Local builder', role: 'developer', runtime: 'fake', model: '', instructions: '' })
  const waiting = ctx.projects.createTask({ projectId, name: 'Router away' })
  vi.spyOn(ctx.work, 'builderStatus').mockReturnValue({ cores: 1, limit: 1, running: 0, queued: 0 })
  const start = vi.spyOn(ctx.work, 'start').mockImplementation(id => {
    ctx.projects.record(id, { status: 'In progress' })
  })
  await ctx.plugin(Scheduler)
  await advance(44_999)
  expect(start).not.toHaveBeenCalled()
  expect(ctx.projects.task(waiting.id)?.agentId).toBeUndefined()
  await advance(1)
  expect(start).toHaveBeenCalledOnce()
  expect(ctx.projects.task(waiting.id)).toMatchObject({ agentId: builder.id, ownerNode: ctx.nodes.self().id, status: 'In progress' })
  expect(ctx.projects.task(waiting.id)?.placement).toBeUndefined()
})

it('gives an explicitly cleared assignment a local owner and placement', () => {
  chooseRouter(true)
  const assigned = ctx.projects.createTask({ projectId, name: 'Assigned task', ownerNode: remote }, { kind: 'person' })
  expect(assigned.pin).toBeDefined()
  const waiting = ctx.projects.updateTask(assigned.id, { agentId: '' }, { kind: 'person' })
  expect(waiting).toMatchObject({ ownerNode: ctx.nodes.self().id, placement: { at: Date.now() } })
  expect(waiting.agentId).toBeUndefined()
  expect(waiting.pin).toBeUndefined()
})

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
  expect(ctx.router.overview().projects).toMatchObject([{ id: projectId, name: 'Shadow', moves: false }])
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
    taskId: waiting.id, msg: expect.stringContaining('Routing rule (only candidate).'),
    data: { taskId: waiting.id, from: waiting.ownerNode,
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

it.each(['held', 'memory', 'capacity'] as const)('journals the %s rule on both sides of a handover', async rule => {
  chooseRouter(true)
  ctx.bots.create({ name: 'Owner builder', role: 'developer', runtime: 'fake', model: '', instructions: '' })
  const read = ctx.router.status.bind(ctx.router)
  vi.spyOn(ctx.router, 'status').mockImplementation(() => ({
    ...read(), limit: 1, targetLimit: 1, working: 0, queued: 0, builderLoad: { load: 0, cores: 10 },
    ...(rule === 'held' ? { limit: 0, hold: { kind: 'merge' } as const } : {}),
    ...(rule === 'memory' ? { memory: { freePercent: 15, at: Date.now() } } : {}),
  }))
  vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => ({
    ...status(), builderLoad: { load: 0, cores: 16 },
  }))
  ctx.oplog.write('global', 'node', remote, {
    name: status().name, agents: [{ ...status().builders[0]!, role: 'developer', accessLevels: ['ask', 'full'] }],
  })
  const waiting = task()

  await advance(300)

  expect(ctx.projects.task(waiting.id)?.ownerNode).toBe(remote)
  const detail = rule === 'held' ? 'was held. Waiting for room: merge checks have priority.' : rule === 'memory' ? '15% free memory' : 'more builder capacity'
  for (const event of ['router.handed_over', 'router.moved']) {
    const journal = lines(event)
    expect(journal).toMatchObject([{ taskId: waiting.id, msg: expect.stringContaining(detail), data: { rule } }])
    expect(journal[0]?.msg).toContain(`Routing rule (${rule}).`)
  }
})

it('accepts status that arrives after a short main-thread pause', async () => {
  chooseRouter()
  fullOwner()
  task()
  vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => {
    await new Promise(resolve => setTimeout(resolve, 5_100))
    return status()
  })
  await advance(5_400)
  expect(ctx.router.overview().lastLook).toMatchObject({ durationMs: 5_100, unanswered: [] })
  expect(lines('router.would_move')).toHaveLength(1)
  expect(lines('router.unreachable')).toHaveLength(0)
})

it('drops answers beyond the lag allowance, reports the second miss once, and resets on recovery', async () => {
  chooseRouter()
  fullOwner()
  task()
  const late = async () => {
    await new Promise(resolve => setTimeout(resolve, 10_000))
    return status()
  }
  const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(late)
  await advance(9_300)
  expect(ctx.router.overview().lastLook).toMatchObject({ durationMs: 9_000, unanswered: [remote] })
  expect(ctx.router.overview().statuses[remote]).toBeUndefined()
  expect(ctx.router.overview().projects[0]?.whyNot[remote]).toBe('not answering')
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
  expect(call).toHaveBeenCalledWith(remote, 'router.status', [], BY_ITSELF)
  expect(ctx.router.overview().lastLook?.ready).toBe(1)
  expect(ctx.router.overview().projects[0]?.reviewHold).toEqual({ held: [ctx.nodes.self().id], open: [remote] })
  expect(ctx.router.overview().projects[0]?.whyNot[remote]).toBeNull()
})

it('lets a view-only device read the overview and drops linked statuses when it stops routing', async () => {
  chooseRouter(true)
  vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => status())
  const api = createApi(ctx, { local: false, scope: 'view', pickFolder: async () => undefined, openExternal: async () => {} })
  await advance(300)
  expect(api.handlers['router.overview']!()).toMatchObject({
    computer: { id: ctx.nodes.self().id, name: ctx.nodes.self().name },
    projects: [{ id: projectId, moves: true }],
    statuses: { [remote]: status() },
  })
  ctx.projects.setRouter(projectId, { nodeId: remote, name: 'Linked' })
  const overview = ctx.router.overview()
  expect(Object.keys(overview.statuses)).toEqual([ctx.nodes.self().id])
  expect(overview.projects).toEqual([])
  expect(overview.lastLook).toBeUndefined()
})

it('coalesces ten board changes in one second', async () => {
  chooseRouter()
  const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => status())
  for (let i = 0; i < 10; i++) {
    task()
    await advance(100)
  }
  expect(call).toHaveBeenCalledTimes(1)
  await advance(1_999)
  expect(call).toHaveBeenCalledTimes(1)
  await advance(1_001)
  expect(call).toHaveBeenCalledTimes(2)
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

it.each([
  ['full computer', true, 'same process'],
  ['busy agent', false, 'same process'],
  ['full computer', true, 'lost response'],
  ['full computer', true, 'before delivery'],
  ['full computer', true, 'revoked'],
] as const)('hands over a ready task from a %s, receipts %s, %s', async (blocker, receipts, mode) => {
  const owner = await computer(join(dataDir, 'owner'))
  try {
    await owner.plugin(Roster)
    await owner.plugin(router, { dataDir: join(dataDir, 'owner') })
    await owner.plugin(Scheduler)
    await ctx.plugin(ProjectChat)
    await ctx.plugin(Scheduler)
    chooseRouter(true)
    const self = ctx.nodes.self()
    const other = owner.nodes.self()
    const builder = ctx.bots.create({ name: 'Destination builder', role: 'developer', runtime: 'fake', model: '', instructions: '' })
    await ctx.roster.announce()
    owner.oplog.apply('global', ctx.oplog.since('global', owner.oplog.vector('global')))
    const entered = vi.fn()
    ctx.effect(() => ctx.runtimes.add({
      id: 'fake',
      status: async () => ({ id: 'fake', label: 'Fake', where: 'Test', local: true, state: 'ready', detail: 'Ready.', models: ['m'], defaultModel: 'm', actions: [] }),
      async *chat(request) {
        entered()
        await new Promise<void>(resolve => request.signal?.addEventListener('abort', () => resolve(), { once: true }))
      },
    }))
    const scope = projectScope(projectId)
    owner.projects.adopt(ctx.projects.project(projectId)!)
    const sync = (from: Context, to: Context) => to.oplog.apply(scope, from.oplog.since(scope, to.oplog.vector(scope)))
    sync(ctx, owner)
    vi.spyOn(owner.nodes, 'call').mockImplementation(async (_id, method, args) =>
      createApi(ctx, { local: false, peer: other.id, asking: BY_ITSELF, pickFolder: async () => undefined, openExternal: async () => {} }).handlers[method]!(...args))
    const suggested = owner.bots.create({ name: 'Suggested builder', role: 'builder', runtime: 'fake', model: '', instructions: '' })
    const assignment = { projectId, ownerNode: other.id, agentId: suggested.id }
    const parent = owner.projects.createTask({ projectId, name: 'Parent task', ownerNode: other.id, pin: true })
    const waiting = owner.projects.createTask({ ...assignment, name: 'Waiting task', parents: [parent.id], pin: false })
    const pinned = owner.projects.createTask({ ...assignment, name: 'Fixed task', pin: true })
    const started = owner.projects.createTask({ ...assignment, name: 'Previously started task', pin: false })
    owner.oplog.write(scope, TASK, started.id, { firstStartedAt: Date.now() })
    const capacity = { cores: 2, limit: blocker === 'full computer' ? 1 : 2, running: 1, queued: 0 }
    vi.spyOn(owner.work, 'builderStatus').mockReturnValue(capacity)
    vi.spyOn(owner.work, 'busy').mockImplementation(id => id === suggested.id)
    sync(owner, ctx)
    vi.spyOn(ctx.nodes, 'list').mockReturnValue([{ ...ctx.nodes.list()[0]!, id: other.id, name: other.name }])
    const local = ctx.router.status.bind(ctx.router)
    vi.spyOn(ctx.router, 'status').mockImplementation(() => {
      const snapshot = local()
      snapshot.projects[projectId]!.folder = true
      return snapshot
    })
    linkGrants.set(owner.root, nodeId => nodeId === self.id ? {
      agents: 'all', projects: 'all', may: [...LINK_ACTIONS], completed: 0, givenAt: 1, givenBy: 'Project owner',
    } : undefined)
    const journal = new HandoverQueries(dataDir)
    const handovers: unknown[] = []
    let restarted = false
    let advertiseReceipts = receipts
    const answer: typeof ctx.nodes.call = async (id, method, args, asking) => {
      expect(id).toBe(other.id)
      const api = createApi(owner, { local: false, peer: self.id, asking, pickFolder: async () => undefined, openExternal: async () => {} })
      if (method === 'router.handover' && mode !== 'same process' && !restarted) {
        const { operation } = args[2] as { operation: HandoverOperation }
        if (operation.receiptOnly) return undefined
        expect(journal.read()).toMatchObject([{
          taskId: waiting.id, from: other.id, to: { ownerNode: self.id, agentId: builder.id }, operation,
        }])
        if (mode === 'before delivery') throw new Error('Router stopped before delivery')
      }
      const downgraded = method === 'router.handover' && restarted && mode === 'before delivery'
      const result = downgraded
        ? await api.handlers[method]!(args[0], args[1], {
          rule: 'receipt query', text: '', deadline: (args[2] as { deadline: number }).deadline,
        })
        : await api.handlers[method]!(...args)
      if (method === 'router.status' && !advertiseReceipts) return { ...(result as RouterStatus), handoverReceipts: undefined }
      if (method === 'router.handover') {
        handovers.push(result)
        if (receipts && !restarted && handovers.length === 1) throw new Error('Lost handover response')
      }
      return result
    }
    const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(answer)
    await advance(300)
    expect(call.mock.calls.filter(([, method]) => method === 'router.handover')).toEqual([])
    owner.projects.record(parent.id, { status: 'Done' })
    sync(owner, ctx)
    await advance(3_000)
    const explanation = blocker === 'full computer' ? 'no free slot' : suggested.name
    const calls = call.mock.calls.filter(([, method]) => method === 'router.handover')
    if (mode !== 'same process') {
      const recorded = journal.read()[0]!
      expect(recorded).toBeDefined()
      const links = ctx.nodes.list()
      await ctx.fiber.dispose()
      ctx = await computer(dataDir)
      ctx.on('log/entry', entry => { if (entry.event.startsWith('router.')) entries.push(entry) })
      vi.spyOn(ctx.nodes, 'list').mockReturnValue(links)
      const lookup = ctx.projects.currentBoardTask.bind(ctx.projects)
      let projected = mode !== 'lost response'
      vi.spyOn(ctx.projects, 'currentBoardTask').mockImplementation((projectId, taskId) =>
        !projected && taskId === waiting.id ? undefined : lookup(projectId, taskId))
      restarted = true
      if (mode === 'revoked') linkGrants.delete(owner.root)
      const resumed = vi.spyOn(ctx.nodes, 'call').mockImplementation(answer)
      await ctx.plugin(Roster)
      await ctx.plugin(router, { dataDir })
      const queries = () => resumed.mock.calls.filter(([, method]) => method === 'router.handover')
      if (mode === 'lost response') {
        await advance(300)
        expect(queries()).toEqual([])
        expect(journal.read()).toEqual([recorded])
        projected = true
        advertiseReceipts = false
        await advance(15_000)
        expect(queries()).toEqual([])
        expect(journal.read()).toEqual([recorded])
        advertiseReceipts = true
        await advance(15_000)
      } else await advance(300)
      expect(queries()).toEqual([[other.id, 'router.handover', [
        waiting.id, expect.objectContaining(recorded.to), expect.objectContaining({
          deadline: 0, operation: { ...recorded.operation, receiptOnly: true },
        }),
      ], BY_ITSELF]])
      expect(lines('router.handover_confirmed')).toHaveLength(mode === 'lost response' ? 1 : 0)
      expect(journal.read()).toEqual(mode === 'before delivery' ? [recorded] : [])
      expect(owner.projects.task(waiting.id)).toMatchObject(mode === 'before delivery'
        ? { ownerNode: other.id, ownerCounter: waiting.ownerCounter }
        : { ownerNode: self.id, ownerCounter: waiting.ownerCounter! + 1, route: { moves: 1 } })
      if (mode === 'lost response') {
        sync(owner, ctx)
        await advance(15_000)
        expect(ctx.projects.task(waiting.id)).toMatchObject({ ownerNode: self.id, ownerCounter: waiting.ownerCounter! + 1 })
        expect(queries()).toHaveLength(1)
        expect(lines('router.handover_confirmed')).toHaveLength(1)
      }
      if (mode === 'before delivery') {
        expect(handovers).toEqual([{ moved: false, reason: 'handover expired' }])
        vi.setSystemTime(recorded.deadline + 300_001)
        ctx.projects.setAutoRun(projectId, false)
        await advance(3_000)
        expect(journal.read()).toEqual([])
        expect(queries()).toHaveLength(1)
      }
      return
    }
    expect(calls[0]).toEqual([other.id, 'router.handover', [waiting.id, expect.objectContaining({ ownerNode: self.id, agentId: builder.id }),
      expect.objectContaining({ rule: 'only candidate', text: expect.stringContaining(explanation) })], BY_ITSELF])
    expect(handovers).toEqual(receipts ? [{ moved: true }, { moved: true }] : [{ moved: true }])
    if (receipts) {
      const { operation } = calls[0]![2][2] as { operation: object }
      expect(operation).toMatchObject({ id: expect.any(String), projectId, counter: waiting.ownerCounter })
      expect(calls[1]![2][2]).toMatchObject({ operation: { ...operation, receiptOnly: true } })
    } else {
      expect(calls).toHaveLength(1)
      expect(calls[0]![2][2]).not.toHaveProperty('operation')
    }
    expect(owner.projects.task(waiting.id)).toMatchObject({
      ownerNode: self.id, status: 'Backlog', ownerCounter: waiting.ownerCounter! + 1, route: { moves: 1 },
    })
    expect(owner.projects.task(pinned.id)?.ownerNode).toBe(other.id)
    expect(owner.projects.task(started.id)?.ownerNode).toBe(other.id)
    expect(ctx.projects.task(waiting.id)?.ownerNode).toBe(other.id)
    expect(ctx.work.states()).toEqual([])
    expect(lines('router.would_move')).toEqual([])
    expect(lines('router.moved')).toMatchObject([{ taskId: waiting.id, data: {
      from: other.id, to: { nodeId: self.id, agentId: builder.id }, rule: 'only candidate',
      text: expect.stringContaining(explanation), candidates: [{ nodeId: self.id }],
    } }])
    expect(ctx.oplog.list(scope, 'chat-note')).toMatchObject([{ fields: { text:
      expect.stringContaining(`${waiting.code} moved from ${other.name} to ${builder.name} on ${self.name}:`),
    } }])
    sync(owner, ctx)
    expect(await owner.scheduler.look()).toEqual([])
    expect(owner.work.states()).toEqual([])
    ctx.router.setTakes(false)
    await ctx.scheduler.look()
    await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce(), { timeout: 5_000 })
    expect(ctx.work.states()).toMatchObject([{ taskId: waiting.id, agentId: builder.id, state: 'working' }])
    owner.projects.update(projectId, { excludedBuildNodes: [self.id] })
    sync(owner, ctx)
    expect(ctx.projects.project(projectId)?.excludedBuildNodes).toEqual([self.id])
    await ctx.scheduler.look()
    expect(ctx.work.states()).toMatchObject([{ taskId: waiting.id, agentId: builder.id, state: 'working' }])
    ctx.work.stop(waiting.id)
  } finally {
    await owner.fiber.dispose()
  }
})

it('hands over a previously run queued task and journals how many tasks it unblocks', async () => {
  chooseRouter(true)
  const self = ctx.nodes.self()
  const source = ctx.bots.create({ name: 'Busy builder', role: 'developer', runtime: 'fake', model: '', instructions: '' })
  const waiting = ctx.projects.createTask({ projectId, name: 'Previously queued', ownerNode: self.id, agentId: source.id, pin: false })
  const child = task(self.id, [waiting.id])
  const blocker = ctx.projects.createTask({ projectId, name: 'Working', ownerNode: self.id, agentId: source.id, pin: false })
  ctx.projects.record(blocker.id, { status: 'In progress', dispatchState: 'working' })
  ctx.projects.record(waiting.id, { status: 'In progress', dispatchState: 'queued',
    attempt: { runNumber: 1, attemptId: 'earlier', runId: 'earlier', agentId: source.id } })
  vi.spyOn(ctx.work, 'states').mockReturnValue([
    { taskId: blocker.id, projectId, agentId: source.id, state: 'working', text: '' },
    { taskId: waiting.id, projectId, agentId: source.id, state: 'queued', text: '' },
  ])
  vi.spyOn(ctx.work, 'busy').mockImplementation(id => id === source.id)
  vi.spyOn(ctx.work, 'builderStatus').mockReturnValue({ cores: 8, setting: 5, limit: 3, running: 1, queued: 1, load: 1 })
  vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => status())
  ctx.oplog.write('global', 'node', remote, {
    name: status().name, agents: [{ ...status().builders[0]!, role: 'developer', accessLevels: ['ask', 'full'] }],
  })
  expect(ctx.router.status()).toMatchObject({ limit: 3, targetLimit: 5, workAhead: [source.id] })

  await advance(300)

  expect(ctx.projects.task(waiting.id)).toMatchObject({ ownerNode: remote, status: 'Backlog',
    route: { moves: 1, last: [{ rule: 'chain' }] } })
  expect(ctx.projects.task(waiting.id)?.attempt).toBeUndefined()
  expect(ctx.projects.task(blocker.id)).toMatchObject({ ownerNode: self.id, status: 'In progress', dispatchState: 'working' })
  expect(ctx.projects.task(child.id)?.ownerNode).toBe(self.id)
  expect(lines('router.moved')).toMatchObject([{ taskId: waiting.id, msg: expect.stringContaining('Routing rule (chain).'), data: { rule: 'chain',
    text: 'Busy builder on ' + self.name + ' was unavailable. 1 task waits on this task.' } }])
})

it('asks for at most three of four movable tasks and uses each destination once', async () => {
  chooseRouter(true)
  fullOwner()
  const [link] = ctx.nodes.list()
  vi.spyOn(ctx.nodes, 'list').mockReturnValue(Array.from({ length: 4 }, (_, index) => ({ ...link!, id: 'destination-' + index })))
  vi.spyOn(ctx.nodes, 'call').mockImplementation(async id => ({ ...status(), nodeId: id }))
  for (const node of ctx.nodes.list()) {
    ctx.oplog.write('global', 'node', node.id, {
      name: node.name, agents: [{ ...status().builders[0]!, role: 'developer', accessLevels: ['ask', 'full'] }],
    })
  }
  const handover = vi.spyOn(ctx.router, 'handover')
  const waiting = Array.from({ length: 4 }, () => task())
  await advance(300)
  expect(handover).toHaveBeenCalledTimes(3)
  expect(new Set(handover.mock.calls.map(([, to]) => to.ownerNode)).size).toBe(3)
  expect(waiting.filter(waiting => ctx.projects.task(waiting.id)?.route?.moves === 1)).toHaveLength(3)
  expect(lines('router.moved')).toHaveLength(3)
})

it.each([1, 2])('reserves a successful move’s slot and agent for 60 seconds with %s slots', async limit => {
  chooseRouter(true)
  fullOwner()
  const handover = vi.spyOn(ctx.router, 'handover').mockReturnValue({ moved: true })
  vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => ({ ...status(), limit }))
  const first = task()
  await advance(300)
  expect(handover).toHaveBeenCalledOnce()
  ctx.projects.record(first.id, { status: 'Done' })
  const second = task()
  await advance(59_999)
  expect(handover).toHaveBeenCalledOnce()
  await advance(15_001)
  expect(handover).toHaveBeenCalledTimes(2)
  expect(handover.mock.calls[1]?.[0]).toBe(second.id)
})

it('journals a refusal once and leaves the task alone for five minutes', async () => {
  chooseRouter(true)
  fullOwner()
  const waiting = task()
  vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => status())
  const handover = vi.spyOn(ctx.router, 'handover').mockReturnValue({ moved: false, reason: 'owner refused' })
  await advance(300)
  expect(handover).toHaveBeenCalledOnce()
  expect(lines('router.move_refused')).toMatchObject([{ taskId: waiting.id, data: { reason: 'owner refused' } }])
  expect(ctx.router.overview().projects[0]?.waiting).toEqual([{ taskId: waiting.id, reason: 'Move to Linked failed: owner refused' }])
  await advance(299_999)
  expect(handover).toHaveBeenCalledOnce()
  expect(ctx.router.overview().projects[0]?.waiting).toEqual([{ taskId: waiting.id, reason: 'Move to Linked failed: owner refused' }])
  await advance(15_001)
  expect(handover).toHaveBeenCalledTimes(2)
  expect(ctx.projects.task(waiting.id)?.ownerNode).toBe(waiting.ownerNode)
})

it('times out a silent remote owner after the lag allowance', async () => {
  chooseRouter(true)
  const waiting = task(remote)
  const local = ctx.router.status.bind(ctx.router)
  vi.spyOn(ctx.router, 'status').mockImplementation(() => ({
    ...local(), builders: status().builders, projects: status().projects,
  }))
  const write = vi.spyOn(ctx.oplog, 'write')
  const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(async (_id, method) => {
    if (method === 'router.status') return { ...status(), working: 1 }
    return new Promise(() => {})
  })
  await advance(9_299)
  expect(lines('router.move_refused')).toEqual([])
  await advance(1)
  expect(lines('router.move_refused')).toMatchObject([{
    taskId: waiting.id,
    data: { reason: "Linked did not answer in time. The request may still have been applied there. Check that computer's card in Nodes before retrying." },
  }])
  expect(lines('router.move_refused')[0]?.msg).not.toContain(ctx.nodes.self().name)
  expect(call.mock.calls.filter(([, method]) => method === 'router.handover')).toHaveLength(1)
  expect(ctx.projects.task(waiting.id)?.ownerNode).toBe(remote)
  expect(write).not.toHaveBeenCalled()
})

it.each([
  { status: 'Done' },
  { ownerNode: 'another-computer' },
  { agentId: 'another-agent' },
  { pin: { nodeId: 'another-computer' } },
])('drops a move when the person changes %j during status collection', async fields => {
  chooseRouter(true)
  fullOwner()
  const waiting = task()
  vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => {
    await new Promise(resolve => setTimeout(resolve, 500))
    return status()
  })
  const handover = vi.spyOn(ctx.router, 'handover')
  await advance(400)
  ctx.oplog.write(projectScope(projectId), TASK, waiting.id, fields)
  await advance(400)
  expect(handover).not.toHaveBeenCalled()
  expect(lines('router.moved')).toEqual([])
})

it('moves an unstarted task at five minutes and shows why protected tasks wait', async () => {
  const self = ctx.nodes.self()
  const builder = ctx.bots.create({ name: 'Available builder', role: 'developer', runtime: 'fake', model: '', instructions: '' })
  vi.spyOn(ctx.work, 'builderStatus').mockReturnValue({ cores: 1, limit: 1, running: 0, queued: 0 })
  const ready = task(remote)
  const pinned = task(remote)
  const started = task(remote)
  const backlog = task(remote)
  const scope = projectScope(projectId)
  ctx.oplog.write(scope, TASK, pinned.id, { pin: { nodeId: remote } })
  ctx.oplog.write(scope, TASK, started.id, {
    status: 'In progress', dispatchState: 'working', firstStartedAt: Date.now(), rebalanceNotice: 'An earlier move.',
  })
  ctx.oplog.write(scope, TASK, backlog.id, { firstStartedAt: Date.now() })
  const linked = ctx.nodes.list()[0]!
  const startedSilence = Date.now()
  vi.mocked(ctx.nodes.list).mockReturnValue([{ ...linked, lastSeenAt: startedSilence, state: 'offline' }])
  const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => status())
  chooseRouter(true)
  await ctx.roster.announce()

  await advance(299_999)
  for (const item of [ready, pinned, started, backlog]) expect(ctx.projects.task(item.id)?.ownerNode).toBe(remote)
  expect(lines('router.moved')).toEqual([])

  await advance(2)
  expect(ctx.projects.task(ready.id)).toMatchObject({
    ownerNode: self.id, agentId: builder.id,
    rebalanceNotice: `Moved from Linked to ${self.name}, ${builder.name}: Linked has not answered for at least five minutes.`,
    route: { moves: 1, last: [expect.objectContaining({ from: remote, fromName: 'Linked' })] },
  })
  expect(ctx.projects.task(pinned.id)).toMatchObject({
    ownerNode: remote, rebalanceNotice: 'Waiting for Linked to answer. This task is pinned.',
  })
  expect(ctx.projects.task(started.id)).toMatchObject({
    ownerNode: remote, status: 'In progress', dispatchState: 'working',
    rebalanceNotice: 'An earlier move.\nWaiting for Linked to answer. This task already started.',
  })
  expect(ctx.projects.task(backlog.id)).toMatchObject({
    ownerNode: remote, status: 'Backlog', rebalanceNotice: 'Waiting for Linked to answer. This task already started.',
  })
  expect(call).not.toHaveBeenCalled()

  vi.mocked(ctx.nodes.list).mockReturnValue([{ ...linked, lastSeenAt: Date.now(), state: 'online' }])
  await advance(15_000)
  expect(ctx.projects.task(started.id)?.rebalanceNotice).toBe('An earlier move.')
  expect(ctx.projects.task(pinned.id)?.rebalanceNotice).toBeUndefined()
  expect(ctx.projects.task(backlog.id)?.rebalanceNotice).toBeUndefined()
  expect(lines('router.moved')).toHaveLength(1)
})

it('restarts the silence clock on a reply and explains when there is no eligible destination', async () => {
  fullOwner()
  const waiting = task(remote)
  chooseRouter(true)
  const call = vi.spyOn(ctx.nodes, 'call').mockResolvedValue(undefined)
  const reclaim = vi.spyOn(ctx.router, 'reclaim')
  await advance(285_001)
  call.mockImplementationOnce(async () => status())
  await advance(15_000)
  expect(ctx.projects.task(waiting.id)?.rebalanceNotice).toBeUndefined()
  await advance(299_999)
  expect(ctx.projects.task(waiting.id)?.rebalanceNotice).toBeUndefined()
  await advance(1)
  expect(ctx.projects.task(waiting.id)).toMatchObject({
    ownerNode: remote, rebalanceNotice: 'Waiting for Linked to answer. No other computer can take this task.',
  })
  expect(reclaim).not.toHaveBeenCalled()
})

it.each([false, true])('rechecks started leases after folder confirmation (renewal during confirmation %s)', async renewDuringConfirmation => {
  chooseRouter(true)
  fullOwner()
  const owner = 'offline'
  const stale = task(owner)
  const renewed = task(owner)
  const scope = projectScope(projectId)
  const now = Date.now()
  const old = now - TASK_LEASE_TAKEOVER_MS - 1
  const renew = (item: typeof stale) => ctx.oplog.write(scope, TASK, item.id, {
    [TASK_LEASE]: taskLease(owner, item.ownerCounter!, Date.now()),
  })
  ctx.oplog.write('global', 'node', remote, {
    name: 'Linked', agents: [{ id: 'free', name: 'Free', runtime: 'fake', role: 'developer' }],
  })
  for (const item of [stale, renewed]) {
    ctx.oplog.write(scope, TASK, item.id, {
      status: 'In progress', dispatchState: 'working', firstStartedAt: old,
      [TASK_LEASE]: taskLease(owner, item.ownerCounter!, old),
    })
  }
  renew(renewed)
  const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => status())
  if (renewDuringConfirmation) {
    vi.mocked(ctx.projects.computerFolderReady).mockImplementationOnce(async () => {
      renew(stale)
      return true
    })
  }
  await advance(300)
  if (renewDuringConfirmation) {
    expect(ctx.projects.task(stale.id)).toMatchObject({ ownerNode: owner, status: 'In progress' })
    expect(lines('router.moved')).toEqual([])
  } else {
    expect(ctx.projects.task(stale.id)).toMatchObject({
      ownerNode: remote, ownerCounter: stale.ownerCounter! + 1, status: 'Backlog',
    })
    expect(lines('router.moved')).toMatchObject([{ taskId: stale.id, data: { rule: EXPIRED_TASK_LEASE_RULE } }])
    expect(ctx.projects.task(stale.id)?.route?.last.at(-1)?.receipt).toBeUndefined()
  }
  expect(ctx.projects.task(renewed.id)).toMatchObject({ ownerNode: owner, status: 'In progress' })
  expect(call.mock.calls.every(([id, method]) => id === remote && method === 'router.status')).toBe(true)
})

it('assigns an ownerless ready task once while another owner is briefly silent', async () => {
  const self = ctx.nodes.self()
  const eligible = ctx.bots.create({ name: 'Eligible builder', role: 'developer', runtime: 'fake', model: '', instructions: '' })
  const excluded = ctx.bots.create({ name: 'Excluded builder', role: 'developer', runtime: 'fake', model: '', instructions: '' })
  ctx.projects.update(projectId, { excludedBuildAgents: [self.id + ':' + excluded.id] })
  vi.spyOn(ctx.work, 'builderStatus').mockReturnValue({ cores: 1, limit: 1, running: 0, queued: 0 })
  const silent = task(remote)
  const first = ctx.projects.createTask({ projectId, name: 'No computer' })
  const second = ctx.projects.createTask({ projectId, name: 'Also no computer' })
  expect(first.ownerNode).toBeUndefined()
  expect(second.ownerNode).toBeUndefined()
  chooseRouter(true)
  await ctx.roster.announce()
  const call = vi.spyOn(ctx.nodes, 'call').mockResolvedValue(undefined)
  await advance(300)

  const assigned = [first, second].filter(each => ctx.projects.task(each.id)?.ownerNode === self.id)
  expect(assigned).toHaveLength(1)
  const chosen = ctx.projects.task(assigned[0]!.id)!
  const waiting = [first, second].find(each => each.id !== chosen.id)!
  expect(chosen).toMatchObject({
    agentId: eligible.id, agentName: eligible.name, ownerNode: self.id,
    rebalanceNotice: expect.stringContaining(`Assigned to ${self.name}, ${eligible.name}`),
    route: { moves: 1, last: [expect.objectContaining({ fromName: 'no computer', text: 'The task had no computer.' })] },
  })
  expect(ctx.projects.task(waiting.id)?.ownerNode).toBeUndefined()
  expect(ctx.projects.task(silent.id)?.ownerNode).toBe(remote)
  expect(call.mock.calls.filter(([, method]) => method === 'router.handover')).toEqual([])
  expect(lines('router.moved')).toMatchObject([{
    taskId: chosen.id, data: { from: 'no computer', to: { nodeId: self.id, agentId: eligible.id }, text: 'The task had no computer.' },
  }])

  await advance(15_000)
  expect(ctx.projects.task(chosen.id)).toMatchObject({ ownerNode: self.id, agentId: eligible.id })
  expect(ctx.projects.task(waiting.id)?.ownerNode).toBeUndefined()
  expect(ctx.projects.task(silent.id)?.ownerNode).toBe(remote)
  expect(lines('router.moved')).toHaveLength(1)
  expect(call.mock.calls.filter(([, method]) => method === 'router.handover')).toEqual([])

  const entered = vi.fn()
  ctx.effect(() => ctx.runtimes.add({
    id: 'fake',
    status: async () => ({ id: 'fake', label: 'Fake', where: 'Test', local: true, state: 'ready', detail: 'Ready.', models: ['m'], defaultModel: 'm', actions: [] }),
    async *chat(request) {
      entered()
      await new Promise<void>(resolve => request.signal?.addEventListener('abort', () => resolve(), { once: true }))
    },
  }))
  await ctx.plugin(Scheduler)
  expect(await ctx.scheduler.look()).toEqual([chosen.id])
  await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce(), { timeout: 5_000 })
  expect(ctx.work.states()).toMatchObject([{ taskId: chosen.id, agentId: eligible.id, state: 'working' }])
  expect(ctx.projects.task(waiting.id)?.ownerNode).toBeUndefined()
  ctx.work.stop(chosen.id)
})

it('drops decisions from a slow look', async () => {
  chooseRouter()
  task()
  const local = ctx.router.status.bind(ctx.router)
  vi.spyOn(ctx.router, 'status').mockImplementation(() => {
    vi.setSystemTime(Date.now() + 11_001)
    return local()
  })
  vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => status())
  await advance(300)
  expect(entries).toMatchObject([{ event: 'router.slow', data: { durationMs: 11_001 } }])
  expect(ctx.router.overview().lastLook).toBeUndefined()
})
