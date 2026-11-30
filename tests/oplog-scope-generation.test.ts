import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApi } from '../src/main/api'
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
  it('patches an 850-task board when applying 300 changes with missing task codes and cycles', async () => {
    const ctx = await core()
    try {
      const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Synced board' })
      const scope = 'project:' + project.id
      const cycleId = ctx.projects.currentCycleId(project.id)
      ctx.oplog.writeBatch(scope, Array.from({ length: 750 }, (_, index) => ({
        entity: 'task', id: 'local-' + index, fields: {
          name: 'Local task', status: 'Backlog', createdAt: index,
          code: 'TASK-' + (index + 1), allocation: 'TASK-' + (index + 1), cycleId,
        },
      })))
      const remote = otherComputer()
      for (let index = 0; index < 100; index++) {
        remote.write(scope, 'task', 'remote-' + index, { name: 'Remote task', status: 'Backlog', createdAt: 750 + index })
      }
      const rebuilt = vi.spyOn(ctx.oplog, 'creators')
      const changed = vi.fn()
      ctx.on('board/changed', changed)
      expect(ctx.oplog.apply(scope, remote.since(scope, {})).applied).toBe(300)
      const board = ctx.projects.board(project.id)
      expect(board).toHaveLength(850)
      expect(board.at(-1)).toMatchObject({ id: 'remote-99', code: 'TASK-850', cycleId })
      expect(rebuilt).not.toHaveBeenCalled()
      const changes = Array.from({ length: 100 }, (_, index) => ({
        topic: 'tasks', id: 'remote-' + index, fields: expect.arrayContaining(['name', 'status', 'createdAt', 'code', 'cycleId']),
      }))
      expect(changed).toHaveBeenCalledExactlyOnceWith({ projectId: project.id, revision: expect.any(Number), changes: expect.arrayContaining(changes) })
      expect(changed.mock.calls[0]?.[0].changes).toHaveLength(100)
    } finally { await ctx.fiber.dispose() }
  })

  it('refreshes only changed reviews and keeps evidence out of board and task reads', async () => {
    const ctx = await core()
    try {
      const a = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'A' })
      const b = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'B' })
      const scope = 'project:' + a.id
      const owner = ctx.nodes.self().id
      const task = (id: string) => ctx.oplog.write(scope, 'task', id, { name: id, status: 'Backlog', createdAt: 1, ownerNode: owner })
      task('one')
      task('two')
      const prompt = 'evidence '.repeat(50_000)
      ctx.oplog.write(scope, 'review', 'r1', { taskId: 'one', nodeId: 'reviewer', createdAt: 1, round: 1, prompt, diff: '+change', alternate: { agentId: 'backup', prompt: 'retry evidence' } })
      ctx.oplog.write(scope, 'review', 'r2', { taskId: 'two', nodeId: owner, createdAt: 2, round: 1, prompt })
      expect(ctx.projects.board(a.id)[0]?.reviews?.[0]).not.toHaveProperty('prompt')
      expect(ctx.projects.board(a.id)[0]?.reviews?.[0]).not.toHaveProperty('alternate')
      expect(ctx.projects.reviewRecord(a.id, 'r1')?.alternate).toEqual({ agentId: 'backup', prompt: 'retry evidence' })
      ctx.projects.board(b.id)
      const list = vi.spyOn(ctx.oplog, 'list')
      const authored = vi.spyOn(ctx.oplog, 'authored')

      ctx.oplog.write('global', 'test', 'global', { value: 1 })
      ctx.oplog.write(scope, 'task', 'one', { name: 'Renamed' })
      ctx.projects.board(a.id)
      ctx.projects.board(b.id)
      expect(ctx.projects.task('one')?.reviews).toHaveLength(1)
      expect(authored).not.toHaveBeenCalled()

      const remote = otherComputer('reviewer')
      remote.write(scope, 'review', 'r1', { state: 'approved', note: 'Looks good' })
      const batch = remote.since(scope, {})
      ctx.oplog.apply(scope, batch)
      expect(ctx.projects.task('one')?.reviews?.[0]).toMatchObject({ state: 'approved', note: 'Looks good' })
      expect(authored.mock.calls.map(([, , id, node, fields]) => [id, node, fields])).toEqual([
        ['r1', owner, 'summary'], ['r1', 'reviewer', 'summary'],
      ])
      authored.mockClear()
      ctx.oplog.apply(scope, batch)
      expect(authored).not.toHaveBeenCalled()

      ctx.oplog.write(scope, 'review', 'r2', { state: 'reviewing' })
      expect(ctx.projects.task('two')?.reviews?.[0]).toMatchObject({ id: 'r2', state: 'reviewing' })
      expect(authored.mock.calls.map(([, , id, node, fields]) => [id, node, fields])).toEqual([
        ['r2', owner, 'summary'],
      ])
      authored.mockClear()

      const { handlers } = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => {} })
      expect(await handlers['tasks.reviewEvidence']!('one', 'r1')).toEqual({ prompt, diff: '+change' })
      expect(authored.mock.calls.map(([, , id, , fields]) => [id, fields])).toEqual([['r1', 'evidence']])

      ctx.oplog.write(scope, 'task', 'one', { ownerNode: 'reviewer' })
      expect(ctx.projects.task('one')?.reviews).toEqual([])
      expect(ctx.projects.task('two')?.reviews).toHaveLength(1)
      ctx.oplog.write(scope, 'task', 'one', { ownerNode: owner })
      expect(ctx.projects.task('one')?.reviews?.[0]).toMatchObject({ id: 'r1', state: 'approved' })
      expect(list.mock.calls.filter(([, entity]) => entity === 'review')).toEqual([])
      ctx.oplog.forget(scope)
      expect(ctx.projects.reviewSummaries(a.id)).toEqual([])
    } finally { await ctx.fiber.dispose() }
  })

  it('refreshes cached timestamps for the changed entity and field', async () => {
    const ctx = await core()
    try {
      const { oplog: log } = ctx
      const remote = otherComputer()
      const scope = 'project:a'
      expect(log.changedAt(scope, 'task')).toEqual(new Map())
      expect(log.changedAt(scope, 'task', 'name')).toEqual(new Map())
      const name = remote.write(scope, 'task', 'one', { name: 'Task' })[0]!
      const priority = remote.write(scope, 'task', 'one', { priority: 'High' })[0]!
      const namedAt = '2026-11-17T10:00:00.000Z'
      const prioritizedAt = '2026-11-17T11:00:00.000Z'
      log.apply(scope, [{ ...name, at: namedAt }, { ...priority, at: prioritizedAt }])
      expect(log.changedAt(scope, 'task')).toEqual(new Map([['one', prioritizedAt]]))
      expect(log.changedAt(scope, 'task', 'name')).toEqual(new Map([['one', namedAt]]))
      log.forget(scope)
      expect(log.changedAt(scope, 'task')).toEqual(new Map())
      expect(log.changedAt(scope, 'task', 'name')).toEqual(new Map())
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
