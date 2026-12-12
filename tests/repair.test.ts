import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { Health } from '../src/main/core/health'
import { EXACT_REVIEW_QUESTION, REVIEW_QUESTION_CHANGED } from '../src/main/core/review-question'
import { Chats } from '../src/main/core/chats'
import { Coordinator, postReviewEscalation } from '../src/main/core/coordinator'
import { Log, type LogEntry } from '../src/main/core/log'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { NO_REVIEWER_MS, PARENT_STUCK_MS, PER_DAY, REPAIR_OWNER_AWAY_MS, Repair, repairSignature, STUCK_MS } from '../src/main/core/repair'
import { Roster } from '../src/main/core/roster'
import { Runtimes } from '../src/main/core/runtimes'
import type { BotRuntime, RuntimeChatRequest } from '../src/main/core/runtime'
import type { GitPullRequest, Project, Task, TaskReview } from '../src/shared/contract'
import { OLD_LOOK_VERDICT, reviewSource, Work } from '../src/main/core/work'
import * as git from '../src/main/core/git'
import * as knowledgeNote from '../src/main/core/knowledge/note'
import * as mergePolicy from '../src/main/core/reviewer-merge'
import { projectScope, TASK } from '../src/main/core/board'
import { manualMergeLine, reviewCardLine } from '../src/shared/review'
import { attemptReviews, roundLimitRethinking, roundTwoRethinking, stoppedReviewRounds } from '../src/shared/review-rounds'
import { CHANGED_AFTER_MAIN, decideNotice, MERGE_CARD_CONFLICT, NETWORK_RETRY_LIMIT, NETWORK_RETRY_MS, noticeLine, REVIEW_AFTER_MAIN, reviewExit } from '../src/shared/review-exits'
import { TASK_LEASE_TAKEOVER_MS } from '../src/shared/routing'
import { projectChatId } from '../src/shared/chats'
import { sharedData } from './shared-data'

vi.setConfig({ expect: { poll: { timeout: 7_000 } }, testTimeout: 20_000 })

const machines: Array<{ ctx: Context; dir: string }> = []
let asked: RuntimeChatRequest[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  for (const { ctx, dir } of machines.splice(0)) { await ctx.fiber.dispose(); rmSync(dir, { recursive: true, force: true }) }
  asked = []
})

async function machine(view?: () => Promise<GitPullRequest | undefined>, github = async (_args: readonly string[]): Promise<string> => { throw new Error('Fake GitHub: unexpected call') },
  dir = mkdtempSync(join(tmpdir(), 'perkos-repair-'))): Promise<Context> {
  vi.spyOn(mergePolicy, 'reviewedTree').mockResolvedValue('review-tree')
  const ctx = new Context()
  machines.push({ ctx, dir })
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir: dir })
  await ctx.plugin(Bots, { dataDir: dir })
  await ctx.plugin(Chats, { dataDir: dir })
  await sharedData(ctx, dir)
  await ctx.plugin(Projects, { dataDir: dir })
  await ctx.plugin(Work, { dataDir: dir, reviewSpacingMs: 0, ...(view ? { pullRequests: { view, find: async () => undefined, open: async () => { throw new Error('Unexpected open') } } } : {}), github })
  await ctx.plugin(Roster)
  await ctx.plugin(Coordinator)
  await ctx.plugin(Repair, { everyMs: 0 })
  for (const id of ['ollama', 'builtin']) {
    const runtime: BotRuntime = {
      id,
      status: async () => ({ id, label: id, where: 'Test', local: true, state: 'ready', detail: '', models: ['m'], defaultModel: 'm', actions: [] }),
      async *chat(request) { asked.push(request); yield { type: 'text', delta: request.reviewOnly ? 'Checked the diff and tests.\nVERDICT: approve' : 'Author result' } },
    }
    ctx.effect(() => ctx.runtimes.add(runtime))
  }
  return ctx
}

function board(ctx: Context) {
  ctx.bots.create({ name: 'Sparky', role: 'coordinator', runtime: 'builtin', model: '', instructions: '' })
  const author = ctx.bots.create({ name: 'Author', role: 'builder', runtime: 'ollama', model: '', instructions: '' })
  const reviewer = ctx.bots.create({ name: 'Reviewer', role: 'reviewer', runtime: 'builtin', model: '', instructions: '' })
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Project', goal: '' })
  ctx.projects.setReview(project.id, 'reviewer')
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Change', prompt: 'Do the change', agentId: author.id })
  return { project, task, author, reviewer }
}

/** Write a stuck notice now, then let time pass. */
function stuck(ctx: Context, taskId: string, notice: string, after: number) {
  ctx.projects.record(taskId, { status: 'Review', result: 'Result', reviewNotice: notice })
  const start = Date.now()
  vi.spyOn(Date, 'now').mockReturnValue(start + after)
}

function questions(ctx: Context, projectId: string) {
  return ctx.coordinator.messages(projectId).filter(message => message.kind === 'question' && message.ok !== true)
}

it.each([
  ['Review was interrupted.', 'reviews it again'],
  ['Reviewer did not confirm reading the whole diff.', 'asks another reviewer'],
])('lets a linked backup repair %s after ten minutes of silence', async (notice, action) => {
  const owner = await machine()
  const backup = await machine()
  const { project, task, reviewer: formerReviewer } = board(owner)
  const { reviewer } = board(backup)
  const scope = projectScope(project.id)
  const ownerId = owner.nodes.self().id
  const backupId = backup.nodes.self().id
  for (const [host, peer] of [[owner, backup], [backup, owner]] as const) {
    const peerId = peer.nodes.self().id
    writeFileSync(join(host.db.dataDir!, 'devices.json'), JSON.stringify([{ nodeId: peerId, key: peer.nodes.key!.jwk }]))
    vi.spyOn(host.nodes, 'takesOplogCheckpointsFrom').mockImplementation(id => id === peerId)
  }
  vi.spyOn(owner.work, 'reviewTasks').mockResolvedValue(undefined)
  const reachable = new Set([ownerId])
  vi.spyOn(backup.nodes, 'reachable').mockReturnValue(reachable)
  vi.useFakeTimers({ toFake: ['Date'] })
  backup.projects.adopt(project)
  owner.oplog.apply(scope, backup.oplog.since(scope, owner.oplog.vector(scope)))
  owner.projects.record(task.id, { status: 'In progress' })
  owner.projects.record(task.id, { status: 'Review', result: 'Shared result', reviewNotice: notice })
  const oldReview = { id: 'old-review', taskId: task.id, projectId: project.id, nodeId: ownerId, nodeName: 'Owner',
    agentId: formerReviewer.id, agentName: formerReviewer.name, round: 1,
    source: reviewSource(owner.projects.task(task.id)!), prompt: 'Review', state: 'queued' as const, note: '', createdAt: Date.now() }
  owner.projects.createReview(oldReview)
  owner.projects.recordReview(oldReview, { state: 'failed', note: notice, finishedAt: Date.now() })
  backup.oplog.apply(scope, owner.oplog.since(scope, backup.oplog.vector(scope)))
  const initial = backup.projects.task(task.id)!

  await backup.repair.pass()
  vi.setSystemTime(Date.now() + TASK_LEASE_TAKEOVER_MS)
  await backup.repair.pass()
  expect(backup.projects.task(task.id)?.ownerNode).toBe(ownerId)
  expect(owner.projects.task(task.id)?.repair).toBeUndefined()
  reachable.delete(ownerId)
  backup.emit('nodes/event', ownerId, { type: 'activity/link', online: false })
  vi.setSystemTime(Date.now() + REPAIR_OWNER_AWAY_MS - 1)
  await backup.repair.pass()
  expect(backup.projects.task(task.id)?.repair).toBeUndefined()
  vi.setSystemTime(Date.now() + 1)
  await backup.repair.pass()

  await expect.poll(() => backup.projects.task(task.id)?.reviewedBy).toBe(reviewer.name)
  const repaired = backup.projects.task(task.id)
  expect(repaired).toMatchObject({ ownerNode: backupId, ownerCounter: initial.ownerCounter! + 1,
    repair: { count: 1, note: expect.stringContaining(action) } })
  expect(repaired?.reviews).toEqual([
    expect.objectContaining({ id: oldReview.id, state: 'failed' }),
    expect.objectContaining({ nodeId: backupId, agentId: reviewer.id, state: 'approved' }),
  ])
  if (action === 'asks another reviewer') expect(repaired?.repair?.avoid).toBe(`${ownerId}:${formerReviewer.id}`)
  owner.oplog.apply(scope, backup.oplog.since(scope, owner.oplog.vector(scope)))
  expect(owner.projects.task(task.id)?.reviews).toEqual(repaired?.reviews)
  await owner.repair.pass()
  expect(owner.projects.task(task.id)?.repair?.count).toBe(1)
})

it('holds the person question while the approved network retry is pending', async () => {
  const ctx = await machine()
  const { project, task } = board(ctx)
  const notice = 'Waiting for you: fetch: Network retries exhausted: Could not resolve host'
  vi.spyOn(ctx.work, 'reviewTasks').mockResolvedValue(undefined)
  vi.useFakeTimers({ toFake: ['Date'] })
  ctx.projects.record(task.id, { status: 'Review', dispatchState: 'awaiting_merge', approvalBy: 'reviewer',
    reviewedBy: 'Reviewer', reviewNotice: notice })
  vi.setSystemTime(Date.now() + NETWORK_RETRY_MS)
  await ctx.repair.pass()
  expect(questions(ctx, project.id)).toHaveLength(0)
  ctx.projects.record(task.id, { mergeAgain: { tries: NETWORK_RETRY_LIMIT, at: Date.now() } })
  await ctx.repair.pass()
  await ctx.repair.pass()
  expect(questions(ctx, project.id)).toMatchObject([{ taskId: task.id, text: 'GitHub or git still cannot connect' }])
})

it('keeps the repair on the reachable owner even when the notice is old enough for takeover', async () => {
  const owner = await machine()
  const backup = await machine()
  const { project, task, reviewer } = board(owner)
  const scope = projectScope(project.id)
  vi.spyOn(backup.nodes, 'reachable').mockReturnValue(new Set([owner.nodes.self().id]))
  backup.projects.adopt(project)
  owner.oplog.apply(scope, backup.oplog.since(scope, owner.oplog.vector(scope)))
  owner.projects.record(task.id, { status: 'In progress' })
  stuck(owner, task.id, 'Review was interrupted.', TASK_LEASE_TAKEOVER_MS)
  backup.oplog.apply(scope, owner.oplog.since(scope, backup.oplog.vector(scope)))
  await backup.repair.pass()
  expect(backup.projects.task(task.id)?.repair).toBeUndefined()
  await owner.repair.pass()
  await expect.poll(() => owner.projects.task(task.id)?.reviewedBy).toBe(reviewer.name)
  expect(owner.projects.task(task.id)).toMatchObject({ ownerNode: owner.nodes.self().id, repair: { count: 1 } })
})

it.each(['empty', 'changed', 'dirty', 'unapproved'] as const)('rechecks a reviewer shipping notice on the next repair pass: %s', async scenario => {
  const ctx = await machine()
  const { task } = board(ctx)
  vi.spyOn(ctx.work, 'reviewTasks').mockResolvedValue(undefined)
  await ctx.plugin(Log, { dataDir: machines.at(-1)!.dir })
  const folder = join(machines.at(-1)!.dir, 'worktree')
  mkdirSync(folder)
  const sh = (...args: string[]) => execFileSync('git', args, { cwd: folder, encoding: 'utf8' }).trim()
  sh('init', '-q', '-b', 'main')
  sh('config', 'user.name', 'Test')
  sh('config', 'user.email', 'test@example.com')
  sh('commit', '-qm', 'Base', '--allow-empty')
  sh('checkout', '-qb', 'task')
  if (scenario === 'changed' || scenario === 'dirty') writeFileSync(join(folder, 'change.txt'), 'Change\n')
  if (scenario === 'changed') {
    sh('add', '.')
    sh('commit', '-qm', 'Change')
  }
  const reviewNotice = 'Waiting for you: no GitHub destination'
  ctx.projects.record(task.id, { status: 'Review', worktree: folder, branch: 'task', reviewNotice,
    ...(scenario === 'unapproved' ? {} : { reviewedBy: 'Reviewer', reviewedAt: Date.now() }) })

  await ctx.repair.pass()
  await ctx.repair.pass()
  const current = ctx.projects.task(task.id)
  const { entries } = await ctx.log.query({ eventPrefix: 'task.closed_empty', taskId: task.id })
  if (scenario === 'empty') {
    const note = 'Nothing to merge: the branch has no change over main.'
    expect(current?.status).toBe('Done')
    expect(current?.reviewNotice).toBeUndefined()
    expect(current?.proof).toContainEqual(expect.objectContaining({ status: 'passed', note }))
    expect(entries).toEqual([expect.objectContaining({ data: { reason: note } })])
  } else {
    expect(current).toMatchObject({ status: 'Review', reviewNotice })
    expect(entries).toEqual([])
  }
})

it.each([false, true])('asks immediately about the line limit, replacing an older question: %s', async older => {
  const ctx = await machine(); const { project, task } = board(ctx)
  vi.spyOn(ctx.work, 'reviewTasks').mockResolvedValue(undefined)
  await ctx.plugin(Log, { dataDir: machines.at(-1)!.dir })
  const lines: LogEntry[] = []
  ctx.on('log/entry', entry => { if (entry.event === 'repair.asked') lines.push(entry) })
  ctx.projects.record(task.id, { status: 'Review', result: 'Result', dispatchState: 'awaiting_merge', approvalBy: 'reviewer', reviewedBy: 'Reviewer', reviewedOn: 'Desk' })
  const old = older ? ctx.coordinator.ask(ctx.projects.task(task.id)!, 'Still stuck: the review was cancelled') : undefined
  const notice = 'Needs a manual merge on GitHub: 1315 changed lines, over the 1000-line limit'
  ctx.projects.record(task.id, { reviewNotice: notice })
  await ctx.repair.pass()
  expect(questions(ctx, project.id)).toHaveLength(1)
  expect(questions(ctx, project.id)[0]).toMatchObject({ text: 'It is larger than the merge limit', detail: expect.stringContaining(notice) })
  expect(questions(ctx, project.id)[0]?.detail).toContain('\nReviewed whole by Reviewer on Desk: approved.')
  expect(questions(ctx, project.id)[0]?.detail).toContain('Project settings')
  if (old) expect(ctx.coordinator.messages(project.id).find(message => message.id === old)).toMatchObject({ ok: true, answer: 'The cause changed.' })
  expect(lines.at(-1)?.data).toMatchObject({ asked: true })
  await ctx.repair.pass()
  expect(questions(ctx, project.id)).toHaveLength(1)
})

it.each([
  { notice: 'Needs a manual merge on GitHub: 1315 changed lines, over the 1000-line limit', oldLines: 1000, lowLines: 1200, raisedLines: 1500, oldDiff: 60_000, lowDiff: 60_000, raisedDiff: 60_000, ask: false },
  { notice: 'Waiting for you: the diff has 89000 characters, over the 60000-character limit for automatic merge', oldLines: 1000, lowLines: 1000, raisedLines: 1000, oldDiff: 60_000, lowDiff: 80_000, raisedDiff: 100_000, ask: false },
  { notice: 'Needs a manual merge on GitHub: 1315 changed lines, over the 1000-line limit', oldLines: 1000, lowLines: 1200, raisedLines: 1500, oldDiff: 60_000, lowDiff: 60_000, raisedDiff: 60_000, ask: true },
])('retries after a sufficient raise (ask: $ask): $notice', async limits => {
  const ctx = await machine(); const { project, task } = board(ctx)
  vi.spyOn(ctx.work, 'reviewTasks').mockResolvedValue(undefined)
  const retry = vi.spyOn(ctx.work, 'repairReview')
  await ctx.plugin(Log, { dataDir: machines.at(-1)!.dir })
  const journal: LogEntry[] = []
  ctx.on('log/entry', entry => { if (entry.event === 'merge.retried') journal.push(entry) })
  ctx.projects.setSelfRepair(project.id, !limits.ask)
  ctx.projects.setMergePolicy(project.id, [], limits.oldLines, limits.oldDiff)
  const repair = { version: ctx.nodes.self().version ?? 'unknown', count: 2, done: [], times: [Date.now()], note: '' }
  ctx.projects.record(task.id, { status: 'Review', reviewNotice: limits.notice, repair })
  const question = ctx.coordinator.ask(ctx.projects.task(task.id)!, 'It is larger than the merge limit')

  await ctx.repair.pass()
  expect(retry).not.toHaveBeenCalled()
  ctx.projects.setMergePolicy(project.id, [], limits.lowLines, limits.lowDiff)
  await ctx.repair.pass()
  expect(retry).not.toHaveBeenCalled()
  expect(ctx.projects.task(task.id)?.reviewNotice).toBe(limits.notice)
  expect(questions(ctx, project.id).map(message => message.id)).toContain(question)
  expect(journal).toEqual([])

  const beforeRetry = ctx.projects.task(task.id)?.repair
  expect(beforeRetry?.count).toBe(2)
  ctx.projects.setMergePolicy(project.id, [], limits.raisedLines, limits.raisedDiff)
  await ctx.repair.pass()
  await ctx.repair.pass()
  expect(retry).toHaveBeenCalledTimes(1)
  expect(ctx.projects.task(task.id)?.reviewNotice).toBeUndefined()
  expect(ctx.projects.task(task.id)?.repair).toEqual({ ...beforeRetry, note: 'The limit was raised: reviewing it again to merge.' })
  expect(journal).toEqual([expect.objectContaining({ taskId: task.id, data: { reason: 'merge limits changed' } })])
  expect(ctx.coordinator.messages(project.id).find(message => message.id === question)).toMatchObject({ ok: true, answer: 'The limit was raised.' })
})

it.each(['tests', 'source', 'mixed', 'across added lines'] as const)('routes a refused task commit containing matches in %s', async scenario => {
  const ctx = await machine()
  vi.spyOn(ctx.work, 'reviewTasks').mockResolvedValue(undefined)
  const { project, task } = board(ctx)
  if (scenario === 'source') ctx.projects.setReview(project.id, 'person')
  const folder = join(machines.at(-1)!.dir, 'worktree')
  mkdirSync(folder)
  const sh = (...args: string[]) => execFileSync('git', args, { cwd: folder, encoding: 'utf8' }).trim()
  sh('init', '-q', '-b', 'task')
  sh('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'Base')
  const head = sh('rev-parse', 'HEAD')
  const fake = ['sk', '-', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('')
  const testFile = 'tests/fixture.test.ts'
  const sourceFile = 'src/settings.ts'
  const acrossLines = scenario === 'across added lines'
  const multiline = '// synthetic credential marker\n// synthetic credential value'
  if (acrossLines) {
    // Exercise a matcher that needs the joined input without adding a production pattern.
    vi.spyOn(knowledgeNote, 'looksSecret').mockImplementation(text => text === multiline)
  }
  const files = scenario === 'mixed' ? [testFile, sourceFile] : [scenario === 'source' ? sourceFile : testFile]
  for (const file of files) {
    mkdirSync(join(folder, file.split('/')[0]!), { recursive: true })
    writeFileSync(join(folder, file), acrossLines ? `${multiline}\n` : `// fixture\nconst value = "${fake}"\nconst another = "${fake}"\n`)
  }
  ctx.projects.record(task.id, { status: 'Review', worktree: folder, branch: 'task', reviewRounds: 1 })
  const start = vi.spyOn(ctx.work, 'start').mockImplementation(() => undefined)
  const approved = await ctx.work.approve(task.id, scenario !== 'source')
  expect(sh('rev-parse', 'HEAD')).toBe(head)
  expect(approved.reviewNotice).not.toContain(fake)
  await ctx.repair.pass()
  if (scenario !== 'tests') {
    const location = acrossLines ? `${testFile}:?` : `${sourceFile}:2,3`
    expect(reviewExit(approved.reviewNotice).kind).toBe('person')
    expect(noticeLine(approved.reviewNotice!)).toContain(location)
    expect(questions(ctx, project.id)).toEqual([expect.objectContaining({ detail: expect.stringContaining(location) })])
    if (acrossLines) expect(questions(ctx, project.id)[0]?.detail).not.toContain('synthetic credential')
    expect(start).not.toHaveBeenCalled()
    expect(ctx.projects.task(task.id)?.repair?.count).toBe(0)
    return
  }
  expect(start).toHaveBeenCalledOnce()
  expect(questions(ctx, project.id)).toEqual([])
  expect(ctx.projects.task(task.id)).toMatchObject({
    feedbackBy: 'sparky', feedback: expect.stringContaining(`${testFile}:2,3`), repair: { count: 1 }, reviewRounds: 1,
  })
  const feedback = ctx.projects.task(task.id)!.feedback
  expect(feedback).toContain('build it at run time')
  expect(feedback).toContain('Unchanged lines are not checked.')
  expect(feedback).not.toContain(fake)

  writeFileSync(join(folder, testFile), `// moved to line two\n// fixture\nconst value = "${fake}"\n`)
  const refusedAgain = await ctx.work.approve(task.id, true)
  expect(reviewExit(refusedAgain.reviewNotice).kind).toBe('person')
  await ctx.repair.pass()
  expect(questions(ctx, project.id)).toEqual([expect.objectContaining({ detail: expect.stringContaining(`${testFile}:3`) })])
  expect(questions(ctx, project.id)[0]?.detail).not.toContain(fake)
  expect(start).toHaveBeenCalledOnce()
  expect(ctx.projects.task(task.id)).toMatchObject({ repair: { count: 1 }, reviewRounds: 1 })
})

it('applies a carried keep-latest request only on its named computer and once', async () => {
  const ctx = await machine()
  const { project } = board(ctx)
  ctx.oplog.write(`project:${project.id}`, 'project', project.id, { selfRepair: false })
  const keep = vi.spyOn(ctx.nodes, 'keepLatest').mockImplementation(() => {})
  const id = ctx.coordinator.notify(project.id, 'Keep it updated?', { kind: 'keep-latest', label: 'Keep it updated', nodeId: ctx.nodes.self().id })
  ctx.oplog.write(`project:${project.id}`, 'coordination', id, { carry: true, ok: true })
  const other = ctx.coordinator.notify(project.id, 'Keep it updated?', { kind: 'keep-latest', label: 'Keep it updated', nodeId: 'another' })
  ctx.oplog.write(`project:${project.id}`, 'coordination', other, { carry: true, ok: true })
  await ctx.repair.pass()
  await ctx.repair.pass()
  expect(keep).toHaveBeenCalledExactlyOnceWith(true)
  expect(ctx.oplog.get(`project:${project.id}`, 'coordination', id)).toMatchObject({ carried: true })
  expect(ctx.oplog.get(`project:${project.id}`, 'coordination', other)?.['carried']).not.toBe(true)
})

it('does nothing while the owner is due to merge an approved task again, and acts when the tries are spent', async () => {
  const ctx = await machine(); const { task } = board(ctx)
  const retry = vi.spyOn(ctx.work, 'repairReview')
  ctx.projects.record(task.id, { dispatchState: 'awaiting_merge', approvalBy: 'reviewer', reviewedBy: 'Reviewer', mergeAgain: { tries: 1, at: Date.now() } })
  stuck(ctx, task.id, 'Waiting for you: default branch changed during checks', STUCK_MS + 1_000)
  await ctx.repair.pass()
  expect(retry).not.toHaveBeenCalled()
  expect(ctx.projects.task(task.id)?.repair).toBeUndefined()
  ctx.projects.record(task.id, { mergeAgain: { tries: 4, at: Date.now() } })
  await ctx.repair.pass()
  expect(retry).toHaveBeenCalledTimes(1)
})

it('knows a way out of every notice the code writes', () => {
  const sources = ['src/main/core/work.ts', 'src/main/core/reviewer-merge.ts'].map(file => readFileSync(join(__dirname, '..', file), 'utf8'))
  const gates = [...sources[1]!.matchAll(/wait\('([^']+)'\)/g)].map(match => `Waiting for you: ${match[1]}`)
  const notices = [...sources[0]!.matchAll(/reviewNotice: '([^']+)'/g)].map(match => match[1]!)
  const failures = [
    'Reviewer returned an invalid verdict. The person needs to review this task.', 'Reviewer timed out.', 'Review stopped or timed out.',
    'Sign in to Claude Code to use your plan here. You can also run `claude auth login --claudeai` in a terminal.',
    "This agent's runtime is not available. Open Settings at the bottom left, under Models.",
    'Checks fail without this change: Typecheck: error TS2688', 'Waiting for you: diff too large for sonnet', 'Waiting for you: checks: Tests', 'Waiting for you: sensitive path: package.json',
    'Needs a manual merge on GitHub: 1315 changed lines, over the 1000-line limit', 'Waiting for you: fetch: fatal: unable to access',
    'Merge checks keep failing in tests this task did not change: tests/a.test.ts',
    'No reachable reviewer other than the author. The person needs to review this task.',
    OLD_LOOK_VERDICT, decideNotice('money', 'Pay for the plan?'), decideNotice('security', 'Let phones read it?'), decideNotice('direction', 'Which order?'), decideNotice('data', 'Delete the rows?'),
  ]
  expect(gates.length).toBeGreaterThan(20)
  for (const notice of [...gates, ...notices, ...failures]) expect(reviewExit(notice).reason, notice).not.toBe('unknown')
  expect(reviewExit('Waiting for you: The pull request has conflicts')).toMatchObject({ kind: 'send back', note: expect.stringContaining('git merge origin/main') })
  expect(reviewExit('Waiting for you: checks: Tests, Lint').note).toContain('Failed: Tests, Lint.')
  expect(reviewExit('Merged by PerkOS Runtime after Reviewer\'s review').kind).toBe('none')
  expect(reviewExit('Something new').kind).toBe('person')
  expect(reviewExit('Needs a manual merge on GitHub: the pull request has conflicts with the default branch').reason).toBe('the pull request has conflicts')
  expect(reviewExit('Needs a manual merge on GitHub: changes src/main/core/git.ts').kind).toBe('person')
  expect(reviewExit('Waiting for you: GitHub could not read pull request: Gh: HTTP 503')).toMatchObject({ kind: 'retry', reason: 'GitHub failed for a moment' })
  expect(reviewExit('Waiting for you: GitHub could not read pull request: Gh: HTTP 401')).toMatchObject({ kind: 'person', reason: 'GitHub refused the request' })
  expect(reviewExit('Sparky is rethinking this task after two send-backs.').kind).toBe('none')
  expect(reviewExit('Sparky asked you about it.').kind).toBe('none')
  expect(reviewExit('Waiting for checks on RUN-12').kind).toBe('none')
  expect(reviewExit('Running merge checks').kind).toBe('none')
})

it('reviews a task again once when a passing cause has stood for 15 minutes', async () => {
  const ctx = await machine(); const { project, task } = board(ctx)
  ctx.projects.record(task.id, { status: 'Review', result: 'Result', reviewNotice: 'Review cancelled because the task or project changed. The person needs to review.' })
  const start = Date.now()
  const now = vi.spyOn(Date, 'now').mockReturnValue(start + STUCK_MS - 60_000)
  await ctx.repair.pass()
  expect(ctx.projects.task(task.id)?.repair).toBeUndefined()
  now.mockReturnValue(start + STUCK_MS + 60_000)
  await ctx.repair.pass()
  await expect.poll(() => ctx.projects.task(task.id)?.reviewedBy).toBe('Reviewer')
  expect(ctx.projects.task(task.id)?.repair).toMatchObject({ count: 1, note: 'Sparky reviews it again: the review was cancelled.' })
  const chat = ctx.chats.history(projectChatId(project.id))
  expect(chat.at(-1)?.content).toContain('Sparky reviews it again')
  // Looking again at the same notice does nothing more.
  ctx.projects.record(task.id, { reviewedBy: null, reviewNotice: 'Review cancelled because the task or project changed. The person needs to review.' })
  now.mockReturnValue(start + 3 * STUCK_MS)
  await ctx.repair.pass()
  await ctx.repair.pass()
  await expect.poll(() => ctx.projects.task(task.id)?.reviewedBy).toBe('Reviewer')
  // The cause came back after Sparky moved the task: Sparky acts once more.
  expect(ctx.projects.task(task.id)?.repair?.count).toBe(2)
})

it('asks the person when the same cause comes back a third time', async () => {
  const ctx = await machine(); const { project, task } = board(ctx)
  const notice = 'Review cancelled because the task or project changed. The person needs to review.'
  const start = Date.now()
  const now = vi.spyOn(Date, 'now')
  for (const round of [1, 2, 3]) {
    ctx.projects.record(task.id, { status: 'Review', result: 'Result', reviewedBy: null, reviewNotice: notice })
    now.mockReturnValue(start + round * 2 * STUCK_MS)
    await ctx.repair.pass()
    if (round < 3) await expect.poll(() => ctx.projects.task(task.id)?.reviewedBy).toBe('Reviewer')
  }
  expect(ctx.projects.task(task.id)?.repair).toMatchObject({ count: 2, note: 'Sparky asked you about it.' })
  const [question] = questions(ctx, project.id)
  expect(question?.text).toBe('Still stuck: the review was cancelled')
  expect(question?.action).toEqual({ kind: 'review-again', label: 'Review it again' })
  // The question stands: looking again asks nothing new.
  await ctx.repair.pass()
  expect(questions(ctx, project.id)).toHaveLength(1)
})

it('journals each repair and each question with its reason and how long the work stood stuck', async () => {
  const ctx = await machine(); const { project, task } = board(ctx)
  await ctx.plugin(Log, { dataDir: machines.at(-1)!.dir })
  const lines: LogEntry[] = []
  ctx.on('log/entry', entry => { if (entry.event.startsWith('repair.')) lines.push(entry) })
  vi.spyOn(ctx.work, 'sendBack').mockImplementation(() => undefined)
  // Sent back alone.
  stuck(ctx, task.id, 'Waiting for you: The pull request has conflicts', STUCK_MS + 1_000)
  await ctx.repair.pass()
  expect(lines.at(-1)).toMatchObject({ event: 'repair.sent_back', data: { reason: 'the pull request has conflicts', stuckMs: expect.any(Number) } })
  expect((lines.at(-1)!.data as { stuckMs: number }).stuckMs).toBeGreaterThanOrEqual(STUCK_MS)
  // Reviewed again alone.
  const other = ctx.projects.createTask({ projectId: project.id, name: 'Other', prompt: 'x', agentId: task.agentId! })
  stuck(ctx, other.id, 'Review cancelled because the task or project changed. The person needs to review.', STUCK_MS + 1_000)
  await ctx.repair.pass()
  expect(lines.find(line => line.taskId === other.id)).toMatchObject({ event: 'repair.retried', data: { reason: 'the review was cancelled', stuckMs: expect.any(Number), durationMs: expect.any(Number) } })
  // Handed to the person again after the notice included in the question changes.
  const third = ctx.projects.createTask({ projectId: project.id, name: 'Third', prompt: 'x', agentId: task.agentId! })
  stuck(ctx, third.id, 'Something new', STUCK_MS + 1_000)
  await ctx.repair.pass()
  expect(lines.filter(line => line.taskId === third.id)).toEqual([expect.objectContaining({ event: 'repair.asked', data: expect.objectContaining({ reason: 'unknown', stuckMs: expect.any(Number), asked: true }) })])
  const original = questions(ctx, project.id).find(question => question.taskId === third.id)!
  ctx.projects.record(third.id, { reviewNotice: 'Something else new' })
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * STUCK_MS)
  await ctx.repair.pass()
  expect(lines.filter(line => line.taskId === third.id).at(-1)).toMatchObject({ event: 'repair.asked', data: { asked: true } })
  expect(ctx.coordinator.messages(project.id).find(question => question.id === original.id)).toMatchObject({
    ok: true, answer: REVIEW_QUESTION_CHANGED,
  })
  const replacements = questions(ctx, project.id).filter(question => question.taskId === third.id)
  expect(replacements).toHaveLength(1)
  expect(replacements[0]?.id).not.toBe(original.id)
})

it('asks another reviewer after an invalid verdict, putting the last one last', async () => {
  const ctx = await machine(); const { task } = board(ctx)
  const other = ctx.bots.create({ name: 'Second', role: 'reviewer', runtime: 'builtin', model: '', instructions: '' })
  const first = ctx.bots.list().find(bot => bot.name === 'Reviewer')!
  ctx.projects.record(task.id, { reviewRetry: { source: 's', attempts: 3, version: 'v', reviewer: `${ctx.nodes.self().id}:${first.id}` } })
  stuck(ctx, task.id, 'Reviewer returned an invalid verdict. The person needs to review this task.', STUCK_MS + 1)
  await ctx.repair.pass()
  await expect.poll(() => ctx.projects.task(task.id)?.reviewedBy).toBe(other.name)
  expect(ctx.projects.task(task.id)?.repair?.avoid).toBe(`${ctx.nodes.self().id}:${first.id}`)
})

it('asks for a local reviewer after a review storage notice', async () => {
  const ctx = await machine(); const { task } = board(ctx)
  const notice = 'diff is larger than 64 KB.'
  const review = vi.spyOn(ctx.work, 'repairReview')
  stuck(ctx, task.id, notice, STUCK_MS + 1)
  await ctx.repair.pass()
  expect(review).toHaveBeenCalledWith(task.id, expect.objectContaining({ localReviewNotice: notice }))
  await expect.poll(() => ctx.projects.task(task.id)?.reviewedBy).toBe('Reviewer')
})

it('sends a task with conflicts back to its builder with the rebase note', async () => {
  const ctx = await machine(); const { task } = board(ctx)
  const sendBack = vi.spyOn(ctx.work, 'sendBack').mockImplementation(() => undefined)
  stuck(ctx, task.id, 'Waiting for you: The pull request has conflicts', STUCK_MS + 1)
  await ctx.repair.pass()
  expect(sendBack).toHaveBeenCalledWith(task.id, expect.stringContaining('Merge the latest main into this branch yourself'))
  expect(ctx.projects.task(task.id)?.repair?.note).toBe('Sparky sent it back: the pull request has conflicts.')
})

it('stops after two repairs of a task and asks the person, with a button to review again', async () => {
  const ctx = await machine(); const { project, task } = board(ctx)
  const version = ctx.nodes.self().version ?? 'unknown'
  ctx.projects.record(task.id, { repair: { version, count: 2, done: [], times: [], note: '' } })
  stuck(ctx, task.id, 'Review was interrupted. The person needs to review this task.', STUCK_MS + 1)
  await ctx.repair.pass()
  const [question] = questions(ctx, project.id)
  expect(question?.text).toBe('Still stuck: the review was interrupted')
  expect(question?.detail).toContain('Sparky already moved it 2 times')
  expect(question?.action).toEqual({ kind: 'review-again', label: 'Review it again' })
  expect(ctx.projects.task(task.id)?.repair?.note).toBe('Sparky asked you about it.')
  await ctx.repair.pass()
  expect(questions(ctx, project.id)).toHaveLength(1)
  ctx.coordinator.act(project.id, question!.id)
  await expect.poll(() => ctx.projects.task(task.id)?.reviewedBy).toBe('Reviewer')
})

it('keeps to the daily budget of the project', async () => {
  const ctx = await machine(); const { project, task } = board(ctx)
  const other = ctx.projects.createTask({ projectId: project.id, name: 'Other', prompt: 'x' })
  const version = ctx.nodes.self().version ?? 'unknown'
  ctx.projects.record(other.id, { repair: { version, count: 1, done: [], times: Array.from({ length: PER_DAY }, () => Date.now()), note: 'n' } })
  stuck(ctx, task.id, 'Reviewer timed out.', STUCK_MS + 1)
  await ctx.repair.pass()
  expect(questions(ctx, project.id)[0]?.detail).toContain(`Sparky made ${PER_DAY} repairs in this project today`)
})

it('tells the person when no reviewer has been reachable for two hours', async () => {
  const ctx = await machine(); const { project, task, reviewer } = board(ctx)
  ctx.bots.remove(reviewer.id)
  stuck(ctx, task.id, 'No reachable reviewer other than the author. The person needs to review this task.', STUCK_MS + 1)
  await ctx.repair.pass()
  expect(questions(ctx, project.id)).toHaveLength(0)
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + NO_REVIEWER_MS)
  await ctx.repair.pass()
  expect(questions(ctx, project.id)[0]?.text).toContain('Has had no reviewer for')
  ctx.bots.create({ name: 'Reader', role: 'Reviewer', runtime: 'builtin', model: '', instructions: '' })
  await ctx.repair.pass()
  expect(questions(ctx, project.id)).toHaveLength(0)
})

it('leaves an open Health proposal as the only question after two hours', async () => {
  const ctx = await machine()
  const { project, task, reviewer } = board(ctx)
  ctx.bots.remove(reviewer.id)
  await ctx.plugin(Health, { dataDir: machines.at(-1)!.dir, everyMs: 0 })
  await ctx.health.ready
  stuck(ctx, task.id, 'No reachable reviewer other than the author. The person needs to review this task.', NO_REVIEWER_MS + 1)
  ctx.health.settle()
  const proposal = questions(ctx, project.id)[0]
  expect(proposal?.action?.kind).toBe('add-reviewer')
  await ctx.repair.pass()
  expect(questions(ctx, project.id).map(message => message.id)).toEqual([proposal?.id])
})

it('asks whether to drop the wait on a parent stuck for hours, and drops it on the button', async () => {
  const ctx = await machine(); const { project, task: parent } = board(ctx)
  const child = ctx.projects.createTask({ projectId: project.id, name: 'Child', prompt: 'x', parents: [parent.id], ownerNode: ctx.nodes.self().id })
  ctx.projects.record(parent.id, { status: 'Review', result: 'Result', reviewNotice: 'Person decided.' })
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + PARENT_STUCK_MS + 60_000)
  await ctx.repair.pass()
  const question = questions(ctx, project.id).find(message => message.taskId === child.id)
  expect(question?.action).toEqual({ kind: 'drop-wait', label: 'Drop the wait', parentId: parent.id })
  ctx.coordinator.act(project.id, question!.id)
  expect(ctx.projects.task(child.id)?.parents ?? []).toEqual([])
})

it.each(['stopped', 'failed', 'held'] as const)('counts two hours from the first stop for a %s parent, even if its text changes', async state => {
  const ctx = await machine(); const { project, task: parent } = board(ctx)
  const child = ctx.projects.createTask({ projectId: project.id, name: 'Child', parents: [parent.id], ownerNode: ctx.nodes.self().id })
  const childQuestions = () => questions(ctx, project.id).filter(message => message.taskId === child.id)
  vi.useFakeTimers({ toFake: ['Date'] })
  const start = Date.now()
  if (state === 'stopped') ctx.projects.record(parent.id, { status: 'Review', reviewNotice: 'Review stopped.' })
  else ctx.projects.record(parent.id, { dispatchState: state, error: 'First error' })

  vi.setSystemTime(start + PARENT_STUCK_MS - 60_000)
  if (state === 'stopped') ctx.projects.record(parent.id, { reviewNotice: 'Waiting for you: no project checks configured' })
  else ctx.projects.record(parent.id, { error: 'Updated error' })
  vi.setSystemTime(start + PARENT_STUCK_MS - 1)
  await ctx.repair.pass()
  expect(childQuestions()).toEqual([])

  vi.setSystemTime(start + PARENT_STUCK_MS)
  await ctx.repair.pass()
  const asked = childQuestions()
  expect(asked).toHaveLength(1)
  expect(asked[0]?.detail).toContain(state === 'stopped' ? 'no project checks configured' : 'Updated error')
  await ctx.repair.pass()
  expect(childQuestions().map(message => message.id)).toEqual(asked.map(message => message.id))
})

it('offers to drop disjoint waits behind a held task as soon as four tasks depend on it', async () => {
  const ctx = await machine()
  const { project, task: blocker } = board(ctx)
  const add = (name: string, parent: Task, file: string) => ctx.projects.createTask({
    projectId: project.id, name, files: [file], parents: [parent.id], ownerNode: ctx.nodes.self().id,
  })
  ctx.projects.updateTask(blocker.id, { files: ['shared.ts'] })
  const direct = add('Direct', blocker, 'direct.ts')
  const shared = add('Shared', blocker, 'shared.ts')
  const indirect = add('Indirect', shared, 'indirect.ts')
  ctx.projects.record(blocker.id, { dispatchState: 'held', error: 'Needs a file' })
  await ctx.repair.pass()
  expect(questions(ctx, project.id)).toEqual([])

  const fourth = add('Fourth', indirect, 'fourth.ts')
  await ctx.repair.pass()
  const offers = new Map(questions(ctx, project.id).map(question => [question.taskId, question]))
  expect([...offers.keys()].sort()).toEqual([direct.id, indirect.id, fourth.id].sort())
  expect(offers.get(indirect.id)).toMatchObject({
    action: { kind: 'drop-wait', parentId: shared.id, blockerId: blocker.id },
    text: expect.stringContaining('4 tasks wait behind it'),
  })
  expect(ctx.projects.task(indirect.id)?.parents).toEqual([shared.id])
  ctx.coordinator.act(project.id, offers.get(indirect.id)!.id)
  expect(ctx.projects.task(indirect.id)?.parents ?? []).toEqual([])
  expect(ctx.projects.task(shared.id)?.parents).toEqual([blocker.id])
  ctx.coordinator.act(project.id, offers.get(fourth.id)!.id)
  expect(ctx.projects.task(fourth.id)?.parents).toEqual([indirect.id])
  ctx.coordinator.act(project.id, offers.get(direct.id)!.id)
  expect(ctx.projects.task(direct.id)?.parents ?? []).toEqual([])
})

it('starts a new wait clock after a parent resumes work', async () => {
  const ctx = await machine(); const { project, task: parent } = board(ctx)
  const child = ctx.projects.createTask({ projectId: project.id, name: 'Child', parents: [parent.id], ownerNode: ctx.nodes.self().id })
  const childQuestions = () => questions(ctx, project.id).filter(message => message.taskId === child.id)
  vi.useFakeTimers({ toFake: ['Date'] })
  const start = Date.now()
  ctx.projects.record(parent.id, { dispatchState: 'held', error: 'First stop' })
  vi.setSystemTime(start + 40 * 60_000)
  ctx.projects.record(parent.id, { status: 'In progress', dispatchState: 'working', error: null })
  const second = start + 60 * 60_000
  vi.setSystemTime(second)
  ctx.projects.record(parent.id, { status: 'Backlog', dispatchState: 'held', error: 'Second stop' })
  vi.setSystemTime(start + PARENT_STUCK_MS)
  await ctx.repair.pass()
  expect(childQuestions()).toEqual([])
  vi.setSystemTime(second + PARENT_STUCK_MS)
  await ctx.repair.pass()
  expect(childQuestions()[0]?.detail).toContain('Second stop')
})

it('settles its own questions once the wait or the review they were about is over', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const ctx = await machine(); const { project, task: parent } = board(ctx)
  const child = ctx.projects.createTask({ projectId: project.id, name: 'Child', prompt: 'x', parents: [parent.id], ownerNode: ctx.nodes.self().id })
  ctx.projects.record(parent.id, { status: 'Review', result: 'Result', reviewNotice: 'Person decided.' })
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + PARENT_STUCK_MS + 60_000)
  await ctx.repair.pass()
  ctx.coordinator.reviewEscalation(ctx.projects.task(parent.id)!, 'The reviewer note.')
  // Escalating the parent leaves its existing question open without duplicating it.
  expect(questions(ctx, project.id).map(message => message.taskId).sort()).toEqual([child.id, parent.id].sort())
  // Nothing changed yet: both still need the person.
  expect(ctx.coordinator.settle(project.id)).toBe(0)

  // The person sends the parent back to work: its Review question is over, and so is the wait on a stuck Review.
  const open = questions(ctx, project.id).length
  const close = vi.spyOn(ctx.coordinator, 'close')
  ctx.projects.record(parent.id, { status: 'Backlog', reviewNotice: null })
  await vi.advanceTimersByTimeAsync(0)
  expect(questions(ctx, project.id)).toHaveLength(0)
  // Each one once, although settling a question changes the project again.
  expect(open).toBe(2)
  expect(close).toHaveBeenCalledTimes(open)
  const answers = ctx.coordinator.messages(project.id).filter(message => message.ok === true).map(message => message.answer)
  expect(answers).toContain(`${parent.code} left Review.`)
  expect(answers).toContain(`${parent.code} is no longer stuck in Review.`)
  expect(ctx.projects.task(child.id)?.parents).toEqual([parent.id])
})

it('settles a question about a task that got done, on the next look', async () => {
  const ctx = await machine(); const { project, task } = board(ctx)
  ctx.projects.record(task.id, { status: 'Review', result: 'Result' })
  ctx.coordinator.reviewEscalation(ctx.projects.task(task.id)!, 'The reviewer note.')
  // Written without a board event, as when it arrives from a linked computer.
  ctx.oplog.write(`project:${project.id}`, 'task', task.id, { status: 'Done' })
  expect(ctx.projects.task(task.id)?.status).toBe('Done')
  await ctx.repair.pass()
  expect(questions(ctx, project.id)).toHaveLength(0)
  expect(ctx.coordinator.messages(project.id)[0]).toMatchObject({ ok: true, answer: `${task.code} is done.` })
})

it('asks the builder only to resolve the files when the app left the merge open in its folder', async () => {
  const ctx = await machine(); const { task } = board(ctx)
  ctx.projects.record(task.id, { worktree: '/fake', pushRepo: 'owner/repo', branch: 'task' })
  vi.spyOn(ctx.work, 'bringUpToDate').mockResolvedValue({ kind: 'conflicts', files: ['src/app.ts'], kept: true })
  const sendBack = vi.spyOn(ctx.work, 'sendBack').mockImplementation(() => undefined)
  stuck(ctx, task.id, 'Needs a manual merge on GitHub: the pull request has conflicts with the default branch', 0)
  await ctx.repair.pass()
  await expect.poll(() => sendBack.mock.calls.length).toBe(1)
  const note = sendBack.mock.calls[0]![1]
  expect(note).toContain('The app merged the latest main into this folder and stopped at conflicts in src/app.ts')
  expect(note).toContain('Do not run git')
  expect(note).not.toContain('git merge origin/main')
})

it.each([false, true])('sends failed merge check output with recent merges when present: %s', async recent => {
  const ctx = await machine(); const { project, task } = board(ctx)
  const sendBack = vi.spyOn(ctx.work, 'sendBack').mockImplementation(() => undefined)
  const reviewedAt = Date.now() - 10_000
  const clock = vi.spyOn(Date, 'now')
  const finish = (offset: number, merged = true, projectId = project.id) => {
    const name = `Change ${offset}`
    clock.mockReturnValue(reviewedAt + offset)
    const other = ctx.projects.createTask({ projectId, name, prompt: 'x' })
    ctx.projects.record(other.id, { status: 'Done', ...(merged ? { proof: [{ label: 'Merged', status: 'passed', at: Date.now() }] } : {}) })
    return `${other.code} (${name})`
  }
  finish(-1)
  finish(0)
  finish(8, false)
  finish(9, true, ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Other project', goal: '' }).id)
  const changes = recent ? [3, 6, 1, 5, 2, 4].map(offset => [offset, finish(offset)] as const) : []
  const latest = changes.sort(([a], [b]) => b - a).slice(0, 5).map(([, label]) => label)
  clock.mockRestore()
  const mergeCheckOutput = 'Tests (npm test)\n× keeps the composer on screen\nAssertionError: expected 86 to be 90'
  ctx.projects.record(task.id, { reviewedAt, mergeCheckOutput })
  stuck(ctx, task.id, 'Waiting for you: checks: Tests', STUCK_MS + 1)
  await ctx.repair.pass()
  await expect.poll(() => sendBack.mock.calls.length).toBe(1)
  const mainChanges = recent ? `\n\nMain changed after your work was reviewed. These tasks merged since: ${latest.join(', ')}. Bring your tests in line with what they changed.` : ''
  expect(sendBack.mock.calls[0]![1]).toBe(
    `These checks failed before the merge. Fix them without changing behavior. Failed: Tests.${mainChanges}\n\nWhat the failed check printed:\n${mergeCheckOutput}`,
  )
})

it('leaves a base check failure with the approved task without asking about it', async () => {
  const ctx = await machine(); const { project, task } = board(ctx)
  const sendBack = vi.spyOn(ctx.work, 'sendBack').mockImplementation(() => undefined)
  const notice = 'Checks fail without this change: Typecheck: error TS2688'
  stuck(ctx, task.id, notice, STUCK_MS + 1)
  await ctx.repair.pass()
  expect(sendBack).not.toHaveBeenCalled()
  expect(questions(ctx, project.id)).toEqual([])
  expect(ctx.projects.task(task.id)).toMatchObject({ status: 'Review', reviewNotice: notice })
})

it('reviews a task again when the person asks, with three fresh rounds', async () => {
  const ctx = await machine(); const { task } = board(ctx)
  ctx.projects.record(task.id, { status: 'Review', result: 'Result', reviewRounds: 4, reviewRoundLimit: 4, reviewRoundLimitNote: 'Sparky focused the builder.', reviewNotice: 'Stopped after 4 reviewer rounds. The person needs to review this task.' })
  expect(ctx.repair.reviewAgain(ctx.projects.task(task.id)!)).toBe(true)
  const again = ctx.projects.task(task.id)!
  // Without the fresh rounds the next review would stop at once, unread.
  expect(again.reviewRounds).toBeUndefined()
  expect(again.reviewRoundLimit).toBeUndefined()
  expect(again.reviewRoundLimitNote).toBeUndefined()
  expect(again.repair?.note).toBe('The person asked Sparky to review it again.')
  await expect.poll(() => ctx.projects.task(task.id)?.reviewedBy).toBe('Reviewer')
})

it('rechecks the base with Stuck work off without spending a repair try', async () => {
  const ctx = await machine(); const { project, task } = board(ctx)
  const check = vi.spyOn(ctx.work, 'recheckBase')
  ctx.projects.setSelfRepair(project.id, false)
  expect(ctx.projects.project(project.id)?.selfRepair).toBe(false)
  const notice = 'Checks fail without this change: Typecheck'
  stuck(ctx, task.id, notice, STUCK_MS + 1)
  const repair = { version: '1', count: 2, times: [Date.now()], done: [], note: 'Earlier repair' }
  ctx.projects.record(task.id, { repair, checksWithout: { key: 'types', base: 'base', checks: ['Typecheck'], firstError: 'missing types', at: Date.now() } })
  await ctx.repair.pass()
  expect(check).toHaveBeenCalledWith(project.id, expect.objectContaining({ project: expect.objectContaining({ id: project.id }) }))
  expect(ctx.projects.task(task.id)?.repair).toEqual(repair)
  expect(asked).toHaveLength(0)
})

it('merges the latest main itself before sending a task with conflicts back', async () => {
  const ctx = await machine(); const { task } = board(ctx)
  await ctx.plugin(Log, { dataDir: machines.at(-1)!.dir })
  ctx.projects.record(task.id, { worktree: '/fake', pushRepo: 'owner/repo', branch: 'task' })
  const bring = vi.spyOn(ctx.work, 'bringUpToDate').mockResolvedValue({ kind: 'merged' })
  const review = vi.spyOn(ctx.work, 'repairReview').mockReturnValue(true)
  stuck(ctx, task.id, 'Waiting for you: The pull request has conflicts', STUCK_MS + 1)
  await ctx.repair.pass()
  await expect.poll(() => review.mock.calls.length).toBe(1)
  expect(bring).toHaveBeenCalledWith(task.id, true)
  expect(review.mock.calls[0]![1].note).toBe('Sparky merged the latest main into it, so it is reviewed again.')
  expect((await ctx.log.query({ eventPrefix: 'repair.merge_finished', taskId: task.id })).entries).toEqual([
    expect.objectContaining({ data: { outcome: 'reviewed again', durationMs: expect.any(Number) } }),
  ])
})

it('sends a task back with the files when the latest main conflicts with it', async () => {
  const ctx = await machine(); const { task } = board(ctx)
  ctx.projects.record(task.id, { worktree: '/fake', pushRepo: 'owner/repo', branch: 'task' })
  vi.spyOn(ctx.work, 'bringUpToDate').mockResolvedValue({ kind: 'conflicts', files: ['src/app.ts'] })
  const sendBack = vi.spyOn(ctx.work, 'sendBack').mockImplementation(() => undefined)
  stuck(ctx, task.id, 'Waiting for you: The pull request has conflicts', STUCK_MS + 1)
  await ctx.repair.pass()
  await expect.poll(() => sendBack.mock.calls.length).toBe(1)
  expect(sendBack.mock.calls[0]![1]).toContain('resolve the conflicts in src/app.ts')
  expect(sendBack.mock.calls[0]![1]).toContain('Do not copy files from main')
})

it.each(['MERGED', 'OPEN', 'unreadable'] as const)('checks the PR before repairing failed checks: %s', async state => {
  const view = vi.fn(async () => {
    if (state === 'unreadable') throw new Error('GitHub unavailable')
    return { number: 1, url: 'https://github.com/a/b/pull/1', title: 'Change', state }
  })
  const ctx = await machine(view); const { task } = board(ctx)
  ctx.projects.record(task.id, { pr: 'https://github.com/a/b/pull/1', worktree: machines.at(-1)!.dir, dispatchState: 'awaiting_merge' })
  const sendBack = vi.spyOn(ctx.work, 'sendBack').mockImplementation(() => undefined)
  stuck(ctx, task.id, 'Waiting for you: checks: Tests', STUCK_MS + 1)
  await ctx.repair.pass()
  expect(view).toHaveBeenCalled()
  expect(sendBack).toHaveBeenCalledTimes(state === 'OPEN' ? 1 : 0)
  expect(asked).toHaveLength(0)
  const current = ctx.projects.task(task.id)!
  if (state === 'MERGED') {
    expect(current.status).toBe('Done')
    expect(current.dispatchState).toBeUndefined()
    expect(current.proof).toContainEqual(expect.objectContaining({ label: 'Merged', status: 'passed' }))
  } else if (state === 'unreadable') {
    expect(current.status).toBe('Review')
    expect(current.dispatchState).toBe('awaiting_merge')
    expect(current.repair).toBeUndefined()
    await ctx.repair.pass()
    expect(view).toHaveBeenCalledTimes(2)
  }
})

it.each([
  ['Waiting for you: task or project changed during checks', 'MERGED'],
  ['Waiting for you: task or project changed during checks', 'OPEN'],
  ['Waiting for you: task or project changed during checks', 'CLOSED'],
  ['Waiting for you: task or project changed during checks', 'unreadable'],
  ['Reviewer returned an invalid verdict. The person needs to review this task.', 'MERGED'],
] as const)('checks the PR before repairing %s: %s', async (notice, state) => {
  const view = vi.fn(async () => {
    if (state === 'unreadable') throw new Error('GitHub unavailable')
    return { number: 1, url: 'https://github.com/a/b/pull/1', title: 'Change', state }
  })
  const ctx = await machine(view); const { project, task } = board(ctx)
  // The temporary worktree in this fixture is a plain folder.
  vi.spyOn(git, 'gitWorkDiff').mockResolvedValue('diff')
  ctx.projects.record(task.id, { pr: 'https://github.com/a/b/pull/1', worktree: machines.at(-1)!.dir, dispatchState: 'awaiting_merge' })
  const review = vi.spyOn(ctx.work, 'repairReview')
  const sendBack = vi.spyOn(ctx.work, 'sendBack')
  stuck(ctx, task.id, notice, STUCK_MS + 1)
  await ctx.repair.pass()
  expect(view).toHaveBeenCalledOnce()
  expect(sendBack).not.toHaveBeenCalled()
  expect(questions(ctx, project.id)).toHaveLength(0)
  if (state === 'OPEN' || state === 'unreadable') {
    expect(review).toHaveBeenCalledOnce()
    await expect.poll(() => ctx.projects.task(task.id)?.reviewedBy).toBe('Reviewer')
    expect(ctx.projects.task(task.id)?.repair?.count).toBe(1)
  } else {
    expect(review).not.toHaveBeenCalled()
    expect(asked).toHaveLength(0)
    const current = ctx.projects.task(task.id)!
    expect(current.status).toBe(state === 'MERGED' ? 'Done' : 'Review')
    expect(current.dispatchState).toBeUndefined()
    expect(current.repair).toBeUndefined()
    if (state === 'MERGED') expect(current.proof).toContainEqual(expect.objectContaining({ label: 'Merged', status: 'passed' }))
    else expect(current.error).toContain('closed without merging')
  }
})

it('finishes an already merged PR without preparing its merge or checks', async () => {
  const ctx = await machine(async () => ({ number: 1, url: 'https://github.com/a/b/pull/1', title: 'Change', state: 'MERGED' }))
  const { task } = board(ctx)
  ctx.projects.record(task.id, { status: 'Review', pr: 'https://github.com/a/b/pull/1', worktree: machines.at(-1)!.dir, dispatchState: 'awaiting_merge' })
  const prepare = vi.spyOn(ctx.work as unknown as { prepareMerge(): Promise<void> }, 'prepareMerge')
  await ctx.work.checkMerges()
  expect(ctx.projects.task(task.id)?.status).toBe('Done')
  expect(prepare).not.toHaveBeenCalled()
})

it.each(['conflicts', 'failed'] as const)('checks again after merging main returns %s', async kind => {
  let reads = 0
  const ctx = await machine(async () => ({ number: 1, url: 'https://github.com/a/b/pull/1', title: 'Change', state: ++reads === 1 ? 'OPEN' : 'MERGED' }))
  const { task } = board(ctx)
  ctx.projects.record(task.id, { pr: 'https://github.com/a/b/pull/1', worktree: machines.at(-1)!.dir, pushRepo: 'a/b', branch: 'task', dispatchState: 'awaiting_merge' })
  const bring = vi.spyOn(ctx.work, 'bringUpToDate')
  if (kind === 'conflicts') bring.mockResolvedValue({ kind: 'conflicts', files: ['src/app.ts'] })
  else bring.mockRejectedValue(new Error('Merge failed'))
  const sendBack = vi.spyOn(ctx.work, 'sendBack').mockImplementation(() => undefined)
  stuck(ctx, task.id, 'Waiting for you: The pull request has conflicts', STUCK_MS + 1)
  await ctx.repair.pass()
  await expect.poll(() => ctx.projects.task(task.id)?.status).toBe('Done')
  expect(sendBack).not.toHaveBeenCalled()
  expect(asked).toHaveLength(0)
})

it('waits 15 minutes for another send back notice', async () => {
  const ctx = await machine(); const { task } = board(ctx)
  const sendBack = vi.spyOn(ctx.work, 'sendBack').mockImplementation(() => undefined)
  stuck(ctx, task.id, 'Waiting for you: checks: Tests', STUCK_MS - 60_000)
  await ctx.repair.pass()
  expect(sendBack).not.toHaveBeenCalled()
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000)
  await ctx.repair.pass()
  expect(sendBack).toHaveBeenCalledOnce()
})
it('does not touch a fresh notice that needs the person', async () => {
  const ctx = await machine(); const { task } = board(ctx)
  const sendBack = vi.spyOn(ctx.work, 'sendBack')
  const bring = vi.spyOn(ctx.work, 'bringUpToDate')
  stuck(ctx, task.id, 'Needs a manual merge on GitHub: changes package.json (a sensitive path)', 0)
  const before = ctx.projects.task(task.id)
  await ctx.repair.pass()
  expect(sendBack).not.toHaveBeenCalled()
  expect(bring).not.toHaveBeenCalled()
  expect(ctx.projects.task(task.id)).toEqual(before)
})

it('asks the person immediately when a conflict has exhausted the repair tries', async () => {
  const ctx = await machine(); const { project, task } = board(ctx)
  const version = ctx.nodes.self().version ?? 'unknown'
  ctx.projects.record(task.id, { repair: { version, count: 2, done: [], times: [], note: '' } })
  const sendBack = vi.spyOn(ctx.work, 'sendBack')
  const bring = vi.spyOn(ctx.work, 'bringUpToDate')
  stuck(ctx, task.id, 'Needs a manual merge on GitHub: the pull request has conflicts with the default branch', 0)
  await ctx.repair.pass()
  expect(sendBack).not.toHaveBeenCalled()
  expect(bring).not.toHaveBeenCalled()
  expect(questions(ctx, project.id)[0]?.detail).toContain('Sparky already moved it 2 times')
})


it.each([2, 3])('recovers an abandoned rethink at round %i after ten minutes', async rounds => {
  const ctx = await machine()
  const { project, task, reviewer } = board(ctx)
  const sendBack = vi.spyOn(ctx.work, 'sendBack').mockImplementation(() => undefined)
  const notice = rounds === 2 ? roundTwoRethinking : roundLimitRethinking(rounds)
  ctx.projects.record(task.id, { status: 'Review', result: 'Result', reviewNotice: notice, reviewRounds: rounds })
  // A round-two rethink cut by a restart goes back on the next review pass. This one ended and left the task waiting.
  if (rounds === 2) ctx.oplog.write(projectScope(project.id), 'rethink', task.id, { at: 1, endedAt: 2 })
  const node = ctx.nodes.self()
  ctx.projects.createReview({
    id: 'send-back', projectId: project.id, taskId: task.id, round: rounds, agentId: reviewer.id, agentName: reviewer.name,
    nodeId: node.id, nodeName: node.name, source: '', prompt: '', createdAt: 1, state: 'queued', note: '',
  })
  ctx.projects.recordReview(ctx.projects.reviewSummaries(project.id)[0]!, { state: 'sent back', note: 'Fix src/own.ts.', finishedAt: 2 })
  const since = Date.parse(ctx.oplog.changedAt(projectScope(project.id), TASK, 'reviewNotice').get(task.id)!)
  const now = vi.spyOn(Date, 'now').mockReturnValue(since + 10 * 60_000 - 1)
  await ctx.repair.pass()
  expect(ctx.projects.task(task.id)?.reviewNotice).toBe(notice)
  expect(sendBack).not.toHaveBeenCalled()
  expect(questions(ctx, project.id)).toHaveLength(0)

  const running = vi.spyOn(ctx.coordinator, 'isRethinking').mockReturnValue(true)
  now.mockReturnValue(since + 10 * 60_000)
  await ctx.repair.pass()
  expect(ctx.projects.task(task.id)?.reviewNotice).toBe(notice)
  expect(sendBack).not.toHaveBeenCalled()
  running.mockRestore()

  await ctx.repair.pass()
  if (rounds === 2) {
    expect(sendBack).toHaveBeenCalledExactlyOnceWith(task.id, 'Fix src/own.ts.', 'reviewer')
    expect(questions(ctx, project.id)).toHaveLength(0)
  } else {
    expect(sendBack).not.toHaveBeenCalled()
    expect(ctx.projects.task(task.id)?.reviewNotice).toMatch(/^Stopped after 3 reviewer rounds/)
    await ctx.repair.pass()
    expect(questions(ctx, project.id)).toEqual([expect.objectContaining({ detail: 'Fix src/own.ts.' })])
  }
})

it('keeps a standing question across an app update', async () => {
  const ctx = await machine(); const { task, project } = board(ctx)
  stuck(ctx, task.id, 'Review stopped.', STUCK_MS + 1)
  await ctx.repair.pass()
  const first = ctx.projects.task(task.id)!.repair!
  for (const message of questions(ctx, project.id)) ctx.coordinator.close(project.id, message.id, 'Read it')
  const self = ctx.nodes.self.bind(ctx.nodes)
  vi.spyOn(ctx.nodes, 'self').mockImplementation(() => ({ ...self(), version: 'version-B' }))
  await ctx.repair.pass()
  expect(questions(ctx, project.id)).toHaveLength(0)
  expect(ctx.projects.task(task.id)!.repair!.done).toEqual(first.done)
})

it('resets the two tries in a new version and keeps the repair times', async () => {
  const ctx = await machine(); const { task } = board(ctx)
  const times = [Date.now(), Date.now()]
  ctx.projects.record(task.id, { repair: { version: 'version-A', count: 2, done: ['earlier'], times, note: '' } })
  vi.spyOn(ctx.work, 'repairReview')
  stuck(ctx, task.id, 'Review cancelled because the task or project changed.', STUCK_MS + 1)
  await ctx.repair.pass()
  expect(ctx.projects.task(task.id)?.repair).toMatchObject({ count: 1, done: expect.arrayContaining(['earlier']), times: expect.arrayContaining(times) })
  await expect.poll(() => ctx.projects.task(task.id)?.reviewedBy).toBe('Reviewer')
  ctx.projects.record(task.id, { reviewedBy: null })
  stuck(ctx, task.id, 'Paused by the emergency stop.', STUCK_MS + 1)
  await ctx.repair.pass()
  expect(ctx.projects.task(task.id)?.repair?.count).toBe(2)
})

it('counts the daily budget across app versions', async () => {
  const ctx = await machine(); const { task, project, author } = board(ctx)
  const self = ctx.nodes.self.bind(ctx.nodes)
  let version = 'version-A'
  vi.spyOn(ctx.nodes, 'self').mockImplementation(() => ({ ...self(), version }))
  // Seed repairs from earlier updates, then perform one repair in each version.
  ctx.projects.record(task.id, { repair: { version: 'version-A', count: 0, done: [], times: Array.from({ length: 18 }, () => Date.now()), note: '' } })
  const repairReview = vi.spyOn(ctx.work, 'repairReview')
  stuck(ctx, task.id, 'Review cancelled because the task or project changed.', STUCK_MS + 1)
  await ctx.repair.pass()
  expect(ctx.projects.task(task.id)?.repair).toMatchObject({ version: 'version-A', count: 1 })
  await expect.poll(() => ctx.projects.task(task.id)?.reviewedBy).toBe('Reviewer')
  version = 'version-B'
  ctx.projects.record(task.id, { reviewedBy: null })
  stuck(ctx, task.id, 'Paused by the emergency stop.', STUCK_MS + 1)
  await ctx.repair.pass()
  expect(ctx.projects.task(task.id)?.repair).toMatchObject({ version: 'version-B', count: 1 })
  await expect.poll(() => ctx.projects.task(task.id)?.reviewedBy).toBe('Reviewer')

  const next = ctx.projects.createTask({ projectId: project.id, name: 'Next repair', prompt: 'x', agentId: author.id })
  stuck(ctx, next.id, 'Reviewer timed out.', STUCK_MS + 1)
  await ctx.repair.pass()
  expect(repairReview).toHaveBeenCalledTimes(2)
  expect(questions(ctx, project.id)[0]?.detail).toContain('20 repairs')
})

it.each([true, false])('only skips Person decided when approved and awaiting merge: %s', async approved => {
  const ctx = await machine(); const { task, project } = board(ctx)
  if (approved) ctx.projects.record(task.id, { dispatchState: 'awaiting_merge', approvalBy: 'person' })
  stuck(ctx, task.id, 'Person decided.', STUCK_MS + 1)
  await ctx.repair.pass()
  expect(questions(ctx, project.id)).toHaveLength(approved ? 0 : 1)
})


it('recognizes a standing question saved with the old versioned signature', async () => {
  const ctx = await machine(); const { task, project } = board(ctx)
  stuck(ctx, task.id, 'Review stopped.', STUCK_MS + 1)
  const since = ctx.oplog.changedAt(`project:${project.id}`, 'task', 'reviewNotice').get(task.id)!
  const done = [repairSignature(task.id, 'person', 'the person stopped it', 'version-A', since)]
  ctx.projects.record(task.id, { repair: { version: 'version-A', count: 2, done, times: [], note: '' } })
  await ctx.repair.pass()
  expect(questions(ctx, project.id)).toHaveLength(0)
  expect(ctx.projects.task(task.id)?.repair?.count).toBe(0)
})


it.each(['conflicts', 'retry', 'reviewer', 'person', 'MERGED', 'CLOSED', 'disabled', 'unavailable'] as const)(
  'repairs a person-approved conflict card: %s', async outcome => {
    const pr = 'https://github.com/a/b/pull/1'
    const view = vi.fn(async () => ({
      number: 1, url: pr, title: 'Change',
      state: outcome === 'MERGED' || outcome === 'CLOSED' ? outcome : 'OPEN' as const,
    }))
    const ctx = await machine(view)
    const { project, task, reviewer } = board(ctx)
    const worktree = machines.at(-1)!.dir
    await ctx.plugin(Log, { dataDir: worktree })
    const events: LogEntry[] = []
    ctx.on('log/entry', entry => { events.push(entry) })
    if (outcome === 'person') ctx.projects.setReview(project.id, 'person')
    if (outcome === 'disabled') ctx.projects.setSelfRepair(project.id, false)
    const node = ctx.nodes.self()
    ctx.projects.setMerger(project.id, { nodeId: node.id, agentId: 'merger', name: 'Merger' })
    const now = Date.now()
    const repair = { count: 2, version: node.version ?? 'unknown', note: '', done: [], times: Array(PER_DAY).fill(now) }
    const approved = ctx.projects.record(task.id, {
      status: 'Review', pr, worktree, pushRepo: 'a/b', branch: 'task', approvalBy: 'person', approvedHead: 'head',
      mergeApproval: { at: now }, dispatchState: 'awaiting_merge', reviewNotice: 'Person decided.', repair,
      reviewRounds: 3, uncountedReviews: ['uncounted'],
    })
    for (let round = 1; round <= 3; round++) {
      ctx.projects.createReview({
        id: 'review-' + round, projectId: project.id, taskId: task.id, round, agentId: reviewer.id,
        agentName: reviewer.name, nodeId: node.id, nodeName: node.name, source: '', prompt: '', createdAt: round, state: 'queued', note: '',
      })
      const record = ctx.projects.reviewSummaries(project.id).find(item => item.id === 'review-' + round)!
      ctx.projects.recordReview(record, { state: 'sent back', note: 'Fix it.', finishedAt: round })
    }
    ctx.projects.recordMerge(approved, { id: 'card', pr, head: 'head', state: 'blocked', summary: '', reason: MERGE_CARD_CONFLICT, blockedAt: now })
    const start = vi.spyOn(ctx.work, 'start').mockImplementation(() => undefined)
    vi.spyOn(ctx.work, 'reviewTasks').mockResolvedValue(undefined)
    const review = vi.spyOn(ctx.work, 'repairReview')
    const decide = vi.spyOn(ctx.work, 'mergeDecision')
    const bring = vi.spyOn(ctx.work, 'bringUpToDate').mockResolvedValue(outcome === 'conflicts' || outcome === 'retry'
      ? { kind: 'conflicts', files: ['src/app.ts'], kept: true }
      : outcome === 'unavailable' ? { kind: 'unavailable' } : { kind: 'merged' })
    if (outcome === 'retry') {
      ctx.projects.record(task.id, { conflictCardRepair: repairSignature('card', 'head', String(now)) })
      bring.mockResolvedValueOnce({ kind: 'conflicts', files: ['src/app.ts'] })
    }
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 5 * 60_000 - 1)
    await ctx.repair.pass()
    expect(bring).not.toHaveBeenCalled()
    clock.mockReturnValue(now + 5 * 60_000)
    await ctx.repair.pass()
    if (outcome === 'retry') {
      expect(start).not.toHaveBeenCalled()
      expect(reviewCardLine('reviewer', ctx.projects.task(task.id)!)).toBe('Its pull request conflicts with main. Sparky brings in main, then sends any conflicts to its builder.')
    }
    await ctx.repair.pass()
    const current = ctx.projects.task(task.id)!
    expect(current.repair).toMatchObject({ count: repair.count, times: repair.times })
    expect(decide).not.toHaveBeenCalled()
    if (outcome === 'MERGED' || outcome === 'CLOSED' || outcome === 'disabled') {
      expect(bring).not.toHaveBeenCalled()
      expect(view).toHaveBeenCalledTimes(outcome === 'disabled' ? 0 : 1)
      if (outcome !== 'disabled') expect(current.dispatchState).toBeUndefined()
      if (outcome === 'CLOSED') expect(manualMergeLine(current)).toBeUndefined()
      if (outcome === 'MERGED') expect(current.status).toBe('Done')
      return
    }
    const attempts = outcome === 'retry' || outcome === 'unavailable' ? 2 : 1
    expect(bring).toHaveBeenCalledTimes(attempts)
    for (let attempt = 1; attempt <= attempts; attempt++) {
      expect(bring).toHaveBeenNthCalledWith(attempt, task.id, true, expect.any(Function))
    }
    expect(events.filter(event => event.event === 'repair.merging_main')).toEqual(
      Array.from({ length: attempts }, () => expect.objectContaining({ data: expect.objectContaining({ card: true }) })),
    )
    if (outcome === 'unavailable') {
      expect(current.approvedHead).toBe('head')
      expect(current.conflictCardRepair).toBeUndefined()
      return
    }
    expect(current.approvalBy).toBeUndefined()
    expect(current.approvedHead).toBeUndefined()
    expect(current.mergeApproval).toBeUndefined()
    expect(current.dispatchState).toBeUndefined()
    expect(manualMergeLine(current)).toBeUndefined()
    if (outcome === 'person') {
      expect(current.reviewNotice).toBe(REVIEW_AFTER_MAIN)
      expect(reviewCardLine('person', current)).toBe(current.reviewNotice)
      expect(review).not.toHaveBeenCalled()
      return
    }
    expect(current.reviewRounds).toBeUndefined()
    expect(current.uncountedReviews).toBeUndefined()
    expect(attemptReviews(current)).toEqual([])
    if (outcome === 'reviewer') expect(review).toHaveBeenCalledOnce()
    else {
      expect(start).toHaveBeenCalledWith(task.id, { kind: 'sparky' })
      expect(current.conflictFiles).toEqual(['src/app.ts'])
      expect(current.feedback).toContain('stopped at conflicts in src/app.ts')
      expect(events.some(event => event.event === 'repair.sent_back')).toBe(true)
      const finished = ctx.projects.record(task.id, { worktree: null, status: 'Review', result: 'Conflicts resolved.' })
      const work = ctx.work as unknown as { reviewTask(task: Task, project: Project): Promise<void> }
      await work.reviewTask(finished, ctx.projects.project(project.id)!)
      const next = ctx.projects.task(task.id)!
      expect(next.reviews?.find(record => record.id === next.reviewAttempt)).toMatchObject({ round: 1, state: 'queued' })
    }
  },
)

it.each([
  ['person', 'unchanged'],
  ['person', 'changed'],
  ['reviewer', 'unchanged'],
] as const)('handles a clean update of a %s-approved change: %s', async (approvalBy, outcome) => {
  const pr = 'https://github.com/a/b/pull/1'
  const view = async () => ({ number: 1, url: pr, title: 'Change', state: 'OPEN' as const })
  let pushed = ''
  const github = vi.fn(async (args: readonly string[]) => {
    const route = args[1]
    if (route === 'repos/a/b/pulls/1') return JSON.stringify({
      number: 1, title: 'Change', state: 'open', mergeable: !!pushed, additions: 1, deletions: 1,
      head: { sha: pushed || head, ref: 'task', repo: { full_name: 'a/b' } },
      base: { ref: 'main', repo: { full_name: 'a/b' } },
    })
    if (route === 'repos/a/b') return JSON.stringify({ default_branch: 'main' })
    if (route === 'repos/a/b/pulls/1/files?per_page=100') return JSON.stringify([{ filename: 'change.txt', patch: '-before\n+after' }])
    if (route?.startsWith(`repos/a/b/commits/${pushed}/`)) return JSON.stringify({ total_count: 0 })
    throw new Error(`Unexpected GitHub route: ${route}`)
  })
  const ctx = await machine(view, github)
  const { project, task, reviewer } = board(ctx)
  const folder = join(machines.at(-1)!.dir, 'worktree')
  mkdirSync(folder)
  const sh = (...args: string[]) => execFileSync('git', args, { cwd: folder, encoding: 'utf8' }).trim()
  const write = (content: string) => writeFileSync(join(folder, 'change.txt'), content)
  sh('init', '-q', '-b', 'main')
  sh('config', 'user.name', 'Test')
  sh('config', 'user.email', 'test@example.com')
  write('first\nsecond\nthird\nbefore\n')
  sh('add', '.')
  sh('commit', '-qm', 'Base')
  const base = sh('rev-parse', 'HEAD')
  sh('checkout', '-qb', 'task')
  write('first\nsecond\nthird\nafter\n')
  sh('commit', '-qam', 'Task change')
  const head = sh('rev-parse', 'HEAD')
  sh('checkout', '-q', 'main')
  if (approvalBy === 'reviewer') {
    writeFileSync(join(folder, 'unrelated.txt'), 'Main only\n')
    sh('add', 'unrelated.txt')
  } else {
    write(`new first line\nfirst\nsecond\nthird\n${outcome === 'changed' ? 'after' : 'before'}\n`)
  }
  sh('commit', '-qam', 'Main change')
  const main = sh('rev-parse', 'HEAD')
  sh('update-ref', 'refs/remotes/origin/main', main)
  sh('checkout', '-q', 'task')
  vi.mocked(mergePolicy.reviewedTree).mockImplementation(async () => sh('rev-parse', 'HEAD^{tree}'))
  vi.spyOn(ctx.work, 'bringUpToDate').mockImplementation(async () => {
    sh('merge', '-q', '--no-edit', 'origin/main')
    pushed = sh('rev-parse', 'HEAD')
    return { kind: 'merged' }
  })
  vi.spyOn(ctx.work, 'reviewTasks').mockResolvedValue(undefined)
  const review = vi.spyOn(ctx.work, 'repairReview')
  ctx.projects.setMerger(project.id, { nodeId: ctx.nodes.self().id, agentId: 'merger', name: 'Merger' })
  const at = Date.now() - 6 * 60_000
  const approval = approvalBy === 'person'
    ? { mergeApproval: { at }, reviewNotice: 'Person decided.' }
    : { reviewedBy: reviewer.name, reviewedAt: at, reviewTree: sh('rev-parse', 'HEAD^{tree}'), reviewNotice: mergePolicy.CATCH_UP_NOTICE }
  const approved = ctx.projects.record(task.id, {
    status: 'Review', pr, worktree: folder, pushRepo: 'a/b', branch: 'task', approvalBy, approvedHead: head,
    diffBase: base, dispatchState: 'awaiting_merge', ...approval,
  })
  if (approvalBy === 'reviewer') {
    const record = {
      id: 'review', projectId: project.id, taskId: task.id, round: 1, agentId: reviewer.id, agentName: reviewer.name,
      nodeId: ctx.nodes.self().id, nodeName: 'Desk', source: reviewSource(approved), prompt: 'Review',
      state: 'queued' as const, note: '', createdAt: at,
    }
    ctx.projects.createReview(record)
    ctx.projects.recordReview(record, { state: 'approved', finishedAt: at })
    const work = ctx.work as unknown as { reviewerMerge(project: Project, task: Task, review: TaskReview): Promise<string | undefined> }
    const merge = vi.spyOn(work, 'reviewerMerge').mockResolvedValue(undefined)

    await ctx.work.checkMerges()

    expect(pushed).toBe(sh('rev-parse', 'HEAD'))
    expect(pushed).not.toBe(head)
    expect(sh('diff', head, pushed, '--', 'change.txt')).toBe('')
    const kept = { approvalBy: 'reviewer', approvedHead: pushed, reviewedBy: reviewer.name, reviewedAt: at, dispatchState: 'awaiting_merge' }
    expect(ctx.projects.task(task.id)).toMatchObject(kept)
    expect(merge).toHaveBeenCalledWith(expect.objectContaining({ id: project.id }), expect.objectContaining(kept),
      expect.objectContaining({ id: record.id, state: 'approved' }), undefined)
    expect(review).not.toHaveBeenCalled()
    return
  }
  ctx.projects.recordMerge(approved, { id: 'card', pr, head, state: 'blocked', summary: '', reason: MERGE_CARD_CONFLICT, blockedAt: at })

  await ctx.repair.pass()

  const current = ctx.projects.task(task.id)!
  if (outcome === 'unchanged') {
    expect(current).toMatchObject({ approvedHead: pushed, diffBase: main, approvalBy: 'person', mergeApproval: { at }, dispatchState: 'awaiting_merge',
      mergeRequest: { head: pushed, state: 'ready' } })
    expect(github).toHaveBeenCalledWith(['api', `repos/a/b/commits/${pushed}/check-runs?per_page=100`])
    expect(review).not.toHaveBeenCalled()
  } else {
    expect(current.approvalBy).toBeUndefined()
    expect(current.dispatchState).toBeUndefined()
    expect(review).toHaveBeenCalledWith(task.id, expect.objectContaining({ note: CHANGED_AFTER_MAIN }), true)
    expect(reviewCardLine('reviewer', current)).toBe(CHANGED_AFTER_MAIN)
    expect(github).not.toHaveBeenCalled()
  }
})


it('does not restart another review from a saved old question', async () => {
  const ctx = await machine()
  const { project, task } = board(ctx)
  const earlier = ctx.projects.record(task.id, { status: 'Review', result: 'First delivery',
    reviewTree: 'first', reviewRounds: 4, reviewNotice: 'The person needs to review this task.' })
  ctx.projects.record(task.id, { result: 'Replacement delivery', reviewTree: 'second', reviewRounds: 4 })
  const message = ctx.coordinator.ask(earlier, 'Review this delivery again?', { kind: 'review-again', label: 'Review again' })
  expect(() => ctx.coordinator.act(project.id, message, { kind: 'person' })).toThrow(REVIEW_QUESTION_CHANGED)
  expect(ctx.projects.task(task.id)).toMatchObject({ result: 'Replacement delivery', reviewRounds: 4 })
  expect(ctx.oplog.get(projectScope(project.id), 'coordination', message)).toMatchObject({
    ok: true, carried: true, answer: REVIEW_QUESTION_CHANGED,
  })
})

it.each(['exact', 'superseded', 'legacy'] as const)('reconciles a saved %s review question only on the owner after reopening', async kind => {
  const source = await machine()
  const { project, task } = board(source)
  source.projects.setReview(project.id, 'person')
  const first = source.projects.record(task.id, { status: 'Review', result: 'First delivery', reviewTree: 'first',
    reviewRounds: 4, reviewNotice: 'The person needs to review this task.' })
  const message = source.coordinator.ask(first, 'Review this delivery again?', { kind: 'review-again', label: 'Review again' })
  const scope = projectScope(project.id)
  const record = () => source.oplog.get(scope, 'coordination', message)
  if (kind === 'legacy') {
    source.oplog.write(scope, 'coordination', message, { carry: true, ok: true, action: { kind: 'review-again', label: 'Review again' } })
  } else {
    const caller = vi.spyOn(source.nodes, 'self').mockReturnValue({ id: 'laptop', name: 'Laptop' })
    try {
      expect(record()?.action).toMatchObject({ kind: EXACT_REVIEW_QUESTION, revision: expect.stringMatching(/^[a-f0-9]{64}$/) })
      source.coordinator.act(project.id, message, { kind: 'person' })
      source.coordinator.act(project.id, message, { kind: 'person' })
      expect(record()).toMatchObject({ ok: true, reviewAgainCarry: true, answer: 'Waiting for the computer that owns this review.' })
      expect(record()?.carry).toBeUndefined()
      expect(record()?.carried).toBeUndefined()
    } finally { caller.mockRestore() }
  }
  if (kind === 'superseded') source.projects.record(task.id, { result: 'Replacement delivery', reviewTree: 'second', reviewRounds: 4 })
  const original = machines.pop()!
  await source.fiber.dispose()
  const owner = await machine(undefined, undefined, original.dir)
  const restart = vi.spyOn(owner.repair, 'reviewAgain')
  if (kind === 'exact') {
    owner.db.database.exec(`
      CREATE TEMP TRIGGER interrupt_review_ack BEFORE INSERT ON ops
      WHEN NEW.entity = 'coordination' AND NEW.field = 'carried'
      BEGIN SELECT RAISE(ABORT, 'Review acknowledgment interrupted'); END;
    `)
    await expect(owner.repair.pass()).rejects.toThrow('Review acknowledgment interrupted')
    expect(owner.projects.task(task.id)?.reviewRounds).toBe(4)
    expect(owner.oplog.get(scope, 'coordination', message)?.carried).toBeUndefined()
    owner.db.database.exec('DROP TRIGGER interrupt_review_ack')
    restart.mockClear()
  }
  await owner.repair.pass()
  await owner.repair.pass()
  expect(restart).toHaveBeenCalledTimes(kind === 'exact' ? 1 : 0)
  expect(owner.projects.task(task.id)?.reviewRounds).toBe(kind === 'exact' ? undefined : 4)
  expect(owner.oplog.get(scope, 'coordination', message)).toMatchObject({
    ok: true, carried: true, answer: kind === 'exact' ? expect.stringContaining('is reviewing') : REVIEW_QUESTION_CHANGED,
  })
})

it.each(['behind', 'missing'] as const)('lets a %s replica queue a separately arrived question without settling it', async state => {
  const owner = await machine()
  const author = await machine()
  const replica = await machine()
  const { project, task } = board(owner)
  owner.projects.setReview(project.id, 'person')
  const scope = projectScope(project.id)
  for (const host of [owner, author, replica]) {
    writeFileSync(join(host.db.dataDir!, 'devices.json'), JSON.stringify([owner, author, replica]
      .filter(peer => peer !== host).map(peer => ({ nodeId: peer.nodes.self().id, key: peer.nodes.key!.jwk }))))
  }
  for (const peer of [author, replica]) peer.projects.adopt(project)
  const copy = (from: Context, to: Context) => to.oplog.apply(scope, from.oplog.since(scope, to.oplog.vector(scope)))
  // The author sees the delivery. The replica has only the earlier Backlog card, or no task yet.
  if (state === 'behind') copy(owner, replica)
  owner.projects.record(task.id, { status: 'Review', result: 'Current delivery', reviewTree: 'new-tree',
    reviewRounds: 4, reviewNotice: 'The person needs to review this task.' })
  copy(owner, author)
  const question = author.coordinator.ask(author.projects.task(task.id)!, 'Review this delivery again?', { kind: 'review-again', label: 'Review again' })
  // Authors can be caught up independently in the project log: deliver only this author's signed operations.
  replica.oplog.apply(scope, author.oplog.since(scope, replica.oplog.vector(scope)).filter(op => op.node === author.nodes.self().id))
  const message = (ctx: Context) => ctx.oplog.get(scope, 'coordination', question)
  expect(replica.projects.task(task.id)?.status).toBe(state === 'behind' ? 'Backlog' : undefined)
  // Older coordinators only render rows whose wire kind is question or escalation.
  expect(message(replica)).toMatchObject({ kind: EXACT_REVIEW_QUESTION, action: { kind: EXACT_REVIEW_QUESTION } })
  expect(replica.coordinator.messages(project.id).find(row => row.id === question)).toMatchObject({
    kind: 'question', action: { kind: 'review-again' },
  })
  replica.coordinator.settle(project.id)
  expect(message(replica)?.ok).toBeUndefined()
  expect(() => replica.coordinator.act(project.id, question, { kind: 'person' })).not.toThrow()
  expect(message(replica)).toMatchObject({ reviewAgainCarry: true, answer: 'Waiting for the computer that owns this review.' })
  expect(message(replica)?.carried).toBeUndefined()

  copy(author, owner)
  copy(owner, replica)
  expect(replica.projects.task(task.id)?.reviewRounds).toBe(4)
  expect(message(replica)?.carried).toBeUndefined()
  copy(replica, owner)
  const review = vi.spyOn(owner.repair, 'reviewAgain')
  await owner.repair.pass()
  await owner.repair.pass()
  expect(review).toHaveBeenCalledOnce()
  expect(owner.projects.task(task.id)?.reviewRounds).toBeUndefined()
  copy(owner, replica)
  expect(message(replica)).toMatchObject({ ok: true, carried: true, answer: expect.stringContaining('is reviewing') })
})

it.each(['open', 'queued'] as const)('settles a deleted task’s %s Review question only on its owner', async state => {
  const owner = await machine()
  const replica = await machine()
  const { project, task } = board(owner)
  const delivery = owner.projects.record(task.id, { status: 'Review', result: 'The delivery',
    reviewRounds: 4, reviewNotice: 'Needs another review.' })
  expect(delivery.ownerNode).toBe(owner.nodes.self().id)
  const scope = projectScope(project.id)
  for (const [host, peer] of [[owner, replica], [replica, owner]] as const) {
    writeFileSync(join(host.db.dataDir!, 'devices.json'), JSON.stringify([
      { nodeId: peer.nodes.self().id, key: peer.nodes.key!.jwk },
    ]))
  }
  replica.projects.adopt(project)
  const copy = (from: Context, to: Context) => to.oplog.apply(scope, from.oplog.since(scope, to.oplog.vector(scope)))
  const question = owner.coordinator.ask(delivery, 'Review this delivery again?', { kind: 'review-again', label: 'Review again' })
  const message = (host: Context) => host.oplog.get(scope, 'coordination', question)
  copy(owner, replica)
  if (state === 'queued') {
    replica.coordinator.act(project.id, question, { kind: 'person' })
    expect(message(replica)?.reviewAgainCarry).toBe(true)
    copy(replica, owner)
  }
  const review = vi.spyOn(owner.repair, 'reviewAgain')
  owner.projects.removeTask(task.id)
  expect(owner.projects.task(task.id)).toBeUndefined()
  replica.oplog.apply(scope, owner.oplog.since(scope, replica.oplog.vector(scope)).filter(op => op.entity === TASK))
  expect(replica.oplog.get(scope, TASK, task.id)).toMatchObject({ deleted: true, ownerNode: owner.nodes.self().id })
  expect(replica.projects.task(task.id)).toBeUndefined()
  replica.coordinator.settle(project.id)
  expect(replica.coordinator.applyReviewQuestion(project.id, question)).toBe('waiting')
  expect(message(replica)?.carried).toBeUndefined()
  if (state === 'queued') expect(owner.coordinator.applyReviewQuestion(project.id, question)).toBe('stale')
  else owner.coordinator.settle(project.id)
  const settled = { ok: true, carried: true, answer: REVIEW_QUESTION_CHANGED }
  expect(message(owner)).toMatchObject(settled)
  expect(owner.coordinator.settle(project.id)).toBe(0)
  expect(owner.coordinator.applyReviewQuestion(project.id, question)).toBe('stale')
  expect(review).not.toHaveBeenCalled()
  copy(owner, replica)
  expect(message(replica)).toMatchObject(settled)
})

it('keeps an exact Review question unchanged when another delivery escalates', async () => {
  const owner = await machine()
  const { project, task } = board(owner)
  const first = owner.projects.record(task.id, { status: 'Review', result: 'First delivery', reviewRounds: 4 })
  const question = owner.coordinator.ask(first, 'Review the first delivery?', { kind: 'review-again', label: 'Review again' })
  const scope = projectScope(project.id)
  const original = owner.oplog.get(scope, 'coordination', question)
  const replacement = owner.projects.record(task.id, { result: 'Replacement delivery', reviewNotice: stoppedReviewRounds(4) })
  postReviewEscalation(owner, replacement, 'The replacement has a different review problem.', 'Review the replacement?')
  expect(owner.oplog.get(scope, 'coordination', question)).toEqual(original)
  expect(owner.coordinator.messages(project.id)).toContainEqual(expect.objectContaining({
    text: 'Review the replacement?', detail: 'The replacement has a different review problem.',
  }))

  const current = owner.coordinator.ask(replacement, 'Review the replacement again?', { kind: 'review-again', label: 'Review again' })
  const replica = await machine()
  writeFileSync(join(replica.db.dataDir!, 'devices.json'), JSON.stringify([
    { nodeId: owner.nodes.self().id, key: owner.nodes.key!.jwk },
  ]))
  replica.projects.adopt(project)
  const sync = () => replica.oplog.apply(scope, owner.oplog.since(scope, replica.oplog.vector(scope)))
  sync()
  expect(replica.projects.task(task.id)?.result).toBe('Replacement delivery')
  expect(replica.coordinator.settle(project.id)).toBe(0)
  expect(replica.oplog.get(scope, 'coordination', question)).toEqual(original)

  const review = vi.spyOn(owner.repair, 'reviewAgain')
  expect(owner.coordinator.settle(project.id)).toBe(1)
  expect(owner.oplog.get(scope, 'coordination', question)).toEqual({
    ...original, ok: true, carried: true, answer: REVIEW_QUESTION_CHANGED,
  })
  const pending = owner.coordinator.messages(project.id).filter(message => message.ok !== true)
  expect(pending.map(message => message.text).sort()).toEqual(['Review the replacement again?', 'Review the replacement?'])
  expect(pending.some(message => message.id === current)).toBe(true)
  expect(owner.coordinator.settle(project.id)).toBe(0)
  expect(review).not.toHaveBeenCalled()
  sync()
  expect(replica.oplog.get(scope, 'coordination', question)).toMatchObject({
    ok: true, carried: true, answer: REVIEW_QUESTION_CHANGED,
  })
})
