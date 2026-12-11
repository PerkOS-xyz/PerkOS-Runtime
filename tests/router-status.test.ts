import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createApi, NOT_FOR_AN_AGENT, NOT_FROM_A_DEVICE, VIEW_ONLY, type ApiHost } from '../src/main/api'
import { startCore } from '../src/main/core/app'
import { AutoUpdate } from '../src/main/core/auto-update'
import { Bots } from '../src/main/core/bots'
import { Brakes } from '../src/main/core/brakes'
import { Chats } from '../src/main/core/chats'
import { fileBox } from '../src/main/core/file-box'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { builderModel, type BotRuntime } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { Work } from '../src/main/core/work'
import * as nodeLoad from '../src/main/plugins/node-load'
import * as router from '../src/main/plugins/router'
import { ROUTING_VERSION } from '../src/shared/routing'
import type { RuntimeStatus } from '../src/shared/contract'
import { BY_ITSELF } from '../src/shared/initiator'
import { projectWithCheckout, sharedData, testCheckout } from './shared-data'

const device: ApiHost = { local: false, pickFolder: async () => undefined, openExternal: async () => undefined }
const peer: ApiHost = { ...device, peer: 'linked-computer', asking: BY_ITSELF }
const agent = { role: 'developer', runtime: 'fake', model: '', instructions: 'Private instructions' }

let dataDir: string
let ctx: Context

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-router-'))
  ctx = new Context()
})

afterEach(async () => {
  await ctx.fiber.dispose()
  rmSync(dataDir, { recursive: true, force: true })
})

async function core(): Promise<void> {
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Brakes)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Work, { dataDir, builderSpacingMs: 0 })
  await ctx.plugin(router, { dataDir })
}

it('reports the selected model’s verified state without assigning a cause from an empty catalog', () => {
  const builtin: RuntimeStatus = {
    id: 'builtin', label: 'PerkOS Local', where: 'On this computer', local: true, state: 'unavailable', detail: 'Check the model',
    models: [], defaultModel: 'local-large', actions: [],
    builtin: {
      computer: { system: 'Test', arch: 'arm64', appleSilicon: true, memoryGb: 8, budgetGb: 6 },
      busy: false, sections: [], models: [{
        id: 'local-large', label: 'Large', sizeGb: 10, section: 'regular', source: 'fixture',
        tested: true, thinks: false, needMemoryGb: 12, needDiskGb: 12, haveGb: 0,
        onDisk: false, inUse: false, recommended: false, fitsMemory: false, fitsDisk: true, unavailable: 'memory',
      }],
    },
  }
  expect(builderModel(builtin, '')).toEqual({ model: 'local-large', modelUnavailable: true, modelState: 'memory' })
  expect(builderModel({ ...builtin, builtin: undefined }, '').modelState).toBe('runtime-unavailable')
  const ready = { ...builtin, id: 'test-runtime', state: 'ready' as const, models: ['small'], defaultModel: 'small' }
  expect(builderModel(ready, '').modelState).toBe('ready')
  expect(builderModel(ready, 'unknown-model').modelState).toBe('not-listed')
  expect(builderModel({ ...ready, models: [] }, 'unknown-model').modelState).toBeUndefined()
  expect(builderModel(undefined, 'unknown-model').modelState).toBeUndefined()
})

it('reports only builders compatible with each project’s access', async () => {
  await core()
  const bot = ctx.bots.create({ ...agent, name: 'Full only', runtime: 'grok' })
  const ask = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Ask first' })
  const full = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Full' })
  ctx.projects.setAccess(full.id, 'full')
  const status = ctx.router.status()
  expect(status.builders).toContainEqual(expect.objectContaining({ id: bot.id, accessLevels: ['full'] }))
  expect(status.projects[ask.id]?.builders).toEqual([])
  expect(status.projects[full.id]?.builders).toEqual([bot.id])
})

it('reports builder capability failures and only picks builders that can edit and run commands', async () => {
  await core()
  const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Build access' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Waiting', ownerNode: ctx.nodes.self().id })
  const passed = { read: true, edit: true, run: true, commit: false, github: false }
  const builder = ctx.bots.create({ ...agent, name: 'Claude', runtime: 'claude-code' })
  for (const [capability, reason] of [
    ['edit', 'Access check failed for editing files.'],
    ['run', 'Access check failed for running the project check.'],
  ] as const) {
    ctx.bots.saveAccessCheck(builder.id, { at: Date.now(), folderReady: true, passed: { ...passed, [capability]: false } })
    const status = ctx.router.status()
    expect(status.builders).toMatchObject([{ id: builder.id, free: false, buildAccessNotice: reason }])
    expect(status.projects[project.id]?.builders).toEqual([])
    expect(status.projects[project.id]?.accessFailures).toEqual({ [builder.id]: reason })
    expect(ctx.router.pick(task)).toBeUndefined()
  }
  ctx.bots.saveAccessCheck(builder.id, { at: Date.now(), folderReady: true, passed })
  expect(ctx.router.status().projects[project.id]?.builders).toEqual([builder.id])
  expect(ctx.router.pick(task)?.builder.id).toBe(builder.id)
})

it('keeps a failed folder check on the project it measured', async () => {
  await core()
  const builder = ctx.bots.create({ ...agent, name: 'Builder' })
  const orgId = ctx.orgs.active()
  const denied = projectWithCheckout(ctx, dataDir, { orgId, name: 'Failed check' })
  const other = projectWithCheckout(ctx, dataDir, { orgId, name: 'Other folder' })
  ctx.bots.saveAccessCheck(builder.id, { at: Date.now(), projectId: denied.id, folderReady: true,
    passed: { read: true, edit: false, run: false, commit: false, github: true } })
  const status = ctx.router.status()
  expect(status.builders).toMatchObject([{ id: builder.id, free: true }])
  expect(status.projects[denied.id]).toMatchObject({ builders: [], accessFailures: {
    [builder.id]: 'Access check failed for editing files and running the project check.',
  } })
  expect(status.projects[other.id]).toMatchObject({ builders: [builder.id] })
  const task = ctx.projects.createTask({ projectId: other.id, name: 'Work in the other folder', ownerNode: ctx.nodes.self().id })
  expect(ctx.router.pick(task)?.builder).toMatchObject({ id: builder.id, free: true })
})

it('reports a refusal only on the affected project while keeping the builder free elsewhere', async () => {
  await core()
  const builder = ctx.bots.create({ ...agent, name: 'Builder' })
  const orgId = ctx.orgs.active()
  const blocked = projectWithCheckout(ctx, dataDir, { orgId, name: 'Refused here' })
  const other = projectWithCheckout(ctx, dataDir, { orgId, name: 'Available here' })
  ctx.bots.observeCommand(builder.id, 'denied', blocked.id)
  ctx.bots.observeCommand(builder.id, 'ran', other.id)
  const status = ctx.router.status()
  expect(status.builders).toMatchObject([{ id: builder.id, free: true }])
  expect(status.projects[blocked.id]).toMatchObject({
    builders: [], accessFailures: { [builder.id]: 'Permission to run commands was denied.' },
  })
  expect(status.projects[other.id]?.builders).toEqual([builder.id])
  expect(status.projects[other.id]?.accessFailures).toBeUndefined()
})

it.each([[false, true], [true, true], [false, false]])('handles an incompatible assignment with router moves %s and a replacement %s', async (moves, replacement) => {
  await core()
  const self = ctx.nodes.self()
  const grok = ctx.bots.create({ ...agent, name: 'Grok 2', runtime: 'grok' })
  const sol = replacement ? ctx.bots.create({ ...agent, name: 'Sol' }) : undefined
  const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Social Video desk' })
  ctx.projects.setRouter(project.id, { nodeId: self.id, name: self.name, moves })
  ctx.projects.setAccess(project.id, 'full')
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Build a video desk', agentId: grok.id }, { kind: 'person' })
  ctx.projects.setAccess(project.id, 'ask')
  const reason = 'Grok works only in projects with Full access. This project uses Ask first.'

  if (sol) {
    await ctx.work.assignAndStart(task.id, { kind: 'person' })
    expect(ctx.projects.task(task.id)).toMatchObject({
      agentId: sol.id, agentName: sol.name, rebalanceNotice: `Sol took over from Grok 2. ${reason}`,
    })
  } else {
    const waitNotice = `${reason} Choose a compatible agent or change the assigned agent’s runtime.`
    await expect(ctx.work.assignAndStart(task.id, { kind: 'person' })).rejects.toThrow(waitNotice)
    expect(ctx.projects.task(task.id)).toMatchObject({ agentId: grok.id, agentName: grok.name, status: 'Backlog', waitNotice, pin: task.pin })
    expect(ctx.work.states()).toEqual([])
  }
  expect(ctx.projects.project(project.id)?.access ?? 'ask').toBe('ask')
})

it('reports the builder slots, queue, availability and last finish across businesses', async () => {
  await core()
  let finish: (() => void) | undefined
  const fake: BotRuntime = {
    id: 'fake',
    status: async () => ({ id: 'fake', label: 'Fake', where: 'In the test', local: true, state: 'ready', detail: 'Ready.', models: ['m'], defaultModel: 'm', actions: [] }),
    async *chat(request) {
      const reply = await new Promise<string>((resolve, reject) => {
        finish = () => resolve('Done.')
        request.signal?.addEventListener('abort', () => reject(new Error('Stopped.')), { once: true })
      })
      yield { type: 'text', delta: reply }
    },
  }
  ctx.effect(() => ctx.runtimes.add(fake))
  ctx.work.setBuilderLimit(1)
  const orgId = ctx.orgs.active()
  const otherOrg = ctx.orgs.create('Other business').id
  const first = ctx.bots.create({ ...agent, name: 'First', orgId })
  const second = ctx.bots.create({ ...agent, name: 'Second', orgId: otherOrg })
  const free = ctx.bots.create({ ...agent, name: 'Free', orgId })
  ctx.bots.create({ ...agent, role: 'Reviewer', name: 'Reviewer', orgId })
  const project = projectWithCheckout(ctx, dataDir, { orgId, name: 'First project' })
  const other = projectWithCheckout(ctx, dataDir, { orgId: otherOrg, name: 'Other project' })
  const running = ctx.projects.createTask({ projectId: project.id, name: 'Private task', agentId: first.id })
  const queued = ctx.projects.createTask({ projectId: other.id, name: 'Another private task', agentId: second.id })
  ctx.work.start(running.id)
  await expect.poll(() => finish, { timeout: 5_000 }).toBeTypeOf('function')
  ctx.work.start(queued.id)

  const status = ctx.router.status()
  const self = ctx.nodes.self()
  expect(status).toMatchObject({ version: ROUTING_VERSION, nodeId: self.id, name: self.name, takes: true, limit: 1, working: 1, queued: 1 })
  expect(status.builders).toEqual([
    { id: first.id, name: first.name, runtime: 'fake', model: 'm', modelState: 'ready', role: 'developer', accessLevels: ['ask', 'full'], free: false },
    { id: second.id, name: second.name, runtime: 'fake', model: 'm', modelState: 'ready', role: 'developer', accessLevels: ['ask', 'full'], free: false },
    { id: free.id, name: free.name, runtime: 'fake', model: 'm', modelState: 'ready', role: 'developer', accessLevels: ['ask', 'full'], free: true },
  ])
  expect(status.projects).toEqual({
    [project.id]: { folder: true, held: false, builders: [first.id, free.id] },
    [other.id]: { folder: true, held: false, builders: [second.id] },
  })
  expect(status).not.toHaveProperty('load')
  expect(JSON.stringify(status)).not.toContain('Private')

  const endedAfter = Date.now()
  finish!()
  await expect.poll(() => ctx.router.status().builders[0]).toMatchObject({ free: true, idleSince: expect.any(Number) })
  const idleSince = ctx.router.status().builders[0]!.idleSince!
  expect(idleSince).toBeGreaterThanOrEqual(endedAfter)
  expect(idleSince).toBeLessThanOrEqual(Date.now())
})

it('reports the review hold and whether the project folder exists', { timeout: 10_000 }, async () => {
  await core()
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Project' })
  const folder = join(dataDir, 'project')
  ctx.projects.setFolder(project.id, testCheckout(dataDir, folder))
  ctx.projects.setReviewLimit(project.id, 1)
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Review me' })
  ctx.projects.record(task.id, { status: 'Review' })
  await expect.poll(() => ctx.router.status().projects[project.id]).toEqual({ folder: true, held: true, builders: [] })
  rmSync(folder, { recursive: true })
  await expect.poll(() => ctx.router.status().projects[project.id], { timeout: 7_000 }).toEqual({ folder: false, held: true, builders: [] })
})

it('answers linked status from cached projects, folders and review holds', async () => {
  await core()
  const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Linked project' })
  const status = createApi(ctx, peer).handlers['router.status']!
  await expect.poll(() => status()).toMatchObject({ projects: { [project.id]: { folder: true, held: false } } })
  const board = vi.spyOn(ctx.projects, 'board')
  const folder = vi.spyOn(ctx.projects, 'readyFolder')
  const projects = vi.spyOn(ctx.projects, 'list')
  const readStore = vi.spyOn(ctx.oplog, 'list')
  const getFromStore = vi.spyOn(ctx.oplog, 'get')
  for (let index = 0; index < 50; index++) {
    expect(status()).toMatchObject({ projects: { [project.id]: { folder: true, held: false } } })
  }
  expect(board).not.toHaveBeenCalled()
  expect(folder).not.toHaveBeenCalled()
  expect(projects).not.toHaveBeenCalled()
  expect(readStore.mock.calls.filter(([, entity]) => entity === 'task' || entity === 'review' || entity === 'merge-request')).toEqual([])
  expect(getFromStore.mock.calls.filter(([, entity]) => entity === 'task' || entity === 'review' || entity === 'merge-request')).toEqual([])
})

it('advertises a GitHub access hold and declines build routing until it clears', async () => {
  await core()
  const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Private repository' })
  const builder = ctx.bots.create({ ...agent, name: 'Builder' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Build', ownerNode: ctx.nodes.self().id })
  const { handlers } = createApi(ctx, peer)
  const blocked = vi.spyOn(ctx.work, 'githubAccessBlocked').mockReturnValue(true)
  try {
    expect(handlers['router.status']!()).toMatchObject({ projects: { [project.id]: { githubAccessBlocked: true } } })
    expect(handlers['projects.folderReady']!(project.id, ctx.projects.folderOrigin(project.id))).toBe(false)
    expect(ctx.router.pick(task)).toBeUndefined()
    blocked.mockReturnValue(false)
    expect(handlers['projects.folderReady']!(project.id, ctx.projects.folderOrigin(project.id))).toBe(true)
    expect(ctx.router.pick(task)?.builder.id).toBe(builder.id)
  } finally {
    blocked.mockRestore()
  }
})

it('reports only the CPU measurement and timestamp from the latest load sample', async () => {
  await core()
  await ctx.plugin(nodeLoad, { appLoad: undefined })
  const latest = {
    at: Date.now(), cpuBusy: 38, loadAverage: [1, 2, 3] as [number, number, number], cores: 4,
    memoryUsedBytes: 1024, memoryFreePercent: 60, work: ctx.work.load(),
  }
  vi.spyOn(ctx.nodeLoad, 'latest', 'get').mockReturnValue(latest)
  expect(ctx.router.status().load).toEqual({ at: latest.at, cpuBusy: 38 })
})

it('reports update and emergency stop state', async () => {
  await core()
  const updater = new AutoUpdate({
    verifyRelease: async () => undefined,
    port: 0, recoveryLog: join(dataDir, 'recovery.log'), root: dataDir, version: 'old', batchMinutes: 12, enabled: true, updateWhenIdle: true,
    busy: () => true, changed: () => {}, relaunch: () => {}, verifiedTree: () => 'abcdef123',
    run: async (_cwd, _command, args) => {
      if (args[0] === 'branch') return 'main'
      if (args[0] === 'ls-remote') return 'ref: refs/heads/main\tHEAD\nabcdef123\tHEAD'
      if (args[0] === 'rev-parse') return args[1] === 'HEAD' ? 'old' : 'abcdef123'
      return ''
    },
  })
  ctx.nodes.updater = updater
  ctx.nodes.version = { updatePending: true }
  expect(ctx.router.status()).toMatchObject({ updating: false, updatePending: true, stopped: false })
  ctx.nodes.version = updater.status
  await updater.beforeWork()
  expect(ctx.router.status()).toMatchObject({ updating: false, updatePending: true, stopped: false })
  expect(ctx.router.status()).not.toHaveProperty('hold')
  const clock = vi.spyOn(Date, 'now').mockReturnValue(updater.status.updatePlannedAt!)
  try {
    await updater.beforeWork()
    expect(ctx.router.status()).toMatchObject({ updating: true, updatePending: false, stopped: false })
  } finally { clock.mockRestore() }
  vi.spyOn(updater, 'applying', 'get').mockReturnValue(true)
  expect(ctx.router.status()).toMatchObject({ updating: true, hold: { kind: 'installing' } })
  ctx.brakes.stop()
  expect(ctx.router.status().stopped).toBe(true)
})

it('answers a linked computer and refuses a view-only device and an agent run', async () => {
  await core()
  expect(createApi(ctx, peer).handlers['router.status']!()).toMatchObject({ nodeId: ctx.nodes.self().id })
  expect(createApi(ctx, { ...device, scope: 'view' }).handlers['router.status']).toThrow(VIEW_ONLY)
  expect(createApi(ctx, { ...peer, asking: { for: { kind: 'agent', agentId: 'builder' } } }).handlers['router.status']).toThrow(NOT_FOR_AN_AGENT)
})

it('leaves the router out when disabled', async () => {
  ({ ctx } = await startCore({
    dataDir, defaultName: 'Test', box: fileBox(dataDir), remote: { webRoot: dataDir }, router: false, nodeLoad: false,
  }))
  expect(createApi(ctx, peer).handlers['router.status']).toThrow('The router is off on this computer.')
})

it('saves taking tasks only from the local window and keeps the choice across a core restart', async () => {
  const start = async () => {
    await core()
    return createApi(ctx, { ...device, local: true }).handlers
  }
  let local = await start()
  expect(local['router.takes']!()).toBe(true)
  for (const host of [device, peer]) {
    const { handlers } = createApi(ctx, host)
    expect(() => handlers['router.setTakes']!(false)).toThrow(NOT_FROM_A_DEVICE)
    expect(handlers['router.takes']).toThrow(NOT_FROM_A_DEVICE)
  }
  expect(() => local['router.setTakes']!('false')).toThrow('Choose whether')
  expect(local['router.setTakes']!(false)).toBe(false)
  expect(createApi(ctx, peer).handlers['router.status']!()).toMatchObject({ takes: false })
  await ctx.fiber.dispose()
  ctx = new Context()

  local = await start()
  expect(local['router.takes']!()).toBe(false)
  expect(local['router.status']!()).toMatchObject({ takes: false })
  expect(local['router.setTakes']!(true)).toBe(true)
})

it('blocks local models under memory pressure and prefers builders over reviewer names', async () => {
  await core()
  await ctx.plugin(nodeLoad, { appLoad: undefined })
  const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Build' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Waiting', ownerNode: ctx.nodes.self().id })
  const local = ctx.bots.create({ ...agent, name: 'Local builder', role: 'builder', runtime: 'ollama' })
  const named = ctx.bots.create({ ...agent, name: 'Cloud Reviewer', role: 'builder' })
  const reviewer = ctx.bots.create({ ...agent, name: 'Cloud specialist', role: 'reviewer' })
  const cloud = ctx.bots.create({ ...agent, name: 'Cloud builder', role: 'builder' })

  expect(ctx.router.pick(task, bot => bot.id === local.id)?.builder.id).toBe(local.id)
  const sample = { ...ctx.nodeLoad.read().latest!, memoryFreePercent: 6, swapUsedPercent: 89 }
  const latest = vi.spyOn(ctx.nodeLoad, 'latest', 'get').mockReturnValue(sample)
  const pressure = vi.spyOn(ctx.nodeLoad, 'pressure', 'get').mockReturnValue(true)
  expect(ctx.router.status()).toMatchObject({
    limit: 0, hold: { kind: 'pressure', memoryFreePercent: 6, swapUsedPercent: 89 },
  })
  expect(ctx.router.status().projects[project.id]?.builders).toEqual([cloud.id, named.id])
  expect(ctx.router.pick(task, bot => bot.id === local.id || bot.id === reviewer.id)).toBeUndefined()
  expect(ctx.router.pick(task)?.builder.id).toBe(cloud.id)

  pressure.mockRestore()
  const thermalPressure = vi.spyOn(ctx.nodeLoad, 'thermalPressure', 'get').mockReturnValue(true)
  expect(ctx.router.status()).toMatchObject({ limit: 0, hold: { kind: 'pressure', reason: 'temperature' } })
  expect(ctx.router.status().projects[project.id]?.builders).toEqual([])
  expect(ctx.router.pick(task)).toBeUndefined()
  thermalPressure.mockRestore()
  latest.mockReturnValue({ ...sample, memoryFreePercent: 60 })
  expect(ctx.router.status()).not.toHaveProperty('hold')
  expect(ctx.router.pick(task, bot => bot.id === local.id)?.builder.id).toBe(local.id)
  ctx.work.setBuilderLimit(0)
  expect(ctx.router.status()).toMatchObject({ limit: 0, hold: { kind: 'limit', limit: 0 } })
})
