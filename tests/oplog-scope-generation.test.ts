import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { MIGRATIONS, openDatabase, transactor } from '../src/main/core/db'
import { OpLog } from '../src/main/core/oplog'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { Work } from '../src/main/core/work'
import { sharedData } from './shared-data'

let dataDir: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-board-'))
})

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true })
})

async function core(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Work, { github: async () => { throw new Error('Fake GitHub: unexpected call') }, dataDir })
  return ctx
}

/** Another computer's log, to bring its changes in as a sync would. */
function otherComputer(node = 'node-z'): OpLog {
  const database = openDatabase(':memory:', MIGRATIONS)
  return new OpLog(database, node, transactor(database))
}

describe('scope generations and board review caches', () => {
  it('keeps project caches across unrelated writes and invalidates only the changed project', async () => {
    const ctx = await core()
    try {
      const a = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'A' })
      const b = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'B' })
      ctx.projects.board(a.id)
      ctx.projects.board(b.id)
      const list = vi.spyOn(ctx.oplog, 'list')
      const reads = (id: string) => list.mock.calls.filter(([scope, entity]) => scope === 'project:' + id && entity === 'review').length
      ctx.oplog.write('global', 'test', 'global', { value: 1 })
      ctx.projects.board(a.id)
      ctx.projects.board(b.id)
      expect(reads(a.id)).toBe(0)
      expect(reads(b.id)).toBe(0)
      ctx.oplog.write('project:' + a.id, 'test', 'local', { value: 1 })
      ctx.projects.board(a.id)
      ctx.projects.board(b.id)
      expect(reads(a.id)).toBe(1)
      expect(reads(b.id)).toBe(0)
    } finally { await ctx.fiber.dispose() }
  })

  it('bumps only the changed scope for writes, applies, forgets, and ignores no-ops', async () => {
    const ctx = await core()
    const remote = otherComputer()
    try {
      const log = ctx.oplog
      const global = log.generation
      log.write('project:a', 'test', 't', { value: 1 })
      expect(log.generation).toBe(global + 1)
      expect(log.scopeGeneration('project:a')).toBe(1)
      expect(log.scopeGeneration('project:b')).toBe(0)
      log.write('project:a', 'test', 't', { value: 1 })
      expect(log.scopeGeneration('project:a')).toBe(1)
      remote.write('project:b', 'test', 't', { value: 2 })
      const ops = remote.since('project:b', {})
      log.apply('project:b', ops)
      expect(log.scopeGeneration('project:b')).toBe(1)
      log.apply('project:b', ops)
      expect(log.scopeGeneration('project:b')).toBe(1)
      expect(log.scopeGeneration('project:a')).toBe(1)
      log.forget('project:b')
      expect(log.scopeGeneration('project:b')).toBe(2)
    } finally { await ctx.fiber.dispose() }
  })
})
