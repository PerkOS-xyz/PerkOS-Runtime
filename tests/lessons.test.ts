import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import type { ReviewRecord, Task } from '../src/shared/contract'
import type { PrivacyNote } from '../src/shared/knowledge-privacy'
import { INVALID_REVIEW_VERDICT } from '../src/shared/review-exits'
import { Bots } from '../src/main/core/bots'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { privacyFilter, saveKnowledgePrivacy } from '../src/main/core/knowledge-privacy'
import { KnowledgeSanitizer } from '../src/main/core/knowledge-sanitize'
import { watchLessons } from '../src/main/core/lessons'
import * as merge from '../src/main/core/reviewer-merge'
import { Work } from '../src/main/core/work'
import { sharedData } from './shared-data'

const dirs: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true }))
})

function temp() {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-lessons-'))
  dirs.push(dir)
  return dir
}

function fixture(answer: string, roles: { router?: { nodeId: string }; merger?: { nodeId: string } } = { router: { nodeId: 'local' } }, nodeId = 'local') {
  const dataDir = temp()
  const board = Array.from({ length: 35 }, (_, i) => ({
    id: String(i), code: 'P-' + i, name: 'Task ' + i, createdOn: 'local', status: 'Done',
    statusAt: i < 10 ? 100 + i : i, // The second batch arrives late from sync.
  }))
  let count = 0
  const consult = vi.fn(async (..._args: Parameters<Work['consult']>) => answer)
  const addLesson = vi.fn()
  const write = vi.fn()
  const reviewMisses = vi.fn<Projects['reviewMisses']>(() => [])
  const known = (id: string, text: string) => (_project: string, canRead: (note: PrivacyNote) => boolean, sanitizer?: KnowledgeSanitizer) =>
    canRead({ id, scopeId: 'project:p' }) ? sanitizer?.mask(text) ?? text : ''
  const ctx = {
    nodes: { self: () => ({ id: nodeId }) },
    projects: { list: () => [{ id: 'p', ...roles }], board: () => board.slice(0, count), reviewMisses },
    work: { consult },
    knowledge: {
      addLesson, lessons: known('lesson', 'Known lesson'), rules: known('rule', 'Known rule for sample@example.test'),
      privacyFilter: (routeClass: Parameters<typeof privacyFilter>[1]) => privacyFilter(dataDir, routeClass, () => undefined),
    },
    log: { write, query: async ({ taskId }: { taskId: string }) => ({ cursor: null, entries: taskId === '0' ? [
      { event: 'task.sent_back', data: { note: 'x'.repeat(400) } },
      ...['merge.checks_failed', 'repair.split', 'task.needs_person'].map(event => ({ event })),
    ] : [{ event: 'task.needs_person', data: { reasonKind: 'ready-for-review' } }] }) },
  } as unknown as Context
  const makePrivate = () => {
    saveKnowledgePrivacy(dataDir, { kind: 'note', id: 'lesson' }, 'private')
    saveKnowledgePrivacy(dataDir, { kind: 'note', id: 'rule' }, 'trusted')
  }
  return { start: () => watchLessons(ctx, dataDir, 0), finish: (n: number) => { count = n }, consult, addLesson, write, makePrivate, reviewMisses }
}

async function machine() {
  const dataDir = temp()
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  return ctx
}

async function reviewFixture(linked = false) {
  const ctx = await machine()
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Reviews' })
  const computer = linked ? await machine() : ctx
  const scope = 'project:' + project.id
  const pull = (from: Context, to: Context) => {
    const ops = from.oplog.since(scope, to.oplog.vector(scope))
    expect(to.oplog.apply(scope, ops, from.nodes.self().id)).toMatchObject({ refused: 0 })
  }
  if (linked) computer.projects.adopt(project)
  const create = (name: string, healthCause?: string) => ctx.projects.createTask({
    projectId: project.id, name, ownerNode: ctx.nodes.self().id, healthCause,
  })
  const self = computer.nodes.self()
  const identity = { agentId: 'reviewer', agentName: 'Reviewer', nodeId: self.id, nodeName: self.name }
  const reviewer = { ...identity, model: 'review-model' }
  const reviewerKey = reviewer.nodeId + ':' + reviewer.agentId
  const finishReview = (task: Task, id: string, at: number, state: ReviewRecord['state'] = 'approved', agentId = identity.agentId) => {
    const record: ReviewRecord = {
      ...identity, agentId, id, projectId: project.id, taskId: task.id, round: 1, state: 'queued',
      note: '', source: 'submission', prompt: '', createdAt: at - 1,
    }
    ctx.projects.createReview(record)
    if (linked) pull(ctx, computer)
    computer.projects.recordReview(record, {
      state, finishedAt: at, observedRuntime: { model: reviewer.model },
      note: state === 'failed' ? INVALID_REVIEW_VERDICT : 'Reviewed the change.',
    })
    if (linked) pull(computer, ctx)
    return ctx.projects.taskReviews(project.id, task.id).find(each => each.id === id)!
  }
  const land = (task: Task, reviewedAt: number) => ctx.projects.record(task.id, {
    status: 'Done', reviewedAt, completion: { kind: 'pull-request', pr: 'https://github.com/a/b/pull/1' },
  })
  return { ctx, project, create, finishReview, land, reviewer, reviewerKey, computer, pull }
}

it.each<merge.MainCheckResult>([
  { status: 'failed' },
  { status: 'passed', count: 1 },
  { status: 'not-configured' },
  { status: 'cancelled' },
  { status: 'setup-skipped' },
  { status: 'unavailable' },
])('uses a $status main recheck to decide whether to record a review miss', async result => {
  const failed = result.status === 'failed'
  const { ctx, project, create, finishReview, land, reviewer, reviewerKey, computer, pull } = await reviewFixture(true)
  const task = create('Merged change')
  const approving = finishReview(task, 'approving', 100)
  finishReview(task, 'another-approval', 200, 'approved', 'other-reviewer')
  const shipped = land(task, 100)
  const run = Object.create(Work.prototype) as Work
  Object.assign(run, {
    ctx,
    inMergeLine: (_task: Task, mergeTask: (options: merge.MergeOptions) => Promise<string>) =>
      mergeTask({ checkTurn: { code: 'T' } }),
    inTaskStep: (_id: string, _kind: string, action: () => Promise<string>) => action(),
  })
  const runMerge = vi.spyOn(merge, 'mergeReviewedTask').mockImplementation(async (...args) => {
    const detail = result.status === 'passed' ? 'Checks on main passed.' : 'Checks on main did not pass.'
    args[8]?.reusedChecks?.(`Merged, not the checked code.\n${detail}`)
    args[8]?.mainChecked?.(result)
    return 'Merged by PerkOS Runtime'
  })
  ctx.projects.reviewerVerdicts()
  computer.projects.reviewerVerdicts()
  await run['reviewerMerge'](project, shipped, approving)
  expect(runMerge).toHaveBeenCalledOnce()
  pull(ctx, computer)
  const misses = failed ? [
    { reviewId: approving.id, taskId: task.id, reviewer, mainChecksFailed: true, fixTaskId: undefined },
  ] : []
  for (const node of [ctx, computer]) {
    expect(node.projects.reviewMisses(project.id)).toEqual(misses)
    expect(node.projects.reviewerVerdicts().get(reviewerKey)).toMatchObject({ invalid: failed ? 1 : 0, lastValid: failed ? 0 : 100 })
  }
})

it('counts a merged fix recurrence and a failed main check once alongside malformed verdicts', async () => {
  const { ctx, project, create, finishReview, land, reviewer, reviewerKey } = await reviewFixture()
  const task = create('Earlier repair', 'repeated failure')
  const other = create('Malformed reviews')
  finishReview(other, 'last-valid', 100)
  const approving = finishReview(task, 'approving', 200)
  const merged = land(task, 200)
  finishReview(other, 'invalid-1', 300, 'failed')
  finishReview(other, 'invalid-2', 400, 'failed')
  expect(ctx.projects.reviewerVerdicts().get(reviewerKey)).toMatchObject({ invalid: 2, lastValid: 200 })

  create('Unrelated repair with the same cause', task.healthCause)
  expect(ctx.projects.reviewMisses(project.id)).toEqual([])
  const id = createHash('sha256').update(JSON.stringify(['health-follow-up', project.id, task.id])).digest('hex').slice(0, 32)
  const fix = ctx.projects.createTask({ projectId: project.id, name: 'The fix did not hold', healthCause: task.healthCause }, undefined, id)
  expect(ctx.projects.reviewMisses(project.id)).toEqual([
    { reviewId: approving.id, taskId: task.id, reviewer, mainChecksFailed: false, fixTaskId: fix.id },
  ])
  ctx.projects.recordReviewMainCheckFailure(merged)
  ctx.projects.recordReviewMainCheckFailure(merged)
  expect(ctx.projects.reviewMisses(project.id)).toEqual([
    { reviewId: approving.id, taskId: task.id, reviewer, mainChecksFailed: true, fixTaskId: fix.id },
  ])
  expect(ctx.projects.reviewerVerdicts().get(reviewerKey)).toMatchObject({ invalid: 3, lastValid: 100 })
  const { model: _model, ...paused } = reviewer
  expect(ctx.projects.pausedReviewers()).toEqual([paused])
  finishReview(other, 'next-valid', 500)
  expect(ctx.projects.reviewerVerdicts().get(reviewerKey)).toMatchObject({ invalid: 0, lastValid: 500 })
})

it('attributes a linked fix only when the original task was merged', async () => {
  const { ctx, project, create, finishReview, land, reviewer } = await reviewFixture()
  const task = create('Reviewed change')
  const review = finishReview(task, 'approving', 100)
  ctx.projects.record(task.id, { status: 'Done', reviewedAt: 100, completion: { kind: 'closed-without-merge' } })
  ctx.projects.createTask({ projectId: project.id, name: 'Fix unmerged work', fixesTaskId: task.id })
  expect(ctx.projects.reviewMisses(project.id)).toEqual([])

  land(task, 100)
  const fix = ctx.projects.createTask({ projectId: project.id, name: 'Fix merged work', fixesTaskId: task.id })
  expect(ctx.projects.reviewMisses(project.id)).toEqual([
    { reviewId: review.id, taskId: task.id, reviewer, mainChecksFailed: false, fixTaskId: fix.id },
  ])
})

it('feeds a late review miss into lessons with the original task code once across restarts', async () => {
  const f = fixture('[{"text":"Check main after merging.","tasks":["P-0"]}]')
  f.finish(1)
  await f.start()()
  const miss = { reviewId: 'approving', taskId: '0', mainChecksFailed: true, fixTaskId: 'fix',
    reviewer: { agentId: 'reviewer', agentName: 'Reviewer', nodeId: 'peer', nodeName: 'Peer', model: 'review-model' } }
  f.reviewMisses.mockReturnValue([miss])
  f.finish(11)
  await f.start()()
  const prompt = JSON.parse(f.consult.mock.calls[0]![0].split('\n').at(-1)!)
  expect(prompt.reviewMisses).toEqual([{ ...miss, code: 'P-0', name: 'Task 0' }])
  expect(prompt.tasks.map((task: { code: string }) => task.code)).not.toContain('P-0')
  expect(f.addLesson).toHaveBeenCalledExactlyOnceWith('p', { text: 'Check main after merging.', evidence: ['P-0'] })

  f.finish(21)
  await f.start()()
  expect(JSON.parse(f.consult.mock.calls[1]![0].split('\n').at(-1)!)).not.toHaveProperty('reviewMisses')
  expect(f.addLesson).toHaveBeenCalledTimes(1)
})

it.each([
  ['router', { router: { nodeId: 'designated' }, merger: { nodeId: 'local' } }, 'designated', 'local'],
  ['merger', { merger: { nodeId: 'designated' } }, 'designated', 'local'],
  ['task owner when neither role is set', {}, 'local', 'other'],
] as const)('consults only on the %s computer', async (_role, roles, eligible, ineligible) => {
  const answer = '[{"text":"Name the test.","tasks":["P-1"]}]'
  const other = fixture(answer, roles, ineligible)
  const chosen = fixture(answer, roles, eligible)
  const otherPass = other.start()
  const chosenPass = chosen.start()
  other.finish(1)
  chosen.finish(1)
  await Promise.all([otherPass(), chosenPass()])
  other.finish(11)
  chosen.finish(11)
  await Promise.all([otherPass(), chosenPass()])
  expect(other.consult).not.toHaveBeenCalled()
  expect(other.addLesson).not.toHaveBeenCalled()
  expect(chosen.consult).toHaveBeenCalledTimes(1)
  expect(chosen.addLesson).toHaveBeenCalledTimes(1)
})

it('consults once for ten Done tasks with their evidence and stores grounded lessons', async () => {
  const f = fixture('[{"text":"Name the test.","tasks":["P-0"]},{"text":"Invented evidence.","tasks":["P-99"]}]')
  const pass = f.start()
  await pass()
  f.finish(9)
  await pass()
  expect(f.consult).not.toHaveBeenCalled()
  f.finish(10)
  await Promise.all([pass(), pass()])
  expect(f.consult).toHaveBeenCalledTimes(1)
  const prompt = JSON.parse(f.consult.mock.calls[0]![0].split('\n').at(-1)!)
  expect(prompt.tasks.map((task: { code: string }) => task.code)).toEqual(Array.from({ length: 10 }, (_, i) => 'P-' + i))
  expect(prompt).toMatchObject({ lessons: 'Known lesson', rules: 'Known rule for sample@example.test' })
  const [, , taskId, kind, buildPrompt, projectId] = f.consult.mock.calls[0]!
  const sanitizer = new KnowledgeSanitizer()
  expect({ taskId, kind, projectId }).toEqual({ taskId: undefined, kind: 'repair', projectId: 'p' })
  expect(JSON.parse(buildPrompt!('own-vendor', sanitizer).split('\n').at(-1)!)).toMatchObject({
    lessons: 'Known lesson', rules: 'Known rule for [EMAIL_1]',
  })
  expect(prompt.tasks[0]).toMatchObject({ name: 'Task 0', sentBack: 1, sendBackNotes: ['x'.repeat(300)], split: true, mergeChecksFailed: true, stoppedForPerson: true })
  expect(prompt.tasks[1].stoppedForPerson).toBe(false)
  expect(f.addLesson).toHaveBeenCalledExactlyOnceWith('p', { text: 'Name the test.', evidence: ['P-0'] })
  expect(f.write).toHaveBeenCalledExactlyOnceWith('info', 'sparky.lessons', { projectId: 'p', data: { stored: 1 } })
})

it('consumes a bad answer across restarts and waits for ten more Done tasks', async () => {
  const f = fixture('bad JSON')
  const firstPass = f.start()
  await firstPass()
  f.finish(10)
  await firstPass()
  f.finish(19)
  const pass = f.start()
  await pass()
  expect(f.consult).toHaveBeenCalledTimes(1)
  f.finish(20)
  await pass()
  expect(f.consult).toHaveBeenCalledTimes(2)
  expect(f.addLesson).not.toHaveBeenCalled()
  expect(f.write).toHaveBeenLastCalledWith('info', 'sparky.lessons', { projectId: 'p', data: { stored: 0 } })
})

it('uses only Open knowledge to generate a lesson', async () => {
  const f = fixture('[{"text":"Name the test.","tasks":["P-0"]}]')
  f.makePrivate()
  const pass = f.start()
  await pass()
  f.finish(10)
  await pass()
  const prompt = JSON.parse(f.consult.mock.calls[0]![0].split('\n').at(-1)!)
  expect(prompt).toMatchObject({ lessons: '', rules: '' })
  expect(f.addLesson).toHaveBeenCalledExactlyOnceWith('p', { text: 'Name the test.', evidence: ['P-0'] })
})

it('baselines existing Done tasks and consults only after ten new completions', async () => {
  const f = fixture('[]')
  f.finish(25)
  await f.start()()
  expect(f.consult).not.toHaveBeenCalled()

  const pass = f.start()
  f.finish(34)
  await pass()
  expect(f.consult).not.toHaveBeenCalled()
  f.finish(35)
  await pass()
  expect(f.consult).toHaveBeenCalledTimes(1)
  const prompt = JSON.parse(f.consult.mock.calls[0]![0].split('\n').at(-1)!)
  expect(prompt.tasks.map((task: { code: string }) => task.code)).toEqual(
    Array.from({ length: 10 }, (_, i) => 'P-' + (25 + i)),
  )
})
