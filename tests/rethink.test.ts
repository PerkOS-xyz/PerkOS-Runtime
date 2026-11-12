import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { waitingFor } from '../src/shared/tasks'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Coordinator, readRethink } from '../src/main/core/coordinator'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Roster } from '../src/main/core/roster'
import { Runtimes } from '../src/main/core/runtimes'
import type { BotRuntime } from '../src/main/core/runtime'
import { Work } from '../src/main/core/work'
import * as mergePolicy from '../src/main/core/reviewer-merge'
import { sharedData } from './shared-data'

const machines: Array<{ ctx: Context; dir: string }> = []
let verdict = 'Add the missing test.\nVERDICT: send back'
afterEach(async () => {
  vi.restoreAllMocks()
  for (const { ctx, dir } of machines.splice(0)) { await ctx.fiber.dispose(); rmSync(dir, { recursive: true, force: true }) }
  verdict = 'Add the missing test.\nVERDICT: send back'
})

async function machine(): Promise<Context> {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-rethink-'))
  vi.spyOn(mergePolicy, 'reviewedTree').mockResolvedValue('review-tree')
  const ctx = new Context()
  machines.push({ ctx, dir })
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir: dir })
  await ctx.plugin(Bots, { dataDir: dir })
  await ctx.plugin(Chats, { dataDir: dir })
  await sharedData(ctx, dir)
  await ctx.plugin(Projects, { dataDir: dir })
  await ctx.plugin(Work, { dataDir: dir, github: async () => { throw new Error('Fake GitHub: unexpected call') } })
  await ctx.plugin(Roster)
  await ctx.plugin(Coordinator)
  for (const id of ['ollama', 'builtin']) {
    const runtime: BotRuntime = {
      id,
      status: async () => ({ id, label: id, where: 'Test', local: true, state: 'ready', detail: '', models: ['m'], defaultModel: 'm', actions: [] }),
      async *chat(request) { yield { type: 'text', delta: request.reviewOnly ? verdict : 'Author result' } },
    }
    ctx.effect(() => ctx.runtimes.add(runtime))
  }
  return ctx
}

function board(ctx: Context) {
  ctx.bots.create({ name: 'Sparky', role: 'coordinator', runtime: 'builtin', model: '', instructions: '' })
  const author = ctx.bots.create({ name: 'Author', role: 'builder', runtime: 'ollama', model: '', instructions: '' })
  ctx.bots.create({ name: 'Reviewer', role: 'reviewer', runtime: 'builtin', model: '', instructions: '' })
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Project', goal: '' })
  ctx.projects.setReview(project.id, 'reviewer')
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Change', prompt: 'Do the change', acceptance: 'Screenshots at three widths and tests pass', agentId: author.id, ownerNode: ctx.nodes.self().id })
  return { project, task, author }
}

it('reads each decision Sparky can make and rejects the rest', () => {
  expect(readRethink('```json\n{"action":"rewrite","prompt":"Do it","acceptance":"Tests pass","note":"Dropped the screenshots."}\n```')).toEqual({ action: 'rewrite', prompt: 'Do it', acceptance: 'Tests pass', note: 'Dropped the screenshots.' })
  expect(readRethink('{"action":"split","tasks":[{"name":"A","prompt":"a","acceptance":"x"},{"name":"B","prompt":"b","acceptance":"y"}],"note":"Too big."}')?.action).toBe('split')
  expect(readRethink('{"action":"split","tasks":[{"name":"A","prompt":"a","acceptance":"x"}],"note":"One part."}')).toBeUndefined()
  expect(readRethink('{"action":"reassign","agent":"Codex","computer":"Mac Studio","note":"Fits better."}')).toEqual({ action: 'reassign', agent: 'Codex', computer: 'Mac Studio', note: 'Fits better.' })
  expect(readRethink('{"action":"ask","question":"Which account?"}')).toEqual({ action: 'ask', question: 'Which account?' })
  expect(readRethink('{"action":"continue"}')).toEqual({ action: 'continue' })
  expect(readRethink('{"action":"rewrite","prompt":"Do it","note":"No done when."}')).toBeUndefined()
  expect(readRethink('Sure, I will rewrite it.')).toBeUndefined()
})

it('rethinks a task at the second send-back, once, and rewrites what the tools cannot make', async () => {
  const ctx = await machine(); const { project, task } = board(ctx)
  const consult = vi.spyOn(ctx.work, 'consult').mockResolvedValue('{"action":"rewrite","prompt":"Do the change","acceptance":"Tests pass","note":"Agents cannot attach screenshots, so the proof is the tests."}')
  const sendBack = vi.spyOn(ctx.work, 'sendBack').mockImplementation(() => undefined)
  ctx.projects.record(task.id, { status: 'Review', result: 'Result', reviewRounds: 1 })
  await expect.poll(() => sendBack.mock.calls.length).toBe(1)
  expect(consult).toHaveBeenCalledTimes(1)
  expect(ctx.projects.task(task.id)?.acceptance).toBe('Tests pass')
  expect(sendBack.mock.calls[0]![1]).toContain('Sparky changed the task: Agents cannot attach screenshots')
  expect(ctx.coordinator.messages(project.id).some(message => message.ok === true && message.answer?.startsWith('Sparky changed Change'))).toBe(true)
  // A later second round on the same task is not rethought again.
  expect(await ctx.coordinator.rethink(task.id, 'Again.')).toBe(false)
  expect(consult).toHaveBeenCalledTimes(1)
})

it('splits a task into smaller ones in order and holds the original', async () => {
  const ctx = await machine(); const { project, task } = board(ctx)
  vi.spyOn(ctx.work, 'consult').mockResolvedValue('{"action":"split","tasks":[{"name":"Part one","prompt":"First half","acceptance":"Tests pass"},{"name":"Part two","prompt":"Second half","acceptance":"Tests pass"}],"note":"The reviewer says it is only half done."}')
  ctx.projects.record(task.id, { status: 'Review', result: 'Result' })
  expect(await ctx.coordinator.rethink(task.id, 'Only half done.')).toBe(true)
  const parts = ctx.projects.board(project.id).filter(each => each.name.startsWith('Part'))
  expect(parts.map(each => each.name)).toEqual(['Part one', 'Part two'])
  expect(parts[1]!.parents).toEqual([parts[0]!.id])
  expect(ctx.projects.task(task.id)).toMatchObject({ status: 'Backlog', dispatchState: 'held', error: expect.stringContaining('Split by Sparky into') })
})

it('asks Sparky for parts that change code, never for a part that only verifies or gathers proof', async () => {
  const ctx = await machine(); const { task } = board(ctx)
  const consult = vi.spyOn(ctx.work, 'consult').mockResolvedValue('{"action":"continue"}')
  ctx.projects.record(task.id, { status: 'Review', result: 'Result' })
  await ctx.coordinator.rethink(task.id, 'The result says 1,043 passed and the proof says 1,047.')
  const prompt = consult.mock.calls[0]![0]
  expect(prompt).toContain('Each one must change code and stand on its own for review.')
  expect(prompt).toContain('Never make a task that only verifies, tests, documents or gathers proof')
  expect(prompt).toContain('Do not split or rewrite because the result gives other test numbers than the proof')
})

it('finishes a split task once its parts are done, so what waited for it starts', async () => {
  const ctx = await machine(); const { project, task } = board(ctx)
  const later = ctx.projects.createTask({ projectId: project.id, name: 'Later', prompt: 'x', parents: [task.id], ownerNode: ctx.nodes.self().id })
  vi.spyOn(ctx.work, 'consult').mockResolvedValue('{"action":"split","tasks":[{"name":"Part one","prompt":"First half","acceptance":"Tests pass"},{"name":"Part two","prompt":"Second half","acceptance":"Tests pass"}],"note":"Too big."}')
  ctx.projects.record(task.id, { status: 'Review', result: 'Result' })
  expect(await ctx.coordinator.rethink(task.id, 'Only half done.')).toBe(true)
  const parts = ctx.projects.board(project.id).filter(each => each.name.startsWith('Part'))
  expect(ctx.projects.task(task.id)?.splitInto).toEqual(parts.map(each => each.id))
  const waits = (): string[] => (waitingFor(ctx.projects.board(project.id)).get(later.id) ?? []).map(each => each.name)

  // One part done: the original still waits for the other, and so does what comes after it.
  ctx.projects.record(parts[0]!.id, { status: 'Done' })
  expect(ctx.projects.task(task.id)).toMatchObject({ status: 'Backlog', dispatchState: 'held' })
  expect(waits()).toEqual([task.name])

  ctx.projects.record(parts[1]!.id, { status: 'Done' })
  const done = ctx.projects.task(task.id)!
  expect(done).toMatchObject({ status: 'Done', result: `Done through its parts: ${parts[0]!.code}, ${parts[1]!.code}.` })
  expect(done.dispatchState).toBeUndefined()
  expect(done.error).toBeUndefined()
  expect(waits()).toEqual([])
})

it('finishes a split made before parts were recorded, and one split inside another', async () => {
  const ctx = await machine(); const { project, task: whole } = board(ctx)
  const make = (name: string, parents?: string[]) => ctx.projects.createTask({ projectId: project.id, name, prompt: 'x', ownerNode: ctx.nodes.self().id, ...(parents === undefined ? {} : { parents }) })
  const first = make('First half'); const second = make('Second half', [first.id])
  const small = make('Small one'); const other = make('Other one', [small.id])
  // The whole was split in two, and its first half was split again; older splits only name their parts.
  ctx.projects.record(whole.id, { status: 'Backlog', dispatchState: 'held', error: `Split by Sparky into ${first.code}, ${second.code}.` })
  ctx.projects.record(first.id, { status: 'Backlog', dispatchState: 'held', error: `Split by Sparky into ${small.code}, ${other.code}.` })
  ctx.projects.record(small.id, { status: 'Done' })
  ctx.projects.record(other.id, { status: 'Done' })
  expect(ctx.projects.task(first.id)?.status).toBe('Done')
  expect(ctx.projects.task(whole.id)?.status).toBe('Backlog')
  ctx.projects.record(second.id, { status: 'Done' })
  expect(ctx.projects.task(whole.id)).toMatchObject({ status: 'Done', result: `Done through its parts: ${first.code}, ${second.code}.` })
})

it('leaves a split task to the person when none of its parts is left', async () => {
  const ctx = await machine(); const { project, task } = board(ctx)
  const part = ctx.projects.createTask({ projectId: project.id, name: 'Only part', prompt: 'x', ownerNode: ctx.nodes.self().id })
  ctx.projects.record(task.id, { status: 'Backlog', dispatchState: 'held', splitInto: [part.id], error: `Split by Sparky into ${part.code}.` })
  ctx.projects.removeTask(part.id)
  expect(ctx.coordinator.finishSplits(project.id)).toBe(0)
  expect(ctx.projects.task(task.id)).toMatchObject({ status: 'Backlog', dispatchState: 'held' })
})

it('sends the task back as usual when Sparky says continue or is off', async () => {
  const ctx = await machine(); const { project, task } = board(ctx)
  const consult = vi.spyOn(ctx.work, 'consult').mockResolvedValue('{"action":"continue"}')
  ctx.projects.record(task.id, { status: 'Review', result: 'Result' })
  expect(await ctx.coordinator.rethink(task.id, 'Fix the test.')).toBe(false)
  const other = ctx.projects.createTask({ projectId: project.id, name: 'Other', prompt: 'x', ownerNode: ctx.nodes.self().id })
  ctx.projects.record(other.id, { status: 'Review', result: 'Result' })
  ctx.oplog.write(`project:${project.id}`, 'project', project.id, { selfRepair: false })
  expect(await ctx.coordinator.rethink(other.id, 'Fix the test.')).toBe(false)
  expect(consult).toHaveBeenCalledTimes(1)
})

it('asks the person when only they can unblock it', async () => {
  const ctx = await machine(); const { project, task } = board(ctx)
  vi.spyOn(ctx.work, 'consult').mockResolvedValue('{"action":"ask","question":"Which API key should the agent use?"}')
  ctx.projects.record(task.id, { status: 'Review', result: 'Result' })
  expect(await ctx.coordinator.rethink(task.id, 'It needs a key.')).toBe(true)
  expect(ctx.coordinator.messages(project.id).find(message => message.ok !== true)?.text).toBe('Which API key should the agent use?')
  expect(ctx.projects.task(task.id)?.reviewNotice).toBe('Sparky asked you about it.')
})
