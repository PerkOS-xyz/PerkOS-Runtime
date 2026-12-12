import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { applyBoardEvent } from '../src/shared/board-events'
import { BoardHub } from '../src/main/core/board-hub'
import { Bots } from '../src/main/core/bots'
import { openDatabase, transactor } from '../src/main/core/db'
import { Log } from '../src/main/core/log'
import { OpLog } from '../src/main/core/oplog'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { sharedData } from './shared-data'

let ctx: Context
let dataDir: string

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-board-hub-'))
  ctx = new Context()
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await sharedData(ctx, dataDir)
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'performance'] })
  await ctx.plugin(Projects, { dataDir })
})

afterEach(async () => {
  await ctx.fiber.dispose()
  vi.useRealTimers()
  rmSync(dataDir, { recursive: true, force: true })
})

function makeBoard(taskCount = 850) {
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Board' })
  const scope = `project:${project.id}`
  const cycleId = ctx.projects.currentCycleId(project.id)
  ctx.oplog.writeBatch(scope, Array.from({ length: taskCount }, (_, i) => ({
    entity: 'task', id: `task-${i}`,
    fields: { name: `Task ${i}`, createdAt: i, code: `TASK-${i + 1}`, allocation: `TASK-${i + 1}`, status: 'Backlog', cycleId },
  })))
  return { project, scope }
}

it('loads a 1,000-task board once and audits it three times in 15 minutes of continuous writes', () => {
  const scans = vi.spyOn(ctx.oplog, 'creators')
  const { project, scope } = makeBoard(1_000)
  expect(scans).toHaveBeenCalledExactlyOnceWith(scope, 'task')
  expect(ctx.projects.board(project.id)).toHaveLength(1_000)
  for (let i = 0; i < 1_000; i++) {
    const result = String(i)
    const status = i % 2 === 0 ? 'Backlog' : 'Review'
    ctx.oplog.write(scope, 'task', 'task-0', { result, status })
    expect(ctx.projects.task('task-0')?.result).toBe(result)
    expect(ctx.projects.board(project.id)[0]?.status).toBe(status)
    vi.advanceTimersByTime(900)
    expect(scans).toHaveBeenCalledTimes(1 + Math.floor((i + 1) * 900 / 300_000))
  }
})

it('skips unchanged scope generations between audits and preserves clean snapshots and revisions', () => {
  const scans = vi.spyOn(ctx.oplog, 'creators')
  const { project, scope } = makeBoard(1_000)
  vi.advanceTimersByTime(250)
  const board = ctx.projects.board(project.id)
  const revision = ctx.projects.boardRevision(project.id)
  const snapshot = ctx.projects.publishedBoard(project.id)
  const changed = vi.fn()
  const published = vi.fn()
  ctx.on('board/changed', changed)
  ctx.on('tasks/published', published)
  const generation = ctx.oplog.scopeGeneration(scope)
  ctx.oplog.write('global', 'fixture', 'unrelated', { value: 1 })
  expect(ctx.oplog.scopeGeneration(scope)).toBe(generation)

  vi.advanceTimersByTime(299_749)
  expect(scans).toHaveBeenCalledExactlyOnceWith(scope, 'task')
  vi.advanceTimersByTime(600_001)
  expect(scans.mock.calls).toEqual(Array.from({ length: 4 }, () => [scope, 'task']))
  expect(ctx.projects.boardRevision(project.id)).toBe(revision)
  expect(ctx.projects.board(project.id)).toBe(board)
  expect(ctx.projects.publishedBoard(project.id)).toBe(snapshot)
  expect(changed).not.toHaveBeenCalled()
  expect(published).not.toHaveBeenCalled()
})

it('audits a missed generation after four minutes even if later patches arrive', () => {
  let generation = 0
  const read = vi.fn(() => ({ entries: [], merges: new Map() }))
  const hub = new BoardHub(read, () => generation)
  generation += 1 // The write landed without a patch.
  generation += 1
  hub.markPatched()

  vi.advanceTimersByTime(239_999)
  hub.check()
  expect(read).toHaveBeenCalledTimes(1)
  vi.advanceTimersByTime(1)
  hub.check()
  expect(read).toHaveBeenCalledTimes(2)

  vi.advanceTimersByTime(240_000)
  hub.check()
  expect(read).toHaveBeenCalledTimes(2)
})

it('patches only tasks touched by a remote batch and publishes a coalesced revision', () => {
  const { project, scope } = makeBoard()
  ctx.oplog.write(scope, 'task', 'task-0', { ownerNode: 'peer' })
  const board = () => ctx.projects.board(project.id)
  const untouched = board()[1]
  vi.advanceTimersByTime(250)
  const before = ctx.projects.publishedBoard(project.id)
  const published = vi.fn()
  ctx.on('tasks/published', published)
  const get = vi.spyOn(ctx.oplog, 'get')
  const list = vi.spyOn(ctx.oplog, 'list')
  const database = openDatabase(':memory:')
  try {
    const peer = new OpLog(database, 'peer', transactor(database))
    peer.apply(scope, ctx.oplog.since(scope, {}))
    peer.write(scope, 'task', 'task-0', { agentId: 'one', status: 'Review' })
    peer.write(scope, 'merge-request', 'task-0', { id: 'merge', head: 'head', pr: 'pr', summary: '', state: 'merging', reason: '' })
    ctx.oplog.apply(scope, peer.since(scope, ctx.oplog.vector(scope)))
    expect(ctx.projects.tasks(project.id, { status: 'Review', owner: 'peer', agent: 'one' })).toEqual([board()[0]])
    expect(ctx.projects.tasks(project.id, { status: 'Backlog' })).toHaveLength(849)
    expect(board()[0]?.mergeRequest?.id).toBe('merge')
    expect(board()[1]).toBe(untouched)
    expect(get.mock.calls.filter(([, entity]) => entity === 'task')).toEqual([[scope, 'task', 'task-0']])
    expect(get.mock.calls.filter(([, entity]) => entity === 'merge-request')).toEqual([[scope, 'merge-request', 'task-0']])
    expect(list).not.toHaveBeenCalled()

    ctx.oplog.write(scope, 'task', 'task-0', { status: 'Done', agentId: 'two' })
    expect(ctx.projects.tasks(project.id, { agent: 'one' })).toEqual([])
    expect(ctx.projects.tasks(project.id, { owner: 'peer', agent: 'two', status: 'Done' })).toEqual([board()[0]])
    expect(get.mock.calls.filter(([, entity]) => entity === 'merge-request')).toHaveLength(1)
    vi.advanceTimersByTime(250)
    const [delta, snapshot] = published.mock.calls[0]!
    expect(delta).toMatchObject({ baseRevision: before.revision, revision: before.revision! + 2, changed: [{ id: 'task-0' }] })
    expect(applyBoardEvent(before, delta)).toEqual(snapshot)
    expect(applyBoardEvent({ ...before, revision: before.revision! - 1 }, delta)).toBeUndefined()
  } finally { database.close() }
})

it('repairs missed task and merge-request updates and deletions at the periodic audit', async () => {
  await ctx.plugin(Log, { dataDir })
  const { project, scope } = makeBoard(3)
  const merge = { id: 'merge', head: 'head', pr: 'pr', summary: 'Before', state: 'merging', reason: '' }
  ctx.oplog.write(scope, 'merge-request', 'task-0', merge)
  ctx.oplog.write(scope, 'merge-request', 'task-2', merge)
  vi.advanceTimersByTime(250)
  const before = ctx.projects.publishedBoard(project.id)
  const revision = ctx.projects.boardRevision(project.id)
  const generation = ctx.oplog.scopeGeneration(scope)
  const entry = vi.spyOn(ctx.log, 'write')
  const published = vi.fn()
  const changed = vi.fn()
  ctx.on('tasks/published', published)
  ctx.on('board/changed', changed)
  const outOfBand = new OpLog(ctx.db.database, 'fixture', ctx.db.transaction)
  outOfBand.write(scope, 'task', 'task-0', { name: 'Corrected', status: 'Review' })
  outOfBand.write(scope, 'merge-request', 'task-0', { summary: 'Corrected' })
  const remove = ctx.db.database.prepare('DELETE FROM state WHERE scope = ? AND entity = ? AND entity_id = ?')
  remove.run(scope, 'task', 'task-1')
  remove.run(scope, 'merge-request', 'task-2')
  expect(ctx.oplog.scopeGeneration(scope)).toBe(generation)

  vi.advanceTimersByTime(299_749)
  expect(ctx.projects.task('task-0')?.name).toBe('Task 0')
  expect(ctx.projects.mergeRequest(project.id, 'task-0')?.summary).toBe('Before')
  expect(ctx.projects.task('task-1')).toBeDefined()
  expect(ctx.projects.mergeRequest(project.id, 'task-2')).toBeDefined()
  expect(changed).not.toHaveBeenCalled()

  vi.advanceTimersByTime(1)
  expect(ctx.projects.task('task-0')).toMatchObject({ name: 'Corrected', mergeRequest: { summary: 'Corrected' } })
  expect(ctx.projects.mergeRequest(project.id, 'task-0')?.summary).toBe('Corrected')
  expect(ctx.projects.task('task-1')).toBeUndefined()
  expect(ctx.projects.task('task-2')?.mergeRequest).toBeUndefined()
  expect(ctx.projects.mergeRequest(project.id, 'task-2')).toBeUndefined()
  expect(ctx.projects.tasks(project.id, { status: 'Review' }).map(task => task.id)).toEqual(['task-0'])
  expect(changed).toHaveBeenCalledExactlyOnceWith({ projectId: project.id, revision: revision + 1, changes: expect.arrayContaining([
    { id: 'task-0', topic: 'tasks' }, { id: 'task-1', topic: 'tasks' },
    { id: 'task-0', topic: 'merge-requests' }, { id: 'task-2', topic: 'merge-requests' },
  ]) })
  expect(entry.mock.calls.filter(([, event]) => event === 'board.hub.drift')).toEqual([
    ['warn', 'board.hub.drift', { projectId: project.id, data: { count: 3 } }],
  ])
  vi.advanceTimersByTime(250)
  const [delta, snapshot] = published.mock.calls[0]!
  expect(published).toHaveBeenCalledTimes(1)
  expect(delta.removed).toEqual(['task-1'])
  expect(applyBoardEvent(before, delta)).toEqual(snapshot)
})

it('serves task and project reads from memory and refreshes settings on a project change', () => {
  const { project, scope } = makeBoard()
  const prepare = vi.spyOn(ctx.db.database, 'prepare')
  expect(ctx.projects.task('task-0')).toBe(ctx.projects.task('task-0', project.id))
  expect(ctx.projects.task('missing')).toBeUndefined()
  expect(ctx.projects.project(project.id)).toBe(ctx.projects.list()[0])
  expect(prepare).not.toHaveBeenCalled()

  const before = ctx.projects.project(project.id)
  ctx.oplog.write(scope, 'task', 'task-0', { result: 'Updated' })
  expect(ctx.projects.project(project.id)).toBe(before)
  ctx.oplog.write(scope, 'project', project.id, { autoRun: true })
  prepare.mockClear()
  expect(ctx.projects.project(project.id)?.autoRun).toBe(true)
  expect(ctx.projects.list()[0]?.autoRun).toBe(true)
  expect(prepare).not.toHaveBeenCalled()
})

it('reuses authored Review statements while auditing fresh review history', () => {
  const { project, scope } = makeBoard(2)
  const owner = ctx.nodes.self().id
  ctx.oplog.write(scope, 'task', 'task-0', { ownerNode: owner })
  ctx.oplog.write(scope, 'review', 'review-0', { taskId: 'task-0', nodeId: owner, createdAt: 0, round: 1 })
  ctx.oplog.write(scope, 'review', 'review-0', { state: 'approved', note: 'Initial result', finishedAt: 1 })
  expect(ctx.projects.task('task-0')?.reviews).toMatchObject([{ state: 'approved', note: 'Initial result' }])

  const generation = ctx.oplog.scopeGeneration(scope)
  const writer = new OpLog(ctx.db.database, owner, ctx.db.transaction)
  writer.write(scope, 'review', 'review-0', { state: 'sent back', note: 'Later result', finishedAt: 2 })
  expect(ctx.oplog.scopeGeneration(scope)).toBe(generation)
  const prepare = vi.spyOn(ctx.db.database, 'prepare')
  vi.advanceTimersByTime(300_000)

  expect(ctx.projects.task('task-0')?.reviews).toMatchObject([{ state: 'sent back', note: 'Later result' }])
  expect(prepare.mock.calls.filter(([sql]) => sql.includes('SELECT field, value FROM') && sql.includes('ORDER BY seq'))).toHaveLength(0)
})
