import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { createApi } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { Db } from '../src/main/core/db'
import { fileBox } from '../src/main/core/file-box'
import { Nodes } from '../src/main/core/nodes'
import { Oplog } from '../src/main/core/oplog'
import { OplogSync } from '../src/main/core/oplog-sync'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Secrets } from '../src/main/core/secrets'
import { RemoteAccess } from '../src/main/remote'

const folders: string[] = []
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-oplog-sync-'))
  folders.push(dir)
  return dir
}

interface Machine { ctx: Context; dataDir: string; remote?: RemoteAccess; port: number }
let nextPort = 4350 + Math.floor(Math.random() * 300)
const machines: Machine[] = []

async function machine(serve: boolean): Promise<Machine> {
  const dataDir = tempDir()
  const ctx = new Context()
  await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
  await ctx.plugin(Nodes, { dataDir, link: { retryMinMs: 40, retryMaxMs: 150, silenceMs: 2000 } })
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Db, { dataDir })
  await ctx.plugin(Oplog)
  await ctx.plugin(OplogSync)
  const made: Machine = { ctx, dataDir, port: nextPort++ }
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
    expect(laptop.ctx.oplog.get(`project:${shared.id}`, 'task', 't1')).toEqual({ name: 'Price the menu', status: 'Backlog' })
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
