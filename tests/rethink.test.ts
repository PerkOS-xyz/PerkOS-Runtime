import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { roundLimitRethinking } from '../src/shared/review-rounds'
import { waitingFor } from '../src/shared/tasks'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Coordinator, readRethink, RETHINK_NOTICE } from '../src/main/core/coordinator'
import * as git from '../src/main/core/git'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Roster } from '../src/main/core/roster'
import { Runtimes } from '../src/main/core/runtimes'
import type { BotRuntime } from '../src/main/core/runtime'
import { Scheduler } from '../src/main/core/scheduler'
import { Log } from '../src/main/core/log'
import { Work } from '../src/main/core/work'
import * as mergePolicy from '../src/main/core/reviewer-merge'
import { sharedData } from './shared-data'

const machines: Array<{ ctx: Context; dir: string }> = []
// Review preparation and verdict handling spawn Git processes under parallel test load.
const reviewWait = { timeout: 10_000 }
let verdict = 'Add the missing test.\nVERDICT: send back'
afterEach(async () => {
  for (const { ctx, dir } of machines.splice(0)) { await ctx.fiber.dispose(); rmSync(dir, { recursive: true, force: true }) }
  vi.restoreAllMocks()
  vi.useRealTimers()
  verdict = 'Add the missing test.\nVERDICT: send back'
})

async function machine(withCoordinator = true): Promise<Context> {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-rethink-'))
  // The worktree path is task metadata in these tests. Keep review input independent of the checkout.
  vi.spyOn(git, 'gitTaskComparisonPoints').mockResolvedValue({})
  vi.spyOn(mergePolicy, 'reviewedTree').mockResolvedValue('review-tree')
  vi.spyOn(git, 'gitWorkDiff').mockResolvedValue('diff --git a/src/own.ts b/src/own.ts\n@@ -1 +1 @@\n-old\n+new\n')
  const ctx = new Context()
  machines.push({ ctx, dir })
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir: dir })
  await ctx.plugin(Bots, { dataDir: dir })
  await ctx.plugin(Chats, { dataDir: dir })
  await sharedData(ctx, dir)
  await ctx.plugin(Projects, { dataDir: dir })
  await ctx.plugin(Work, { dataDir: dir, reviewSpacingMs: 0, github: async () => { throw new Error('Fake GitHub: unexpected call') } })
  await ctx.plugin(Roster)
  if (withCoordinator) await ctx.plugin(Coordinator)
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
  const { dir } = machines.find(machine => machine.ctx === ctx)!
  const worktree = join(dir, 'task')
  // Review the fixture's changes even when the checkout running Vitest has a large diff.
  const runGit = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  runGit('init', '-q', '-b', 'task-1', worktree)
  const manifest = join(worktree, 'package.json')
  writeFileSync(manifest, '{}\n')
  runGit('-C', worktree, 'add', '--', 'package.json')
  runGit('-C', worktree, '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Initial task fixture')
  writeFileSync(manifest, '{"name":"rethink-fixture"}\n')
  ctx.bots.create({ name: 'Sparky', role: 'coordinator', runtime: 'builtin', model: '', instructions: '' })
  const author = ctx.bots.create({ name: 'Author', role: 'builder', runtime: 'ollama', model: '', instructions: '' })
  ctx.bots.create({ name: 'Reviewer', role: 'reviewer', runtime: 'builtin', model: '', instructions: '' })
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Project', goal: '' })
  ctx.projects.setReview(project.id, 'reviewer')
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Change', prompt: 'Do the change', acceptance: 'Screenshots at three widths and tests pass', agentId: author.id, ownerNode: ctx.nodes.self().id })
  ctx.projects.record(task.id, { worktree })
  return { project, task, author, worktree }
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
  await expect.poll(() => sendBack.mock.calls.length, reviewWait).toBe(1)
  expect(consult).toHaveBeenCalledTimes(1)
  expect(ctx.projects.task(task.id)?.acceptance).toBe('Tests pass')
  expect(sendBack.mock.calls[0]![1]).toContain('Sparky changed the task: Agents cannot attach screenshots')
  expect(ctx.coordinator.messages(project.id).some(message => message.ok === true && message.answer?.startsWith('Sparky changed Change'))).toBe(true)
  // A later second round on the same task is not rethought again.
  expect(await ctx.coordinator.rethink(task.id, 'Again.')).toBe(false)
  expect(consult).toHaveBeenCalledTimes(1)
}, 15_000)

it.each([
  { label: 'no extra needs', needs: undefined, waitsForSecond: false },
  { label: 'invalid positions', needs: [0, 3, 4, 1.5, '2'], waitsForSecond: false },
  { label: 'an explicit need for part two', needs: [1, 2, 2, 99], waitsForSecond: true },
])('splits a task without losing its work, with $label', async ({ needs, waitsForSecond }) => {
  const ctx = await machine(); const { project, task, worktree } = board(ctx)
  ctx.projects.updateTask(task.id, { prompt: 'First half\nSecond half\nThe rest', acceptance: 'Tests pass' })
  const later = ctx.projects.createTask({ projectId: project.id, name: 'Later', prompt: 'x', parents: [task.id], ownerNode: ctx.nodes.self().id })
  vi.spyOn(ctx.work, 'consult').mockResolvedValue(JSON.stringify({ action: 'split', tasks: [
    { files: ['package.json'], name: 'Part one', prompt: 'First half', acceptance: 'Tests pass' },
    { files: ['package.json'], name: 'Part two', prompt: 'Second half', acceptance: 'Tests pass' },
    { files: ['package-lock.json'], name: 'Part three', prompt: 'The rest', acceptance: 'Tests pass', needs },
  ], note: 'The reviewer says it is only half done.' }))
  const sendBack = vi.spyOn(ctx.work, 'sendBack').mockImplementation(() => undefined)
  ctx.projects.record(task.id, { status: 'Review', result: 'Result', reviewRounds: 2, branch: 'task-1' })
  expect(await ctx.coordinator.rethink(task.id, 'Only half done.')).toBe(true)
  // The task keeps its code, folder and branch, and reads as its first part.
  const first = ctx.projects.task(task.id)!
  expect(first).toMatchObject({ code: task.code, name: 'Part one', prompt: 'First half', acceptance: 'Tests pass', worktree, branch: 'task-1' })
  expect(first.splitInto).toBeUndefined()
  expect(first.dispatchState).not.toBe('held')
  // A smaller task gets its three reviewer rounds again.
  expect(first.reviewRounds).toBeUndefined()
  // All later parts wait for the first part and any explicit dependencies.
  const rest = ctx.projects.board(project.id).filter(each => ['Part two', 'Part three'].includes(each.name))
  expect(rest.map(each => each.name)).toEqual(['Part two', 'Part three'])
  expect(rest[0]!.parents).toEqual([task.id])
  expect(rest[1]!.parents).toEqual(waitsForSecond ? [task.id, rest[0]!.id] : [task.id])
  expect(ctx.projects.task(later.id)?.parents).toEqual([task.id, rest[0]!.id, rest[1]!.id])
  // Its builder is told to keep what it did and do only this part.
  expect(sendBack).toHaveBeenCalledTimes(1)
  expect(sendBack.mock.calls[0]![1]).toContain('Do only this part now, in the same folder, keeping what you already did for it: First half')
  expect(sendBack.mock.calls[0]![1]).toContain(`The rest moved to ${rest[0]!.code}, ${rest[1]!.code}.`)
  expect(ctx.coordinator.messages(project.id).some(message => message.ok === true && message.answer?.includes('it goes on as "Part one" with the work already done'))).toBe(true)
  expect(ctx.coordinator.messages(project.id)).toContainEqual(expect.objectContaining({
    answer: expect.stringContaining(waitsForSecond
      ? `${rest[1]!.code} also waits for ${rest[0]!.code}.`
      : `${rest[0]!.code} and ${rest[1]!.code} can run side by side after the first part.`),
  }))
})

it('bounds and filters the proposed file lists', () => {
  const decision = readRethink(JSON.stringify({ action: 'split', note: 'Two changes.', tasks: [
    { name: 'A', prompt: 'Change A', acceptance: 'Works', files: [false, ...Array(25).fill('x'.repeat(250))] },
    { name: 'B', prompt: 'Change B', acceptance: 'Works' },
  ] }))
  expect(decision?.action).toBe('split')
  if (decision?.action !== 'split') return
  expect(decision.tasks[0]!.files).toEqual(Array(20).fill('x'.repeat(200)))
  expect(decision.tasks[1]!.files).toEqual([])
})

it('never splits a part again, and does not offer it to Sparky', async () => {
  const ctx = await machine(); const { project, task } = board(ctx)
  ctx.projects.updateTask(task.id, { prompt: 'First half\nSecond half', acceptance: 'Tests pass' })
  const split = '{"action":"split","tasks":[{"files":["package.json"],"name":"Part one","prompt":"First half","acceptance":"Tests pass"},{"files":["package.json"],"name":"Part two","prompt":"Second half","acceptance":"Tests pass"}],"note":"Too big."}'
  const consult = vi.spyOn(ctx.work, 'consult').mockResolvedValue(split)
  vi.spyOn(ctx.work, 'sendBack').mockImplementation(() => undefined)
  ctx.projects.record(task.id, { status: 'Review', result: 'Result' })
  expect(await ctx.coordinator.rethink(task.id, 'Only half done.')).toBe(true)
  expect(consult.mock.calls[0]![0]).toContain('- "split"')
  const part = ctx.projects.board(project.id).find(each => each.name === 'Part two')!
  ctx.projects.record(part.id, { status: 'Review', result: 'Result' })
  // Sparky may still rewrite it or give it to someone else, but the split is not on the list.
  expect(await ctx.coordinator.rethink(part.id, 'Still too big.')).toBe(false)
  expect(consult.mock.calls[1]![0]).not.toContain('"split"')
  expect(ctx.projects.board(project.id)).toHaveLength(2)
  // The task that went on as the first part was rethought once already.
  expect(await ctx.coordinator.rethink(task.id, 'Again.')).toBe(false)
  expect(consult).toHaveBeenCalledTimes(2)
})

it('reviews the changed task again when its builder cannot be started', async () => {
  const ctx = await machine(); const { task } = board(ctx)
  vi.spyOn(ctx.work, 'consult').mockResolvedValue('{"action":"rewrite","prompt":"Do the change","acceptance":"Tests pass","note":"No screenshots."}')
  vi.spyOn(ctx.work, 'sendBack').mockImplementation(() => { throw new Error('Everything is stopped. Press Resume first.') })
  ctx.projects.record(task.id, { status: 'Review', result: 'Result', reviewNotice: 'Sparky is rethinking this task after two send-backs.' })
  expect(await ctx.coordinator.rethink(task.id, 'Missing screenshots.')).toBe(true)
  expect(ctx.projects.task(task.id)?.reviewNotice).toBeUndefined()
  expect(ctx.projects.task(task.id)?.feedback).toContain('Sparky changed the task: No screenshots.')
})

it('never gives a task to a reviewer agent to build', async () => {
  const ctx = await machine(); const { task, author } = board(ctx)
  await ctx.roster.announce()
  vi.spyOn(ctx.work, 'consult').mockResolvedValue('{"action":"reassign","agent":"Reviewer","computer":"","note":"It knows the code."}')
  ctx.projects.record(task.id, { status: 'Review', result: 'Result' })
  // Not handled: the builder gets the note as usual.
  expect(await ctx.coordinator.rethink(task.id, 'Wrong approach.')).toBe(false)
  expect(ctx.projects.task(task.id)?.agentId).toBe(author.id)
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

it('finishes a task split the older way once its parts are done, so what waited for it starts', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const ctx = await machine(); const { project, task } = board(ctx)
  const later = ctx.projects.createTask({ projectId: project.id, name: 'Later', prompt: 'x', parents: [task.id], ownerNode: ctx.nodes.self().id })
  // Before a split kept the work, the original was held and its parts were all new tasks.
  const one = ctx.projects.createTask({ projectId: project.id, name: 'Part one', prompt: 'First half', ownerNode: ctx.nodes.self().id })
  vi.setSystemTime(Date.now() + 1)
  const two = ctx.projects.createTask({ projectId: project.id, name: 'Part two', prompt: 'Second half', parents: [one.id], ownerNode: ctx.nodes.self().id })
  const parts = [one, two]
  ctx.projects.record(task.id, { status: 'Backlog', dispatchState: 'held', splitInto: parts.map(each => each.id), error: `Split by Sparky into ${one.code}, ${two.code}.` })
  expect(ctx.projects.task(task.id)?.splitInto).toEqual(parts.map(each => each.id))
  const waits = (): string[] => (waitingFor(ctx.projects.board(project.id)).get(later.id) ?? []).map(each => each.name)

  // One part done: the original still waits for the other, and so does what comes after it.
  ctx.projects.record(parts[0]!.id, { status: 'Done' })
  expect(ctx.projects.task(task.id)).toMatchObject({ status: 'Backlog', dispatchState: 'held' })
  expect(waits()).toEqual([task.name])

  ctx.projects.record(parts[1]!.id, { status: 'Done' })
  await vi.advanceTimersByTimeAsync(2_000)
  const done = ctx.projects.task(task.id)!
  expect(done).toMatchObject({ status: 'Done', result: `Done through its parts: ${parts[0]!.code}, ${parts[1]!.code}.` })
  expect(done.dispatchState).toBeUndefined()
  expect(done.error).toBeUndefined()
  expect(waits()).toEqual([])
})

it('finishes a split made before parts were recorded, and one split inside another', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const ctx = await machine(); const { project, task: whole } = board(ctx)
  const make = (name: string, parents?: string[]) => {
    vi.setSystemTime(Date.now() + 1)
    return ctx.projects.createTask({ projectId: project.id, name, prompt: 'x', ownerNode: ctx.nodes.self().id, ...(parents === undefined ? {} : { parents }) })
  }
  const first = make('First half'); const second = make('Second half', [first.id])
  const small = make('Small one'); const other = make('Other one', [small.id])
  // The whole was split in two, and its first half was split again; older splits only name their parts.
  ctx.projects.record(whole.id, { status: 'Backlog', dispatchState: 'held', error: `Split by Sparky into ${first.code}, ${second.code}.` })
  ctx.projects.record(first.id, { status: 'Backlog', dispatchState: 'held', error: `Split by Sparky into ${small.code}, ${other.code}.` })
  ctx.projects.record(small.id, { status: 'Done' })
  ctx.projects.record(other.id, { status: 'Done' })
  await vi.advanceTimersByTimeAsync(2_000)
  expect(ctx.projects.task(first.id)?.status).toBe('Done')
  expect(ctx.projects.task(whole.id)?.status).toBe('Backlog')
  ctx.projects.record(second.id, { status: 'Done' })
  await vi.advanceTimersByTimeAsync(2_000)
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

function interruptedRethink(ctx: Context, project: { id: string }, task: { id: string }): number {
  const at = Date.now() - 30_000
  for (const [index, note] of ['Earlier note.', 'Latest note.'].entries()) {
    const review = {
      id: `review-${index}`, projectId: project.id, taskId: task.id, round: index + 1,
      agentId: 'reviewer', agentName: 'Reviewer', nodeId: ctx.nodes.self().id, nodeName: 'Local',
      source: 'result', prompt: 'Review', state: 'sent back' as const, note,
      createdAt: at + index - 10, finishedAt: at + index - 5,
    }
    ctx.projects.createReview(review)
    ctx.projects.recordReview(review, { state: review.state, note, finishedAt: review.finishedAt })
  }
  ctx.projects.record(task.id, { status: 'Review', reviewNotice: RETHINK_NOTICE, reviewRounds: 2 })
  return at
}

it('sends back an interrupted rethink at startup and never offers it again', async () => {
  const ctx = await machine(false); const { project, task } = board(ctx)
  await ctx.plugin(Log, { dataDir: machines.at(-1)!.dir })
  const journal = vi.spyOn(ctx.log, 'write')
  const at = interruptedRethink(ctx, project, task)
  const scope = `project:${project.id}`
  ctx.oplog.write(scope, 'rethink', task.id, { at })
  const start = vi.spyOn(ctx.work, 'start').mockImplementation(() => { ctx.projects.record(task.id, { status: 'In progress' }) })
  const consult = vi.spyOn(ctx.work, 'consult')
  await ctx.work.reviewTasks()
  await ctx.plugin(Coordinator)
  await ctx.plugin(Scheduler)
  await ctx.work.reviewTasks()
  await expect.poll(() => ctx.projects.task(task.id)?.status).toBe('In progress')
  expect(ctx.projects.task(task.id)).toMatchObject({ feedback: 'Latest note.', feedbackBy: 'reviewer', sendBackNotes: ['Latest note.'], reviewRounds: 2 })
  expect(ctx.projects.task(task.id)?.reviewNotice).toBeUndefined()
  const record = ctx.oplog.get(scope, 'rethink', task.id)
  expect(record).toMatchObject({ at, endedAt: expect.any(Number), endReason: 'restart' })
  expect(journal).toHaveBeenCalledWith('warn', 'repair.rethink_lost', expect.objectContaining({
    taskCode: task.code, data: { waitedMs: Number(record?.['endedAt']) - at },
  }))
  await ctx.work.reviewTasks()
  expect(start).toHaveBeenCalledTimes(1)
  expect(await ctx.coordinator.rethink(task.id, 'Try again.')).toBe(false)
  expect(consult).not.toHaveBeenCalled()
}, 10_000)

it('leaves a running and a normally ended rethink alone on review passes', async () => {
  const ctx = await machine(); const { project, task } = board(ctx)
  interruptedRethink(ctx, project, task)
  let finish!: (value: string) => void
  vi.spyOn(ctx.work, 'consult').mockReturnValue(new Promise(resolve => { finish = resolve }))
  const sendBack = vi.spyOn(ctx.work, 'sendBack')
  const rethink = ctx.coordinator.rethink(task.id, 'Latest note.')
  await ctx.work.reviewTasks()
  expect(sendBack).not.toHaveBeenCalled()
  expect(ctx.projects.task(task.id)?.reviewNotice).toBe(RETHINK_NOTICE)

  finish('{"action":"continue"}')
  expect(await rethink).toBe(false)
  expect(ctx.oplog.get(`project:${project.id}`, 'rethink', task.id)).toMatchObject({ endedAt: expect.any(Number) })
  await ctx.work.reviewTasks()
  expect(sendBack).not.toHaveBeenCalled()
  expect(ctx.projects.task(task.id)?.reviewNotice).toBe(RETHINK_NOTICE)
})

function atLimit(ctx: Context, task: ReturnType<typeof board>['task'], rounds = 3) {
  const sender = ctx.bots.list().find(agent => agent.name === 'Reviewer')!
  const { id: nodeId, name: nodeName } = ctx.nodes.self()
  ctx.projects.record(task.id, {
    status: 'Review', result: 'Author result', reviewRounds: rounds, reviewNotice: roundLimitRethinking(rounds),
    uncountedReviews: ['uncounted'],
    proof: [{ label: 'Tests', status: 'failed', at: 1, ownFailedFiles: ['src/own.ts'], untouchedFailedFiles: ['src/old.ts'] }],
  })
  for (const [i, id] of ['uncounted', 'first', 'second', 'third'].entries()) {
    ctx.projects.createReview({
      id, projectId: task.projectId, taskId: task.id, round: Math.max(1, i), agentId: sender.id, agentName: sender.name,
      nodeId, nodeName, state: 'queued', note: '',
      source: '', prompt: '', createdAt: i + 1,
    })
    const review = ctx.projects.reviewSummaries(task.projectId).find(each => each.id === id)!
    ctx.projects.recordReview(review, { state: 'sent back', note: id === 'third' ? 'Fix src/own.ts.' : 'Earlier feedback.', finishedAt: i + 2 })
  }
}

it('asks the named reviewer first, then stops after its counted fourth send-back', async () => {
  const ctx = await machine()
  const { project, task } = board(ctx)
  const other = ctx.bots.create({ name: 'Other', role: 'Reviewer', runtime: 'ollama', model: '', instructions: '' })
  const named = ctx.bots.create({ name: 'Named', role: 'Reviewer', runtime: 'builtin', model: '', instructions: '' })
  const prefer = `${ctx.nodes.self().id}:${named.id}`
  const consult = vi.spyOn(ctx.work, 'consult').mockResolvedValue(JSON.stringify({ action: 'reviewer', reviewer: prefer }))
  const approve = vi.spyOn(ctx.work, 'approve')
  atLimit(ctx, task)
  await ctx.coordinator.roundLimit(task.id)
  expect(ctx.projects.task(task.id)).toMatchObject({ reviewRoundLimit: 4, repair: { prefer, note: 'Sparky asks another reviewer after 3 send-backs' } })
  expect(consult).toHaveBeenCalledTimes(1)
  const evidence = JSON.parse(consult.mock.calls[0]![0].split('\n\n')[1]!)
  expect(evidence).toMatchObject({
    doneWhen: task.acceptance, builderResult: 'Author result',
    proof: [{ check: 'Tests', status: 'failed', ownFailedFiles: ['src/own.ts'], untouchedFailedFiles: ['src/old.ts'] }],
    reviews: [{ counted: false }, { counted: true }, { counted: true }, { counted: true }],
    reviewers: [{ reviewer: other.name }, { reviewer: named.name }],
  })
  await expect.poll(() => ctx.projects.task(task.id)?.reviewNotice, reviewWait).toMatch(/^Stopped after 4 reviewer rounds/)
  expect(ctx.projects.task(task.id)?.reviews?.at(-1)).toMatchObject({ agentId: named.id, round: 4, state: 'sent back' })
  const messages = ctx.coordinator.messages(project.id)
  expect(messages.filter(message => message.ok)).toHaveLength(1)
  expect(messages.filter(message => !message.ok)).toEqual([
    expect.objectContaining({ detail: expect.stringMatching(/^Sparky asks another reviewer after 3 send-backs/) }),
  ])
  expect(consult).toHaveBeenCalledTimes(1)
  expect(approve).not.toHaveBeenCalled()
}, 15_000)

it('keeps counted senders behind other reviewers when the named reviewer is unavailable', async () => {
  const ctx = await machine()
  const { task } = board(ctx)
  const other = ctx.bots.create({ name: 'Other', role: 'Reviewer', runtime: 'builtin', model: '', instructions: '' })
  const named = ctx.bots.create({ name: 'Named', role: 'Reviewer', runtime: 'builtin', model: '', instructions: '' })
  const pick = ctx.chats.pick.bind(ctx.chats)
  vi.spyOn(ctx.chats, 'pick').mockImplementation((agent, ...rest) =>
    agent.id === named.id ? Promise.resolve({ error: 'Unavailable' }) : pick(agent, ...rest))
  vi.spyOn(ctx.work, 'consult').mockResolvedValue(JSON.stringify({ action: 'reviewer', reviewer: `${ctx.nodes.self().id}:${named.id}` }))
  atLimit(ctx, task)
  await ctx.coordinator.roundLimit(task.id)
  await expect.poll(() => ctx.projects.task(task.id)?.reviewNotice, reviewWait).toMatch(/^Stopped after 4 reviewer rounds/)
  expect(ctx.projects.task(task.id)?.reviews?.at(-1)).toMatchObject({ agentId: other.id, round: 4, state: 'sent back' })
}, 25_000)

it('sends only the focused note back as Sparky and grants one more round', async () => {
  const ctx = await machine()
  const { project, task } = board(ctx)
  const note = 'In src/own.ts, fix the undefined input.'
  const sendBack = vi.spyOn(ctx.work, 'sendBack').mockImplementation(() => undefined)
  vi.spyOn(ctx.work, 'consult').mockResolvedValue(JSON.stringify({ action: 'focus', note, report: 'The input handling is the remaining defect.' }))
  atLimit(ctx, task)
  await ctx.coordinator.roundLimit(task.id)
  expect(sendBack).toHaveBeenCalledExactlyOnceWith(task.id, note, 'sparky')
  expect(ctx.projects.task(task.id)).toMatchObject({ reviewRoundLimit: 4, repair: { note: expect.stringContaining('The input handling') } })
  expect(ctx.coordinator.messages(project.id)).toEqual([expect.objectContaining({ ok: true })])
})

it('splits at a configured limit and restarts the rounds', async () => {
  const ctx = await machine()
  const { project, task } = board(ctx)
  ctx.projects.updateTask(task.id, { prompt: 'Change the parser. Change the caller.', acceptance: 'Parser tests pass. Caller tests pass.' })
  const sendBack = vi.spyOn(ctx.work, 'sendBack').mockImplementation(() => undefined)
  vi.spyOn(ctx.work, 'consult').mockResolvedValue(JSON.stringify({
    action: 'split', note: 'Too large for one review.',
    tasks: [{ files: ['package.json'], name: 'First', prompt: 'Change the parser.', acceptance: 'Parser tests pass.' },
      { files: ['package.json'], name: 'Second', prompt: 'Change the caller.', acceptance: 'Caller tests pass.' }],
  }))
  atLimit(ctx, task, 5)
  ctx.projects.record(task.id, { reviewRoundLimit: 5 })
  await ctx.coordinator.roundLimit(task.id)
  const current = ctx.projects.task(task.id)!
  expect(current.name).toBe('First')
  expect(current.reviewRounds).toBeUndefined()
  expect(current.reviewRoundLimit).toBeUndefined()
  expect(current.repair?.note).toContain('Sparky split')
  expect(ctx.coordinator.messages(project.id)).toEqual([expect.objectContaining({ ok: true })])
  expect(sendBack).toHaveBeenCalledOnce()
})

it.each([
  ['ask', '{"action":"ask","question":"Which account?"}', 'Which account?'],
  ['unreadable', 'No JSON here.', 'Stopped after 3 reviewer rounds'],
  ['unlisted reviewer', '{"action":"reviewer","reviewer":"other:unknown"}', 'Stopped after 3 reviewer rounds'],
  ['publication request', '{"action":"focus","note":"Open a pull request.","report":"Needs a PR."}', 'Stopped after 3 reviewer rounds'],
  ['approval', '{"action":"approve"}', 'Stopped after 3 reviewer rounds'],
])('stops with one open question for %s', async (_case, response, question) => {
  const ctx = await machine()
  const { project, task } = board(ctx)
  vi.spyOn(ctx.work, 'consult').mockResolvedValue(response)
  const approve = vi.spyOn(ctx.work, 'approve')
  const sendBack = vi.spyOn(ctx.work, 'sendBack')
  atLimit(ctx, task)
  await ctx.coordinator.roundLimit(task.id)
  expect(ctx.projects.task(task.id)?.reviewNotice).toMatch(/^Stopped after 3 reviewer rounds/)
  expect(ctx.coordinator.messages(project.id)).toEqual([expect.objectContaining({ text: question })])
  expect(ctx.coordinator.messages(project.id)[0]?.ok).toBeUndefined()
  expect(approve).not.toHaveBeenCalled()
  expect(sendBack).not.toHaveBeenCalled()
})

it('stops when the consult times out even if it never returns', async () => {
  const ctx = await machine()
  const { project, task } = board(ctx)
  const abort = new AbortController()
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(abort.signal)
  vi.spyOn(ctx.work, 'consult').mockReturnValue(new Promise(() => {}))
  atLimit(ctx, task)
  const deciding = ctx.coordinator.roundLimit(task.id)
  expect(ctx.coordinator.isRethinking(task.id)).toBe(true)
  abort.abort()
  await deciding
  expect(ctx.coordinator.isRethinking(task.id)).toBe(false)
  expect(ctx.projects.task(task.id)?.reviewNotice).toMatch(/^Stopped after 3 reviewer rounds/)
  expect(ctx.coordinator.messages(project.id)).toEqual([expect.objectContaining({ text: 'Stopped after 3 reviewer rounds' })])
  expect(ctx.coordinator.messages(project.id)[0]?.ok).toBeUndefined()
})
