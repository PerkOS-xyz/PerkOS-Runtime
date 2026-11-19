import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Roster } from '../src/main/core/roster'
import { Runtimes } from '../src/main/core/runtimes'
import type { BotRuntime } from '../src/main/core/runtime'
import { Work } from '../src/main/core/work'
import * as builtin from '../src/main/plugins/runtime-builtin'
import { sharedData } from './shared-data'

const machines: Array<{ ctx: Context; dir: string }> = []
it('relays draining status through the roster and clears it after an update', async () => {
  const { ctx: owner } = await machine()
  const { ctx: peer } = await machine()
  await owner.plugin(Roster)
  await peer.plugin(Roster)
  const sync = () => owner.oplog.apply('global', peer.oplog.since('global', owner.oplog.vector('global')))
  peer.nodes.version = { updateDraining: true, version: '0.1.1234' }
  peer.nodes.publishVersion()
  await peer.roster.announce()
  sync()
  expect(owner.roster.list().find(node => node.nodeId === peer.nodes.self().id)).toMatchObject({ updateDraining: true, version: '0.1.1234' })
  peer.nodes.version = {}
  peer.nodes.publishVersion()
  await peer.roster.announce()
  sync()
  expect(owner.roster.list().find(node => node.nodeId === peer.nodes.self().id)).toHaveProperty('updateDraining', false)
})
afterEach(async () => {
  vi.restoreAllMocks()
  for (const { ctx, dir } of machines.splice(0)) {
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

async function machine() {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-roster-'))
  const ctx = new Context()
  machines.push({ ctx, dir })
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir: dir })
  await ctx.plugin(Bots, { dataDir: dir })
  await ctx.plugin(Chats, { dataDir: dir })
  await sharedData(ctx, dir)
  await ctx.plugin(Projects, { dataDir: dir })
  await ctx.plugin(Work, { dataDir: dir, github: async () => { throw new Error('Unexpected GitHub call') } })
  return { ctx, dir }
}

it('writes identical announces once and writes an added or renamed agent once', async () => {
  const { ctx } = await machine()
  const write = vi.spyOn(ctx.oplog, 'write')
  await ctx.plugin(Roster)
  await ctx.roster.announce()
  expect(write).toHaveBeenCalledTimes(2)
  const bot = ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'builtin', model: '', instructions: '' })
  await ctx.roster.announce()
  expect(write).toHaveBeenCalledTimes(3)
  ctx.bots.update(bot.id, { name: 'Renamed' })
  await ctx.roster.announce()
  expect(write).toHaveBeenCalledTimes(4)
})

it('uses a relayed version only after receiving it during this run and while its computer is in reach', async () => {
  const { ctx: owner } = await machine()
  const { ctx: peer } = await machine()
  const peerId = peer.nodes.self().id
  const reachable = vi.spyOn(owner.nodes, 'reachable').mockReturnValue(new Set(['relay']))
  owner.oplog.write('global', 'node', 'relay', { name: 'Relay', reachable: [peerId] })
  await peer.plugin(Roster)
  const sync = () => owner.oplog.apply('global', peer.oplog.since('global', owner.oplog.vector('global')))
  sync()
  await owner.plugin(Roster)
  expect(owner.roster.reviewReachable().has(peerId)).toBe(true)
  await expect(owner.nodes.supportsLargeReviewDiffs(peerId)).resolves.toBe(false)

  // Touching the same field on behalf of another computer cannot revive its announcement from disk.
  owner.oplog.write('global', 'node', peerId, { computer: { session: 'foreign', largeReviewDiffs: true } })
  expect(owner.roster.supportsLargeReviewDiffs(peerId)).toBe(false)

  // The restarting owner announces itself. The peer responds even though its version stayed the same.
  peer.oplog.apply('global', owner.oplog.since('global', peer.oplog.vector('global')))
  sync()
  await expect(owner.nodes.supportsLargeReviewDiffs(peerId)).resolves.toBe(true)
  reachable.mockReturnValue(new Set())
  await expect(owner.nodes.supportsLargeReviewDiffs(peerId)).resolves.toBe(false)
})

it('serializes both publishes identically for a reviewer with a business and context window', async () => {
  const { ctx } = await machine()
  const org = ctx.orgs.create('Business')
  const bot = ctx.bots.create({ name: 'Reviewer', role: 'reviewer', runtime: 'builtin', model: '', instructions: '', orgId: org.id })
  const runtime: BotRuntime = {
    id: 'test',
    contextWindow: () => 8192,
    status: async () => ({ id: 'test', label: 'Test', where: 'Local', local: true, state: 'ready', detail: '', models: ['test'], defaultModel: 'test', actions: [] }),
    async *chat() {},
  }
  vi.spyOn(ctx.chats, 'pick').mockResolvedValue({ runtime, status: await runtime.status(), model: 'test' })
  await ctx.plugin(Roster)
  await ctx.roster.announce()
  const stringify = vi.spyOn(JSON, 'stringify')
  const write = vi.spyOn(ctx.oplog, 'write')
  await ctx.roster.announce()
  const lists = stringify.mock.calls.flatMap(([value]) => {
    if (typeof value !== 'object' || value === null || !('agents' in value)) return []
    return [(value as { agents: unknown }).agents]
  })
  stringify.mockRestore()
  expect(lists).toHaveLength(2)
  expect(JSON.stringify(lists[0])).toBe(JSON.stringify(lists[1]))
  expect(lists[0]).toEqual(expect.arrayContaining([expect.objectContaining({ id: bot.id, business: org.name, contextWindow: 8192 })]))
  expect(write).not.toHaveBeenCalled()
})

it('does not announce or write the roster for a sub-GB free disk refresh', async () => {
  const { ctx, dir } = await machine()
  let freeDisk = 500.1e9
  await ctx.plugin(builtin, { dataDir: dir, computer: () => ({ platform: 'darwin', arch: 'arm64', memory: 32 * 1024 ** 3, freeDisk }) })
  await ctx.runtimes.refresh()
  await ctx.plugin(Roster)
  await ctx.roster.announce()
  const announce = vi.spyOn(ctx.roster, 'announce')
  const write = vi.spyOn(ctx.oplog, 'write')
  const changed = vi.fn()
  ctx.on('runtimes/changed', changed)
  freeDisk = 500.4e9
  await ctx.runtimes.refresh()
  expect(ctx.runtimes.known()[0]?.builtin?.computer.freeDiskGb).toBe(500)
  expect(changed).not.toHaveBeenCalled()
  expect(announce).not.toHaveBeenCalled()
  expect(write).not.toHaveBeenCalled()
})
