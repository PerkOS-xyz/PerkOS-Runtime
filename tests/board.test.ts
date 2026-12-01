import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Task } from '../src/shared/contract'
import { resolveBoardColumn, type BoardColumn } from '../src/shared/board-columns'
import { fit, readTask } from '../src/main/core/board'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { MIGRATIONS, openDatabase, transactor } from '../src/main/core/db'
import { MAX_VALUE, OpLog } from '../src/main/core/oplog'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { Work } from '../src/main/core/work'
import { sharedData } from './shared-data'

it('resolves active columns while legacy rows keep all four lifecycle placements', () => {
  const columns: BoardColumn[] = [
    { id: 'brief', label: 'Plan', kind: 'plan', seat: 'planner' },
    { id: 'make', label: 'Build', kind: 'build', seat: 'builder' },
    { id: 'verify', label: 'Review', kind: 'review', seat: 'reviewer' },
    { id: 'sign-off', label: 'Approve', kind: 'approve' },
    { id: 'complete', label: 'Done', kind: 'done' },
  ]
  const row = (fields: Record<string, unknown>) => readTask('p', 't', { name: 'Change', ...fields })!
  for (const status of ['Backlog', 'In progress', 'Review', 'Done']) {
    const legacy = row({ status })
    expect(resolveBoardColumn(legacy)).toEqual({ columnId: status, kind: 'legacy' })
    expect(legacy).not.toHaveProperty('planning')
    expect(legacy).not.toHaveProperty('reviewApproval')
  }
  const input = { attemptId: 'plan-1', revision: 'input-1', request: 'Request' }
  const accepted = { ...input, state: 'accepted', brief: { prompt: 'Build it', acceptance: 'Check it', files: ['src/main.ts'] } }
  const unsafe = { ...accepted, brief: { ...accepted.brief, files: ['../elsewhere'] } }
  expect(resolveBoardColumn(row({ planning: unsafe }), columns)).toMatchObject({ columnId: 'brief', notice: expect.any(String) })
  expect(resolveBoardColumn(row({ planning: { ...input, state: 'clarification', notice: 'Which file?' } }), columns))
    .toMatchObject({ columnId: 'brief', notice: 'Which file?' })
  expect(resolveBoardColumn(row({ ...accepted.brief, planning: accepted }), columns).columnId).toBe('make')
  expect(resolveBoardColumn(row({ ...accepted.brief, prompt: 'Changed request', planning: accepted }), columns))
    .toMatchObject({ columnId: 'brief', notice: expect.any(String) })
  expect(resolveBoardColumn(row({}), columns.slice(1)).columnId).toBe('make')
  expect(resolveBoardColumn(row({ status: 'In progress' }), columns).columnId).toBe('make')
  expect(resolveBoardColumn(row({ status: 'Done' }), columns).columnId).toBe('complete')

  const approval = { reviewId: 'review-1', source: 'submission', tree: 'tree', at: 3 }
  const review = { id: approval.reviewId, source: approval.source, tree: approval.tree, state: 'approved', finishedAt: 3 } as NonNullable<Task['reviews']>[number]
  const awaiting = row({ status: 'Review', statusAt: 2, reviewTree: 'tree', reviewApproval: approval })
  expect(resolveBoardColumn(awaiting, columns).columnId).toBe('verify')
  expect(resolveBoardColumn({ ...awaiting, reviews: [review] }, columns).columnId).toBe('sign-off')
  expect(resolveBoardColumn({ ...awaiting, reviews: [review], editedAt: 4 }, columns).columnId).toBe('verify')
  expect(resolveBoardColumn({ ...awaiting, reviews: [review], reviewTree: 'replaced' }, columns).columnId).toBe('verify')
  expect(row({ reviewApproval: { ...approval, at: '3' } })).not.toHaveProperty('reviewApproval')
})

let dataDir: string

it('reads the first 20 valid outside waits from the shared record', () => {
  const statuses = ['Backlog', 'In progress', 'Review', 'Done', 'unknown']
  const waits = Array.from({ length: 21 }, (_, index) => ({
    projectId: 'api', taskId: String(index), label: `PerkOS API TASK-${index}`,
    status: statuses[index % statuses.length],
  }))
  const first = waits[0]!
  const broken = [null, 'api', [], { ...first, projectId: 1 }, { ...first, taskId: null },
    { ...first, label: undefined }, { ...first, status: 'Queued' }]
  expect(readTask('p', 't', { name: 'Task', outsideWaits: [...broken, ...waits] })?.outsideWaits)
    .toEqual(waits.slice(0, 20))
  expect(readTask('p', 't', { name: 'Task', outsideWaits: broken })).not.toHaveProperty('outsideWaits')
  expect(readTask('p', 't', { name: 'Task', outsideWaits: first })).not.toHaveProperty('outsideWaits')
})

it('reads distinct valid task files in order, including scopes over 30 files', () => {
  const paths = ['a'.repeat(300), ...Array.from({ length: 30 }, (_, index) => `src/file-${index}.ts`)]
  const files = ['', null, 1, {}, '   ', 'b'.repeat(301), paths[0], ...paths]
  expect(readTask('p', 't', { name: 'Task', files })?.files).toEqual(paths)
  expect(readTask('p', 't', { name: 'Task', files: [null, 1, ''] })).not.toHaveProperty('files')
  expect(readTask('p', 't', { name: 'Task', files: 'src/file.ts' })).not.toHaveProperty('files')
})

it('reads proof tree identity and failed file lists together', () => {
  const proof = { label: 'Tests', status: 'failed', at: 1, tree: 'a'.repeat(40), ownFailedFiles: [], untouchedFailedFiles: ['tests/existing.test.ts'] }
  expect(readTask('p', 't', { name: 'Task', proof: [proof] })?.proof).toEqual([proof])
  const stopped = { label: 'Tests', status: 'skipped', timedOut: true, note: 'Stopped after 20 minutes', at: 1 }
  expect(readTask('p', 't', { name: 'Task', proof: [stopped] })?.proof).toEqual([stopped])
  expect(readTask('p', 't', { name: 'Task', proof: [{ ...proof, tree: 'invalid', ownFailedFiles: [1], untouchedFailedFiles: null }] })?.proof).toEqual([{ label: 'Tests', status: 'failed', at: 1 }])
})

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-board-'))
})

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true })
})

async function core(dataDirForComputer = dataDir): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir: dataDirForComputer })
  await ctx.plugin(Bots, { dataDir: dataDirForComputer })
  await ctx.plugin(Chats, { dataDir: dataDirForComputer })
  await sharedData(ctx, dataDirForComputer)
  await ctx.plugin(Projects, { dataDir: dataDirForComputer })
  await ctx.plugin(Work, { github: async () => { throw new Error('Fake GitHub: unexpected call') }, dataDir: dataDirForComputer })
  return ctx
}

/** Another computer's log, to bring its changes in as a sync would. */
function otherComputer(node = 'node-z'): OpLog {
  const database = openDatabase(':memory:', MIGRATIONS)
  return new OpLog(database, node, transactor(database))
}

describe('the board in the shared change log', () => {
  it('shares routine creation, edits, and removal across computers', async () => {
    const ctx = await core()
    const other = await core(mkdtempSync(join(dataDir, 'other-')))
    try {
      const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Launch day' })
      other.projects.adopt(project)
      const scope = `project:${project.id}`
      const sync = (from = ctx, to = other) => to.oplog.apply(scope, from.oplog.since(scope, to.oplog.vector(scope)))
      const routine = ctx.projects.saveRoutine({
        projectId: project.id, name: 'Check launch', prompt: 'Read the launch log',
        agentId: 'agent', ownerNode: ctx.nodes.self().id, every: { kind: 'hours', hours: 2 }, enabled: true,
      })
      sync()
      expect(other.projects.routines(project.id)).toEqual([routine])
      const edited = other.projects.saveRoutine({ ...routine, enabled: false })
      sync(other, ctx)
      expect(ctx.projects.routines(project.id)).toEqual([{ ...routine, enabled: false }])
      expect(edited.createdAt).toBe(routine.createdAt)
      ctx.projects.removeRoutine(project.id, routine.id)
      sync()
      expect(ctx.projects.routines(project.id)).toEqual([])
      expect(other.projects.routines(project.id)).toEqual([])
    } finally {
      await other.fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('shares task files when created, updated, and cleared', async () => {
    const ctx = await core()
    const other = await core(mkdtempSync(join(dataDir, 'other-')))
    try {
      const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Launch day' })
      const scope = `project:${project.id}`
      other.projects.adopt(project)
      const sync = () => other.oplog.apply(scope, ctx.oplog.since(scope, other.oplog.vector(scope)))

      const files = ['src/sign.ts', 'tests/sign.test.ts']
      const task = ctx.projects.createTask({ projectId: project.id, name: 'Write the sign', files })
      expect(task.files).toEqual(files)
      sync()
      expect(other.projects.task(task.id)?.files).toEqual(files)

      const updatedFiles = ['src/new-sign.ts']
      expect(ctx.projects.updateTask(task.id, { files: updatedFiles }).files).toEqual(updatedFiles)
      expect(ctx.projects.updateTask(task.id, { priority: 'High' }).files).toEqual(updatedFiles)
      sync()
      expect(other.projects.task(task.id)?.files).toEqual(updatedFiles)

      expect(ctx.projects.updateTask(task.id, { files: [] })).not.toHaveProperty('files')
      sync()
      expect(other.projects.task(task.id)).not.toHaveProperty('files')
    } finally {
      await other.fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('shares the project router and clearing it with the other computers', async () => {
    const ctx = await core()
    const other = await core(mkdtempSync(join(dataDir, 'other-')))
    try {
      const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Launch day' })
      const scope = `project:${project.id}`
      other.projects.adopt(project)
      const { id: nodeId, name } = ctx.nodes.self()
      const router = { nodeId, name, moves: false }
      expect(other.nodes.self().id).not.toBe(nodeId)

      const changes: unknown[] = []
      ctx.on('projects/changed', projects => { changes.push(projects.find(item => item.id === project.id)?.router) })
      const sync = () => other.oplog.apply(scope, ctx.oplog.since(scope, other.oplog.vector(scope)))

      expect(ctx.projects.setRouter(project.id, router).router).toEqual(router)
      sync()
      expect(other.projects.router(project.id)).toEqual(router)
      expect(other.projects.list().find(item => item.id === project.id)?.router).toEqual(router)

      expect(ctx.projects.setRouter(project.id, null)).not.toHaveProperty('router')
      sync()
      expect(other.projects.project(project.id)).not.toHaveProperty('router')
      expect(changes).toEqual([router, undefined])
    } finally {
      await other.fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('moves the boards kept in tasks.json into the log once, and keeps the file as a copy', async () => {
    writeFileSync(join(dataDir, 'bots.json'), JSON.stringify([
      { id: 'a', name: 'Sparky', role: 'assistant', avatar: 'sparky', runtime: 'free', model: '', instructions: '', createdAt: 1 },
      { id: 'b', name: 'Scout', role: 'researcher', avatar: 2, runtime: 'free', model: '', instructions: '', createdAt: 2 },
    ]))
    writeFileSync(join(dataDir, 'projects.json'), JSON.stringify([{ id: 'p1', orgId: 'org', name: 'Launch day', goal: '', createdAt: 1 }]))
    writeFileSync(join(dataDir, 'tasks.json'), JSON.stringify([
      { id: 't1', projectId: 'p1', name: 'Draft the menu', prompt: 'Two pages', status: 'Review', priority: 'High', agentId: 'b', result: 'Menu v1', createdAt: 10, updatedAt: 20 },
      { id: 't2', projectId: 'p1', name: 'Call the bakery', status: 'Backlog', priority: 'Low', createdAt: 11 },
      { id: 'broken' },
    ]))
    const ctx = await core()
    const self = ctx.nodes.self()
    const board = ctx.projects.board('p1')
    expect(board.map(task => task.id)).toEqual(['t1', 't2'])
    expect(board[0]).toMatchObject({ name: 'Draft the menu', prompt: 'Two pages', status: 'Review', priority: 'High', agentId: 'b', agentName: 'Scout', ownerNode: self.id, ownerName: self.name, result: 'Menu v1', createdAt: 10 })
    expect(board[1]?.ownerNode).toBeUndefined()
    expect(existsSync(join(dataDir, 'tasks.json'))).toBe(false)
    expect(existsSync(join(dataDir, 'tasks.imported.json'))).toBe(true)
    const vector = ctx.oplog.vector('project:p1')
    await ctx.fiber.dispose()

    // The next start reads the board from the log, and writes nothing again.
    const again = await core()
    expect(again.projects.publishedBoard('p1').tasks.map(task => task.id)).toEqual(['t1', 't2'])
    expect(again.projects.board('p1').map(task => task.name)).toEqual(['Draft the menu', 'Call the bakery'])
    expect(again.oplog.vector('project:p1')).toEqual(vector)
    await again.fiber.dispose()
  })

  it('leaves the run to the computer that does the task, and the plan and the verdict to the person anywhere', async () => {
    const ctx = await core()
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Launch day' })
    const scope = `project:${project.id}`
    const changed = vi.fn()
    ctx.on('board/changed', notice => {
      if (notice.projectId === project.id) changed(notice)
    })

    // A task the kitchen computer's agent does arrives from there.
    const kitchen = otherComputer()
    kitchen.write(scope, 'task', 't9', { name: 'Price the menu', status: 'Backlog', priority: 'Medium', agentId: 'chef', agentName: 'Chef', ownerNode: 'node-z', ownerName: 'Kitchen Mac', createdAt: 5 })
    ctx.oplog.apply(scope, kitchen.since(scope, {}))
    expect(changed).toHaveBeenCalledExactlyOnceWith({ projectId: project.id, revision: expect.any(Number),
      changes: [{ topic: 'tasks', id: 't9', fields: expect.arrayContaining(['name', 'status']) }] })
    expect(ctx.projects.board(project.id).map(task => task.name)).toEqual(['Price the menu'])
    const task = ctx.projects.task('t9') as Task
    expect(ctx.projects.owns(task)).toBe(false)
    expect(() => ctx.projects.record('t9', { result: 'Prices' })).toThrow('Kitchen Mac does this task, so only it records the work.')
    expect(() => ctx.work.start('t9')).toThrow('Kitchen Mac does this task. Start it there.')

    // The person changes the plan and gives the verdict from here.
    expect(ctx.projects.updateTask('t9', { priority: 'High', acceptance: 'Every dish has a price.' })).toMatchObject({ priority: 'High', acceptance: 'Every dish has a price.', agentName: 'Chef', ownerNode: 'node-z' })
    expect((await ctx.work.approve('t9')).status).toBe('Done')

    // Deleting it leaves a mark that reaches the kitchen too.
    ctx.projects.removeTask('t9')
    expect(ctx.projects.task('t9')).toBeUndefined()
    expect(ctx.projects.board(project.id)).toEqual([])
    kitchen.apply(scope, ctx.oplog.since(scope, kitchen.vector(scope)))
    expect(kitchen.get(scope, 'task', 't9')).toMatchObject({ deleted: true, status: 'Done', priority: 'High' })
    await ctx.fiber.dispose()
  })

  it('shares the merge group recorded and cleared by the task owner', async () => {
    const ctx = await core()
    const other = await core(mkdtempSync(join(dataDir, 'other-')))
    try {
      const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Launch day' })
      const scope = `project:${project.id}`
      other.projects.adopt(project)
      const nodeId = ctx.nodes.self().id
      const task = ctx.projects.createTask({ projectId: project.id, name: 'Write the sign', ownerNode: nodeId })
      const mergeGroup = {
        base: 'a'.repeat(40), heads: ['b'.repeat(40), 'c'.repeat(40)], tree: 'd'.repeat(40),
        passed: true, at: 123, nodeId,
      }
      const sync = () => other.oplog.apply(scope, ctx.oplog.since(scope, other.oplog.vector(scope)))

      expect(ctx.projects.record(task.id, { mergeGroup }).mergeGroup).toEqual(mergeGroup)
      sync()
      expect(other.projects.task(task.id)?.mergeGroup).toEqual(mergeGroup)

      expect(ctx.projects.record(task.id, { mergeGroup: null })).not.toHaveProperty('mergeGroup')
      sync()
      expect(other.projects.task(task.id)).not.toHaveProperty('mergeGroup')
      expect(readTask(project.id, task.id, { name: task.name, mergeGroup: { ...mergeGroup, heads: [] } }))
        .not.toHaveProperty('mergeGroup')
    } finally {
      await other.fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('marks a task changed on two computers at once, and settles it with the value the person picks', async () => {
    const ctx = await core()
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Launch day' })
    const scope = `project:${project.id}`
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Write the sign' })
    const kitchen = otherComputer()
    kitchen.apply(scope, ctx.oplog.since(scope, {}))
    ctx.projects.updateTask(task.id, { priority: 'High' })
    kitchen.write(scope, 'task', task.id, { priority: 'Low' })
    ctx.oplog.apply(scope, kitchen.since(scope, ctx.oplog.vector(scope)))

    const [conflict] = ctx.projects.board(project.id)[0]?.conflicts ?? []
    expect(conflict?.field).toBe('priority')
    expect([conflict?.kept, conflict?.other].sort()).toEqual(['High', 'Low'])
    expect(ctx.projects.task(task.id)?.priority).toBe(conflict?.kept)

    const settled = ctx.projects.resolve(task.id, conflict?.id ?? '', 'other')
    expect(settled.priority).toBe(conflict?.other)
    expect(settled.conflicts).toBeUndefined()
    expect(() => ctx.projects.resolve(task.id, conflict?.id ?? '', 'kept')).toThrow('already settled')
    await ctx.fiber.dispose()
  })

  it('cuts a long result so it fits in one change', async () => {
    const quotes = '"'.repeat(45_000)
    expect(JSON.stringify(fit(quotes)).length).toBeLessThanOrEqual(MAX_VALUE)
    expect(fit('short')).toBe('short')
    const ctx = await core()
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Launch day' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Write the sign' })
    const result = ctx.projects.record(task.id, { status: 'Review', result: quotes }).result ?? ''
    expect(result.length).toBeGreaterThan(20_000)
    expect(result.length).toBeLessThan(quotes.length)
    await ctx.fiber.dispose()
  })
})

it('converges when two computers close the same cycle offline', async () => {
  const ctx = await core()
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Cycles' })
  const scope = `project:${project.id}`
  const done = ctx.projects.createTask({ projectId: project.id, name: 'Finished', status: 'Done' })
  const pending = ctx.projects.createTask({ projectId: project.id, name: 'Next' })
  const other = otherComputer()
  other.apply(scope, ctx.oplog.since(scope, {}))
  const first = `${project.id}:cycle:1`
  const next = `${project.id}:cycle:2`
  ctx.projects.closeCycle(project.id, first)
  other.write(scope, 'cycle', first, { closedAt: Date.now() + 1 })
  other.write(scope, 'cycle', next, { number: 2, startedAt: Date.now() + 1 })
  other.write(scope, 'project', project.id, { currentCycleId: next })
  other.write(scope, 'task', pending.id, { cycleId: next })
  ctx.oplog.apply(scope, other.since(scope, ctx.oplog.vector(scope)))
  other.apply(scope, ctx.oplog.since(scope, other.vector(scope)))
  expect(ctx.projects.project(project.id)?.cycles).toHaveLength(2)
  for (const entity of ['cycle', 'task', 'project']) expect(ctx.oplog.list(scope, entity)).toEqual(other.list(scope, entity))
  expect(ctx.projects.task(done.id)?.cycleId).toBe(first)
  expect(ctx.projects.task(pending.id)?.cycleId).toBe(next)
  await ctx.fiber.dispose()
})


it('pins personal assignments, preserves edits and rebalancing, and honors explicit overrides', async () => {
  const ctx = await core()
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Pins' })
    const a = ctx.bots.create({ name: 'First', role: 'developer', runtime: 'free', model: '', instructions: '' })
    const b = ctx.bots.create({ name: 'Second', role: 'developer', runtime: 'free', model: '', instructions: '' })
    const nodeId = ctx.nodes.self().id
    const person = { kind: 'person' } as const
    const coordinator = { kind: 'coordinator', name: 'Planner' } as const
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Pinned', agentId: a.id }, person)
    expect(task.pin).toEqual({ nodeId, agentId: a.id })
    expect(ctx.projects.updateTask(task.id, { name: 'Renamed', prompt: 'Text' }).pin).toEqual(task.pin)
    expect(ctx.projects.reassign(task.id, { ownerNode: nodeId, ownerName: 'Here', agentId: b.id, agentName: b.name }).pin).toEqual(task.pin)
    expect(ctx.projects.updateTask(task.id, { agentId: a.id }, coordinator).pin).toBeUndefined()
    expect(ctx.projects.updateTask(task.id, { pin: true }, coordinator).pin).toEqual({ nodeId, agentId: a.id })
    expect(ctx.projects.updateTask(task.id, { agentId: b.id, pin: false }, person).pin).toBeUndefined()
    expect(ctx.projects.updateTask(task.id, { pin: true }).pin).toEqual({ nodeId, agentId: b.id })
    expect(ctx.projects.updateTask(task.id, { pin: false }).pin).toBeUndefined()
    expect(ctx.projects.updateTask(task.id, { agentId: a.id }, person).pin).toEqual({ nodeId, agentId: a.id })
    expect(ctx.projects.updateTask(task.id, { agentId: b.id }, { kind: 'sparky' }).pin).toBeUndefined()
    expect(ctx.projects.createTask({ projectId: project.id, name: 'Computer', ownerNode: nodeId }, { kind: 'computer', nodeId: 'remote', for: person }).pin).toEqual({ nodeId })
    expect(ctx.projects.createTask({ projectId: project.id, name: 'Program', agentId: a.id }, coordinator).pin).toBeUndefined()
    expect(() => ctx.projects.createTask({ projectId: project.id, name: 'Empty', pin: true })).toThrow('Give the task an agent or a computer before pinning it.')
    expect(ctx.projects.createTask({ projectId: project.id, name: 'Explicit', agentId: a.id, pin: true }, coordinator).pin).toEqual({ nodeId, agentId: a.id })
  } finally { await ctx.fiber.dispose() }
})


it('reads legacy tasks without a pin and validates a shared pin', () => {
  expect(readTask('p', 'old', { name: 'Old' })?.pin).toBeUndefined()
  expect(readTask('p', 'bad', { name: 'Bad', pin: { nodeId: 1 } })?.pin).toBeUndefined()
  expect(readTask('p', 'new', { name: 'New', pin: { nodeId: 'computer', agentId: 'agent' } })?.pin).toEqual({ nodeId: 'computer', agentId: 'agent' })
})
