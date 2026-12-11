import { approvePending, linkComputers } from './link-fixture'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { createApi } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { Brakes, PAUSED } from '../src/main/core/brakes'
import { Chats } from '../src/main/core/chats'
import { fileBox } from '../src/main/core/file-box'
import { Log } from '../src/main/core/log'
import { Nodes } from '../src/main/core/nodes'
import { OplogSync } from '../src/main/core/oplog-sync'
import { Orgs } from '../src/main/core/orgs'
import { ProjectChat } from '../src/main/core/project-chat'
import { Roster } from '../src/main/core/roster'
import { Scheduler } from '../src/main/core/scheduler'
import { SparkyDesk } from '../src/main/core/sparky-desk'
import * as router from '../src/main/plugins/router'
import { sparkyOf } from '../src/shared/setup'
import { Projects } from '../src/main/core/projects'
import type { BotRuntime } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { Secrets } from '../src/main/core/secrets'
import { ACCESS_CHECK_RETRY_MS, Work } from '../src/main/core/work'
import { BY_ITSELF } from '../src/shared/initiator'
import { RemoteAccess } from '../src/main/remote'
import { applyBoardEvent, type BoardDelta } from '../src/shared/board-events'
import { projectWithCheckout, sharedData, testCheckout } from './shared-data'
import { freePort } from './free-port'

const folders: string[] = []
interface Machine { ctx: Context; remote?: RemoteAccess; port: number }
const machines: Machine[] = []

/** An agent runtime that answers at once. */
const fake: BotRuntime = {
  id: 'fake',
  status: async () => ({ id: 'fake', label: 'Fake', where: 'In the test', local: true, state: 'ready', detail: 'Ready.', models: ['m'], defaultModel: 'm', actions: [] }),
  async *chat(request) {
    yield { type: 'text', delta: `Done: ${request.messages.at(-1)?.content.split('\n').find(line => line.startsWith('Your task:')) ?? ''}` }
  },
}

async function machine(serve: boolean, runtime = fake): Promise<Machine> {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-board-sync-'))
  folders.push(dataDir)
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
  await ctx.plugin(Nodes, { dataDir, link: { retryMinMs: 40, retryMaxMs: 150, silenceMs: 2000 } })
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Work, { github: async () => { throw new Error('Fake GitHub: unexpected call') }, dataDir, builderSpacingMs: 0 })
  await ctx.plugin(Log, { dataDir })
  await ctx.plugin(OplogSync)
  ctx.effect(() => ctx.runtimes.add(runtime))
  const made: Machine = { ctx, port: await freePort() }
  if (serve) {
    made.remote = new RemoteAccess(ctx, { dataDir, webRoot: join(dataDir, 'web'), port: made.port })
    await made.remote.enable()
  }
  machines.push(made)
  return made
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 15))
  if (!check()) throw new Error('timed out waiting')
}

afterEach(async () => {
  for (const each of machines.splice(0)) {
    await each.remote?.dispose()
    await each.ctx.fiber.dispose()
  }
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it('explains waits in Sparky chat, then routes to a linked node and syncs Review', async () => {
  let modelReady = false
  const received: string[] = []
  const laptop = await machine(true)
  const studio = await machine(true, {
    ...fake,
    async status() {
      return { ...await fake.status(), models: modelReady ? ['m', 'requested-model'] : ['m'] }
    },
    async *chat(request) {
      received.push(request.model)
      yield { type: 'text', delta: 'The builder on the linked node completed the synthetic task.' }
    },
  })
  const before = laptop.ctx.nodes.self()
  const after = studio.ctx.nodes.self()
  const portal = await linkComputers(laptop.ctx.nodes, studio.remote!)
  await until(() => laptop.ctx.nodes.list().some(node => node.id === after.id && node.state === 'online'))
  const project = laptop.ctx.projects.create({ orgId: laptop.ctx.orgs.active(), name: 'Linked build fixture' })
  studio.ctx.projects.adopt(project)
  const repo = testCheckout(laptop.ctx.db.dataDir!)
  const clone = join(studio.ctx.db.dataDir!, 'checkout')
  execFileSync('git', ['clone', '-q', repo, clone])
  laptop.ctx.projects.setFolder(project.id, repo)
  studio.ctx.projects.setFolder(project.id, clone)
  studio.ctx.effect(() => studio.ctx.runtimes.add({ ...fake, id: 'full-only', accessLevels: ['full'],
    async status() { return { ...await fake.status(), id: 'full-only' } },
  }))
  const local = laptop.ctx.bots.create({ name: 'Local builder', role: 'builder', runtime: 'fake', model: 'requested-model', instructions: '' })
  studio.ctx.bots.create({ name: 'Full access builder', role: 'builder', runtime: 'full-only', model: 'm', instructions: '' })

  for (const { ctx } of [laptop, studio]) {
    await ctx.plugin(Brakes)
    await ctx.plugin(Roster)
    await ctx.plugin(ProjectChat)
    await ctx.plugin(router, { dataDir: ctx.db.dataDir! })
    await ctx.plugin(Scheduler)
    ctx.work.setBuilderLimit(4)
    vi.spyOn(ctx.work, 'checkAgentAccess').mockImplementation(() => {})
  }
  await laptop.ctx.plugin(SparkyDesk, { dataDir: laptop.ctx.db.dataDir! })
  laptop.ctx.bots.update(sparkyOf(laptop.ctx.bots.list())!.id, { runtime: 'fake' })
  laptop.ctx.projects.setRouter(project.id, { nodeId: before.id, name: before.name, moves: true })
  laptop.ctx.projects.setAutoRun(project.id, true)
  const task = laptop.ctx.projects.createTask({ projectId: project.id, name: 'Synthetic linked build', agentId: local.id, ownerNode: before.id })
  const sync = async () => {
    await Promise.all([laptop.ctx.roster.announce(), studio.ctx.roster.announce()])
    await laptop.ctx.oplogSync.sync(portal.id)
  }
  await sync()
  const coordinator = createApi(laptop.ctx, { local: false, scope: 'coordinate', buildTasks: true, deviceId: 'routing-fixture',
    pickFolder: async () => undefined, openExternal: async () => undefined })
  const board = () => laptop.ctx.projects.task(task.id)
  const waitForReason = async (reason: string) => {
    await expect.poll(async () => {
      await laptop.ctx.router['look']['look']()
      return board()?.rebalanceNotice
    }, { timeout: 12_000 }).toContain(reason)
    expect(board()).toMatchObject({ status: 'Backlog', ownerNode: before.id })
    const answer = await coordinator.handlers['sparky.chat']!(project.id, `¿Por qué espera la tarea ${task.code}?`, 15)
    expect(answer).toMatchObject({ text: expect.stringContaining(reason) })
    expect(answer).toMatchObject({ text: expect.stringContaining(task.code!) })
  }
  try {
    await waitForReason('no builder has the project’s required access')
    const builder = studio.ctx.bots.create({ name: 'Linked builder', role: 'builder', runtime: 'fake', model: 'requested-model', instructions: '' })
    await sync()
    await waitForReason('no eligible builder has a ready model')
    studio.ctx.work.setBuilderLimit(0)
    modelReady = true
    await studio.ctx.runtimes.refresh('fake')
    await waitForReason('Builder limit set to 0')

    studio.ctx.work.setBuilderLimit(4)
    await expect.poll(async () => {
      await laptop.ctx.router['look']['look']()
      await sync()
      await studio.ctx.scheduler.look()
      return board()?.status
    }, { timeout: 18_000 }).toBe('Review')
    expect(board()).toMatchObject({ status: 'Review', agentId: builder.id, ownerNode: after.id })
    expect(studio.ctx.projects.task(task.id)).toMatchObject({ status: 'Review', ownerNode: after.id })
    expect(board()?.rebalanceNotice).toContain('requested-model')
    expect(board()?.rebalanceNotice).not.toContain('Waiting for an eligible builder.')
    expect(received).toEqual(['requested-model'])
  } finally { coordinator.dispose() }
}, 65_000)

it('gets the real permission-check time from the owner in the existing folder read', async () => {
  const owner = await machine(true)
  const observer = await machine(false)
  const link = await linkComputers(observer.ctx.nodes, owner.remote!)
  await until(() => observer.ctx.nodes.list().some(node => node.id === link.id && node.state === 'online'))
  const project = projectWithCheckout(owner.ctx, owner.ctx.db.dataDir!, { orgId: owner.ctx.orgs.active(), name: 'Permission wait' })
  const other = projectWithCheckout(owner.ctx, owner.ctx.db.dataDir!, { orgId: owner.ctx.orgs.active(), name: 'Another project' })
  observer.ctx.projects.adopt(project)
  const builder = owner.ctx.bots.create({ name: 'Permission builder', role: 'builder', runtime: 'fake', model: 'm', instructions: '' })
  const task = owner.ctx.projects.createTask({ projectId: project.id, name: 'Waiting for permission', ownerNode: link.id, agentId: builder.id })
  const checkedAt = Date.now()
  owner.ctx.bots.saveAccessCheck(builder.id, { at: checkedAt, folderReady: true, projectId: project.id,
    passed: { read: true, edit: false, run: true, commit: true, github: true } })
  await owner.ctx.plugin(Scheduler)
  owner.ctx.projects.setAutoRun(project.id, true)
  await owner.ctx.scheduler.look()
  const notice = owner.ctx.projects.task(task.id)?.waitNotice
  expect(notice).toContain('Access check failed for editing files.')
  await observer.ctx.oplogSync.sync(link.id)
  await until(() => observer.ctx.projects.task(task.id)?.waitNotice === notice)
  const host = { pickFolder: async () => undefined, openExternal: async () => undefined }
  const api = createApi(observer.ctx, { ...host, local: true })
  const device = createApi(observer.ctx, { ...host, local: false, scope: 'view', device: 'Synthetic viewer' })
  const call = observer.ctx.nodes.call.bind(observer.ctx.nodes)
  const requests = vi.spyOn(observer.ctx.nodes, 'call')
  const read = () => api.handlers['tasks.buildWaits']!(project.id)
  const scheduled = { ownerNode: link.id, notice, accessCheckRetryAt: checkedAt + ACCESS_CHECK_RETRY_MS }
  try {
    await expect(read()).resolves.toEqual({ [task.id]: scheduled })
    const folderCalls = () => requests.mock.calls.filter(([, method]) => method === 'projects.folderReady')
    const args = [project.id, observer.ctx.projects.folderOrigin(project.id) ?? null, [task.id]]
    expect(folderCalls()).toEqual([[link.id, 'projects.folderReady', args, BY_ITSELF]])
    // The same read permission on a forwarded device or agent preserves the readiness boolean.
    await expect(device.handlers['nodes.call']!(link.id, 'projects.folderReady', args)).resolves.toBe(true)
    await expect(call(link.id, 'projects.folderReady', args, { for: { kind: 'agent', agentId: 'synthetic-agent' } })).resolves.toBe(true)
    await expect(call(link.id, 'projects.folderReady', args, { for: { kind: 'reviewer' } })).resolves.toBe(true)
    requests.mockClear()
    // An owner that only understands the old arguments still answers readiness as a boolean.
    requests.mockImplementation((id, method, args, asking, delivery) =>
      call(id, method, method === 'projects.folderReady' ? args.slice(0, 2) : args, asking, delivery))
    await expect(read()).resolves.toEqual({})
    expect(folderCalls()).toHaveLength(1)
    for (const wrong of [{ ownerNode: 'another-owner' }, { projectId: other.id }, { ownerCounter: (task.ownerCounter ?? 0) + 1 },
      { taskId: 'another-task' }, { retryAt: Date.now() - 1 }, { notice: 'Waits: every builder slot is taken (1 of 1 working)' }]) {
      requests.mockImplementation(async (id, method, args, asking, delivery) => {
        const actual = await call(id, method, args, asking, delivery)
        if (method !== 'projects.folderReady') return actual
        if (!actual || typeof actual !== 'object' || !('checks' in actual)) return actual
        return { ...actual, ...wrong, checks: (actual.checks as object[]).map(check => ({ ...check, ...wrong })) }
      })
      requests.mockClear()
      await expect(read()).resolves.not.toMatchObject({ [task.id]: { accessCheckRetryAt: expect.any(Number) } })
      expect(folderCalls()).toHaveLength(1)
    }
    requests.mockImplementation((...values) => call(...values))
    const nodes = observer.ctx.nodes.list()
    const ended = vi.spyOn(observer.ctx.nodes, 'list').mockReturnValue(nodes.map(node => ({ ...node, permissionEnded: Date.now() })))
    try {
      requests.mockClear()
      await expect(read()).resolves.toEqual({})
      expect(folderCalls()).toEqual([[link.id, 'projects.folderReady', args.slice(0, 2), BY_ITSELF]])
    } finally { ended.mockRestore() }
    const issued = owner.remote!.status().devices.find(each => each.computer && each.fingerprint === observer.ctx.nodes.self().fingerprint)
    expect(issued).toBeDefined()
    owner.remote!.setLinkPermission(issued!.id, { agents: 'all', projects: 'all', may: ['see state'], until: Date.now() + 300 })
    await until(() => observer.ctx.nodes.list().some(node => node.id === link.id && node.state === 'online'
      && node.permissionEnded !== undefined))
    expect(observer.ctx.nodes.list().find(node => node.id === link.id)).toMatchObject({ state: 'online', permissionEnded: expect.any(Number) })
    requests.mockClear()
    await expect(read()).resolves.not.toMatchObject({ [task.id]: { accessCheckRetryAt: expect.any(Number) } })
    expect(folderCalls().every(([, , values]) => values.length === 2)).toBe(true)
  } finally { requests.mockRestore(); api.dispose(); device.dispose() }

  const limited = await machine(false)
  const address = 'http://127.0.0.1:' + owner.port
  const code = owner.remote!.invite(address, { agents: [builder.id], projects: [project.id], may: ['see state'] }).code
  const guest = await approvePending(limited.ctx.nodes, owner.remote!, await limited.ctx.nodes.link(address, code))
  await until(() => limited.ctx.nodes.list().some(node => node.id === guest.id && node.state === 'online'))
  const args = [project.id, owner.ctx.projects.folderOrigin(project.id) ?? null, [task.id]]
  await expect(limited.ctx.nodes.call(guest.id, 'projects.folderReady', args, BY_ITSELF)).resolves.toBe(true)
  await expect(limited.ctx.nodes.call(guest.id, 'projects.folderReady', [other.id, null, [task.id]], BY_ITSELF)).rejects.toThrow(/not allowed/)
}, 30_000)

it('round trips workflow evidence through oplog sync, snapshots and compact board deltas', async () => {
  const { ctx: source } = await machine(false)
  const { ctx: peer } = await machine(false)
  const project = source.projects.create({ orgId: source.orgs.active(), name: 'Evidence' })
  peer.projects.adopt(project)
  const scope = `project:${project.id}`
  const task = source.projects.createTask({ projectId: project.id, name: 'Change' })
  const sync = () => peer.oplog.apply(scope, source.oplog.since(scope, peer.oplog.vector(scope)))
  sync()
  await until(() => peer.projects.publishedBoard(project.id).tasks.length === 1)
  const before = peer.projects.publishedBoard(project.id)
  expect(before.tasks[0]).not.toHaveProperty('planning')
  expect(before.tasks[0]).not.toHaveProperty('reviewApproval')

  const published: BoardDelta[] = []
  peer.on('tasks/published', delta => { if (delta.projectId === project.id) published.push(delta) })
  const planning = { attemptId: 'plan-1', revision: 'input-1', request: '', state: 'split', slices: [
    { name: 'First', prompt: 'Add the parser', acceptance: 'Parse valid input', files: ['src/parser.ts'] },
    { name: 'Second', prompt: 'Use the parser', acceptance: 'Show the result', files: ['src/app.ts'] },
  ] }
  const reviewApproval = { reviewId: 'review-1', source: 'submission', at: Date.now() }
  source.oplog.write(scope, 'task', task.id, { planning, reviewApproval })
  sync()
  await until(() => published.length === 1)
  expect(published[0]?.changed).toMatchObject([{ id: task.id, fields: { planning, reviewApproval } }])
  const received = applyBoardEvent(before, JSON.parse(JSON.stringify(published[0])))
  expect(received?.tasks[0]).toMatchObject({ planning, reviewApproval })
  expect(received).toEqual(peer.projects.publishedBoard(project.id))

  source.oplog.write(scope, 'task', task.id, { planning: null, reviewApproval: null })
  sync()
  await until(() => published.length === 2)
  expect(published[1]?.changed[0]?.unset).toEqual(expect.arrayContaining(['planning', 'reviewApproval']))
  const cleared = applyBoardEvent(received, published[1]!)
  expect(cleared?.tasks[0]).not.toHaveProperty('planning')
  expect(cleared?.tasks[0]).not.toHaveProperty('reviewApproval')
  expect(cleared).toEqual(peer.projects.publishedBoard(project.id))
})

it('cuts long published notices while retaining the result and the original database values', async () => {
  const { ctx } = await machine(false)
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Long task notices' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Task' })
  const scope = `project:${project.id}`
  ctx.oplog.write(scope, 'task', task.id, { waitNotice: 'Waiting' })
  await until(() => ctx.projects.publishedBoard(project.id).tasks[0]?.waitNotice === 'Waiting')
  const before = ctx.projects.publishedBoard(project.id)
  const deltas: BoardDelta[] = []
  ctx.on('tasks/published', delta => { if (delta.projectId === project.id) deltas.push(delta) })
  const long = 'x'.repeat(1024 * 1024)
  // Older data can exceed the current op write limit.
  ctx.db.database.prepare("UPDATE state SET value = ? WHERE scope = ? AND entity = 'task' AND entity_id = ? AND field = 'waitNotice'")
    .run(JSON.stringify(long), scope, task.id)
  const text = long.slice(0, 32 * 1024)
  const fields = { reviewNotice: text, rebalanceNotice: text, error: text, result: text }
  ctx.oplog.write(scope, 'task', task.id, fields)
  await until(() => deltas.length === 1)
  const snapshot = ctx.projects.publishedBoard(project.id)
  const saved = { waitNotice: long, ...fields }
  for (const key of ['waitNotice', 'reviewNotice', 'rebalanceNotice', 'error'] as const) {
    expect(snapshot.tasks[0]?.[key]).toHaveLength(8192)
    expect(snapshot.tasks[0]?.[key]).toMatch(/\n\[cut\]$/)
    expect(ctx.projects.task(task.id)?.[key]).toBe(saved[key])
  }
  expect(snapshot.tasks[0]?.result).toBe(text)
  expect(ctx.oplog.get(scope, 'task', task.id)).toMatchObject(saved)
  expect(applyBoardEvent(before, deltas[0]!)).toEqual(snapshot)
})

describe('one board across linked computers', () => {
  it('lowers a linked computer’s builder limit from the window and reads back the setting', async () => {
    const source = await machine(false)
    const target = await machine(true)
    target.ctx.work.setBuilderLimit(3)
    const node = await linkComputers(source.ctx.nodes, target.remote!)
    const api = createApi(source.ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined })
    try {
      await until(() => source.ctx.nodes.list().some(each => each.id === node.id && each.state === 'online' && each.builderLimitEditable === true))
      const call = api.handlers['nodes.call']!
      expect(await call(node.id, 'nodes.builderStatus', [])).toMatchObject({ setting: 3 })
      expect(await call(node.id, 'nodes.setBuilderLimit', [2])).toBe(2)
      expect(await call(node.id, 'nodes.builderStatus', [])).toMatchObject({ setting: 2 })
    } finally {
      api.dispose()
    }
  }, 20_000)

  it('refuses a paired coordinator’s request to change a linked computer’s builder limit', async () => {
    const source = await machine(true)
    const target = await machine(true)
    target.ctx.work.setBuilderLimit(3)
    const node = await linkComputers(source.ctx.nodes, target.remote!)
    await until(() => source.ctx.nodes.list().some(each => each.id === node.id && each.state === 'online' && each.builderLimitEditable === true))
    const base = `127.0.0.1:${source.port}`
    const paired = await fetch(`http://${base}/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: source.remote!.pair().pairing?.code, name: 'Coordinator' }),
    })
    expect(paired.status).toBe(200)
    const { token, deviceId } = await paired.json() as { token: string; deviceId: string }
    source.remote!.setScope(deviceId, 'coordinate')
    expect(source.remote!.status().devices).toContainEqual(expect.objectContaining({ name: 'Coordinator', scope: 'coordinate' }))

    const socket = new WebSocket(`ws://${base}/ws`, { headers: { authorization: `Bearer ${token}` } })
    try {
      const reply = await new Promise<{ error?: string }>((resolve, reject) => {
        socket.once('error', reject)
        socket.once('open', () => {
          socket.send(JSON.stringify({ id: 1, method: 'nodes.call', args: [node.id, 'nodes.setBuilderLimit', [2]] }))
        })
        socket.on('message', raw => {
          const message = JSON.parse(String(raw))
          if (message.id === 1) resolve(message)
        })
      })
      expect(reply.error).toContain('Do this in PerkOS Runtime on the computer itself')
      expect(target.ctx.work.getBuilderLimit()).toBe(3)
    } finally {
      socket.close()
    }
  }, 20_000)

  it('reports the linked builder limit as read-only and refuses edits without settings permission', async () => {
    const source = await machine(false)
    const target = await machine(true)
    target.ctx.work.setBuilderLimit(3)
    const node = await linkComputers(source.ctx.nodes, target.remote!)
    const api = createApi(source.ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined })
    try {
      const list = () => source.ctx.nodes.list().find(each => each.id === node.id)
      await until(() => list()?.state === 'online' && list()?.builderLimitEditable === true)
      const device = target.remote!.status().devices[0]!
      target.remote!.setLinkPermission(device.id, { agents: 'all', projects: 'all', may: ['see state'] })
      await until(() => list()?.state === 'online' && list()?.builderLimitEditable === false)
      expect(await api.handlers['nodes.list']!()).toContainEqual(expect.objectContaining({ id: node.id, builderLimitEditable: false }))
      const call = api.handlers['nodes.call']!
      await expect(call(node.id, 'nodes.setBuilderLimit', [2])).rejects.toThrow('This computer is not allowed to change folders and settings here.')
      expect(await call(node.id, 'nodes.builderStatus', [])).toMatchObject({ setting: 3 })
    } finally {
      api.dispose()
    }
  }, 20_000)

  it.each(['free', 'updating', 'paused', 'full'] as const)('hands off a queued build to a %s computer', async destination => {
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    const runtime: BotRuntime = {
      ...fake,
      async *chat(request) {
        if (request.messages.at(-1)?.content.includes('Your task: Hold a slot')) await blocked
        yield* fake.chat(request)
      },
    }
    const source = await machine(false, runtime)
    const target = await machine(true, runtime)
    const project = projectWithCheckout(source.ctx, folders.at(-2)!, { orgId: source.ctx.orgs.active(), name: 'Move a waiting task' })
    target.ctx.projects.adopt({ id: project.id, name: project.name })
    target.ctx.projects.setFolder(project.id, testCheckout(folders.at(-1)!, undefined, project.folder))
    const node = await linkComputers(source.ctx.nodes, target.remote!)
    await until(() => source.ctx.nodes.list()[0]?.state === 'online')
    const builder = (computer: Machine, name: string) => computer.ctx.bots.create({ name, role: 'builder', runtime: 'fake', model: '', instructions: '' })
    const from = builder(source, 'Old builder')
    const to = builder(target, 'New builder')
    const api = createApi(source.ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined })
    try {
      const hold = source.ctx.projects.createTask({ projectId: project.id, name: 'Hold a slot', agentId: from.id })
      source.ctx.work.start(hold.id)
      await until(() => source.ctx.projects.task(hold.id)?.dispatchState === 'working')
      const task = source.ctx.projects.createTask({ projectId: project.id, name: 'Move me', agentId: from.id })
      source.ctx.work.start(task.id)
      expect(source.ctx.work.states()).toContainEqual(expect.objectContaining({ taskId: task.id, state: 'queued' }))
      const updater = { updating: true, holdingStarts: true, applying: true, beforeWork: async () => true }
      if (destination === 'updating') target.ctx.nodes.updater = updater as never
      if (destination === 'paused') {
        await target.ctx.plugin(Brakes)
        target.ctx.brakes.stop()
      }
      if (destination === 'full') {
        target.ctx.work.setBuilderLimit(1)
        const busy = target.ctx.projects.createTask({ projectId: project.id, name: 'Hold a slot', agentId: builder(target, 'Busy builder').id })
        target.ctx.work.start(busy.id)
        await until(() => target.ctx.projects.task(busy.id)?.dispatchState === 'working')
      }

      await api.handlers['tasks.update']!(task.id, { ownerNode: node.id, agentId: to.id })
      await until(() => !source.ctx.work.states().some(run => run.taskId === task.id))
      expect(source.ctx.work.states()).toContainEqual(expect.objectContaining({ taskId: hold.id, state: 'working' }))
      if (destination === 'updating') {
        await until(() => source.ctx.projects.task(task.id)?.dispatchState === 'after_update')
        expect(target.ctx.work.states().some(run => run.taskId === task.id)).toBe(false)
        expect((await target.ctx.log.query({ eventPrefix: 'task.start_deferred' })).entries)
          .toContainEqual(expect.objectContaining({ taskId: task.id, msg: 'Starts after the update' }))
        updater.updating = updater.applying = updater.holdingStarts = false
        updater.beforeWork = async () => false
        target.ctx.nodes.publishVersion()
      }
      if (destination === 'paused') {
        await until(() => source.ctx.projects.task(task.id)?.waitNotice === PAUSED)
        target.ctx.brakes.resume()
      }
      if (destination === 'full') {
        await until(() => source.ctx.projects.task(task.id)?.waitNotice?.includes('1 of 1 slots in use') === true)
        release()
      }
      await until(() => target.ctx.projects.task(task.id)?.status === 'Review')
      expect(target.ctx.projects.task(task.id)).toMatchObject({ result: 'Done: Your task: Move me', agentId: to.id })
      expect(target.ctx.projects.task(task.id)?.waitNotice).toBeUndefined()
      const data = {
        from: { ownerNode: source.ctx.nodes.self().id, agentId: from.id },
        to: { ownerNode: target.ctx.nodes.self().id, agentId: to.id },
        state: 'waiting',
      }
      for (const { ctx } of [source, target]) {
        expect((await ctx.log.query({ eventPrefix: 'task.moved' })).entries).toMatchObject([{ taskId: task.id, data }])
      }
      expect((await target.ctx.log.query({ eventPrefix: 'task.started' })).entries).toContainEqual(expect.objectContaining({ taskId: task.id }))
      if (destination === 'free') {
        await api.handlers['tasks.update']!(hold.id, { ownerNode: node.id, agentId: to.id })
        await until(() => target.ctx.projects.task(hold.id)?.ownerNode === node.id)
        expect(target.ctx.projects.task(hold.id)?.dispatchState).toBe('working')
        expect(target.ctx.work.states().some(run => run.taskId === hold.id)).toBe(false)
        expect(source.ctx.work.states()).toContainEqual(expect.objectContaining({ taskId: hold.id, state: 'working' }))
        for (const { ctx } of [source, target]) {
          expect((await ctx.log.query({ eventPrefix: 'task.moved' })).entries)
            .toContainEqual(expect.objectContaining({ taskId: hold.id, data: expect.objectContaining({ ...data, state: 'running' }) }))
        }
      }
    } finally {
      release()
      api.dispose()
      await until(() => [...source.ctx.work.states(), ...target.ctx.work.states()].every(run => run.state !== 'working'))
    }
  }, 20_000)

  it('keeps fields from same-code tasks on their own boards through sync and deletion', async () => {
    const source = await machine(true)
    const target = await machine(false)
    const projects = ['Cafe', 'Bakery'].map(name => source.ctx.projects.create({ orgId: source.ctx.orgs.active(), name }))
    const tasksToSync = projects.map(project => {
      target.ctx.projects.adopt({ id: project.id, name: project.name })
      const tasks = Array.from({ length: 4 }, (_, index) => source.ctx.projects.createTask({ projectId: project.id, name: `Step ${index + 1}` }))
      return source.ctx.projects.createTask({
        projectId: project.id, name: project.name, prompt: `Build ${project.name}`, acceptance: `Check ${project.name}`, parents: [tasks[3]!.id],
      })
    })
    const first = tasksToSync[0]!
    const second = tasksToSync[1]!
    expect(first.code).toBe('TASK-5')
    expect(second.code).toBe(first.code)

    const node = await linkComputers(target.ctx.nodes, source.remote!)
    await until(() => target.ctx.nodes.list()[0]?.state === 'online')
    await target.ctx.oplogSync.sync(node.id)
    const boardTask = (task: typeof first) => target.ctx.projects.board(task.projectId).find(each => each.code === 'TASK-5')
    const fields = ({ id, name, prompt, acceptance, parents }: typeof first) => ({ id, name, prompt, acceptance, parents })
    expect(boardTask(first)).toMatchObject(fields(first))
    expect(boardTask(second)).toMatchObject(fields(second))

    source.ctx.projects.removeTask(second.id)
    await target.ctx.oplogSync.sync(node.id)
    expect(boardTask(first)).toMatchObject(fields(first))
    expect(boardTask(second)).toBeUndefined()
  }, 20_000)

  it('syncs project themes and clearing them to a linked computer', async () => {
    const source = await machine(true)
    const target = await machine(false)
    const project = source.ctx.projects.create({ orgId: source.ctx.orgs.active(), name: 'Studio' })
    target.ctx.projects.adopt({ id: project.id, name: project.name })
    const node = await linkComputers(target.ctx.nodes, source.remote!)
    await until(() => target.ctx.nodes.list()[0]?.state === 'online')
    const update = createApi(source.ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined }).handlers['projects.update']
    const published: unknown[] = []
    target.ctx.on('projects/changed', projects => { published.push(projects.find(each => each.id === project.id)?.theme) })
    const custom = { name: 'Studio colors', version: 1, scheme: 'light', tokens: { '--text': '#123456' } }

    for (const theme of ['copper', custom, null]) {
      await update?.(project.id, { theme })
      await target.ctx.oplogSync.sync(node.id)
      expect(target.ctx.projects.project(project.id)?.theme).toEqual(theme ?? undefined)
      expect(published.at(-1)).toEqual(theme ?? undefined)
    }
    expect(() => update?.(project.id, { theme: { ...custom, tokens: { '--text': 'url(example)' } } })).toThrow('Invalid value for --text.')
    expect(() => update?.(project.id, { theme: 'custom-local-id' })).toThrow('Choose a built-in theme or a custom palette.')
    expect(source.ctx.projects.project(project.id)?.theme).toBeUndefined()
  }, 20_000)

  it('shows a task made on the laptop on the studio, runs it there, and brings the work back', async () => {
    const studio = await machine(true)
    const laptop = await machine(false)
    const chef = studio.ctx.bots.create({ name: 'Chef', role: 'cook', runtime: 'fake', model: '', instructions: '' })
    const node = await linkComputers(laptop.ctx.nodes, studio.remote!)
    await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
    const project = laptop.ctx.projects.create({ orgId: laptop.ctx.orgs.active(), name: 'Launch day', goal: 'Open on Friday.' })
    studio.ctx.projects.adopt({ id: project.id, name: project.name })
    const window = createApi(laptop.ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined }).handlers
    const draft = { projectId: project.id, name: 'Price the menu', agentId: chef.id, ownerNode: node.id }
    await expect(window['tasks.create']!(draft)).rejects.toThrow('has no checked folder for this project')
    const studioFolder = testCheckout(folders.at(-2)!)
    studio.ctx.projects.setFolder(project.id, studioFolder)
    await laptop.ctx.oplogSync.sync(node.id)
    studio.ctx.projects.setFolder(project.id, testCheckout(folders.at(-2)!, join(folders.at(-2)!, 'unrelated')))
    const refusal = 'has no checked folder for this project'
    await expect(window['tasks.create']!(draft)).rejects.toThrow(refusal)
    const waiting = laptop.ctx.projects.createTask({ projectId: project.id, name: 'Legacy assignment' })
    await expect(window['tasks.update']!(waiting.id, { agentId: chef.id, ownerNode: node.id })).rejects.toThrow(refusal)
    laptop.ctx.projects.updateTask(waiting.id, { agentId: chef.id, ownerNode: node.id })
    await expect(window['tasks.start']!(waiting.id)).rejects.toThrow(refusal)
    await expect(window['tasks.buildWaits']!(project.id)).resolves.toMatchObject({
      [waiting.id]: { ownerNode: node.id, notice: expect.stringContaining(refusal) },
    })
    laptop.ctx.projects.removeTask(waiting.id)
    studio.ctx.projects.setFolder(project.id, studioFolder)

    // Made on the laptop for the studio's agent: it shows on both boards.
    const task = await window['tasks.create']?.(draft) as { id: string }
    expect(laptop.ctx.projects.task(task.id)).toMatchObject({ agentId: chef.id, ownerNode: node.id, ownerName: node.name })
    await until(() => studio.ctx.projects.task(task.id)?.name === 'Price the menu')

    // Started from the laptop, it runs on the studio; the work comes back to the laptop's board.
    await window['tasks.start']?.(task.id)
    await until(() => laptop.ctx.projects.task(task.id)?.status === 'Review')
    expect(laptop.ctx.projects.task(task.id)).toMatchObject({ result: 'Done: Your task: Price the menu', ownerNode: node.id })
    expect(laptop.ctx.projects.task(task.id)?.dispatchState).toBeUndefined()
    expect(laptop.ctx.work.states()).toEqual([])
    expect(() => laptop.ctx.projects.record(task.id, { result: 'From the laptop' })).toThrow(/only it records the work/)

    // The studio verifies that the unchanged task branch is in main, then syncs the result.
    const studioWindow = createApi(studio.ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined }).handlers
    const branch = studio.ctx.projects.task(task.id)!.branch
    expect(branch).toBeTruthy()
    const head = execFileSync('git', ['rev-parse', 'refs/heads/main'], { cwd: studioFolder, encoding: 'utf8' }).trim()
    const completion = { kind: 'branch-in-main', branch, head }
    expect(await studioWindow['tasks.update']!(task.id, { status: 'Done' })).toMatchObject({ status: 'Done', completion })
    await until(() => laptop.ctx.projects.task(task.id)?.status === 'Done')
    expect(laptop.ctx.projects.task(task.id)).toMatchObject({ status: 'Done', completion })
    expect(laptop.ctx.projects.task(task.id)?.conflicts).toBeUndefined()

    // A project the studio does not work on cannot send it a task to run.
    const other = laptop.ctx.projects.create({ orgId: laptop.ctx.orgs.active(), name: 'Only here' })
    const stranded = laptop.ctx.projects.createTask({ projectId: other.id, name: 'Count the chairs', agentId: chef.id, ownerNode: node.id })
    await expect(Promise.resolve(window['tasks.start']?.(stranded.id))).rejects.toThrow(/has no checked folder for this project/)
  }, 20_000)
})
