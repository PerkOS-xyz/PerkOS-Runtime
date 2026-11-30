import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { applyBoardEvent } from '../src/shared/board-events'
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

function makeBoard() {
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Board' })
  const scope = `project:${project.id}`
  const cycleId = ctx.projects.currentCycleId(project.id)
  ctx.oplog.writeBatch(scope, Array.from({ length: 850 }, (_, i) => ({
    entity: 'task', id: `task-${i}`,
    fields: { name: `Task ${i}`, createdAt: i, code: `TASK-${i + 1}`, allocation: `TASK-${i + 1}`, status: 'Backlog', cycleId },
  })))
  return { project, scope }
}

it('reads an 850-task board from the store at most six times during a minute with 1,000 writes', () => {
  const list = vi.spyOn(ctx.oplog, 'list')
  const { project, scope } = makeBoard()
  for (let i = 0; i < 1_000; i++) {
    const result = String(i)
    const status = i % 2 === 0 ? 'Backlog' : 'Review'
    ctx.oplog.write(scope, 'task', 'task-0', { result, status })
    expect(ctx.projects.task('task-0')?.result).toBe(result)
    expect(ctx.projects.board(project.id)[0]?.status).toBe(status)
    if (i < 999) vi.advanceTimersByTime(60)
  }
  expect(list.mock.calls.filter(([, entity, field]) => entity === 'task' && field === undefined)).toHaveLength(6)
  expect(list.mock.calls.filter(([, entity]) => entity === 'merge-request')).toHaveLength(6)
})

it('patches only tasks touched by a remote batch and publishes a coalesced revision', () => {
  const { project, scope } = makeBoard()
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
    peer.write(scope, 'task', 'task-0', { ownerNode: 'peer', agentId: 'one', status: 'Review' })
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

it('checks for drift, fixes the memory copy and journals the affected project', async () => {
  await ctx.plugin(Log, { dataDir })
  const { project, scope } = makeBoard()
  const entry = vi.spyOn(ctx.log, 'write')
  const outOfBand = new OpLog(ctx.db.database, 'fixture', ctx.db.transaction)
  outOfBand.write(scope, 'task', 'task-0', { name: 'Corrected', status: 'Review' })
  expect(ctx.projects.task('task-0')?.name).toBe('Task 0')
  vi.advanceTimersByTime(9_999)
  expect(ctx.projects.task('task-0')?.name).toBe('Task 0')
  vi.advanceTimersByTime(1)
  expect(ctx.projects.task('task-0')?.name).toBe('Corrected')
  expect(ctx.projects.tasks(project.id, { status: 'Review' }).map(task => task.id)).toEqual(['task-0'])
  expect(entry).toHaveBeenCalledWith('warn', 'board.hub.drift', { projectId: project.id, data: { count: 1 } })
  vi.advanceTimersByTime(10_000)
  expect(entry.mock.calls.filter(([, event]) => event === 'board.hub.drift')).toHaveLength(1)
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
