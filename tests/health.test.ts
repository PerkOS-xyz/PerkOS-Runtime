import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { createApi } from '../src/main/api'
import { AutoUpdate, type PendingUpdateWait } from '../src/main/core/auto-update'
import { projectScope } from '../src/main/core/board'
import { Bots } from '../src/main/core/bots'
import { Brakes } from '../src/main/core/brakes'
import { Chats } from '../src/main/core/chats'
import { Coordinator } from '../src/main/core/coordinator'
import { causeOf, Health, type HealthConfig } from '../src/main/core/health'
import { Log } from '../src/main/core/log'
import { MAIN_TEST_CALL } from '../src/main/core/main-test-call'
import { OplogSync } from '../src/main/core/oplog-sync'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Roster } from '../src/main/core/roster'
import { Runtimes } from '../src/main/core/runtimes'
import { Scheduler } from '../src/main/core/scheduler'
import { SparkyDesk } from '../src/main/core/sparky-desk'
import { readJson } from '../src/main/core/store'
import { Work } from '../src/main/core/work'
import * as router from '../src/main/plugins/router'
import { RemoteAccess } from '../src/main/remote'
import { watchMilestones } from '../src/main/milestones'
import { sparkyChatId } from '../src/shared/chats'
import type { NodeView } from '../src/shared/contract'
import { ROUTING_VERSION, type RouterStatus } from '../src/shared/routing'
import { freePort } from './free-port'
import { legacyComputer, linkComputers } from './link-fixture'
import { projectWithCheckout, sharedData } from './shared-data'
import { MAIN_THREAD_BUSY } from '../src/shared/main-thread'

const focusedWindow = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [], getFocusedWindow: focusedWindow } }))

// Each machine opens a SQLite database and replays its journal on disk.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

const machines: Array<{ ctx: Context; dir: string }> = []
afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  for (const { ctx, dir } of machines.splice(0)) { await ctx.fiber.dispose(); rmSync(dir, { recursive: true, force: true }) }
})

async function machine(config?: Omit<HealthConfig, 'dataDir'>, legacyProjectId?: string): Promise<{ ctx: Context; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-health-'))
  const ctx = new Context()
  machines.push({ ctx, dir })
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir: dir })
  await ctx.plugin(Bots, { dataDir: dir })
  await ctx.plugin(Chats, { dataDir: dir })
  await sharedData(ctx, dir)
  await ctx.plugin(Log, { dataDir: dir })
  if (legacyProjectId !== undefined) {
    writeFileSync(join(dir, 'projects.json'), JSON.stringify([{ id: legacyProjectId, orgId: ctx.orgs.active(), name: 'Project', createdAt: 1 }]))
  }
  await ctx.plugin(Projects, { dataDir: dir })
  await ctx.plugin(Work, { dataDir: dir, github: async () => { throw new Error('Fake GitHub: unexpected call') } })
  await ctx.plugin(Roster)
  await ctx.plugin(Coordinator)
  health = await ctx.plugin(Health, { dataDir: dir, ...config })
  await ctx.health.ready
  return { ctx, dir }
}
/** The health service of the last machine made, to stop and start it as a restart of the app does. */
let health: { dispose(): Promise<void> | void }

function project(ctx: Context, pushRepo?: string) {
  const made = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Project', goal: '' })
  const tasks = [1, 2, 3].map(n => ctx.projects.createTask({ projectId: made.id, name: `Task ${n}`, prompt: 'x', ownerNode: ctx.nodes.self().id }))
  if (pushRepo !== undefined) for (const task of tasks) ctx.projects.record(task.id, { pushRepo })
  return { project: made, tasks }
}

function questions(ctx: Context, projectId: string) {
  return ctx.coordinator.messages(projectId).filter(message => message.kind === 'question' && message.ok !== true)
}

it('suggests a roomier disk and reports a missing work folder without requiring a project', async () => {
  const { ctx, dir } = await machine({ everyMs: 0 })
  const disk = join(realpathSync(dir), 'HD')
  mkdirSync(disk)
  vi.spyOn(ctx.work.workFolder, 'disks').mockResolvedValue([
    { path: '/', name: 'Internal disk', internal: true, freeBytes: 36e9, totalBytes: 460e9 },
    { path: disk, name: 'HD', internal: false, freeBytes: 1.6e12, totalBytes: 2e12 },
  ])
  const problems = async () => (await ctx.health.report()).problems
  expect(await problems()).toContainEqual(expect.objectContaining({
    id: 'roomier-work-disk', nodeId: ctx.nodes.self().id, fix: 'Choose a work folder on HD in Computer settings.',
  }))
  ctx.work.setWorkFolder(disk)
  expect(await problems()).toEqual([])

  renameSync(disk, disk + '-unplugged')
  expect(await problems()).toContainEqual(expect.objectContaining({
    id: 'work-folder-unavailable', text: expect.stringContaining('New builds, reviews and merge checks are waiting'),
  }))
  renameSync(disk + '-unplugged', disk)
  expect(await problems()).toEqual([])
})

it('shows the app’s disk share and the reason work is paused, even without projects', async () => {
  const { ctx } = await machine({ everyMs: 0 })
  const self = ctx.nodes.self()
  const disk = {
    diskTotalBytes: 200e9,
    diskFreeBytes: 22e9,
    diskUsage: { worktreesBytes: 12e9, databaseBytes: 2e9, backupsBytes: 3e9, temporaryBytes: 4e9 },
  }
  ctx.health.observeDisk(self, disk)
  const [warning] = ctx.health.diskAlerts()
  expect(warning).toMatchObject({ level: 'warning', text: expect.stringContaining('22.0 GB free (11.0%)') })
  expect(warning!.text).toContain('PerkOS files use 21.0 GB: 12.0 GB in task folders, 2.0 GB in the database, 3.0 GB in database copies, and 4.0 GB in temporary copies.')
  expect(warning!.text).toContain('published folders of finished or deleted tasks and abandoned merge copies')
  expect((await ctx.health.report()).computers).toMatchObject([{ nodeId: self.id, disk: warning }])

  ctx.health.observeDisk(self, { ...disk, diskFreeBytes: 8e9 })
  const [critical] = ctx.health.diskAlerts()
  expect(critical).toMatchObject({ level: 'critical', text: expect.stringContaining('New builds, reviews and merge checks are paused') })
  expect((await ctx.health.report()).computers).toMatchObject([{ nodeId: self.id, disk: critical }])
  ctx.health.observeDisk(self, {})
  expect(ctx.health.diskAlerts()).toEqual([critical])
  ctx.health.observeDisk(self, { ...disk, diskFreeBytes: 40e9 })
  expect(ctx.health.diskAlerts()).toEqual([])
  expect((await ctx.health.report()).computers[0]).not.toHaveProperty('disk')
})

it('reports disk pressure from a linked computer and clears it after space returns or the link is removed', async () => {
  const { ctx } = await machine({ everyMs: 0 })
  const peer: NodeView = { id: 'mini', name: 'Mac mini', url: '', state: 'online', linkedAt: 0, queued: [] }
  const links = vi.spyOn(ctx.nodes, 'list').mockReturnValue([peer])
  let free = 22e9
  vi.spyOn(ctx.nodes, 'call').mockImplementation(async () => ({ series: [{ diskFreeBytes: free, diskTotalBytes: 500e9 }] }))

  await ctx.health.watchComputers()
  expect(ctx.health.diskAlerts()).toEqual([{ nodeId: peer.id, level: 'critical', text: expect.stringContaining('22.0 GB free (4.4%)') }])
  free = 100e9
  await ctx.health.watchComputers()
  expect(ctx.health.diskAlerts()).toEqual([])

  free = 22e9
  await ctx.health.watchComputers()
  expect(ctx.health.diskAlerts()).toHaveLength(1)
  links.mockReturnValue([])
  await ctx.health.watchComputers()
  expect(ctx.health.diskAlerts()).toEqual([])
})

it('reads local main-thread warnings from the journal for Health', async () => {
  const { ctx } = await machine()
  const data = { op: 'task.read', callsPerMinute: 19_668, secondsPerMinute: 14 }
  ctx.log.write('warn', MAIN_THREAD_BUSY, { data })
  expect((await ctx.health.report()).mainThreadWarnings).toEqual([{ ...data, at: expect.any(Number) }])
  expect((await ctx.health.report(Date.now() + 86_401_000)).mainThreadWarnings).toEqual([])
})

it('reports the outside worktree root and warns while a legacy task folder exists', async () => {
  const { ctx, dir } = await machine()
  const data = realpathSync(dir)
  const { project: made, tasks: [task] } = project(ctx)
  const legacy = join(data, 'worktrees', made.id, task!.id)
  mkdirSync(legacy, { recursive: true })
  ctx.projects.record(task!.id, { worktree: legacy })
  const root = join(dirname(data), `${basename(data)}-worktrees`)
  expect((await ctx.health.report()).taskFolders).toEqual({ root, data, insideData: 1 })
  rmSync(legacy, { recursive: true })
  expect((await ctx.health.report()).taskFolders).toEqual({ root, data, insideData: 0 })
  const disk = join(data, '..', `${basename(data)}-disk`)
  mkdirSync(disk)
  ctx.work.setWorkFolder(disk)
  expect((await ctx.health.report()).taskFolders).toEqual({ root: join(realpathSync(disk), `${basename(data)}-worktrees`), data, insideData: 0 })
  rmSync(disk, { recursive: true, force: true })
})

it('uses local journal samples to open, update and clear memory warnings on an idle project', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-28T12:00:00Z') })
  const { ctx } = await machine({ everyMs: 0 })
  const made = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Idle project' })
  const name = ctx.nodes.self().name
  let view = 'Sparky PM'
  const executeJavaScriptInIsolatedWorld = vi.fn(async (_world: number, [{ code }]: [{ code: string }]) => runInNewContext(code, {
    document: { querySelector: (selector: string) => {
      if (selector === '.app') return {}
      if (selector === 'main.board:not([inert]) .desk-chat-switch button[aria-pressed="true"]') return { textContent: view }
      return null
    } },
  }))
  focusedWindow.mockReturnValue({
    isDestroyed: () => false,
    webContents: { isLoadingMainFrame: () => false, isCrashed: () => false, executeJavaScriptInIsolatedWorld },
  })
  const electron = Object.getOwnPropertyDescriptor(process.versions, 'electron')
  Object.defineProperty(process.versions, 'electron', { value: 'test', configurable: true })
  const sample = async (rssMb: number, memoryMb: number) => {
    ctx.log.write('info', 'node.load', { data: { main: { rssMb }, window: { memoryMb } } })
    await ctx.health.watchComputers()
    vi.setSystemTime(Date.now() + 60_000)
    return questions(ctx, made.id)
  }
  try {
    expect(await sample(1_500, 500)).toEqual([])
    for (let minute = 0; minute < 5; minute++) expect(await sample(2_600, 1_800)).toEqual([])
    expect(executeJavaScriptInIsolatedWorld).not.toHaveBeenCalled()
    const warned = await sample(2_600, 1_800)
    expect(warned).toHaveLength(2)
    expect(warned).toEqual(expect.arrayContaining([
      expect.objectContaining({ text: expect.stringContaining(`The window process on ${name} is using 1.89 GB of memory. The open view was Sparky PM.`) }),
      expect.objectContaining({ text: expect.stringContaining(`The main process on ${name} is using 2.73 GB of memory. The open view was Sparky PM.`) }),
    ]))

    view = 'Project chat'
    const mainNotice = warned.find(message => message.text.includes('main process'))!
    expect(await sample(2_700, 500)).toMatchObject([{
      id: mainNotice.id,
      text: expect.stringContaining(`The main process on ${name} is using 2.83 GB of memory. The open view was Project chat.`),
    }])
    expect(await sample(1_500, 500)).toEqual([])
    expect((await ctx.health.report()).problems.map(problem => problem.over)).toEqual([true, true])
  } finally {
    if (electron === undefined) Reflect.deleteProperty(process.versions, 'electron')
    else Object.defineProperty(process.versions, 'electron', electron)
    focusedWindow.mockReset()
  }
})

it('watches a silent computer across versions and settles after five minutes answering', async () => {
  const { ctx } = await machine()
  const { project: made, tasks } = project(ctx)
  const { project: unrelated } = project(ctx)
  const journal = vi.spyOn(ctx.log, 'write')
  const now = Date.now()
  const node = { id: 'other', name: 'Studio', url: '', state: 'offline' as 'offline' | 'online', linkedAt: 0, lastSeenAt: now - 600_000, queued: [], version: 'first' }
  vi.spyOn(ctx.nodes, 'list').mockImplementation(() => [{ ...node }])
  for (const task of tasks) {
    ctx.projects.record(task.id, { status: 'In progress' })
    ctx.projects.updateTask(task.id, { ownerNode: 'other' })
  }
  vi.spyOn(ctx.nodes, 'call').mockResolvedValue({ series: [], latest: null })
  await ctx.health.watchComputers(now)
  const first = questions(ctx, made.id)[0]!.id
  expect(questions(ctx, made.id)[0]!.text).toContain(tasks[0]!.code)
  node.version = 'second'
  await ctx.health.watchComputers(now + 60_000)
  expect(questions(ctx, made.id).map(message => message.id)).toEqual([first])
  expect(questions(ctx, unrelated.id)).toHaveLength(0)
  expect(journal.mock.calls.filter(([, event]) => event === 'health.offline')).toHaveLength(1)
  expect((await ctx.health.report(now + 3 * 60 * 60_000)).problems).toMatchObject([{ nodeId: node.id, over: false }])
  node.state = 'online'
  await ctx.health.watchComputers(now + 120_000)
  await ctx.health.watchComputers(now + 420_000)
  expect(questions(ctx, made.id)).toHaveLength(0)
  expect((await ctx.health.report(now + 420_000)).problems).toMatchObject([{ nodeId: node.id, over: true }])
  node.state = 'offline'
  await ctx.health.watchComputers(now + 480_000)
  expect(questions(ctx, made.id)).toHaveLength(1)
  expect(questions(ctx, made.id)[0]!.id).not.toBe(first)
  expect(journal.mock.calls.filter(([, event]) => event === 'health.offline')).toHaveLength(2)
})

it('names the missing project router after five minutes and clears its notice on a fresh reply', async () => {
  const { ctx } = await machine()
  const start = Date.now()
  vi.useFakeTimers({ toFake: ['Date'], now: start })
  const made = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Project', goal: '' })
  const unrelated = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Other project', goal: '' })
  const laptop = { id: 'laptop', name: 'Laptop', url: '', state: 'online' as 'online' | 'offline', linkedAt: start, queued: [] }
  const mini = { ...laptop, id: 'mini', name: 'Mac mini' }
  vi.spyOn(ctx.nodes, 'list').mockReturnValue([mini, laptop])
  ctx.projects.setRouter(made.id, { nodeId: laptop.id, name: laptop.name, moves: true })
  let replyFrom: string | undefined = laptop.id
  const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(async (_id, method) => {
    if (method === 'nodes.load') return { series: [], latest: null }
    if (replyFrom !== undefined) return { nodeId: replyFrom, at: Date.now() }
    throw new Error('Routing status unavailable')
  })
  const checkAt = async (elapsed: number) => {
    vi.setSystemTime(start + elapsed)
    await ctx.health.watchComputers()
  }

  await checkAt(0)
  laptop.state = 'offline'
  replyFrom = undefined
  await checkAt(5 * 60_000 - 1)
  expect(questions(ctx, made.id)).toEqual([])
  await checkAt(5 * 60_000)
  const [notice] = questions(ctx, made.id)
  expect(questions(ctx, made.id)).toEqual([expect.objectContaining({
    text: "Laptop, this project's routing computer, hasn't replied to status checks for 5 minutes.",
  })])
  expect(questions(ctx, unrelated.id)).toEqual([])
  expect(ctx.projects.board(made.id)).toEqual([])

  laptop.state = 'online'
  replyFrom = mini.id
  const asleep = 150 * 60_000
  await checkAt(asleep)
  expect(questions(ctx, made.id).map(message => message.id)).toEqual([notice!.id])
  expect((await ctx.health.report()).problems).toMatchObject([{ nodeId: laptop.id, over: false }])
  expect(call.mock.calls.filter(([, method]) => method === 'router.status').map(([id]) => id))
    .toEqual([laptop.id, laptop.id])

  replyFrom = laptop.id
  await checkAt(asleep + 60_000)
  expect(questions(ctx, made.id)).toEqual([])
  expect(ctx.coordinator.messages(made.id)).toContainEqual(expect.objectContaining({
    id: notice!.id, ok: true, answer: 'The routing computer answered again.',
  }))
  expect((await ctx.health.report()).problems).toMatchObject([{ nodeId: laptop.id, over: true }])

  replyFrom = undefined
  await checkAt(asleep + 6 * 60_000 - 1)
  expect(questions(ctx, made.id)).toEqual([])
  await checkAt(asleep + 6 * 60_000)
  expect(questions(ctx, made.id)).toHaveLength(1)
  expect(questions(ctx, made.id)[0]?.id).not.toBe(notice!.id)

  ctx.projects.setRouter(made.id, { nodeId: mini.id, name: mini.name, moves: true })
  await checkAt(asleep + 7 * 60_000)
  expect(questions(ctx, made.id)).toEqual([])
})

it('takes over using the last heartbeat of an incoming router when there are no outgoing links', async () => {
  const { ctx, dir } = await machine()
  const remote = new RemoteAccess(ctx, { dataDir: dir, webRoot: dir, port: await freePort() })
  const laptop = { nodeId: 'laptop', name: 'Laptop', moves: true, settings: { mergerBuilds: 'last' as const } }
  const { token } = legacyComputer(dir, laptop.name, laptop.nodeId)
  await ctx.plugin(Brakes)
  await ctx.plugin(router, { dataDir: dir })
  await health.dispose()
  await ctx.plugin(Health, { dataDir: dir, everyMs: 0, incomingComputers: () => remote.incomingComputers() })
  const made = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Project', goal: '' })
  ctx.projects.setRouter(made.id, laptop)
  const self = ctx.nodes.self()
  ctx.projects.setMerger(made.id, { nodeId: self.id, agentId: 'merger', name: 'Merger' })
  vi.spyOn(ctx.roster, 'list').mockReturnValue([
    { nodeId: 'studio', name: 'Mac Studio', agents: [], busy: 0 },
    { nodeId: 'omarchy', name: 'Omarchy', agents: [], busy: 0 },
  ])

  try {
    await remote.enable()
    const start = Date.now()
    vi.useFakeTimers({ toFake: ['Date'], now: start })
    const socket = new WebSocket(`ws://127.0.0.1:${remote.port}/ws?token=${token}`)
    await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
    expect(ctx.nodes.list()).toEqual([])
    expect(remote.incomingComputers()).toEqual([{ id: laptop.nodeId, name: laptop.name, online: true, lastSeenAt: start }])

    const heartbeat = start + 4 * 60_000
    vi.setSystemTime(heartbeat)
    socket.pong()
    await vi.waitFor(() => expect(remote.incomingComputers()[0]?.lastSeenAt).toBeGreaterThanOrEqual(heartbeat))
    const closed = new Promise(resolve => socket.once('close', resolve))
    socket.close()
    await closed
    await vi.waitFor(() => expect(remote.incomingComputers()[0]?.online).toBe(false))
    const lastHeard = remote.incomingComputers()[0]!.lastSeenAt!
    expect(lastHeard).toBeGreaterThanOrEqual(heartbeat)

    vi.setSystemTime(lastHeard + 5 * 60_000 - 1)
    await ctx.health.watchComputers()
    expect(ctx.projects.router(made.id)).toEqual(laptop)
    expect(questions(ctx, made.id)).toEqual([])

    vi.setSystemTime(lastHeard + 5 * 60_000)
    await ctx.health.watchComputers()
    expect(ctx.projects.router(made.id)).toEqual({ ...laptop, nodeId: self.id, name: self.name })
    expect(ctx.router.overview().projects.map(project => project.id)).toContain(made.id)
    await ctx.health.watchComputers()
    expect(questions(ctx, made.id).map(message => message.text)).toEqual([
      `${self.name} took over routing after Laptop stopped answering. It can reach ${self.name} for routing. It cannot reach Laptop, Mac Studio, Omarchy for routing.`,
    ])
  } finally { await remote.dispose() }
})

it.each(['isolated', 'Studio silent', 'default order'] as const)('follows the takeover order with the Laptop silent (%s)', async scenario => {
  const start = Date.now()
  const laptop = { id: 'laptop', name: 'Laptop', online: false, lastSeenAt: start }
  const legacyId = scenario === 'default order' ? 'legacy-router-order' : undefined
  const config = { everyMs: 0, incomingComputers: () => [laptop] }
  const studio = await machine(config, legacyId)
  const mini = await machine(config, legacyId)
  const studioNode = studio.ctx.nodes.rename('Mac Studio')
  const miniNode = mini.ctx.nodes.rename('Mac mini')
  for (const { ctx, dir } of [studio, mini]) {
    await ctx.plugin(Brakes)
    await ctx.plugin(router, { dataDir: dir })
  }
  const made = legacyId === undefined
    ? studio.ctx.projects.create({ orgId: studio.ctx.orgs.active(), name: 'Project' })
    : studio.ctx.projects.project(legacyId)!
  const original = { nodeId: laptop.id, name: laptop.name, moves: true }
  studio.ctx.projects.setRouter(made.id, original)
  const scope = projectScope(made.id)
  const order = [laptop.id, studioNode.id, miniNode.id]
  if (legacyId === undefined) {
    mini.ctx.projects.adopt(made)
    studio.ctx.projects.update(made.id, { routingOrder: order })
    studio.ctx.projects.setMerger(made.id, { nodeId: miniNode.id, agentId: 'merger', name: 'Merger' })
  } else {
    studio.ctx.projects.publishTakeoverCapacity({ projectId: made.id, limit: 7 })
    mini.ctx.projects.publishTakeoverCapacity({ projectId: made.id, limit: 3 })
    studio.ctx.oplog.apply(scope, mini.ctx.oplog.since(scope, studio.ctx.oplog.vector(scope)))
  }
  mini.ctx.oplog.apply(scope, studio.ctx.oplog.since(scope, mini.ctx.oplog.vector(scope)))
  for (const { ctx } of [studio, mini]) {
    expect(ctx.projects.project(made.id)?.routingOrder).toEqual(order)
    expect(ctx.nodes.list()).toEqual([])
    if (legacyId !== undefined) expect(ctx.oplog.get(scope, 'project', made.id)).not.toHaveProperty('routingOrder')
  }
  const studioSilent = scenario === 'Studio silent'
  const active = studioSilent ? [mini] : [studio, mini]
  // The mini checks a live Studio before the Studio goes quiet.
  const linkedStudio: NodeView = { ...studioNode, state: 'online', url: '', queued: [], linkedAt: start }
  if (studioSilent) {
    vi.spyOn(mini.ctx.nodes, 'list').mockReturnValue([linkedStudio])
    vi.spyOn(mini.ctx.nodes, 'call').mockImplementation(async (_id, method) =>
      method === 'nodes.load' ? { series: [] } : studio.ctx.router.status())
  }
  const watch = () => Promise.all(active.map(({ ctx }) => ctx.health.watchComputers()))
  const studioTakeover = vi.spyOn(studio.ctx.projects, 'takeOverRouter')
  const miniTakeover = vi.spyOn(mini.ctx.projects, 'takeOverRouter')
  vi.useFakeTimers({ toFake: ['Date'], now: start })
  await watch()
  if (studioSilent) {
    vi.setSystemTime(start + 60_000)
    await watch()
    linkedStudio.state = 'offline'
  }
  vi.setSystemTime(start + 5 * 60_000 - 1)
  await watch()
  for (const { ctx } of active) expect(questions(ctx, made.id)).toEqual([])
  vi.setSystemTime(start + 5 * 60_000)
  await watch()
  const offline = "Laptop, this project's routing computer, hasn't replied to status checks for 5 minutes."
  expect(questions(mini.ctx, made.id).map(message => message.text)).toEqual([offline])
  expect(miniTakeover).not.toHaveBeenCalled()

  if (studioSilent) {
    vi.setSystemTime(start + 6 * 60_000 - 1)
    await watch()
    expect(miniTakeover).not.toHaveBeenCalled()
    vi.setSystemTime(start + 6 * 60_000)
    await watch()
  }

  const [winner, node] = studioSilent ? [mini, miniNode] : [studio, studioNode]
  const [waiting, takeover] = studioSilent ? [studioTakeover, miniTakeover] : [miniTakeover, studioTakeover]
  expect(takeover).toHaveBeenCalledExactlyOnceWith(made.id, laptop.id, expect.objectContaining({ nodeId: node.id, name: node.name }))
  expect(waiting).not.toHaveBeenCalled()
  expect(winner.ctx.projects.router(made.id)).toEqual({ ...original, nodeId: node.id, name: node.name })
  expect(winner.ctx.router.overview().projects.map(entry => entry.id)).toEqual([made.id])
  expect(questions(winner.ctx, made.id).map(message => message.text)).toEqual([
    expect.stringContaining(`${node.name} took over routing after Laptop stopped answering.`),
  ])
  const notices = questions(mini.ctx, made.id)
  vi.setSystemTime(start + 7 * 60_000)
  await watch()
  expect(questions(mini.ctx, made.id)).toEqual(notices)
})

async function mergeOrder(secondAnswers: () => boolean) {
  const [former, second, third] = [await machine({ everyMs: 0 }), await machine({ everyMs: 0 }), await machine({ everyMs: 0 })]
  const laptop = former.ctx.nodes.rename('Laptop')
  const computers = [former, second, third].map(({ ctx }) => ctx.nodes.self())
  for (const { ctx } of [former, second, third]) ctx.bots.create({ name: 'Merge agent', role: 'developer', runtime: 'free', model: '', instructions: '' })
  const made = second.ctx.projects.create({ orgId: second.ctx.orgs.active(), name: 'Project' })
  second.ctx.projects.setMerger(made.id, { nodeId: laptop.id, agentId: 'merge', name: 'Merge agent on Laptop' })
  second.ctx.projects.update(made.id, { mergingOrder: computers.map(each => each.id) })
  const scope = projectScope(made.id)
  const sync = (from: Context, to: Context) => to.oplog.apply(scope, from.oplog.since(scope, to.oplog.vector(scope)))
  for (const { ctx } of [former, third]) { ctx.projects.adopt(made); sync(second.ctx, ctx) }
  const view = (id: string, online: boolean): NodeView => ({ ...computers.find(each => each.id === id)!, state: online ? 'online' : 'offline', url: '', queued: [], linkedAt: 0 })
  let laptopBack = false
  const answers = (id: string) => id === computers[1]!.id ? secondAnswers() : id === computers[2]!.id || (id === laptop.id && laptopBack)
  for (const { ctx } of [former, second, third]) {
    const self = ctx.nodes.self().id
    vi.spyOn(ctx.nodes, 'list').mockImplementation(() => computers.filter(each => each.id !== self).map(each => view(each.id, answers(each.id))))
    vi.spyOn(ctx.nodes, 'call').mockImplementation(async (id, method) => {
      if (method === 'nodes.load') return { series: [] }
      if (!answers(id)) throw new Error('No answer')
      return { nodeId: id }
    })
  }
  const notices = (ctx: Context) => questions(ctx, made.id).map(message => message.text)
  return { former, second, third, made, laptop, computers, sync, notices, returns: () => { laptopBack = true } }
}

it('makes the next computer in the merge order the merging computer after five minutes, and keeps it when the former returns', async () => {
  const { former, second, third, made, laptop, computers, sync, notices, returns } = await mergeOrder(() => true)
  const start = Date.now()
  vi.useFakeTimers({ toFake: ['Date'], now: start })
  const watch = (...ctxs: Context[]) => Promise.all(ctxs.map(ctx => ctx.health.watchComputers()))
  await watch(second.ctx, third.ctx)
  vi.setSystemTime(start + 5 * 60_000 - 1)
  await watch(second.ctx, third.ctx)
  for (const { ctx } of [second, third]) {
    expect(ctx.projects.merger(made.id)?.nodeId).toBe(laptop.id)
    expect(notices(ctx)).toEqual([])
  }

  vi.setSystemTime(start + 5 * 60_000)
  // The third computer waits while the second, ahead of it in the merge order, still answers.
  await watch(third.ctx)
  expect(third.ctx.projects.merger(made.id)?.nodeId).toBe(laptop.id)
  await watch(second.ctx)
  const self = computers[1]!
  expect(second.ctx.projects.merger(made.id)).toEqual({ nodeId: self.id, agentId: expect.any(String), name: `Merge agent on ${self.name}` })
  const notice = `${self.name} took over merging after Laptop stopped answering. It merges approved pull requests now.`
  expect(notices(second.ctx)).toEqual([notice])
  expect(second.ctx.chats.history(sparkyChatId(made.id))).toMatchObject([{ content: notice }])

  sync(second.ctx, third.ctx)
  sync(second.ctx, former.ctx)
  returns()
  vi.setSystemTime(start + 15 * 60_000)
  await watch(former.ctx, second.ctx, third.ctx)
  for (const { ctx } of [former, second, third]) expect(ctx.projects.merger(made.id)?.nodeId).toBe(self.id)
  expect(notices(former.ctx)).toEqual([notice])
  expect(notices(second.ctx)).toEqual([notice])
})

it('lets a later computer in the merge order take over only when it checks that every computer before it is silent', async () => {
  let secondAnswers = true
  const { second, third, made, computers, notices } = await mergeOrder(() => secondAnswers)
  const start = Date.now()
  vi.useFakeTimers({ toFake: ['Date'], now: start })
  await third.ctx.health.watchComputers()
  vi.setSystemTime(start + 5 * 60_000)
  await third.ctx.health.watchComputers()
  expect(third.ctx.projects.merger(made.id)?.nodeId).toBe(computers[0]!.id)

  secondAnswers = false
  vi.setSystemTime(start + 10 * 60_000 - 1)
  await third.ctx.health.watchComputers()
  expect(third.ctx.projects.merger(made.id)?.nodeId).toBe(computers[0]!.id)
  vi.setSystemTime(start + 10 * 60_000)
  await third.ctx.health.watchComputers()
  const self = computers[2]!
  expect(third.ctx.projects.merger(made.id)?.nodeId).toBe(self.id)
  expect(notices(third.ctx)).toEqual([`${self.name} took over merging after Laptop stopped answering. It merges approved pull requests now.`])
  expect(second.ctx.projects.merger(made.id)?.nodeId).toBe(computers[0]!.id)
})

it('prefers the saved order over free capacity and announces the links from the new router', async () => {
  const { ctx, dir } = await machine()
  const winner = await machine()
  await ctx.plugin(Brakes)
  await winner.ctx.plugin(Brakes)
  await ctx.plugin(router, { dataDir: dir })
  await winner.ctx.plugin(router, { dataDir: winner.dir })
  const made = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Project', goal: '' })
  winner.ctx.projects.adopt({ id: made.id, name: made.name })
  const start = Date.now()
  vi.useFakeTimers({ toFake: ['Date'], now: start })
  const computer = (id: string, name: string, state: NodeView['state'] = 'online'): NodeView => ({
    id, name, state, url: '', linkedAt: start, queued: [],
  })
  const laptop = computer('laptop', 'Laptop', 'offline')
  const successor = winner.ctx.nodes.rename('Mac Studio')
  const self = ctx.nodes.self()
  const unrelated = computer('unrelated', 'Other computer')
  vi.spyOn(ctx.nodes, 'list').mockReturnValue([laptop, computer(successor.id, successor.name), unrelated])
  vi.spyOn(winner.ctx.nodes, 'list').mockReturnValue([laptop, computer(self.id, self.name)])
  const original = { nodeId: laptop.id, name: laptop.name, moves: true, settings: { excluded: [self.id] } }
  ctx.projects.setRouter(made.id, original)
  ctx.projects.setMerger(made.id, { nodeId: self.id, agentId: 'merger', name: 'Merger' })
  ctx.projects.update(made.id, { routingOrder: [laptop.id, successor.id, self.id] })
  const scope = projectScope(made.id)
  winner.ctx.oplog.apply(scope, ctx.oplog.since(scope, winner.ctx.oplog.vector(scope)))
  const report = (nodeId: string, name: string, limit: number, queued = 0): RouterStatus => ({
    nodeId, name, limit, queued, version: ROUTING_VERSION, at: Date.now(), stopped: false, updating: false, updatePending: false,
    takes: true, working: 1, builders: [], projects: { [made.id]: { folder: true, held: false, builders: [] } },
  })
  vi.spyOn(ctx.router, 'status').mockImplementation(() => report(self.id, self.name, 8))
  vi.spyOn(winner.ctx.router, 'status').mockImplementation(() => report(successor.id, successor.name, 5, 4))
  vi.spyOn(ctx.nodes, 'call').mockImplementation(async (id, method) => {
    if (method === 'nodes.load') return { series: [] }
    if (id === successor.id) return winner.ctx.router.status()
    return { ...report(unrelated.id, unrelated.name, 25), projects: {} }
  })
  vi.spyOn(winner.ctx.nodes, 'call').mockImplementation(async (_id, method) => method === 'nodes.load' ? { series: [] } : ctx.router.status())

  const watch = () => Promise.all([ctx.health.watchComputers(), winner.ctx.health.watchComputers()])
  await watch()
  vi.setSystemTime(start + 5 * 60_000)
  await watch()
  const elected = { ...original, nodeId: successor.id, name: successor.name }
  expect(ctx.projects.router(made.id)).toEqual(original)
  expect(winner.ctx.projects.router(made.id)).toEqual(elected)
  const notice = `${successor.name} took over routing after Laptop stopped answering. It can reach ${successor.name}, ${self.name} for routing. It cannot reach Laptop for routing.`
  expect(questions(winner.ctx, made.id).map(message => message.text)).toEqual([notice])
  expect(winner.ctx.chats.history(sparkyChatId(made.id))).toMatchObject([{ content: notice }])
})

it('assigns and starts ready work on the new router after an ordered takeover', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const peers = [await machine({ everyMs: 0 }), await machine({ everyMs: 0 })] as const
  const [winner, runnerUp] = peers
  for (const { ctx, dir } of peers) {
    await ctx.plugin(Brakes)
    await ctx.plugin(router, { dataDir: dir })
    vi.spyOn(ctx.work, 'builderStatus').mockReturnValue({ cores: 2, limit: 2, running: 0, queued: 0 })
  }
  const { ctx, dir } = winner
  const self = ctx.nodes.self()
  const made = projectWithCheckout(ctx, dir, { orgId: ctx.orgs.active(), name: 'Project' })
  const ready = ctx.projects.createTask({ projectId: made.id, name: 'Ready task' })
  const laptop = { id: 'laptop', name: 'Laptop' }
  ctx.projects.setRouter(made.id, { nodeId: laptop.id, name: laptop.name, moves: true })
  ctx.projects.update(made.id, { routingOrder: [laptop.id, self.id, runnerUp.ctx.nodes.self().id] })
  ctx.projects.setAutoRun(made.id, true)
  const scope = projectScope(made.id)
  const sync = (from: Context, to: Context) => to.oplog.apply(scope, from.oplog.since(scope, to.oplog.vector(scope)))
  runnerUp.ctx.projects.adopt(made)
  sync(ctx, runnerUp.ctx)

  for (const [here, peer] of [[ctx, runnerUp.ctx], [runnerUp.ctx, ctx]] as const) {
    vi.spyOn(here.nodes, 'list').mockReturnValue([
      { ...peer.nodes.self(), state: 'online', url: '', queued: [], linkedAt: 0 },
      { ...laptop, state: 'offline', url: '', queued: [], linkedAt: 0 },
    ])
    vi.spyOn(here.nodes, 'call').mockImplementation(async (_id, method) => {
      if (method === 'nodes.load') return { series: [] }
      return peer.router.status()
    })
  }

  const builder = ctx.bots.create({ name: 'Free builder', role: 'developer', runtime: 'fake', model: '', instructions: '' })
  const entered = vi.fn()
  ctx.effect(() => ctx.runtimes.add({
    id: 'fake',
    status: async () => ({ id: 'fake', label: 'Fake', where: 'Test', local: true, state: 'ready', detail: 'Ready.', models: ['m'], defaultModel: 'm', actions: [] }),
    async *chat(request) {
      entered()
      await new Promise<void>(resolve => request.signal?.addEventListener('abort', () => resolve(), { once: true }))
    },
  }))
  await ctx.roster.announce()
  const start = Date.now()
  await Promise.all(peers.map(peer => peer.ctx.health.watchComputers()))
  expect(ctx.projects.task(ready.id)?.ownerNode).toBeUndefined()
  expect(ctx.router.overview().projects).toEqual([])
  expect(runnerUp.ctx.router.overview().projects).toEqual([])
  vi.setSystemTime(start + 5 * 60_000)
  await Promise.all(peers.map(peer => peer.ctx.health.watchComputers()))
  expect(ctx.projects.router(made.id)?.nodeId).toBe(self.id)
  expect(runnerUp.ctx.projects.router(made.id)?.nodeId).toBe(laptop.id)
  expect(ctx.router.overview().projects.map(project => project.id)).toEqual([made.id])
  expect(runnerUp.ctx.router.overview().projects).toEqual([])

  sync(ctx, runnerUp.ctx)
  await runnerUp.ctx.health.watchComputers()
  expect(runnerUp.ctx.projects.router(made.id)?.nodeId).toBe(self.id)
  expect(questions(runnerUp.ctx, made.id)).toEqual(questions(ctx, made.id))
  expect(questions(ctx, made.id)).toHaveLength(1)
  await vi.waitFor(() => expect(ctx.router.status().projects[made.id]?.folder).toBe(true))
  await vi.advanceTimersByTimeAsync(4_000)
  expect(ctx.projects.task(ready.id)).toMatchObject({ ownerNode: self.id, agentId: builder.id })
  await ctx.plugin(Scheduler)
  expect(await ctx.scheduler.look()).toEqual([ready.id])
  await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce(), { timeout: 5_000 })
  expect(ctx.work.states()).toMatchObject([{ taskId: ready.id, agentId: builder.id, state: 'working' }])
  sync(ctx, runnerUp.ctx)
  expect(runnerUp.ctx.projects.task(ready.id)).toMatchObject({ ownerNode: self.id, status: 'In progress' })
  ctx.work.stop(ready.id)
})

it('hands routing back when the former router returns through an incoming link and syncs one board and chat notice', async () => {
  const winner = await machine({ everyMs: 0, incomingComputers: () => remote.incomingComputers() })
  const former = await machine({ everyMs: 0 })
  const remote = new RemoteAccess(winner.ctx, { dataDir: winner.dir, webRoot: winner.dir, port: await freePort() })
  const self = winner.ctx.nodes.rename('Studio')
  const laptop = former.ctx.nodes.rename('Laptop')
  for (const { ctx, dir } of [winner, former]) {
    await ctx.plugin(Brakes)
    await ctx.plugin(router, { dataDir: dir })
    await ctx.plugin(SparkyDesk, { dataDir: dir, batchMs: 0, gapMs: 0 })
    watchMilestones(ctx, dir)
  }
  await former.ctx.plugin(OplogSync)
  vi.spyOn(former.ctx.work, 'builderStatus').mockReturnValue({ cores: 32, limit: 32, running: 0, queued: 0 })
  const made = former.ctx.projects.create({ orgId: former.ctx.orgs.active(), name: 'Project' })
  const selected = { nodeId: laptop.id, name: laptop.name, moves: true }
  former.ctx.projects.setRouter(made.id, selected)
  former.ctx.projects.update(made.id, { routingOrder: [laptop.id, self.id] })
  winner.ctx.projects.adopt(made)
  const formerTakeover = vi.spyOn(former.ctx.projects, 'takeOverRouter')
  const chatId = sparkyChatId(made.id)
  const notices = (ctx: Context) => ctx.sparkyDesk.history(made.id).filter(message => /took over routing|handed routing back/.test(message.content))
  const events = vi.fn()
  former.ctx.on('turn/event', events)

  try {
    await remote.enable()
    await linkComputers(former.ctx.nodes, remote)
    await vi.waitFor(() => expect(winner.ctx.projects.router(made.id)).toEqual(selected), { timeout: 5_000 })
    await remote.disable()
    await vi.waitFor(() => expect(former.ctx.nodes.list()[0]?.state).toBe('offline'))
    const lastHeard = remote.incomingComputers().find(node => node.id === laptop.id)!.lastSeenAt!
    vi.useFakeTimers({ toFake: ['Date'], now: lastHeard + 5 * 60_000 })
    await winner.ctx.health.watchComputers()
    await vi.waitFor(() => expect(notices(winner.ctx)).toHaveLength(1))
    const elected = { ...selected, nodeId: self.id, name: self.name }
    const takeover = questions(winner.ctx, made.id)[0]!
    expect(takeover.text).toContain(`${self.name} took over routing after Laptop stopped answering.`)
    expect(notices(winner.ctx)).toMatchObject([{ content: takeover.text }])
    expect(former.ctx.projects.router(made.id)).toEqual(selected)

    await remote.enable()
    former.ctx.nodes.wake()
    await vi.waitFor(() => expect(former.ctx.projects.router(made.id)).toEqual(elected), { timeout: 5_000 })
    expect(questions(former.ctx, made.id)).toEqual([takeover])
    expect(notices(former.ctx)).toMatchObject([{ content: takeover.text }])
    expect(events).toHaveBeenCalledWith(expect.objectContaining({ type: 'turn/done', chatId, message: expect.objectContaining({ content: takeover.text }) }))

    vi.setSystemTime(Date.now() + 60_000)
    await former.ctx.health.watchComputers()
    expect(former.ctx.projects.router(made.id)).toEqual(elected)
    expect(formerTakeover).not.toHaveBeenCalled()
    expect(winner.ctx.nodes.list()).toEqual([])
    await winner.ctx.health.watchComputers()
    await vi.waitFor(() => expect(former.ctx.projects.router(made.id)).toEqual(selected), { timeout: 5_000 })
    expect(winner.ctx.projects.router(made.id)).toEqual(selected)
    expect(former.ctx.router.overview().projects.map(project => project.id)).toEqual([made.id])
    expect(winner.ctx.router.overview().projects).toEqual([])

    vi.setSystemTime(Date.now() + 60_000)
    await Promise.all([winner.ctx.health.watchComputers(), former.ctx.health.watchComputers()])
    const handback = `${self.name} handed routing back to Laptop after it answered again. ${self.name} could not reach every project computer for routing.`
    for (const { ctx } of [winner, former]) {
      expect(questions(ctx, made.id).map(message => message.text).sort()).toEqual([takeover.text, handback].sort())
      expect(notices(ctx).map(message => message.content)).toEqual([takeover.text, handback])
    }
  } finally { await remote.dispose() }
})

it.each([true, false])('checks all project computers before returning routing (all reachable: %s)', async allReachable => {
  const { ctx, dir } = await machine({ everyMs: 0 })
  await ctx.plugin(Brakes)
  await ctx.plugin(router, { dataDir: dir })
  const self = ctx.nodes.rename('Studio')
  const made = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Project' })
  const start = Date.now()
  vi.useFakeTimers({ toFake: ['Date'], now: start })
  const link = (id: string, name: string, state: NodeView['state']): NodeView => ({ id, name, state, url: '', queued: [], linkedAt: start })
  const laptop = link('laptop', 'Laptop', 'offline')
  const mini = link('mini', 'Mac mini', allReachable ? 'online' : 'offline')
  const unrelated = link('other', 'Other computer', 'offline')
  ctx.projects.setRouter(made.id, { nodeId: laptop.id, name: laptop.name, moves: true })
  ctx.projects.update(made.id, { routingOrder: [laptop.id, self.id, mini.id] })
  vi.spyOn(ctx.nodes, 'list').mockReturnValue([laptop, mini, unrelated])
  vi.spyOn(ctx.nodes, 'call').mockImplementation(async (id, method) => {
    if (method === 'nodes.load') return { series: [] }
    return { ...ctx.router.status(), nodeId: id, name: id }
  })

  await ctx.health.watchComputers()
  vi.setSystemTime(start + 5 * 60_000)
  await ctx.health.watchComputers()
  expect(ctx.projects.router(made.id)?.nodeId).toBe(self.id)
  laptop.state = 'online'
  vi.setSystemTime(start + 6 * 60_000)
  await ctx.health.watchComputers()
  vi.setSystemTime(start + 7 * 60_000)
  await ctx.health.watchComputers()

  expect(ctx.projects.router(made.id)?.nodeId).toBe(allReachable ? self.id : laptop.id)
  const handbacks = questions(ctx, made.id).filter(message => message.text.includes('handed routing back'))
  expect(handbacks).toHaveLength(allReachable ? 0 : 1)
})

it('waits for a task owner before taking over and says when the silent router also merges', async () => {
  const { ctx, dir } = await machine({ everyMs: 0 })
  await ctx.plugin(Brakes)
  await ctx.plugin(router, { dataDir: dir })
  const self = ctx.nodes.rename('Studio')
  const made = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Project' })
  const start = Date.now()
  vi.useFakeTimers({ toFake: ['Date'], now: start })
  const laptop: NodeView = { id: 'laptop', name: 'Laptop', state: 'offline', url: '', queued: [], linkedAt: start }
  const owner: NodeView = { ...laptop, id: 'mini', name: 'Mac mini' }
  ctx.projects.setRouter(made.id, { nodeId: laptop.id, name: laptop.name, moves: true })
  ctx.projects.setMerger(made.id, { nodeId: laptop.id, agentId: 'merge', name: 'Merger on Laptop' })
  ctx.projects.update(made.id, { routingOrder: [laptop.id, self.id, owner.id] })
  const links = vi.spyOn(ctx.nodes, 'list').mockReturnValue([laptop, owner])
  ctx.projects.createTask({ projectId: made.id, name: 'Waiting task', ownerNode: owner.id })
  links.mockReturnValue([laptop])
  vi.spyOn(ctx.nodes, 'call').mockImplementation(async (id, method) => {
    if (method === 'nodes.load') return { series: [] }
    return { ...ctx.router.status(), nodeId: id, name: owner.name }
  })
  await ctx.health.watchComputers()
  vi.setSystemTime(start + 5 * 60_000)
  await ctx.health.watchComputers()
  expect(ctx.projects.router(made.id)?.nodeId).toBe(laptop.id)
  expect(questions(ctx, made.id).map(message => message.text)).toEqual([
    "Laptop, this project's routing and merging computer, hasn't replied to status checks for 5 minutes.",
  ])

  links.mockReturnValue([laptop, { ...owner, state: 'online' }])
  vi.setSystemTime(start + 6 * 60_000)
  await ctx.health.watchComputers()
  expect(ctx.projects.router(made.id)?.nodeId).toBe(self.id)
  expect(questions(ctx, made.id).map(message => message.text)).toEqual([
    expect.stringContaining('Studio took over routing after Laptop stopped answering. Laptop was also the merging computer.'),
  ])
})

it('journals behind and busy notices once and routes them to the computer owning the work', async () => {
  const { ctx } = await machine()
  const { project: local } = project(ctx)
  const { project: remote, tasks } = project(ctx)
  const { project: empty, tasks: completed } = project(ctx)
  const now = Date.now()
  ctx.nodes.version = { versionDate: '2026-01-01', keepLatest: true, updateBlocked: 'not on main' }
  const node = { id: 'other', name: 'Studio', url: '', state: 'online' as const, linkedAt: 0, queued: [], versionDate: '2026-02-01' }
  vi.spyOn(ctx.nodes, 'list').mockReturnValue([node])
  for (const task of tasks) ctx.projects.updateTask(task.id, { ownerNode: node.id })
  for (const task of completed) ctx.projects.record(task.id, { status: 'Done' })
  const series = Array.from({ length: 331 }, (_, index) => ({
    at: now - 600_000 + index * 2000,
    cores: 12,
    app: { cpuUnit: 'percentOfOneCore', cpuPercent: 90, memoryBytes: 0 },
    work: { agents: 0, checks: 1, reviews: 0, merges: 0, queued: 0 },
  }))
  const load = vi.spyOn(ctx.nodes, 'call').mockResolvedValue({ series: series.slice(0, 301), latest: null })
  const journal = vi.spyOn(ctx.log, 'write')
  await ctx.health.watchComputers(now)
  load.mockResolvedValue({ series, latest: null })
  await ctx.health.watchComputers(now + 60_000)
  expect(questions(ctx, local.id).map(message => message.text)).toEqual([expect.stringContaining('not on main')])
  expect(questions(ctx, remote.id).map(message => message.text)).toEqual([expect.stringContaining("Studio's app has used 90 percent")])
  expect(questions(ctx, empty.id)).toHaveLength(0)
  expect(journal.mock.calls.filter(([, event]) => event === 'health.behind' || event === 'health.busy').map(([, event]) => event)).toEqual(['health.behind', 'health.busy'])
})

const TEST_FILE = 'tests/example-2.test.ts'
const APP_REPO = 'PerkOS-xyz/PerkOS-Runtime'
const HOUR = 60 * 60_000

function failedCheck(ctx: Context, task: ReturnType<typeof project>['tasks'][number], data = {}) {
  ctx.log.write('info', 'check.finished', {
    taskId: task.id,
    taskCode: task.code,
    data: { status: 'failed', untouchedFailedFiles: [TEST_FILE], failingNames: ['waits for the worker'], loadavg: [8, 6, 4], processors: 10, ...data },
  })
}

it('raises one high-priority fix with the evidence from three tasks in a day, including before a restart', async () => {
  const { ctx, dir } = await machine()
  ctx.nodes.updateOrigin = `https://github.com/${APP_REPO}.git`
  const { project: made, tasks } = project(ctx, APP_REPO)
  const start = Date.now()
  vi.useFakeTimers({ toFake: ['Date'], now: start })
  failedCheck(ctx, tasks[0]!)
  failedCheck(ctx, tasks[0]!)
  ctx.log.flush()
  await health.dispose()
  vi.setSystemTime(start + 20 * HOUR)
  health = await ctx.plugin(Health, { dataDir: dir })
  await ctx.health.ready
  failedCheck(ctx, tasks[1]!)
  failedCheck(ctx, tasks[2]!)
  const fixes = ctx.projects.board(made.id).filter(task => task.healthCause === TEST_FILE)
  expect(fixes).toHaveLength(1)
  expect(fixes[0]).toMatchObject({ priority: 'High', name: `Fix a test that fails in tasks that did not change it: ${TEST_FILE}` })
  expect(fixes[0]?.prompt).toContain("First decide whether the test failed by mistake: read the output of the Tests check of each of those tasks. If each failure was the test doing its job on that task's own change, say so in the result with the file and line of each case, change nothing and hand the task in. Otherwise find why the test depends on timing, on load or on other tests, and fix the test or the code.")
  expect(fixes[0]?.acceptance).toBe('The result names why the test failed in each of those tasks, with file and line. If the test failed by mistake, the change fixes it and the Tests check passes. If the test did its job each time, the task ends with no change.')
  for (const fact of [TEST_FILE, 'waits for the worker', '4 failed checks', 'load average 8, 6, 4', 'processors 10', ctx.nodes.self().name, 'could not run on another available computer', ...tasks.map(task => task.code!)]) {
    expect(fixes[0]?.prompt).toContain(fact)
  }
  expect(questions(ctx, made.id)).toHaveLength(0)
  expect(readFileSync(join(dir, 'health', 'reports.jsonl'), 'utf8')).toContain('"rule":"flaky-test"')
  const events = await ctx.log.query({ eventPrefix: 'health.flaky-test' })
  expect(events.entries).toHaveLength(1)

  ctx.projects.updateTask(fixes[0]!.id, { status: 'Done' })
  vi.setSystemTime(start + 45 * HOUR)
  for (const task of tasks) failedCheck(ctx, task)
  const open = ctx.projects.board(made.id).filter(task => task.healthCause === TEST_FILE && task.status !== 'Done')
  expect(open).toHaveLength(1)
  expect(open[0]?.id).not.toBe(fixes[0]!.id)
})

it.each(['passed', 'failed', 'unavailable'] as const)('handles an untouched failure when the main check is %s', async status => {
  const { ctx } = await machine()
  ctx.nodes.updateOrigin = `https://github.com/${APP_REPO}.git`
  const { project: made, tasks } = project(ctx, APP_REPO)
  const peer = { id: 'studio', name: 'Studio', url: '', state: 'online' as const, linkedAt: 0, queued: [], version: 'different-version' }
  vi.spyOn(ctx.nodes, 'list').mockReturnValue([
    { ...peer, id: 'offline', state: 'offline' }, { ...peer, id: 'updating', updatingTo: 'next' },
    { ...peer, id: 'older' }, peer,
  ])
  const commit = 'a'.repeat(40)
  const remote = vi.spyOn(ctx.nodes, 'call').mockImplementation(async node => {
    if (node === 'older') throw new Error('Unknown call')
    return status === 'unavailable' ? null : { status, commit, at: Date.now(), load: [1, 2, 3], output: 'Peer test output' }
  })
  for (const task of tasks) failedCheck(ctx, task)
  failedCheck(ctx, tasks[0]!)
  const fixes = () => ctx.projects.board(made.id).filter(task => task.healthCause === TEST_FILE)
  expect(fixes()).toHaveLength(0)
  if (status === 'passed') {
    await vi.waitFor(() => expect(questions(ctx, made.id)).toHaveLength(1))
    expect(questions(ctx, made.id)[0]?.text).toContain(`${ctx.nodes.self().name} looks overloaded (load average 8, 6, 4)`)
    expect(questions(ctx, made.id)[0]?.text).toContain('passed on main')
    expect(fixes()).toHaveLength(0)
    ctx.log.flush()
    const journal = await ctx.log.query({ eventPrefix: 'health.flaky-test' })
    expect(journal.entries[0]?.msg).toContain(`${ctx.nodes.self().name} looks overloaded (load average 8, 6, 4)`)
  } else if (status === 'failed') {
    await vi.waitFor(() => expect(fixes()).toHaveLength(1))
    expect(fixes()[0]?.prompt).toContain('waits for the worker')
    expect(fixes()[0]?.prompt).toContain(`failed on main (${commit}) on Studio`)
    expect(fixes()[0]?.prompt).toContain('Peer test output')
  } else {
    await vi.waitFor(() => expect(remote).toHaveBeenCalledTimes(2))
    expect(fixes()).toHaveLength(0)
    expect(ctx.oplog.list(`project:${made.id}`, 'health')).toHaveLength(0)
  }
  expect(remote.mock.calls.map(([node, method, args]) => [node, method, args])).toEqual([
    ['older', MAIN_TEST_CALL, [made.id, TEST_FILE]], ['studio', MAIN_TEST_CALL, [made.id, TEST_FILE]],
  ])
  if (status === 'unavailable') {
    failedCheck(ctx, tasks[0]!)
    await vi.waitFor(() => expect(remote).toHaveBeenCalledTimes(4))
    expect(fixes()).toHaveLength(0)
    expect(ctx.oplog.list(`project:${made.id}`, 'health')).toHaveLength(0)
  }
})

it('defers an untouched failure when all linked computers are offline', async () => {
  const { ctx } = await machine()
  ctx.nodes.updateOrigin = `https://github.com/${APP_REPO}.git`
  const { project: made, tasks } = project(ctx, APP_REPO)
  vi.spyOn(ctx.nodes, 'list').mockReturnValue([
    { id: 'studio', name: 'Studio', url: '', state: 'offline', linkedAt: 0, queued: [] },
  ])
  const remote = vi.spyOn(ctx.nodes, 'call')
  for (const task of tasks) failedCheck(ctx, task)
  expect(remote).not.toHaveBeenCalled()
  expect(ctx.projects.board(made.id).filter(task => task.healthCause === TEST_FILE)).toHaveLength(0)
  expect(ctx.oplog.list(`project:${made.id}`, 'health')).toHaveLength(0)
})

it('needs three different tasks and ignores changed files and passing checks', async () => {
  const { ctx } = await machine()
  ctx.nodes.updateOrigin = `https://github.com/${APP_REPO}.git`
  const { project: made, tasks } = project(ctx, APP_REPO)
  for (let n = 0; n < 3; n++) failedCheck(ctx, tasks[0]!)
  for (const task of tasks) {
    failedCheck(ctx, task, { ownFailedFiles: [TEST_FILE] })
    failedCheck(ctx, task, { status: 'passed' })
  }
  expect(ctx.projects.board(made.id)).toHaveLength(3)
})

it('raises one cause for twelve untouched files failing at once', async () => {
  const { ctx } = await machine()
  ctx.nodes.updateOrigin = `https://github.com/${APP_REPO}.git`
  const { project: made, tasks } = project(ctx, APP_REPO)
  const files = Array.from({ length: 12 }, (_, n) => `tests/file-${n}.test.ts`)
  for (const task of tasks) failedCheck(ctx, task, { untouchedFailedFiles: files })
  expect(ctx.projects.board(made.id).filter(task => task.healthCause).map(task => task.healthCause)).toEqual(['many test files failed at once'])
})

it('adds one note per day from a second computer across versions', async () => {
  const { ctx, dir } = await machine()
  ctx.nodes.updateOrigin = `https://github.com/${APP_REPO}.git`
  const { project: made, tasks } = project(ctx, APP_REPO)
  for (const task of tasks) failedCheck(ctx, task)
  const self = ctx.nodes.self()
  const current = vi.spyOn(ctx.nodes, 'self').mockReturnValue({ ...self, version: 'next-version' })
  failedCheck(ctx, tasks[0]!)
  current.mockReturnValue({ ...self, id: 'second-computer', name: 'Second computer', version: 'next-version' })
  // Start the second computer's watch with its own journal.
  await health.dispose()
  vi.spyOn(ctx.log, 'query').mockResolvedValue({ entries: [], truncated: false, cursor: null })
  health = await ctx.plugin(Health, { dataDir: dir })
  await ctx.health.ready
  for (const task of tasks) failedCheck(ctx, task)
  failedCheck(ctx, tasks[0]!)
  const fixes = ctx.projects.board(made.id).filter(task => task.healthCause === TEST_FILE)
  expect(fixes).toHaveLength(1)
  expect(fixes[0]?.notes).toHaveLength(1)
  expect(fixes[0]?.notes?.[0]?.text).toContain('Seen again on Second computer')
})

it('uses the same fix task ID when two computers reach the limit before syncing', async () => {
  const first = (await machine()).ctx
  const second = (await machine()).ctx
  first.nodes.updateOrigin = second.nodes.updateOrigin = `https://github.com/${APP_REPO}.git`
  const { project: made, tasks } = project(first, APP_REPO)
  second.projects.adopt({ id: made.id, name: made.name })
  for (const task of tasks) {
    failedCheck(first, task)
    const other = second.projects.createTask({ projectId: made.id, name: task.name, prompt: 'x' })
    second.projects.record(other.id, { pushRepo: APP_REPO })
    failedCheck(second, other)
  }
  const fix = first.projects.board(made.id).find(task => task.healthCause === TEST_FILE)
  expect(fix).toBeDefined()
  expect(second.projects.task(fix!.id)?.healthCause).toBe(TEST_FILE)
})

it('tells the person once in another project and keeps the other rules on one hour', async () => {
  const { ctx } = await machine()
  const { project: made, tasks } = project(ctx, 'someone/other')
  const start = Date.now()
  vi.useFakeTimers({ toFake: ['Date'], now: start })
  const reviewFailed = (taskId: string) => ctx.log.write('warn', 'review.failed', { taskId, msg: 'Reviewer returned an invalid verdict.' })
  failedCheck(ctx, tasks[0]!)
  reviewFailed(tasks[0]!.id)
  vi.setSystemTime(start + 2 * HOUR)
  for (const task of tasks.slice(1)) reviewFailed(task.id)
  expect(questions(ctx, made.id)).toHaveLength(0)
  for (const task of tasks.slice(1)) failedCheck(ctx, task)
  failedCheck(ctx, tasks[0]!)
  expect(ctx.projects.board(made.id)).toHaveLength(3)
  const notices = questions(ctx, made.id)
  expect(notices).toHaveLength(1)
  for (const fact of [TEST_FILE, tasks[0]!.code!, 'waits for the worker', 'load average 8, 6, 4', 'processors 10', ctx.nodes.self().name]) {
    expect(notices[0]?.text).toContain(fact)
  }
  vi.setSystemTime(start + 4 * HOUR)
  expect(ctx.health.settle()).toBe(0)
  vi.setSystemTime(start + 27 * HOUR)
  expect(ctx.health.settle()).toBe(1)
  for (const task of tasks.slice(1)) failedCheck(ctx, task)
  expect(questions(ctx, made.id)).toHaveLength(0)
})

it('treats the same failure with other numbers or ids as one cause', () => {
  expect(causeOf('Diff too large: 31200 chars in 4f60a52')).toBe(causeOf('Diff too large: 30010 chars in cbd8283'))
})

const NO_REVIEWER = 'No reachable reviewer other than the author. The person needs to review this task.'

it('proposes one reviewer after ten minutes across projects and versions, then closes it when a reviewer is reachable', async () => {
  const { ctx, dir } = await machine()
  vi.spyOn(ctx.runtimes, 'known').mockReturnValue([{
    id: 'ollama', label: 'Ollama', where: 'Here', local: true, state: 'ready',
    detail: '', models: ['model'], defaultModel: 'model', actions: [],
  }])
  const journal = vi.spyOn(ctx.log, 'write')
  const first = project(ctx)
  const another = project(ctx)
  const start = Date.now()
  vi.useFakeTimers({ toFake: ['Date'], now: start })
  for (const entry of [first, another]) {
    ctx.projects.setReview(entry.project.id, 'reviewer')
    ctx.projects.record(entry.tasks[0]!.id, { status: 'Review', reviewNotice: NO_REVIEWER })
  }

  const open = () => [first, another].flatMap(entry => questions(ctx, entry.project.id))
  ctx.health.settle(start + 599_999)
  expect(open()).toEqual([])
  ctx.health.settle(start + 600_000)
  expect(open()).toEqual([expect.objectContaining({
    text: expect.stringContaining('2 tasks wait in Review. Add a reviewer there that runs on Ollama?'),
    action: { kind: 'add-reviewer', label: 'Add this reviewer', nodeId: ctx.nodes.self().id,
      agent: { name: 'Reviewer', role: 'Reviewer', runtime: 'ollama', model: 'model', orgId: first.project.orgId } },
  })])
  const proposalId = open()[0]!.id
  expect(ctx.bots.list().some(bot => bot.role === 'Reviewer')).toBe(false)
  ctx.nodes.version = { version: 'next-version' }
  await health.dispose()
  health = await ctx.plugin(Health, { dataDir: dir })
  await ctx.health.ready
  ctx.health.settle(start + 660_000)
  expect(open().map(message => message.id)).toEqual([proposalId])
  expect(journal.mock.calls.filter(([, event]) => event === 'health.reviewer_proposed')).toHaveLength(1)

  ctx.bots.create({ name: 'Reader', role: 'Reviewer', runtime: 'ollama', model: 'model', instructions: '' })
  expect(ctx.health.settle(start + 660_000)).toBe(1)
  expect(open()).toEqual([])
})

it('adds a reachable reviewer from the window when an adopted project has no matching local business', async () => {
  const { ctx, dir } = await machine()
  vi.spyOn(ctx.runtimes, 'known').mockReturnValue([{
    id: 'ollama', label: 'Ollama', where: 'Here', local: true, state: 'ready',
    detail: '', models: ['model'], defaultModel: 'model', actions: [],
  }])
  const review = vi.spyOn(ctx.work, 'reviewTasks').mockResolvedValue(undefined)
  const adopted = ctx.projects.adopt({ id: 'legacy-project', name: 'Project' })
  ctx.oplog.write(`project:${adopted.id}`, 'project', adopted.id, { business: 'Shared business' })
  ctx.projects.setReview(adopted.id, 'reviewer')
  const task = ctx.projects.createTask({ projectId: adopted.id, name: 'Task', ownerNode: ctx.nodes.self().id })
  ctx.projects.record(task.id, { status: 'Review', reviewNotice: NO_REVIEWER })
  const project = ctx.projects.project(adopted.id)!
  expect(project).toMatchObject({ orgId: ctx.orgs.defaultOrg().id, sharedBusiness: 'Shared business' })
  expect(ctx.work.hasReviewer(project, task)).toBe(false)

  ctx.health.settle(Date.now() + 600_000)
  const question = questions(ctx, project.id)[0]!
  expect(question.action).toMatchObject({ kind: 'add-reviewer', agent: { runtime: 'ollama' } })
  const window = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined })
  await window.handlers['coordination.act']?.(project.id, question.id)
  expect(ctx.work.hasReviewer(project, task)).toBe(true)
  expect(review).toHaveBeenCalled()
  expect(questions(ctx, project.id)).toEqual([])
  expect(JSON.parse(readFileSync(join(dir, 'bots.json'), 'utf8'))).toContainEqual(
    expect.objectContaining({ role: 'Reviewer', orgId: null }),
  )
})

it('gives sign-in instructions without a button when no review runtime is ready', async () => {
  const { ctx } = await machine()
  const { project: made, tasks } = project(ctx)
  ctx.projects.setReview(made.id, 'reviewer')
  ctx.projects.record(tasks[0]!.id, { status: 'Review', reviewNotice: NO_REVIEWER })
  ctx.health.settle(Date.now() + 600_000)
  expect(questions(ctx, made.id)[0]?.text).toContain('Sign in to Claude Code')
  expect(questions(ctx, made.id)[0]?.action).toBeUndefined()
})

function signedOut(ctx: Context, projectId: string): void {
  ctx.log.write('warn', 'review.failed', { projectId, msg: 'Sign in to Claude Code to use your plan here.' })
}

it('reports a vendor that keeps reading as signed out', async () => {
  const { ctx } = await machine(); const { project: made, tasks } = project(ctx)
  for (const task of tasks) ctx.log.write('warn', 'review.failed', { projectId: made.id, taskId: task.id, data: { verdict: 'failed', reason: 'Sign in to Claude Code to use your plan here. You can also run `claude auth login --claudeai` in a terminal.' } })
  expect(questions(ctx, made.id)[0]?.text).toContain('because Claude Code read as signed out')
})

it('counts a repeated failure by different tasks, and skips causes that pass by themselves', async () => {
  const { ctx } = await machine(); const { project: made, tasks } = project(ctx)
  for (let n = 0; n < 5; n++) ctx.log.write('warn', 'review.failed', { projectId: made.id, taskId: tasks[0]!.id, msg: 'Reviewer returned an invalid verdict. The person needs to review this task.' })
  expect(questions(ctx, made.id)).toHaveLength(0)
  for (const task of tasks) ctx.log.write('warn', 'review.failed', { projectId: made.id, taskId: task.id, msg: 'Reviewer timed out.' })
  expect(questions(ctx, made.id)).toHaveLength(0)
  // Waiting for a reviewer, whichever way it is said, is a wait: the board already says so on each task.
  for (const task of tasks) ctx.log.write('warn', 'review.failed', { projectId: made.id, taskId: task.id, msg: 'No reachable reviewer other than the author. The person needs to review this task.' })
  for (const task of tasks) ctx.log.write('warn', 'review.failed', { projectId: made.id, taskId: task.id, msg: 'Available reviewers cannot guarantee a review without commands or writes. The person needs to review this task.' })
  expect(questions(ctx, made.id)).toHaveLength(0)
  for (const task of tasks.slice(1)) ctx.log.write('warn', 'review.failed', { projectId: made.id, taskId: task.id, msg: 'Reviewer returned an invalid verdict. The person needs to review this task.' })
  expect(questions(ctx, made.id)[0]?.text).toContain('stopped reviews of 3 different tasks')
})

it.each([false, true])("adds a board task with the evidence in the app's own project (incompatible builder: %s)", async incompatibleBuilder => {
  const { ctx } = await machine()
  ctx.nodes.updateOrigin = 'git@github.com:PerkOS-xyz/PerkOS-Runtime.git'
  const { project: made, tasks } = project(ctx, 'PerkOS-xyz/PerkOS-Runtime')
  if (incompatibleBuilder) ctx.bots.create({ name: 'Grok builder', role: 'developer', runtime: 'grok', model: '', instructions: '' })
  for (const task of tasks) ctx.log.write('warn', 'review.failed', { projectId: made.id, taskId: task.id, msg: 'Reviewer returned an invalid verdict. The person needs to review this task.' })
  const fix = ctx.projects.board(made.id).find(task => task.name.startsWith('Fix a repeated failure'))
  const waitNotice = incompatibleBuilder
    ? 'No builder on this computer supports the project’s access level.'
    : 'No agent on this computer can build it: add a builder here or choose another computer.'
  expect(fix).toMatchObject({ priority: 'High', ownerNode: ctx.nodes.self().id, waitNotice })
  expect(fix?.agentId).toBeUndefined()
  expect(fix?.prompt).toContain(tasks[0]!.code!)
  expect(questions(ctx, made.id)).toHaveLength(0)
  // Once per cause and version.
  for (const task of tasks) ctx.log.write('warn', 'review.failed', { projectId: made.id, taskId: task.id, msg: 'Reviewer returned an invalid verdict. The person needs to review this task.' })
  expect(ctx.projects.board(made.id).filter(task => task.name.startsWith('Fix a repeated failure'))).toHaveLength(1)
  // A new version does not file the same fix while that one is open.
  const self = ctx.nodes.self.bind(ctx.nodes)
  vi.spyOn(ctx.nodes, 'self').mockImplementation(() => ({ ...self(), version: 'next-version' }))
  for (const task of tasks) ctx.log.write('warn', 'review.failed', { projectId: made.id, taskId: task.id, msg: 'Reviewer returned an invalid verdict. The person needs to review this task.' })
  expect(ctx.projects.board(made.id).filter(task => task.name.startsWith('Fix a repeated failure'))).toHaveLength(1)
})

it.each([-1000, 0, 1000])('follows up on a repeated failure seen %i ms from the fix being done', async offset => {
  const { ctx } = await machine()
  ctx.nodes.updateOrigin = `https://github.com/${APP_REPO}.git`
  const { project: made, tasks } = project(ctx, APP_REPO)
  const start = Date.now()
  vi.useFakeTimers({ toFake: ['Date'], now: start })
  const cause = 'the reviewer gave no clear verdict'
  const fail = (taskId: string) => ctx.log.write('warn', 'review.failed', {
    projectId: made.id, taskId, msg: 'Reviewer returned an invalid verdict. The person needs to review this task.',
  })
  const fixes = () => ctx.projects.board(made.id).filter(task => task.healthCause === cause)
  for (const task of tasks) fail(task.id)
  expect(fixes()).toHaveLength(1)
  const fix = fixes()[0]!
  const doneAt = start + 10_000
  vi.setSystemTime(doneAt)
  ctx.projects.updateTask(fix.id, { status: 'Done' })
  vi.setSystemTime(doneAt + offset)
  fail(tasks[0]!.id)
  if (offset <= 0) {
    expect(fixes()).toHaveLength(1)
    return
  }
  expect(fixes()).toHaveLength(2)
  const followUp = fixes().find(task => task.id !== fix.id)
  expect(followUp?.name).toBe(`The fix did not hold: ${cause}`)
  for (const fact of [fix.code!, cause, new Date(doneAt + offset).toISOString(), 'Find why the earlier fix did not hold']) {
    expect(followUp?.prompt).toContain(fact)
  }
  vi.setSystemTime(doneAt + 2000)
  fail(tasks[1]!.id)
  expect(fixes()).toHaveLength(2)
})

it('settles its notice when the cause stays away for an hour, and tells again when it comes back', async () => {
  const { ctx } = await machine(); const { project: made } = project(ctx)
  const start = Date.now()
  vi.useFakeTimers({ toFake: ['Date'], now: start })
  const failures = (times: number): void => { for (let n = 0; n < times; n++) signedOut(ctx, made.id) }
  failures(3)
  expect(questions(ctx, made.id)).toHaveLength(1)
  // It happened again 50 minutes in: an hour after the notice, it is still true.
  vi.setSystemTime(start + 50 * 60_000)
  failures(1)
  vi.setSystemTime(start + 61 * 60_000)
  expect(ctx.health.settle()).toBe(0)
  expect(questions(ctx, made.id)).toHaveLength(1)
  // A whole hour without it.
  vi.setSystemTime(start + 111 * 60_000)
  expect(ctx.health.settle()).toBe(1)
  expect(questions(ctx, made.id)).toHaveLength(0)
  expect(ctx.coordinator.messages(made.id)[0]).toMatchObject({ ok: true, answer: 'It has not happened again.' })
  // It comes back in the same version: the person hears about it again.
  failures(3)
  expect(questions(ctx, made.id)).toHaveLength(1)
})

it('keeps one open notice per cause when a new version reports it again', async () => {
  const { ctx } = await machine(); const { project: made } = project(ctx)
  for (let n = 0; n < 3; n++) signedOut(ctx, made.id)
  const first = questions(ctx, made.id)
  expect(first).toHaveLength(1)
  const self = ctx.nodes.self.bind(ctx.nodes)
  vi.spyOn(ctx.nodes, 'self').mockImplementation(() => ({ ...self(), version: 'next-version' }))
  signedOut(ctx, made.id)
  const open = questions(ctx, made.id)
  expect(open).toHaveLength(1)
  expect(open[0]!.id).toBe(first[0]!.id)
  expect(ctx.oplog.list(`project:${made.id}`, 'health')).toHaveLength(1)
  expect(ctx.oplog.list(`project:${made.id}`, 'health')[0]!.fields['versions']).toContain('next-version')
})

it('keeps its clock across a restart, so a cause long gone still settles', async () => {
  const { ctx, dir } = await machine(); const { project: made } = project(ctx)
  const start = Date.now()
  vi.useFakeTimers({ toFake: ['Date'], now: start })
  const failures = (times: number): void => { for (let n = 0; n < times; n++) signedOut(ctx, made.id) }
  failures(3)
  expect(questions(ctx, made.id)).toHaveLength(1)
  // The app restarts 30 minutes in, as it does after every update.
  vi.setSystemTime(start + 30 * 60_000)
  failures(1)
  await health.dispose()
  vi.setSystemTime(start + 40 * 60_000)
  await ctx.plugin(Health, { dataDir: dir })
  await ctx.health.ready
  // What it saw before the restart still counts: the cause was there 31 minutes ago.
  vi.setSystemTime(start + 61 * 60_000)
  expect(ctx.health.settle()).toBe(0)
  // An hour without the cause, most of it watched before the restart.
  vi.setSystemTime(start + 91 * 60_000)
  expect(ctx.health.settle()).toBe(1)
  expect(questions(ctx, made.id)).toHaveLength(0)
  // Coming back, it is told again, counting what the log already held.
  failures(3)
  expect(questions(ctx, made.id)).toHaveLength(1)
})

it('reports each computer and what kept failing on it, what still happens first', async () => {
  const { ctx } = await machine(); const { project: made } = project(ctx)
  ctx.bots.create({ name: 'Reader', role: 'Reviewer', runtime: 'builtin', model: '', instructions: '' })
  await ctx.roster.announce()
  const start = Date.now()
  vi.useFakeTimers({ toFake: ['Date'], now: start })
  expect((await ctx.health.report()).problems).toEqual([])
  for (let n = 0; n < 3; n++) signedOut(ctx, made.id)
  const report = (await ctx.health.report())
  const self = ctx.nodes.self()
  expect(report.computers).toEqual([expect.objectContaining({ nodeId: self.id, name: self.name, local: true, online: true, reviewers: ['Reader'] })])
  expect(report.problems).toEqual([expect.objectContaining({
    nodeId: self.id, computer: self.name, over: false, projects: ['Project'],
    text: `Reviews on ${self.name} kept failing because Claude Code read as signed out.`,
    fix: 'On that computer, open Settings, Models, and press Test connection for Claude Code; sign in again if it fails.',
  })])
  // Still happening 15 minutes later: the record says when it was last seen.
  vi.setSystemTime(start + 15 * 60_000)
  signedOut(ctx, made.id)
  expect((await ctx.health.report()).problems[0]).toMatchObject({ over: false, at: start + 15 * 60_000 })
  // Once it stops for an hour, it stays in the list as over.
  vi.setSystemTime(start + 76 * 60_000)
  expect(ctx.health.settle()).toBe(1)
  expect((await ctx.health.report()).problems).toEqual([expect.objectContaining({ over: true })])
})

it('keeps the approval wait across a relaunch and reports it after one day', async () => {
  const { ctx, dir } = await machine({ everyMs: 0 })
  const { project: made } = project(ctx)
  const self = ctx.nodes.rename('Laptop')
  const since = Date.now()
  const now = since + 86_400_000
  const clock = vi.spyOn(Date, 'now').mockReturnValue(since)
  const before = 'a'.repeat(40)
  let target = 'b'.repeat(40)
  const settings = () => readJson(join(dir, 'auto-update.json'), {}) as { pendingWait?: PendingUpdateWait }
  const launch = () => {
    const updater = new AutoUpdate({ verifyRelease: async () => undefined, root: dir, recoveryLog: join(dir, 'update-restart.log'), port: 4317,
      version: '0.0.1028', enabled: true, updateWhenIdle: true, busy: () => false, changed: () => {}, relaunch: vi.fn(),
      ...settings(), savePendingWait: pendingWait => ctx.nodes.saveUpdateSettings({ pendingWait }),
      run: async (_cwd, command, args) => {
        expect(command).toBe('git')
        if (args[0] === 'branch') return 'main'
        if (args[0] === 'ls-remote') return `ref: refs/heads/main\tHEAD\n${target}\tHEAD`
        if (args[0] === 'rev-list') return '1029'
        if (args[0] === 'rev-parse') return args[1] === 'HEAD' ? before : args[1] === '--is-shallow-repository' ? 'false' : target
        return ''
      },
    })
    ctx.nodes.version = updater.status
    return updater
  }
  await launch().check(true)
  expect(settings().pendingWait).toEqual({ before, target, since })
  clock.mockReturnValue(now)
  const restarted = launch()
  await restarted.check(true)
  expect(restarted.status).toMatchObject({ updatePendingSince: since, updateWaitReason: 'approval' })
  const studio: NodeView = { id: 'studio', name: 'Studio', url: '', state: 'offline', linkedAt: 0, queued: [], version: '0.0.1028', keepLatest: false }
  const nodes = vi.spyOn(ctx.nodes, 'list').mockReturnValue([studio])

  await ctx.health.watchComputers(now)
  expect((await ctx.health.report(now)).problems).toEqual([
    expect.objectContaining({ nodeId: studio.id, text: 'Studio is behind main because updates are turned off.', over: false }),
  ])
  await ctx.health.watchComputers(now + 1)
  expect((await ctx.health.report(now + 1)).problems).toContainEqual(expect.objectContaining({
    nodeId: self.id, text: 'Laptop has had an update waiting for more than a day. Waiting for commit approval.', over: false,
  }))
  expect(questions(ctx, made.id)).toHaveLength(2)

  clock.mockReturnValue(now + 2)
  const newer = 'c'.repeat(40)
  target = newer
  await restarted.check(true, true)
  expect(restarted.status.updatePendingSince).toBe(now + 2)
  target = before
  await restarted.check(true, true)
  expect(restarted.status.updatePendingSince).toBeUndefined()
  expect(settings().pendingWait).toBeUndefined()

  ctx.nodes.version = { version: '0.0.1029', latestBuild: 1029, keepLatest: true }
  nodes.mockReturnValue([{ ...studio, version: '0.0.1029' }])
  await ctx.health.watchComputers(now + 2)
  expect((await ctx.health.report(now + 2)).problems.every(problem => problem.over)).toBe(true)

  clock.mockReturnValue(now + 3)
  target = newer
  const afterResolution = launch()
  await afterResolution.check(true)
  expect(afterResolution.status.updatePendingSince).toBe(now + 3)
})

it('shows the failed update output and each computer’s last update result in Health', async () => {
  const { ctx } = await machine({ everyMs: 0 })
  const { project: made } = project(ctx)
  const self = ctx.nodes.rename('Laptop')
  const current = { version: '0.0.1029', lastUpdate: { outcome: 'succeeded', target: 'abcdef0123' } }
  const npmToken = randomUUID()
  ctx.nodes.version = current
  const studio: NodeView = {
    id: 'studio', name: 'Studio', url: '', state: 'offline', linkedAt: 0, queued: [], version: '0.0.1004',
    updateError: `Update to abcdef0 failed at npm ci\r\n\x1b[31mnpm error code E401\x1b[0m\r\n_authToken=${npmToken}\r\nnpm error registry denied access`,
  }
  const mini: NodeView = { id: 'mini', name: 'Mini', url: '', state: 'offline', linkedAt: 0, queued: [], version: '0.0.1028' }
  const nodes = vi.spyOn(ctx.nodes, 'list').mockReturnValue([studio, mini])

  await ctx.health.watchComputers()

  const report = await ctx.health.report()
  const [notice] = questions(ctx, made.id)
  expect(report.problems).toEqual([expect.objectContaining({ nodeId: studio.id, text: notice!.text, over: false })])
  expect(notice!.text).toContain('npm error code E401\n[redacted]\nnpm error registry denied access')
  expect(notice!.text).not.toContain('\x1b')
  expect(notice!.text).not.toContain(npmToken)
  expect(notice!.text).toContain([
    '- Laptop · v0.0.1029 · Update to abcdef0 succeeded',
    '- Mini · v0.0.1028 · No update result reported',
    '- Studio · v0.0.1004 · Update to abcdef0 failed at npm ci',
  ].join('\n'))
  expect(report.computers).toMatchObject([
    { nodeId: self.id, version: '0.0.1029' },
    { nodeId: studio.id, version: '0.0.1004', updateError: expect.stringContaining('npm error code E401\n[redacted]') },
    { nodeId: mini.id, version: '0.0.1028' },
  ])

  nodes.mockReturnValue([{ ...studio, updateError: 'Update to abcdef1 failed at npm ci\nnpm error code ENOSPC' }, mini])
  await ctx.health.watchComputers()
  expect(questions(ctx, made.id)).toMatchObject([{ id: notice!.id, text: expect.stringContaining('npm error code ENOSPC') }])
})

it('reads the reports of older versions, which did not name their computer by id', async () => {
  const { ctx } = await machine(); const { project: made } = project(ctx)
  const self = ctx.nodes.self()
  ctx.oplog.write(`project:${made.id}`, 'health', 'old', { rule: 'repeated', cause: 'Waiting for you: diff too large for grok', computer: self.name, version: '754442b', at: Date.now() - 5 * 60 * 60_000 })
  expect((await ctx.health.report()).problems).toEqual([expect.objectContaining({ id: 'old', nodeId: self.id, over: true, version: '754442b', times: 1, text: `The same failure stopped reviews of several tasks on ${self.name}: diff too large for grok` })])
  // The same cause told again by a later version is one line, with the latest version.
  ctx.oplog.write(`project:${made.id}`, 'health', 'newer', { rule: 'repeated', cause: 'Waiting for you: diff too large for grok', computer: self.name, node: self.id, version: '34ec4e7', at: Date.now() - 4 * 60 * 60_000, quiet: true })
  expect((await ctx.health.report()).problems).toEqual([expect.objectContaining({ id: 'newer', version: '34ec4e7', times: 2, over: true })])
})

it('lists this computer\'s crashes, the same crash after an update as one cause', async () => {
  const { ctx, dir } = await machine()
  expect((await ctx.health.report()).crashes).toEqual([])
  ctx.log.write('error', 'crash.window_gone', { msg: 'The window stopped: killed', data: { kind: 'window_gone', reason: 'killed', exitCode: 9, action: 'reloaded', version: '0.0.1-aaa1111', commit: 'aaa1111' } })
  ctx.log.write('error', 'crash.main_error', { msg: 'The app hit an error it did not expect', data: { kind: 'main_error', message: 'Cannot read properties of undefined (reading \'id\')', version: '0.0.1-aaa1111', commit: 'aaa1111' } })
  // After an update, the same window crash again, this time once too often.
  ctx.log.write('error', 'crash.window_gone', { msg: 'The window stopped: killed', data: { kind: 'window_gone', reason: 'killed', exitCode: 9, action: 'reload_page', version: '0.0.1-bbb2222', commit: 'bbb2222' } })
  // Not a crash: a window that stopped answering for a while.
  ctx.log.write('warn', 'window.unresponsive', { msg: 'The window stopped answering' })
  const crashes = (await ctx.health.report()).crashes!
  expect(crashes).toHaveLength(2)
  expect(crashes.find(crash => crash.kind === 'window_gone')).toMatchObject({ times: 2, versions: 2, version: '0.0.1-bbb2222', commit: 'bbb2222', text: 'The window stopped (killed) and showed the Reload page.' })
  expect(crashes.find(crash => crash.kind === 'main_error')).toMatchObject({ times: 1, versions: 1, commit: 'aaa1111', text: 'The app hit an error it did not expect: Cannot read properties of undefined (reading \'id\')' })
  expect(readFileSync(join(dir, 'health', 'crashes.jsonl'), 'utf8').trim().split('\n')).toHaveLength(3)
  // A restart reads the journal again, and does not count its crashes twice.
  await health.dispose()
  health = await ctx.plugin(Health, { dataDir: dir })
  expect((await ctx.health.report()).crashes!.find(crash => crash.kind === 'window_gone')!.times).toBe(2)
})

it('lists watchdog recovery with crashes and keeps the switch on this computer', async () => {
  const { ctx, dir } = await machine()
  expect((await ctx.health.report()).watchdogEnabled).toBe(true)
  ctx.health.setWatchdog(false)
  expect(JSON.parse(readFileSync(join(dir, 'watchdog.json'), 'utf8'))).toEqual({ enabled: false })
  ctx.log.write('warn', 'watchdog.restarted', { msg: 'The app ended by itself and was started again.', data: { kind: 'ended' } })
  ctx.log.write('warn', 'watchdog.gave_up', { msg: 'The app stopped trying to restart.', data: { kind: 'gave_up' } })
  const report = await ctx.health.report()
  expect(report.watchdogEnabled).toBe(false)
  expect(report.crashes).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'ended', text: 'The app ended by itself and was started again.' }),
    expect.objectContaining({ kind: 'gave_up', text: 'The app stopped trying to restart.' }),
  ]))
})

it('saves one report with the redacted journal, the crash list and the versions, and no dumps', async () => {
  const { ctx } = await machine()
  ctx.log.write('error', 'crash.child_gone', { msg: 'A helper process (GPU) stopped: crashed', data: { kind: 'child_gone', process: 'GPU', reason: 'crashed', exitCode: 5, version: '0.0.1-ccc3333', commit: 'ccc3333' } })
  ctx.log.write('info', 'task.started', { data: { note: 'token=abcdef1234567890' } })
  const file = JSON.parse(await ctx.health.crashFile({ electron: '39.0.0', platform: 'darwin 25.6.0 arm64' })) as { versions: Record<string, string>; crashes: unknown[]; journal: Array<{ event: string; data: unknown }> }
  expect(file.versions).toEqual(expect.objectContaining({ electron: '39.0.0', platform: 'darwin 25.6.0 arm64', app: expect.any(String), commit: expect.any(String) }))
  expect(file.crashes).toEqual([expect.objectContaining({ kind: 'child_gone', text: 'A helper process (GPU) stopped (crashed).', commit: 'ccc3333' })])
  expect(file.journal.map(entry => entry.event)).toEqual(expect.arrayContaining(['crash.child_gone', 'task.started']))
  expect(JSON.stringify(file)).not.toContain('abcdef1234567890')
  expect(JSON.stringify(file)).not.toMatch(/\.dmp|crashDumps/)
})

it('saves the newest 20,000 lines from the last seven days in time order', async () => {
  const { ctx, dir } = await machine()
  const now = Date.now()
  // Start the report fixture after the startup daily summary.
  writeFileSync(join(dir, 'logs', new Date(now).toISOString().slice(0, 10) + '.jsonl'), '')
  const line = (at: number, msg: string) => JSON.stringify({ ts: new Date(at).toISOString(), event: 'sample', level: 'info', msg })
  const old = now - 8 * 86_400_000
  writeFileSync(join(dir, 'logs', new Date(old).toISOString().slice(0, 10) + '.jsonl'), line(old, 'outside the window') + '\n')
  const at = Date.parse(new Date(now).toISOString().slice(0, 10)) - 60_000
  const lines = Array.from({ length: 20_002 }, (_, i) => line(at + i, String(i)))
  writeFileSync(join(dir, 'logs', new Date(at).toISOString().slice(0, 10) + '.jsonl'), lines.join('\n') + '\n')

  const report = JSON.parse(await ctx.health.crashFile({}, now)) as { journal: Array<{ msg: string }> }
  expect(report.journal.map(entry => entry.msg)).toEqual(Array.from({ length: 20_000 }, (_, i) => String(i + 2)))
})

it('counts the last day of this computer from its event log', async () => {
  const { ctx } = await machine(); const { project: made, tasks } = project(ctx)
  const start = Date.now()
  vi.useFakeTimers({ toFake: ['Date'], now: start - 30 * 60 * 60_000 })
  // More than a day ago: not counted.
  ctx.log.write('info', 'task.finished', { projectId: made.id, taskId: tasks[0]!.id })
  vi.setSystemTime(start)
  ctx.log.write('info', 'task.finished', { projectId: made.id, taskId: tasks[0]!.id })
  ctx.log.write('info', 'task.approved', { projectId: made.id, taskId: tasks[0]!.id })
  ctx.log.write('info', 'task.done', { projectId: made.id, taskId: tasks[0]!.id })
  ctx.log.write('info', 'task.done', { projectId: made.id, taskId: tasks[1]!.id })
  ctx.log.write('info', 'task.pr_merged', { projectId: made.id, taskId: tasks[0]!.id })
  ctx.log.write('info', 'task.sent_back', { projectId: made.id, taskId: tasks[1]!.id })
  ctx.log.write('warn', 'review.failed', { projectId: made.id, taskId: tasks[1]!.id, data: { reason: 'Waiting for you: diff too large for grok (31200 characters)' } })
  ctx.log.write('warn', 'review.failed', { projectId: made.id, taskId: tasks[2]!.id, data: { reason: 'Waiting for you: diff too large for grok (30010 characters)' } })
  ctx.log.write('warn', 'merge.blocked', { projectId: made.id, taskId: tasks[2]!.id, data: { message: 'default branch changed during checks' } })
  ctx.log.write('info', 'repair.retried', { projectId: made.id, taskId: tasks[2]!.id })
  ctx.log.write('info', 'repair.asked', { projectId: made.id, taskId: tasks[2]!.id })
  ctx.log.write('info', 'merge.again', { projectId: made.id, taskId: tasks[1]!.id, data: { reason: 'the work changed during the review', attempt: 1, stuckMs: 120_000 } })
  ctx.log.write('info', 'merge.checks_back', { projectId: made.id, taskId: tasks[0]!.id, data: { key: 'types', waitedMs: 600_000, tasks: [tasks[0]!.id] } })
  expect((await ctx.health.report()).day).toEqual({
    finished: 1, approved: 1, sentBack: 1, reviewsFailed: 2, reviewsNotStarted: 0, reviewsCancelled: 0, mergesStopped: 1, moved: 3, asked: 1,
    causes: [{ text: 'the diff was too large for the reviewer', count: 2, tasks: 2 }, { text: 'the work changed during the review', count: 1, tasks: 1 }],
  })
})

it('counts a failure once per task and reason in the day, not once per line', async () => {
  const { ctx } = await machine(); const { project: made, tasks } = project(ctx)
  // 208 lines of one task and one reason; only the number in them changes.
  for (let n = 0; n < 208; n++) ctx.log.write('warn', 'review.failed', { projectId: made.id, taskId: tasks[0]!.id, data: { reason: `Waiting for you: diff too large for every reviewer (${30_000 + n} characters)` } })
  for (let n = 0; n < 5; n++) ctx.log.write('warn', 'merge.blocked', { projectId: made.id, taskId: tasks[1]!.id, data: { message: `default branch changed during checks (${n})` } })
  const day = (await ctx.health.report()).day!
  expect(day.reviewsFailed).toBe(1)
  expect(day.mergesStopped).toBe(1)
  expect(day.causes.map(cause => [cause.count, cause.tasks])).toEqual([[1, 1], [1, 1]])
  // Another task with the same reason is another failure.
  ctx.log.write('warn', 'review.failed', { projectId: made.id, taskId: tasks[2]!.id, data: { reason: 'Waiting for you: diff too large for every reviewer (31000 characters)' } })
  expect((await ctx.health.report()).day!.reviewsFailed).toBe(2)
})

it('lists the errors of the last 24 hours in one row for each code and place, repeats counted', async () => {
  const { ctx } = await machine(); const { project: made, tasks } = project(ctx)
  const start = Date.now()
  vi.useFakeTimers({ toFake: ['Date'], now: start - 30 * 60 * 60_000 })
  // Older than a day: not listed.
  ctx.log.error('sync.oplog', 'oplog-sync.ts sync', new Error('old one'))
  vi.setSystemTime(start - 3 * 60_000)
  ctx.log.error('work.reconcile', 'work.ts reviewTasks', new Error('first'), { projectId: made.id, taskId: tasks[0]!.id })
  vi.setSystemTime(start - 2 * 60_000)
  ctx.log.error('work.reconcile', 'work.ts reviewTasks', new Error('second'), { projectId: made.id, taskId: tasks[1]!.id })
  vi.setSystemTime(start - 60_000)
  ctx.log.error('work.reconcile', 'work.ts reviewTasks', new Error('third'), { projectId: made.id, taskId: tasks[1]!.id })
  ctx.log.error('link.socket', 'node-link.ts socket', new Error('dropped'), { expected: true })
  vi.setSystemTime(start)
  const errors = (await ctx.health.report()).errors!
  expect(errors.map(row => `${row.code} ${row.where}`).sort()).toEqual(['link.socket node-link.ts socket', 'work.reconcile work.ts reviewTasks'])
  const row = errors.find(each => each.code === 'work.reconcile')!
  // The message is part of the line, so each of the three is its own line and the row shows the last message.
  expect(row).toMatchObject({ count: 3, message: 'third', firstAt: start - 3 * 60_000, lastAt: start - 60_000 })
  expect(row.tasks.sort()).toEqual([tasks[0]!.id, tasks[1]!.id].sort())
})

it('counts the repeats folded into one line in the errors list', async () => {
  const { ctx } = await machine()
  const start = Date.now()
  vi.useFakeTimers({ toFake: ['Date'], now: start - 20 * 60_000 })
  // The same error again and again: one line is written, the rest are counted.
  for (let n = 0; n < 40; n++) ctx.log.error('work.merge_check', 'work.ts checkMerges', new Error('same'))
  vi.setSystemTime(start)
  const [row] = (await ctx.health.report()).errors!
  expect(row).toMatchObject({ code: 'work.merge_check', where: 'work.ts checkMerges', count: 40, message: 'same' })
})


it('uses the exit reason for different reviewers', () => {
  expect(causeOf('Waiting for you: diff too large for a')).toBe('the diff was too large for the reviewer')
  expect(causeOf('Waiting for you: diff too large for a')).toBe(causeOf('Waiting for you: diff too large for b'))
})

it.each(['healthCause', 'prompt'] as const)('notes an existing task covered by %s once a day', async field => {
  const { ctx } = await machine()
  ctx.nodes.updateOrigin = 'git@github.com:PerkOS-xyz/PerkOS-Runtime.git'
  const { project: made, tasks } = project(ctx, 'PerkOS-xyz/PerkOS-Runtime')
  const cause = causeOf('diff too large for a')
  const existing = ctx.projects.createTask({ projectId: made.id, name: 'Existing fix', prompt: field === 'prompt' ? `Fix ${cause} here` : 'Fix it', ...(field === 'healthCause' ? { healthCause: cause } : {}), ownerNode: ctx.nodes.self().id })
  for (let n = 0; n < 2; n++) for (const task of tasks) ctx.log.write('warn', 'review.failed', { projectId: made.id, taskId: task.id, msg: 'diff too large for a' })
  expect(ctx.projects.board(made.id)).toHaveLength(4)
  expect(ctx.projects.task(existing.id)?.notes).toEqual([expect.objectContaining({ text: `Seen again on ${ctx.nodes.self().name} in 3 tasks.` })])
})

it('raises looping on the twentieth failure on one task and names it', async () => {
  const { ctx } = await machine(); const { project: made, tasks } = project(ctx)
  const fail = () => ctx.log.write('warn', 'review.failed', { projectId: made.id, taskId: tasks[0]!.id, msg: 'diff too large for a' })
  for (let n = 0; n < 19; n++) fail()
  expect(questions(ctx, made.id)).toHaveLength(0)
  fail()
  expect(questions(ctx, made.id)).toHaveLength(1)
  expect(questions(ctx, made.id)[0]!.text).toContain(tasks[0]!.code!)
  expect(ctx.oplog.list(`project:${made.id}`, 'health')[0]!.fields['rule']).toBe('looping')
})

it('throttles health record writes while a review loop continues', async () => {
  const { ctx } = await machine(); const { project: made, tasks } = project(ctx)
  const start = Date.now()
  vi.useFakeTimers({ toFake: ['Date'], now: start })
  const fail = () => ctx.log.write('warn', 'review.failed', { projectId: made.id, taskId: tasks[0]!.id, msg: 'diff too large for a' })
  for (let n = 0; n < 20; n++) fail()
  expect(questions(ctx, made.id)).toHaveLength(1)

  const write = vi.spyOn(ctx.oplog, 'write')
  const healthWrites = () => write.mock.calls.filter(([scope, table]) => scope === `project:${made.id}` && table === 'health')
  for (let n = 0; n < 100; n++) fail()
  expect(healthWrites()).toHaveLength(0)
  vi.setSystemTime(start + 10 * 60_000)
  for (let n = 0; n < 100; n++) fail()
  expect(healthWrites()).toHaveLength(1)
  expect(healthWrites()[0]?.[3]).toEqual({ seenAt: Date.now() })
})

it.each(['connection', 'pressure'])('tells %s once across updates, closes it, and tells its return', async rule => {
  const { ctx } = await machine(); const { project: made } = project(ctx)
  ctx.health.tellOnce(rule, 'offline', 'Please connect.')
  const first = questions(ctx, made.id)[0]!.id
  const self = ctx.nodes.self.bind(ctx.nodes)
  vi.spyOn(ctx.nodes, 'self').mockImplementation(() => ({ ...self(), version: 'next-version' }))
  ctx.health.tellOnce(rule, 'offline', 'Please connect.')
  expect(questions(ctx, made.id).map(message => message.id)).toEqual([first])
  ctx.health.over(rule, 'offline')
  expect(questions(ctx, made.id)).toHaveLength(0)
  ctx.health.tellOnce(rule, 'offline', 'Please connect.')
  expect(questions(ctx, made.id)).toHaveLength(1)
  expect(questions(ctx, made.id)[0]!.id).not.toBe(first)
  expect(ctx.oplog.list(`project:${made.id}`, 'health')).toHaveLength(1)
})


it('keeps one repeated-cause record and notice across reviewer names and versions', async () => {
  const { ctx } = await machine(); const { project: made, tasks } = project(ctx)
  for (const task of tasks) ctx.log.write('warn', 'review.failed', { projectId: made.id, taskId: task.id, msg: 'diff too large for a' })
  const first = questions(ctx, made.id)[0]!.id
  const self = ctx.nodes.self.bind(ctx.nodes)
  vi.spyOn(ctx.nodes, 'self').mockImplementation(() => ({ ...self(), version: 'version-B' }))
  for (const task of tasks) ctx.log.write('warn', 'review.failed', { projectId: made.id, taskId: task.id, msg: 'diff too large for b' })
  expect(questions(ctx, made.id).map(message => message.id)).toEqual([first])
  expect(ctx.oplog.list(`project:${made.id}`, 'health')).toHaveLength(1)
})

it('does not combine different tasks to reach the looping limit', async () => {
  const { ctx } = await machine(); const { project: made, tasks } = project(ctx)
  for (let n = 0; n < 19; n++) ctx.log.write('warn', 'review.failed', { projectId: made.id, taskId: tasks[0]!.id, msg: 'diff too large for a' })
  ctx.log.write('warn', 'review.failed', { projectId: made.id, taskId: tasks[1]!.id, msg: 'diff too large for b' })
  expect(questions(ctx, made.id)).toHaveLength(0)
})

it('shows the last housekeeping report with its mode and counts', async () => {
  const { ctx, dir } = await machine()
  expect((await ctx.health.report()).housekeeping).toBeUndefined()
  writeFileSync(join(dir, 'housekeeping.json'), JSON.stringify({ firstAt: 5, lastAt: 5, last: { at: 5, dryRun: true, tasks: 3, worktrees: 2, branches: 4, tempFolders: 7, proofImages: 1 } }))
  expect((await ctx.health.report()).housekeeping).toEqual({ at: 5, dryRun: true, tasks: 3, worktrees: 2, branches: 4, tempFolders: 7, proofImages: 1 })
})
