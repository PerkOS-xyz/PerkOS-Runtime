import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApi } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { fileBox } from '../src/main/core/file-box'
import { Nodes } from '../src/main/core/nodes'
import { OplogSync } from '../src/main/core/oplog-sync'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { sharedData } from './shared-data'
import { Secrets } from '../src/main/core/secrets'
import { RemoteAccess } from '../src/main/remote'
import { freePort } from './free-port'
import { recoveryScript } from '../src/main/core/auto-update'
import { MIGRATIONS, openDatabase } from '../src/main/core/db'
import { Health } from '../src/main/core/health'
import { journalPerformance, MINUTE_MS } from '../src/main/core/perf'
import type { NodeLink } from '../src/main/core/node-link'
import type { WebSocket } from 'ws'
import { Log } from '../src/main/core/log'
import { backupDatabase } from '../src/main/core/update-backup'
import { recoverUpdate, UPDATE_RESTORED } from '../src/main/core/update-restore'

const folders: string[] = []
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-oplog-sync-'))
  folders.push(dir)
  return dir
}

interface Machine { ctx: Context; dataDir: string; remote?: RemoteAccess; port: number }
const machines: Machine[] = []

async function machine(serve: boolean, dataDir = tempDir()): Promise<Machine> {
  const ctx = new Context()
  await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
  await ctx.plugin(Nodes, { dataDir, link: { retryMinMs: 40, retryMaxMs: 150, silenceMs: 2000 } })
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Log, { dataDir })
  await recoverUpdate(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(OplogSync)
  const made: Machine = { ctx, dataDir, port: await freePort() }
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

/** A laptop linked to a home node, with the first sync done. */
async function pair(): Promise<{ laptop: Machine; home: Machine; homeId: string }> {
  const home = await machine(true)
  const laptop = await machine(false)
  const code = home.remote?.pair().pairing?.code ?? ''
  const node = await laptop.ctx.nodes.link(`127.0.0.1:${home.port}`, code)
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
  await laptop.ctx.oplogSync.sync(node.id)
  return { laptop, home, homeId: node.id }
}

afterEach(async () => {
  for (const each of machines.splice(0)) {
    await each.remote?.dispose()
    await each.ctx.fiber.dispose()
  }
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('shared data between two nodes', () => {
  it('journals moved operations, warnings and failures, and skips an idle pass', async () => {
    const { laptop, home, homeId } = await pair()
    const sync = () => laptop.ctx.oplogSync.sync(homeId)
    const entries = async () => (await laptop.ctx.log.query({ eventPrefix: 'sync.finished' })).entries
    const before = await entries()
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const stopTiming = journalPerformance(laptop.ctx.log)
    try {
      await sync()
      expect(await entries()).toEqual(before)
      vi.advanceTimersByTime(MINUTE_MS)
      expect((await laptop.ctx.log.query({ eventPrefix: 'perf.counters' })).entries).toContainEqual(expect.objectContaining({
        data: expect.objectContaining({
          'sync.oplog': expect.objectContaining({ count: 1 }),
          'nodes.call': expect.objectContaining({ count: expect.any(Number) }),
          'NodeLink.call': expect.objectContaining({ count: expect.any(Number) }),
        }),
      }))
    } finally {
      stopTiming()
      vi.useRealTimers()
    }

    home.ctx.oplog.write('global', 'note', 'shared', { text: 'From home' })
    const call = laptop.ctx.nodes.call.bind(laptop.ctx.nodes)
    const remote = vi.spyOn(laptop.ctx.nodes, 'call')
    remote.mockImplementation(async (...args) => {
      if (args[1] === 'oplog.since') return [...(await call(...args) as unknown[]), {}]
      return call(...args)
    })
    try {
      await sync()
      expect(await entries()).toContainEqual(expect.objectContaining({
        level: 'warn', data: expect.objectContaining({ kind: 'oplog', peerNodeId: homeId, pulled: 1, refused: 1, failed: false }),
      }))

      await sync()
      expect(await entries()).toContainEqual(expect.objectContaining({
        level: 'warn', data: expect.objectContaining({ kind: 'oplog', peerNodeId: homeId, pulled: 0, refused: 1, failed: false }),
      }))

      home.ctx.oplog.write('global', 'note', 'later', { text: 'Pulled before the failure' })
      remote.mockImplementation(async (...args) => {
        if (args[1] === 'oplog.vector') throw new Error('link dropped')
        return call(...args)
      })
      await expect(sync()).rejects.toThrow('link dropped')
      expect(await entries()).toContainEqual(expect.objectContaining({
        level: 'warn', data: expect.objectContaining({ kind: 'oplog', peerNodeId: homeId, pulled: 1, failed: true }),
      }))
    } finally {
      remote.mockRestore()
    }
  })

  it('journals handshake measurements and keeps the disconnect reason in each direction', async () => {
    const home = await machine(true)
    const laptop = await machine(false)
    home.ctx.nodes.version = { version: 'home-test' }
    laptop.ctx.nodes.version = { version: 'laptop-test' }
    const node = await laptop.ctx.nodes.link(`127.0.0.1:${home.port}`, home.remote!.pair().pairing!.code)
    const log = async (machine: Machine, eventPrefix: string) => (await machine.ctx.log.query({ eventPrefix })).entries
    for (const [machine, direction, version] of [[laptop, 'outgoing', 'home-test'], [home, 'incoming', 'laptop-test']] as const) {
      await vi.waitFor(async () => expect(await log(machine, 'node.online')).toContainEqual(expect.objectContaining({
        data: expect.objectContaining({ direction, version, rttMs: expect.any(Number), clockOffsetMs: expect.any(Number) }),
      })))
    }

    const link = (laptop.ctx.nodes as unknown as { links: Map<string, NodeLink> }).links.get(node.id)!
    const incoming = [...(home.remote as unknown as { sockets: { clients: Set<WebSocket> } }).sockets.clients][0]!
    incoming.emit('error', new Error('socket failed'))
    // Let the outgoing watchdog expire without changing the wall clock or waiting for its next real tick.
    const watchdog = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 30_000)
    try {
      const tick = (link as unknown as { watchdog: { _onTimeout: () => void } }).watchdog._onTimeout
      tick()
    } finally {
      watchdog.mockRestore()
    }
    expect(link.open).toBe(false)
    for (const [machine, direction, reason] of [[laptop, 'outgoing', 'silence'], [home, 'incoming', 'socket-error']] as const) {
      await vi.waitFor(async () => expect(await log(machine, 'node.offline')).toContainEqual(expect.objectContaining({
        data: expect.objectContaining({ direction, reason, durationMs: expect.any(Number) }),
      })))
    }
  })

  it.each([true, false])('rolls back a failed schema upgrade and syncs the next change (peer online: %s)', async online => {
    const { laptop, home, homeId } = await pair()
    const project = laptop.ctx.projects.create({ orgId: laptop.ctx.orgs.defaultOrg().id, name: 'Restored board' })
    home.ctx.projects.adopt({ id: project.id, name: project.name })
    const task = laptop.ctx.projects.createTask({ projectId: project.id, name: 'Keep this task' })
    const scope = `project:${project.id}`
    await laptop.ctx.oplogSync.sync(homeId)
    const before = 'a'.repeat(40)
    const database = backupDatabase(laptop.ctx.db.database, laptop.dataDir, before)
    const [shared] = laptop.ctx.oplog.write(scope, 'task', task.id, { acceptance: 'A peer holds this' })
    if (online) await laptop.ctx.oplogSync.sync(homeId)
    else await home.remote?.disable()
    const [lost] = laptop.ctx.oplog.write(scope, 'task', task.id, { name: 'Only the failed database holds this' })
    await laptop.ctx.fiber.dispose()
    machines.splice(machines.indexOf(laptop), 1)

    const oldSchema = MIGRATIONS.at(-1)!.version
    const temporary = tempDir()
    await fs.mkdir(join(temporary, 'out'))
    await fs.writeFile(join(temporary, 'out', 'version'), 'old build')
    const root = tempDir()
    await fs.mkdir(join(root, 'out'))
    await fs.writeFile(join(root, 'out', 'version'), 'new build')
    // Simulate the new process committing a migration to WAL, then crashing.
    expect(() => execFileSync(process.execPath, ['-e', `
      const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
      db.exec('PRAGMA journal_mode = WAL; BEGIN; CREATE TABLE failed_upgrade (id INTEGER); PRAGMA user_version = ${oldSchema + 1}; COMMIT;');
      process.exit(1);
    `, database.file], { stdio: 'ignore' })).toThrow(expect.objectContaining({ status: 1 }))
    expect(existsSync(database.file + '-wal')).toBe(true)

    const logFile = join(laptop.dataDir, 'update-restart.log')
    let time = 0
    const run = vi.fn().mockReturnValue({ unref: vi.fn() })
    const require = createRequire(import.meta.url)
    await runInNewContext(recoveryScript({ root, temporary, before, port: 4317, logFile, parent: 123, folders: ['out'], database }), {
      require: (name: string) => name === 'node:fs/promises' ? fs : name === 'node:child_process' ? { execFileSync: run, spawn: run } : require(name),
      process: { pid: 456, kill: () => { throw Object.assign(Error('exited'), { code: 'ESRCH' }) } },
      Date: { now: () => time },
      setTimeout: (resolve: () => void, ms: number) => { time += ms; resolve() },
      fetch: async () => { throw Error('offline') },
      AbortSignal, console,
    })
    expect(await fs.readFile(join(root, 'out', 'version'), 'utf8')).toBe('old build')
    expect(run).toHaveBeenCalledWith('git', ['reset', '--hard', before], { cwd: root })
    expect(run).toHaveBeenCalledWith('npm', ['run', 'start'], expect.objectContaining({ detached: true }))
    expect(existsSync(database.file + '-wal')).toBe(false)
    expect(existsSync(database.file + '-shm')).toBe(false)
    const { discarded } = JSON.parse(await fs.readFile(database.marker, 'utf8')) as { discarded: string }
    expect(existsSync(discarded + '-wal')).toBe(true)
    expect(() => openDatabase(discarded)).toThrow(/newer PerkOS Runtime/)

    const deadline = new AbortController()
    const timeout = AbortSignal.timeout
    const call = Nodes.prototype.call
    const clock = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms === 10_000 ? deadline.signal : timeout(ms))
    const link = vi.spyOn(Nodes.prototype, 'call').mockImplementation(async function (this: Nodes, ...args) {
      const result = await call.apply(this, args)
      // The read is already in flight when the startup deadline expires.
      if (args[1] === 'oplog.since' && args[2][0] === scope) deadline.abort()
      return result
    })
    const restored = await machine(false, laptop.dataDir).finally(() => {
      link.mockRestore()
      clock.mockRestore()
    })
    expect(deadline.signal.aborted).toBe(online)
    expect(restored.ctx.db.database.prepare('PRAGMA user_version').get()).toEqual({ user_version: oldSchema })
    expect(restored.ctx.projects.board(project.id)).toEqual(expect.arrayContaining([expect.objectContaining({ id: task.id, name: 'Keep this task' })]))
    expect(restored.ctx.oplog.get(scope, 'task', task.id)?.acceptance).toBe(online ? 'A peer holds this' : undefined)
    expect(existsSync(database.marker)).toBe(false)
    const changesLost = online ? 1 : 2
    expect((await restored.ctx.log.query({ eventPrefix: UPDATE_RESTORED })).entries.reverse()).toEqual([
      expect.objectContaining({ level: 'warn', data: expect.objectContaining({ lost: changesLost }) }),
    ])
    await restored.ctx.plugin(Health, { dataDir: restored.dataDir, everyMs: 0 })
    expect((await restored.ctx.health.report()).updateRollback?.text).toContain(`${changesLost} local log`)

    const [next] = restored.ctx.oplog.write(scope, 'task', task.id, { name: 'Edited after rollback' })
    expect(next?.seq).toBe((lost?.seq ?? 0) + 1)
    expect(restored.ctx.oplog.since(scope, { [restored.ctx.nodes.self().id]: (shared?.seq ?? 1) - 1 })
      .find(op => op.id === shared?.id)?.value).toBe(online ? 'A peer holds this' : null)
    if (!online) await home.remote?.enable()
    await until(() => restored.ctx.nodes.list()[0]?.state === 'online')
    await until(() => home.ctx.oplog.get(scope, 'task', task.id)?.name === 'Edited after rollback')
    const reports = await restored.ctx.oplogSync.sync(homeId)
    expect(reports.every(report => report.pushed.waiting === 0 && report.pushed.refused === 0)).toBe(true)
    expect(home.ctx.oplog.get(scope, 'task', task.id)?.name).toBe('Edited after rollback')
  }, 15_000)

  it('keeps the three latest commit snapshots and preserves the board in each', async () => {
    const node = await machine(false)
    node.ctx.oplog.write('global', 'task', 'kept', { name: 'On the board' })
    for (const [index, digit] of ['a', 'b', 'c', 'd'].entries()) {
      const { snapshot } = backupDatabase(node.ctx.db.database, node.dataDir, digit.repeat(40))
      await fs.utimes(snapshot, index + 1, index + 1)
    }
    expect(readdirSync(join(node.dataDir, 'backups')).sort()).toEqual(['b', 'c', 'd'].map(digit => digit.repeat(40) + '.db'))
    const snapshot = openDatabase(join(node.dataDir, 'backups', 'd'.repeat(40) + '.db'))
    try {
      expect(snapshot.prepare("SELECT value FROM state WHERE entity_id = 'kept'").get()).toEqual({ value: '"On the board"' })
    } finally { snapshot.close() }
  })
  it('syncs the global scope and shared projects both ways, never a project only one node has', async () => {
    const { laptop, home, homeId } = await pair()
    const orgId = laptop.ctx.orgs.defaultOrg().id
    const shared = laptop.ctx.projects.create({ orgId, name: 'Cafe site' })
    const privateOne = laptop.ctx.projects.create({ orgId, name: 'Only here' })
    home.ctx.projects.adopt({ id: shared.id, name: 'Cafe site' })
    laptop.ctx.oplog.write('global', 'person', 'ana', { name: 'Ana', role: 'Kitchen' })
    home.ctx.oplog.write(`project:${shared.id}`, 'task', 't1', { name: 'Price the menu', status: 'Backlog' })
    laptop.ctx.oplog.write(`project:${privateOne.id}`, 'task', 't2', { name: 'Not for the home node' })

    const reports = await laptop.ctx.oplogSync.sync(homeId)
    expect(reports.map(report => report.scope).sort()).toEqual(['global', `project:${shared.id}`].sort())
    expect(home.ctx.oplog.get('global', 'person', 'ana')).toEqual({ name: 'Ana', role: 'Kitchen' })
    expect(laptop.ctx.oplog.get(`project:${shared.id}`, 'task', 't1')).toEqual({ name: 'Price the menu', status: 'Backlog', allocation: 'TASK-1', code: 'TASK-1', cycleId: `${shared.id}:cycle:1` })
    expect(home.ctx.oplog.scopes()).not.toContain(`project:${privateOne.id}`)
    const quiet = await laptop.ctx.oplogSync.sync(homeId)
    expect(quiet.every(report => report.pulled.applied + report.pushed.applied === 0)).toBe(true)
  })

  it('keeps a conflict on both nodes when one field changed on each, and settles it from either one', async () => {
    const { laptop, home, homeId } = await pair()
    laptop.ctx.oplog.write('global', 'task', 't1', { status: 'Backlog' })
    await laptop.ctx.oplogSync.sync(homeId)
    laptop.ctx.oplog.write('global', 'task', 't1', { status: 'In progress' })
    home.ctx.oplog.write('global', 'task', 't1', { status: 'Review' })
    const [report] = await laptop.ctx.oplogSync.sync(homeId)
    expect(report?.pulled.conflicts).toBe(1)
    expect(report?.pushed.conflicts).toBe(1)
    const shown = laptop.ctx.oplog.get('global', 'task', 't1')
    expect(home.ctx.oplog.get('global', 'task', 't1')).toEqual(shown)
    const [conflict] = home.ctx.oplog.conflicts('global')
    expect(laptop.ctx.oplog.conflicts('global').map(each => each.id)).toEqual([conflict?.id])

    home.ctx.oplog.resolve('global', conflict?.id ?? '', 'other')
    await laptop.ctx.oplogSync.sync(homeId)
    expect(laptop.ctx.oplog.conflicts('global')).toEqual([])
    expect(laptop.ctx.oplog.get('global', 'task', 't1')).toEqual(home.ctx.oplog.get('global', 'task', 't1'))
  })

  it('syncs by itself when either node changes something', async () => {
    const { laptop, home } = await pair()
    home.ctx.oplog.write('global', 'note', 'n1', { text: 'Written on the home node' })
    await until(() => laptop.ctx.oplog.get('global', 'note', 'n1') !== undefined)
    laptop.ctx.oplog.write('global', 'note', 'n2', { text: 'Written on the laptop' })
    await until(() => home.ctx.oplog.get('global', 'note', 'n2') !== undefined)
    expect(laptop.ctx.oplog.vector('global')).toEqual(home.ctx.oplog.vector('global'))
  })

  it('serves shared data only to linked computers, and only for scopes this computer shares', async () => {
    const home = await machine(false)
    const phone = createApi(home.ctx, { local: false, pickFolder: async () => undefined, openExternal: async () => undefined })
    expect(() => phone.handlers['oplog.vector']?.('global')).toThrow(/Only linked computers/)
    const computer = createApi(home.ctx, { local: false, peer: 'some-node', pickFolder: async () => undefined, openExternal: async () => undefined })
    expect(computer.handlers['oplog.vector']?.('global')).toEqual({})
    expect(() => computer.handlers['oplog.apply']?.('project:not-here', [])).toThrow(/does not share/)
    expect(() => computer.handlers['oplog.since']?.('../etc', {})).toThrow(/does not share/)
  })
})
