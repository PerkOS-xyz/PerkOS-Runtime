import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { closeSync, copyFileSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { openDatabase, transactor } from '../src/main/core/db'
import { Log } from '../src/main/core/log'
import { OpLog } from '../src/main/core/oplog'
import { writeJson } from '../src/main/core/store'
import { backupDatabase, restoreMarker } from '../src/main/core/update-backup'
import { pendingRollbackFile, recoverUpdate } from '../src/main/core/update-restore'
import { restartAfterUpdate } from '../src/main/update-restart'
import { legacyComputer } from './link-fixture'
import { sharedData } from './shared-data'

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), spawn: vi.fn(),
}))
vi.mock('node:fs', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs')>(), openSync: vi.fn(() => 42), closeSync: vi.fn(),
}))
afterEach(() => vi.clearAllMocks())

it('restarts dev detached with the same PATH and log output, without app.relaunch', async () => {
  const child = Object.assign(new EventEmitter(), { unref: vi.fn() })
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>)
  const app = { relaunch: vi.fn(), exit: vi.fn() }
  const stopServer = vi.fn(async () => { expect(app.exit).not.toHaveBeenCalled() })
  const stopping = vi.fn()
  const restarting = restartAfterUpdate(app, '/checkout', '/data', stopServer, {
    ELECTRON_RENDERER_URL: 'http://localhost:5173', PATH: '/custom/bin', ELECTRON_RUN_AS_NODE: '1',
  }, stopping)
  expect(app.exit).not.toHaveBeenCalled()
  child.emit('spawn')
  await restarting
  expect(spawn).toHaveBeenCalledWith('node', ['-e', expect.stringContaining('while (alive(parent))')], {
    cwd: '/checkout', detached: true, stdio: ['ignore', 42, 42],
    env: { PATH: '/custom/bin', ELECTRON_RENDERER_URL: undefined, ELECTRON_RUN_AS_NODE: undefined },
  })
  expect(openSync).toHaveBeenCalledWith('/data/update-restart.log', 'a')
  expect(closeSync).toHaveBeenCalledWith(42)
  expect(child.unref).toHaveBeenCalledOnce()
  expect(app.relaunch).not.toHaveBeenCalled()
  expect(app.exit).toHaveBeenCalledOnce()
  expect(stopping).toHaveBeenCalledBefore(stopServer)
  expect(stopServer).toHaveBeenCalledBefore(app.exit)
})

it('keeps the app running when the dev launcher fails', async () => {
  const child = Object.assign(new EventEmitter(), { unref: vi.fn() })
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>)
  const app = { relaunch: vi.fn(), exit: vi.fn() }
  const stopServer = vi.fn(async () => {})
  const stopping = vi.fn()
  const restarting = restartAfterUpdate(app, '/checkout', '/data', stopServer, { ELECTRON_RENDERER_URL: 'http://localhost:5173' }, stopping)
  child.emit('error', new Error('npm missing'))
  await expect(restarting).rejects.toThrow('npm missing')
  expect(app.exit).not.toHaveBeenCalled()
  expect(stopServer).not.toHaveBeenCalled()
  expect(stopping).not.toHaveBeenCalled()
  expect(closeSync).toHaveBeenCalledWith(42)
})

it('relaunches built runs once', async () => {
  const app = { relaunch: vi.fn(), exit: vi.fn() }
  let stopped!: () => void
  const restart = restartAfterUpdate(app, '/checkout', '/data', () => new Promise<void>(resolve => { stopped = resolve }), {})
  expect(app.exit).not.toHaveBeenCalled()
  stopped()
  await restart
  expect(spawn).not.toHaveBeenCalled()
  expect(app.relaunch).toHaveBeenCalledOnce()
  expect(app.exit).toHaveBeenCalledOnce()
})

it('waits for the old PID, folder owner and port before launching', async () => {
  const { runInNewContext } = await import('node:vm')
  const { restartScript } = await import('../src/main/update-restart')
  const events: string[] = []
  const launched: string[] = []
  let tick = 0
  class Server extends EventEmitter {
    listen() {
      events.push('port')
      if (tick < 3) this.emit('error', new Error('busy'))
      else this.emit('listening')
    }
    close(done: () => void) { done() }
  }
  await runInNewContext(restartScript({ parent: 123, dataDir: '/data', root: '/app' }), {
    require: (name: string) => {
      if (name === 'node:fs') return { readFileSync: () => '456' }
      if (name === 'node:path') return { join: (...parts: string[]) => parts.join('/') }
      if (name === 'node:net') return { createServer: () => {
        const server = new Server()
        const listen = server.listen.bind(server)
        return Object.assign(server, { callback: () => {}, listen: (port: number, callback: () => void) => { server.once('listening', callback); listen() } })
      } }
      return { spawn: (command: string, args: string[]) => { events.push('spawn'); launched.push([command, ...args].join(' ')); return { once() {}, unref() {} } } }
    },
    process: { env: {}, kill: (pid: number) => {
      if ((pid === 123 && tick < 1) || (pid === 456 && tick < 2)) return
      throw Object.assign(new Error('dead'), { code: 'ESRCH' })
    } },
    setTimeout: (done: () => void) => { tick++; events.push('wait'); done() }, console,
  })
  expect(events).toEqual(['wait', 'wait', 'port', 'wait', 'port', 'spawn'])
  // The built files, not the development server.
  expect(launched).toEqual(['npm run start'])
})

it('keeps the current and newest previous snapshot after successful updates', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-update-backups-'))
  try {
    using database = openDatabase(join(dataDir, 'perkos.db'))
    const backups = join(dataDir, 'backups')
    const { snapshot } = backupDatabase(database, dataDir, 'a'.repeat(40))
    // Seed the three snapshots older versions could have left on disk.
    for (const [index, digit] of ['a', 'c', 'b'].entries()) {
      const file = join(backups, `${digit.repeat(40)}.db`)
      if (file !== snapshot) copyFileSync(snapshot, file)
      utimesSync(file, index + 1, index + 1)
    }

    backupDatabase(database, dataDir, 'd'.repeat(40))
    expect(readdirSync(backups).sort()).toEqual(['b', 'd'].map(digit => `${digit.repeat(40)}.db`))
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

it.each(['offline outgoing peer', 'offline incoming peer', 'no peers'])('recovers the rolled-back log with %s', async links => {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-update-restore-'))
  const ctx = new Context()
  const restarted = new Context()
  try {
    await sharedData(ctx, dataDir)
    await ctx.plugin(Log, { dataDir })
    const node = ctx.nodes.self().id
    const before = 'a'.repeat(40)
    const newest = 'b'.repeat(40)
    const recovery = 'rolled-back-abcd.db'
    const backups = join(dataDir, 'backups')
    const older = backupDatabase(ctx.db.database, dataDir, 'c'.repeat(40)).snapshot
    utimesSync(older, 1, 1)
    const newestSnapshot = backupDatabase(ctx.db.database, dataDir, newest).snapshot
    utimesSync(newestSnapshot, 2, 2)
    const discarded = join(backups, recovery)
    const failed = openDatabase(discarded)
    const [missing] = new OpLog(failed, node, transactor(failed)).write('global', 'task', 't1', { name: 'Written before rollback' })
    failed.close()
    writeJson(restoreMarker(dataDir), { discarded, before })
    if (links === 'offline outgoing peer') {
      vi.spyOn(ctx.nodes, 'list').mockReturnValue([{ id: 'peer', name: 'Peer', state: 'offline', url: 'ws://peer', linkedAt: 1, queued: [] }])
    } else if (links === 'offline incoming peer') legacyComputer(dataDir, 'Peer', 'peer')

    await recoverUpdate(ctx, dataDir)
    expect(existsSync(restoreMarker(dataDir))).toBe(false)
    expect(readdirSync(backups).filter(name => name.endsWith('.db')).sort()).toEqual([newest + '.db', recovery])
    const pendingFile = pendingRollbackFile(dataDir)
    if (links === 'no peers') {
      expect(existsSync(pendingFile)).toBe(false)
      expect(ctx.oplog.since('global', {})).toEqual([
        expect.objectContaining({ id: missing!.id, seq: 1, entity: 'update-rollback-gap', field: 'lost' }),
      ])
      expect(ctx.oplog.vector('global')).toEqual({ [node]: 1 })
      return
    }

    expect(ctx.oplog.since('global', {})).toEqual([])
    const { id, scope, seq, lamport, at } = missing!
    expect(JSON.parse(readFileSync(pendingFile, 'utf8'))).toEqual([
      { recovery, before, peers: ['peer'], ops: [{ id, scope, seq, lamport, at }] },
    ])
    await sharedData(restarted, dataDir)
    await recoverUpdate(restarted, dataDir)
    expect(restarted.oplog.since('global', {})).toEqual([])
    expect(restarted.oplog.write('global', 'task', 't2', { name: 'Written after restart' })).toMatchObject([{ seq: 2 }])
    expect(restarted.oplog.vector('global')).toEqual({})
  } finally {
    await restarted.fiber.dispose()
    await ctx.fiber.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
}, 10_000)
