import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { createApi } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Roster } from '../src/main/core/roster'
import { Runtimes } from '../src/main/core/runtimes'
import { Work, reviewSource } from '../src/main/core/work'
import { Repair } from '../src/main/core/repair'
import { checkLine } from '../src/main/core/check-line'
import { Coordinator } from '../src/main/core/coordinator'
import type { MergeTurnHolder, MergeTurnStore } from '../src/main/core/merge-turn'
import type { MergeOptions } from '../src/main/core/reviewer-merge'
import type { PullRequests } from '../src/main/core/ship'
import * as gitModule from '../src/main/core/git'
import { disks } from '../src/main/core/run-temp'
import type { BotRuntime } from '../src/main/core/runtime'
import { Log } from '../src/main/core/log'
import { CATCH_UP_NOTICE, CHECKS_WITHOUT_CHANGE, MERGE_RESULT_UNCONFIRMED } from '../src/main/core/reviewer-merge'
import type { Task } from '../src/shared/contract'
import { canRetryOwnerMerge, mergeCardState, mergeTurnLine, ownerMergeLine } from '../src/shared/merges'
import { reviewCardLine } from '../src/shared/review'
import { MERGE_BASE_MOVED_BLOCK, MERGE_BASE_MOVED_STOP, MERGE_CARD_CONFLICT, MERGE_TURN_WAITING, PERSON_SENT_BACK, resolveConflictsNote, reviewExit } from '../src/shared/review-exits'
import { sharedData } from './shared-data'
import { scratchPush } from './scratch-push'

let dir: string
let ctx: Context | undefined
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
/** Puts the work folder's temporary folder on another disk than the system's, so programs get TMPDIR there. */
let workDisk: ReturnType<typeof vi.spyOn> | undefined
afterEach(async () => { vi.useRealTimers(); await ctx?.fiber.dispose(); ctx = undefined; vi.unstubAllEnvs(); workDisk?.mockRestore(); workDisk = undefined; if (dir) rmSync(dir, { recursive: true, force: true }) })

// Shipping and preparing a merge worktree spawn many Git processes under full-suite load.
const mergeWait = { timeout: 30_000 }
const changes = ['none', 'name', 'prompt', 'acceptance', 'branch files', 'branch head', 'agentId', 'send back', 'reviewTree', 'approvedHead', 'pr', 'status', 'review mode', 'sensitive paths', 'line limit', 'diff limit']
let approvalSeed: string
let approvalRefs: { base: string; head: string; tree: string }
beforeAll(() => {
  approvalSeed = mkdtempSync(join(tmpdir(), 'perkos-review-merge-seed-'))
  const origin = join(approvalSeed, 'origin.git'), repo = join(approvalSeed, 'repo')
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null'); vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  try {
    git(approvalSeed, 'init', '-q', '--bare', '-b', 'main', origin); git(approvalSeed, 'clone', '-q', origin, repo)
    git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@example.com')
    const check = `node -e "const fs = require('node:fs'); const path = require('node:path'); const dir = process.env.MERGE_CHECK_SIGNALS; fs.writeFileSync(path.join(dir, 'check-pid'), String(process.pid)); fs.writeFileSync(path.join(dir, 'check-tmpdir'), String(process.env.TMPDIR) + '|' + process.cwd()); fs.appendFileSync(path.join(dir, 'checking'), 'x'); const proceed = path.join(dir, 'proceed'); if (!fs.existsSync(proceed)) setInterval(() => { if (fs.existsSync(proceed)) process.exit(0) }, 20)"`
    writeFileSync(join(repo, 'perkos.json'), JSON.stringify({ checks: [check] }))
    git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'Initial'); git(repo, 'push', '-qu', 'origin', 'main')
    const base = git(repo, 'rev-parse', 'HEAD')
    git(repo, 'switch', '-qc', 'task'); writeFileSync(join(repo, 'feature.txt'), 'Feature\n')
    git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'Feature'); git(repo, 'push', '-qu', 'origin', 'task')
    approvalRefs = { base, head: git(repo, 'rev-parse', 'HEAD'), tree: git(repo, 'rev-parse', 'HEAD^{tree}') }
    git(repo, 'remote', 'set-url', 'origin', '../origin.git')
  } finally { vi.unstubAllEnvs() }
})
afterAll(() => { if (approvalSeed) rmSync(approvalSeed, { recursive: true, force: true }) })

it('writes the reviewer merge wait once across polls and once more when the holder changes', async () => {
  dir = mkdtempSync(join(tmpdir(), 'perkos-merge-wait-writes-'))
  ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir: dir })
  await ctx.plugin(Bots, { dataDir: dir })
  await sharedData(ctx, dir)
  await ctx.plugin(Projects, { dataDir: dir })
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Merge' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Wait for a turn', status: 'Review' })
  const since = Date.now()
  const approved = ctx.projects.record(task.id, { dispatchState: 'awaiting_merge', approvalBy: 'reviewer',
    pushRepo: 'a/b', mergeApproval: { at: since } })
  const scope = `project:${project.id}`
  const vector = ctx.oplog.vector(scope)
  const ops = (field: string) => ctx!.oplog.since(scope, vector)
    .filter(op => op.entity === 'task' && op.entityId === task.id && op.field === field).map(op => op.value)
  let observed: ((holder: MergeTurnHolder) => void) | undefined
  let takeTurn!: (turn: Awaited<ReturnType<MergeTurnStore['take']>>) => void
  const store: MergeTurnStore = {
    take: async (_expiresAt, _signal, onHolder) => {
      observed = onHolder
      onHolder?.({ code: 'TASK-868', startedAt: since - 60_000 })
      return new Promise(resolve => { takeTurn = resolve })
    },
    release: async () => {},
  }
  const work = Object.assign(Object.create(Work.prototype), {
    ctx, mergeLine: new Map(), mergeLineHolder: new Map(), mergeCheckStops: new Map(),
    waitingForMergeTurn: new Set(), mergeWaitNotifications: new Map(), workFinished: vi.fn(),
    mergeTurnStore: () => store, mergeCheckComputer: async () => ({ id: ctx!.nodes.self().id, name: 'Here', cpuBusy: 0 }),
    recentMergeCheckTime: async () => undefined,
  }) as { inMergeLine<T>(task: Task, job: (options: MergeOptions) => Promise<T>): Promise<T> }
  // Move the display clock through ten minutes of polls while the monotonic wait budget is still open.
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  vi.setSystemTime(since)
  const merged = work.inMergeLine(approved, options => options.runAttempt!(async () => 'merged', () => {}, options.waitingToRetry))
  try {
    await vi.advanceTimersByTimeAsync(600_000)
    expect(ops('reviewNotice')).toEqual(['Waiting for the project merge turn (held by TASK-868).'])
    expect(ops('mergeTurnWait')).toEqual([{ since, holder: 'TASK-868', holderSince: since - 60_000 }])
    observed?.({ code: 'TASK-869', startedAt: since + 600_000 })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(ops('reviewNotice')).toEqual([
      'Waiting for the project merge turn (held by TASK-868).', 'Waiting for the project merge turn (held by TASK-869).',
    ])
    expect(ops('mergeTurnWait')).toEqual([
      { since, holder: 'TASK-868', holderSince: since - 60_000 }, { since, holder: 'TASK-869', holderSince: since + 600_000 },
    ])
  } finally {
    takeTurn({ lease: { version: 'held', expiresAt: Date.now() + 60_000 } })
    await merged
  }
  expect(ctx.projects.task(task.id)?.mergeTurnWait).toBeUndefined()
  expect(ops('mergeTurnWait').at(-1)).toBeNull()
})

it.each([
  { change: 'update', phase: 'queued' }, { change: 'unreadable turn', phase: 'queued' },
  ...(['window', 'coordinator', 'reviewer'] as const).map(origin => ({ change: 'send back', phase: `in turn from ${origin}`, origin })),
  ...['check time', 'acceptance', 'branch files', 'send back'].map(change => ({ change, phase: 'running' })),
  ...changes.flatMap(change => ['queued', 'checked'].map(phase => ({ change, phase }))),
  ...['queued', 'running', 'checked'].map(phase => ({ change: 'stop', phase })),
])('reviewer approval through Work: $change ($phase)', async ({ change, phase, origin: sendBackOrigin }: { change: string; phase: string; origin?: 'window' | 'coordinator' | 'reviewer' }) => {
  dir = mkdtempSync(join(tmpdir(), 'perkos-review-merge-work-'))
  cpSync(approvalSeed, dir, { recursive: true })
  vi.stubEnv('TMPDIR', dir); vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null'); vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  // Where the check signals this test: its TMPDIR is the work folder's temporary folder, not this one.
  vi.stubEnv('MERGE_CHECK_SIGNALS', dir)
  const origin = join(dir, 'origin.git'), repo = join(dir, 'repo')
  const checking = join(dir, 'checking'), proceed = join(dir, 'proceed')
  if (phase !== 'running') writeFileSync(proceed, '')
  const { base, head, tree } = approvalRefs
  const inTurn = sendBackOrigin !== undefined
  const sentBackNotice = sendBackOrigin === 'reviewer' ? undefined : PERSON_SENT_BACK
  const movedBase = inTurn ? git(repo, 'commit-tree', base + '^{tree}', '-p', base, '-m', 'Advance main') : base
  scratchPush(dir, origin)
  let merged = false
  let readable = false
  let mutate = () => {}
  let mutated = false
  ctx = new Context()
  await ctx.plugin(Log, { dataDir: dir })
  const journal = vi.spyOn(ctx.log, 'write')
  await ctx.plugin(Runtimes); await ctx.plugin(Orgs, { dataDir: dir }); await ctx.plugin(Bots, { dataDir: dir }); await ctx.plugin(Chats, { dataDir: dir })
  await sharedData(ctx, dir); await ctx.plugin(Projects, { dataDir: dir })
  const pr = { number: 1, url: 'https://github.com/a/b/pull/1', title: 'Feature', state: 'OPEN', headRefOid: head }
  await ctx.plugin(Work, { dataDir: dir, mergeCheckMs: 3_600_000,
    ...(change === 'unreadable turn' ? {
      mergeTurnStore: (repo: string, projectId: string) => {
        const store = gitModule.gitMergeTurnStore(repo, projectId)
        return {
          ...store,
          take: async (...args: Parameters<typeof store.take>) => {
            if (!readable) throw new Error('Unreadable merge turn lease.')
            return store.take(...args)
          },
        }
      },
    } : change === 'send back' ? {
      mergeTurnStore: (repoName: string, projectId: string) => {
        const store = gitModule.gitMergeTurnStore(repoName, projectId)
        if (!inTurn) return store
        return {
          ...store,
          take: async (...args: Parameters<typeof store.take>) => {
            const taken = await store.take(...args)
            if (taken) {
              // The first check passed. Make the rerun inside the turn block until it is stopped.
              git(repo, 'push', '-q', 'origin', movedBase + ':refs/heads/main')
              rmSync(proceed)
            }
            return taken
          },
        }
      },
    } : {}),
    pullRequests: { find: async () => pr, view: async () => pr, open: async () => pr },
    github: async args => {
      if (args.includes('PUT')) { merged = true; return JSON.stringify({ merged: true }) }
      if (args[1] === 'repos/a/b') return JSON.stringify({ default_branch: 'main' })
      if (args[1] === 'repos/a/b/pulls/1') return JSON.stringify({ number: 1, state: 'open', head: { sha: head, ref: 'task', repo: { full_name: 'a/b' } }, base: { ref: 'main', repo: { full_name: 'a/b' } } })
      if (args[1] === 'repos/a/b/git/ref/heads/main') {
        // 'checked': change once, after the checks passed and while this task holds the merge turn.
        if (phase === 'checked' && !mutated && ctx?.projects.task(task.id)?.mergeTurn !== undefined) { mutated = true; mutate() }
        return JSON.stringify({ object: { sha: git(origin, 'rev-parse', 'main') } })
      }
      throw new Error(`Unexpected GitHub call ${args}`)
    },
  })
  if (inTurn) {
    // Force the shared TMPDIR fallback by making the merge step's path too long for Unix sockets.
    const workFolder = join(dir, 'work-folder-with-a-long-path-to-exercise-the-tmpdir-fallback')
    mkdirSync(workFolder)
    ctx.work.workFolder.select(workFolder)
  }
  const workTmp = ctx.work.workFolder.workTmp()
  workDisk = vi.spyOn(disks, 'device').mockImplementation(path => path === workTmp ? 2 : 1)
  const author = ctx.bots.create({ name: 'Author', role: '', runtime: 'fake', model: '', instructions: '' })
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Merge' })
  ctx.projects.setFolder(project.id, repo); ctx.projects.setAccess(project.id, 'full'); ctx.projects.setReview(project.id, 'reviewer')
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Feature', agentId: author.id })
  const attempt = { attemptId: `${task.id}:2`, runId: 'approved-run', runNumber: 2, agentId: author.id }
  ctx.projects.record(task.id, { status: 'Review', worktree: repo, branch: 'task', pushRepo: 'a/b', pr: pr.url, reviewTree: tree, reviewAttempt: 'review', attempt })
  const record = { id: 'review', projectId: project.id, taskId: task.id, round: 1, agentId: 'reviewer', agentName: 'Reviewer', nodeId: ctx.nodes.self().id, nodeName: 'Here', source: reviewSource(ctx.projects.task(task.id)!), prompt: 'Review', state: 'queued' as const, note: '', createdAt: Date.now() }
  ctx.projects.createReview(record); ctx.projects.recordReview(record, { state: 'approved', finishedAt: Date.now() })
  let release!: () => void
  // One slot, so the merge waits behind the other task's checks.
  checkLine.setting = 1
  const busy = checkLine.run({ code: 'OTHER' }, () => new Promise<void>(resolve => { release = resolve }))
  try {
    await ctx.work.reviewTasks()
    await expect.poll(() => ctx!.projects.task(task.id)?.reviewNotice, mergeWait).toBe('Waiting for checks on OTHER')
    mutate = () => {
      if (change === 'update') {
        ctx!.nodes.updater = { updating: true, draining: true, applying: false, beforeWork: async () => true } as never
        ctx!.work.drainForUpdate()
        expect(ctx!.work.computerBusy()).toBe(true)
      }
      else if (change === 'stop') ctx!.work.stop(task.id, { kind: 'person' })
      else if (change === 'review mode') ctx!.projects.setReview(project.id, 'person')
      else if (change === 'sensitive paths') ctx!.projects.setMergePolicy(project.id, ['feature.txt'], project.mergeMaxLines!)
      else if (change === 'line limit') ctx!.projects.setMergePolicy(project.id, project.mergeSensitivePaths!, 0)
      else if (change === 'diff limit' || change === 'check time') ctx!.projects.setMergePolicy(project.id, project.mergeSensitivePaths!, project.mergeMaxLines!, change === 'diff limit' ? 80_000 : undefined, change === 'check time' ? 20 : undefined)
      else if (change === 'name' || change === 'prompt' || change === 'acceptance') ctx!.projects.updateTask(task.id, { [change]: 'Changed' })
      else if (change === 'branch files' || change === 'branch head') {
        writeFileSync(join(repo, 'feature.txt'), 'Edited during checks\n')
        if (change === 'branch head') { git(repo, 'add', 'feature.txt'); git(repo, 'commit', '-qm', 'Edit during checks') }
      }
      else if (change === 'send back') {
        // Exercise the send-back writes without starting a builder in this merge fixture.
        const start = vi.spyOn(ctx!.work, 'start').mockImplementation(() => {
          ctx!.projects.record(task.id, { status: 'In progress', dispatchState: 'queued' })
        })
        try { ctx!.work.sendBack(task.id, 'Please change this', 'person') } finally { start.mockRestore() }
      } else if (change !== 'none' && change !== 'unreadable turn') ctx!.projects.record(task.id, { [change]: change === 'status' ? 'Backlog' : 'Changed' } as Partial<Task>)
    }
    if (phase === 'queued') mutate()
    ctx.projects.record(task.id, { mergeCheckOutput: 'Previous check output' })
    release(); await busy
    if (change === 'unreadable turn' || change === 'update') {
      await expect.poll(() => ctx!.projects.task(task.id), mergeWait).toMatchObject({
        reviewNotice: expect.stringContaining(MERGE_TURN_WAITING + ' (held by '),
        mergeTurnWait: { since: expect.any(Number), holder: expect.any(String) },
      })
      expect(existsSync(checking)).toBe(true)
      expect(ctx.projects.task(task.id)?.status).toBe('Review')
      expect(journal).not.toHaveBeenCalledWith(expect.anything(), 'merge.attempt_finished', expect.anything())
      if (change === 'unreadable turn') {
        expect(journal).toHaveBeenCalledWith('warn', 'merge.turn_store_failed', expect.objectContaining({
          taskId: task.id, data: { operation: 'take', error: 'Unreadable merge turn lease.' },
        }))
        readable = true
      } else {
        ctx.nodes.updater = undefined
      }
    }
    if (phase === 'running') {
      await expect.poll(() => existsSync(checking), mergeWait).toBe(true)
      expect(ctx.projects.task(task.id)?.reviewNotice).toBe('Running merge checks')
      mutate()
      if (change !== 'send back') writeFileSync(proceed, '')
    }
    if (inTurn) {
      await expect.poll(() => existsSync(checking) && readFileSync(checking, 'utf8'), mergeWait).toBe('xx')
      expect(journal).toHaveBeenCalledWith('info', 'merge.turn_taken', expect.objectContaining({ taskId: task.id }))
      const heldTurn = () => git(origin, 'for-each-ref', '--format=%(refname)', 'refs/tags/perkos-merge-turn/')
      expect(heldTurn()).not.toBe('')
      expect(ctx.projects.task(task.id)?.mergeTurn).toMatchObject({
        startedAt: expect.any(Number), expiresAt: expect.any(Number), computer: ctx.nodes.self().name,
      })
      const pid = Number(readFileSync(join(dir, 'check-pid'), 'utf8'))
      expect(process.kill(pid, 0)).toBe(true)
      // The checkout and the long-path TMPDIR fallback both use the work folder's temporary root.
      const [checkTmp, checkCwd] = readFileSync(join(dir, 'check-tmpdir'), 'utf8').split('|')
      expect(realpathSync(checkTmp!)).toBe(workTmp)
      expect(realpathSync(checkCwd!).startsWith(workTmp + sep)).toBe(true)
      const start = vi.spyOn(ctx.work, 'start').mockImplementation(() => {
        ctx!.projects.record(task.id, { status: 'In progress', dispatchState: 'queued' })
      })
      try {
        if (sendBackOrigin === 'reviewer') {
          ctx.work.sendBack(task.id, 'Please change this', 'reviewer')
        } else {
          const host = sendBackOrigin === 'window' ? { local: true } : {
            local: false, peer: 'node-studio',
            asking: { for: { kind: 'coordinator' as const, name: 'Helper' }, scope: 'coordinate' as const },
          }
          const api = createApi(ctx, { ...host, pickFolder: async () => undefined, openExternal: async () => undefined })
          try { await api.handlers['tasks.sendBack']!(task.id, 'Please change this') } finally { api.dispose() }
        }
      } finally { start.mockRestore() }
      await expect.poll(() => {
        expect(() => process.kill(pid, 0)).toThrow(/ESRCH/)
        return heldTurn()
      }, { timeout: 5_000 }).toBe('')
    }
    const shouldMerge = ['none', 'update', 'diff limit', 'check time', 'unreadable turn'].includes(change)
    const notices: Record<string, string> = {
      stop: 'Merge stopped by the person.',
      'review mode': 'Waiting for you: person review required',
      'sensitive paths': 'Needs a manual merge on GitHub: changes feature.txt (a sensitive path)',
      'line limit': 'Needs a manual merge on GitHub: 1 changed lines, over the 0-line limit',
      'branch files': 'Waiting for you: task branch changed during checks',
      'branch head': 'Waiting for you: task branch changed during checks',
    }
    const expectedNotice = change === 'send back' ? sentBackNotice : shouldMerge
      ? "Merged by PerkOS Runtime after Reviewer's review" : notices[change] ?? 'Waiting for you: task changed during checks'
    await expect.poll(() => ctx!.projects.task(task.id)?.reviewNotice, mergeWait).toBe(expectedNotice)
    // Wait for cleanup as Stop publishes its notice before the merge promise settles.
    await expect.poll(() => (ctx!.work as unknown as { mergeCheckStops: Map<string, Set<AbortController>> }).mergeCheckStops.size, mergeWait).toBe(0)
    expect(merged).toBe(shouldMerge)
    expect(ctx.projects.task(task.id)?.mergeTurn).toBeUndefined()
    if (change === 'send back') {
      if (phase === 'running') {
        const pid = Number(readFileSync(join(dir, 'check-pid'), 'utf8'))
        expect(() => process.kill(pid, 0)).toThrow(/ESRCH/)
      }
      if (inTurn || phase === 'checked') {
        expect(journal).toHaveBeenCalledWith('info', 'merge.turn_released', expect.objectContaining({
          taskId: task.id, data: { version: expect.any(String), expiresAt: expect.any(Number) },
        }))
      } else {
        expect(journal).not.toHaveBeenCalledWith('info', 'merge.turn_taken', expect.objectContaining({ taskId: task.id }))
      }
      expect(ctx.projects.task(task.id)).toMatchObject({ status: 'In progress', dispatchState: 'queued' })
      expect(ctx.projects.task(task.id)?.approvedHead).toBeUndefined()
      await ctx.work.reviewTasks()
      await ctx.work.checkMerges()
      expect(ctx.projects.task(task.id)?.mergeAgain).toBeUndefined()
      expect(journal).not.toHaveBeenCalledWith(expect.anything(), 'merge.again', expect.anything())
      expect(merged).toBe(false)
      if (inTurn) {
        const returned = ctx.projects.task(task.id)!
        expect(returned.feedbackBy).toBe(sendBackOrigin === 'reviewer' ? 'reviewer' : 'person')
        expect(returned.reviewNotice).toBe(sentBackNotice)
        expect(returned.mergeRequest).toBeUndefined()
        expect(mergeCardState(project, returned)).toBeUndefined()
        expect(mergeTurnLine(returned)).toBeUndefined()
        expect(ownerMergeLine(project, returned)).toBeUndefined()
        expect(readFileSync(checking, 'utf8')).toBe('xx')
      }
    }
    if (change === 'unreadable turn') {
      expect(journal).toHaveBeenCalledWith('info', 'merge.turn_taken', expect.objectContaining({ taskId: task.id }))
      expect(journal).toHaveBeenCalledWith('info', 'merge.turn_released', expect.objectContaining({ taskId: task.id }))
    }
    const setting = ({ 'review mode': 'review', 'sensitive paths': 'mergeSensitivePaths', 'line limit': 'mergeMaxLines', 'diff limit': 'mergeMaxDiff', 'check time': 'checkMinutes' } as Record<string, string>)[change]
    if (setting) {
      expect(journal).toHaveBeenCalledWith('info', 'merge.retried', expect.objectContaining({
        taskId: task.id, taskCode: task.code, data: expect.objectContaining({ settings: [setting] }),
      }))
      expect(ctx.projects.task(task.id)?.repair).toEqual(task.repair)
      expect(ctx.projects.task(task.id)?.mergeAgain).toBeUndefined()
    } else {
      expect(journal).not.toHaveBeenCalledWith('info', 'merge.retried', expect.anything())
    }
    if (change === 'check time') expect(readFileSync(checking, 'utf8')).toBe('xx')
    if (change === 'stop') {
      expect(journal).toHaveBeenCalledWith('info', 'merge.stopped', expect.objectContaining({ taskId: task.id, by: { kind: 'person' } }))
      await ctx.work.reviewTasks()
      expect(ctx.projects.task(task.id)?.reviewNotice).toBe('Merge stopped by the person.')
      expect(merged).toBe(false)
    }
    if (change === 'none') {
      expect(ctx.projects.task(task.id)?.mergeCheckOutput).toBeUndefined()
      expect(ctx.projects.task(task.id)?.mergeChecks).toEqual({ pr: pr.url, passed: 1 })
      const identity = { taskId: task.id, attemptId: attempt.attemptId, runId: attempt.runId, agentId: author.id, reviewId: record.id, pr: pr.url }
      expect(journal).toHaveBeenCalledWith('info', 'merge.attempt_finished', expect.objectContaining({
        ...identity, data: expect.objectContaining({ attempt: 1, outcome: 'merged', durationMs: expect.any(Number) }),
      }))
      expect(journal).toHaveBeenCalledWith('info', 'merge.merged', expect.objectContaining({
        ...identity, data: { via: 'reviewer', attempts: 1, sinceApprovedMs: expect.any(Number), durationMs: expect.any(Number) },
      }))
    }
  } finally { release(); await busy; checkLine.setting = 'auto' }
}, 90_000)

const OLD_CONFLICT = 'Needs a manual merge on GitHub: the pull request has conflicts with the default branch'

/**
 * A reviewer-approved task with a real bare origin, whose main moved after the approval: in another file, or in the
 * same line the task changed. GitHub reads as not mergeable while main is not in the task's branch.
 */
async function approved(options: { conflict?: boolean; notice?: string; approvedHead?: 'head' | 'earlier'; viaReview?: boolean; rebuiltBranch?: string; find?: PullRequests['find']; untouchedTests?: 'passes on main' | 'fails on main' | 'different files'; onMerge?: () => void
  github?: (args: string[], fallback: () => Promise<string>) => Promise<string> } = {}) {
  dir = mkdtempSync(join(tmpdir(), 'perkos-catch-up-'))
  vi.stubEnv('TMPDIR', dir); vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null'); vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  const origin = join(dir, 'origin.git'), repo = join(dir, 'repo'), other = join(dir, 'other'), ran = join(dir, 'ran')
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin); git(dir, 'clone', '-q', origin, repo)
  const identify = (folder: string) => { git(folder, 'config', 'user.name', 'Test'); git(folder, 'config', 'user.email', 'test@example.com') }
  identify(repo)
  const checks = options.untouchedTests === undefined ? [`node -e "require('node:fs').appendFileSync('${ran}', 'x')"`] : [
    { label: 'Tests', command: 'node check.cjs' },
  ]
  if (options.untouchedTests !== undefined) {
    writeFileSync(join(repo, 'check.cjs'), `
      const fs = require('node:fs')
      const merged = fs.existsSync('feature.txt')
      const retry = fs.existsSync(${JSON.stringify(ran)})
      fs.appendFileSync(${JSON.stringify(ran)}, merged ? 'x' : 'b')
      if (merged || ${options.untouchedTests === 'fails on main'}) {
        console.error('FAIL alpha.test.ts')
        console.error('AssertionError: expected 1 to equal 2')
        console.error(retry && ${options.untouchedTests === 'different files'} ? 'FAIL gamma.test.ts' : 'FAIL beta.test.ts')
        console.error('TypeError: another error')
        console.error('Test Files 2 failed')
        process.exitCode = 1
      }
    `)
  }
  writeFileSync(join(repo, 'perkos.json'), JSON.stringify({ checks }))
  writeFileSync(join(repo, 'shared.txt'), 'one\ntwo\nthree\n')
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'Initial'); git(repo, 'push', '-qu', 'origin', 'main')
  const earlier = git(repo, 'rev-parse', 'HEAD')
  const branch = options.rebuiltBranch ?? 'task'
  git(repo, 'switch', '-qc', branch)
  if (options.conflict) writeFileSync(join(repo, 'shared.txt'), 'one\ntask\nthree\n'); else writeFileSync(join(repo, 'feature.txt'), 'Feature\n')
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'Feature'); git(repo, 'push', '-qu', 'origin', branch)
  const previousRemote = git(repo, 'rev-parse', 'HEAD')
  // Main moves on after the approval.
  git(dir, 'clone', '-q', origin, other); identify(other)
  if (options.conflict) writeFileSync(join(other, 'shared.txt'), 'one\nmain\nthree\n'); else writeFileSync(join(other, 'other.txt'), 'Other\n')
  git(other, 'add', '.'); git(other, 'commit', '-qm', 'Main moved'); git(other, 'push', '-q', 'origin', 'main')
  if (options.rebuiltBranch !== undefined) {
    git(repo, 'fetch', '-q', 'origin', 'main')
    git(repo, 'reset', '-q', '--hard', 'origin/main')
    writeFileSync(join(repo, 'feature.txt'), 'Rebuilt feature\n')
    git(repo, 'add', 'feature.txt')
    git(repo, 'commit', '-qm', 'Rebuild feature on main')
  }
  const head = git(repo, 'rev-parse', 'HEAD'), tree = git(repo, 'rev-parse', 'HEAD^{tree}')
  scratchPush(dir, origin)
  const transport = join(dir, 'transport/git')
  writeFileSync(transport, readFileSync(transport, 'utf8').replace('const {execFileSync}=require', 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url); const {execFileSync}=require'))
  const puts: string[][] = []
  const mainIn = () => { try { git(origin, 'merge-base', '--is-ancestor', 'main', branch); return true } catch { return false } }
  const pr = { number: 1, url: 'https://github.com/a/b/pull/1', title: 'Feature', state: 'OPEN', headRefOid: previousRemote }
  const fallback = async (args: string[]) => {
    if (args.includes('PUT')) { puts.push(args); options.onMerge?.(); return JSON.stringify({ merged: true }) }
    if (args[1] === 'repos/a/b') return JSON.stringify({ default_branch: 'main' })
    if (args[1] === 'repos/a/b/pulls/1') return JSON.stringify({ number: 1, state: 'open', mergeable: options.onMerge !== undefined || mainIn(), head: { sha: git(origin, 'rev-parse', branch), ref: branch, repo: { full_name: 'a/b' } }, base: { ref: 'main', repo: { full_name: 'a/b' } } })
    if (args[1] === 'repos/a/b/git/ref/heads/main') return JSON.stringify({ object: { sha: git(origin, 'rev-parse', 'main') } })
    throw new Error(`Unexpected GitHub call ${args}`)
  }
  const boot = async () => {
    const work = new Context()
    ctx = work
    await work.plugin(Log, { dataDir: dir })
    const journal = vi.spyOn(work.log, 'write')
    await work.plugin(Runtimes); await work.plugin(Orgs, { dataDir: dir }); await work.plugin(Bots, { dataDir: dir }); await work.plugin(Chats, { dataDir: dir })
    await sharedData(work, dir); await work.plugin(Projects, { dataDir: dir })
    await work.plugin(Work, { dataDir: dir, mergeCheckMs: 3_600_000,
      pullRequests: { find: options.find ?? (async () => pr), view: async () => pr, open: async () => pr },
      github: args => options.github?.(args, () => fallback(args)) ?? fallback(args),
    })
    return { work, journal }
  }
  const { work, journal } = await boot()
  const author = work.bots.create({ name: 'Author', role: '', runtime: 'fake', model: '', instructions: '' })
  const project = work.projects.create({ orgId: work.orgs.active(), name: 'Catch up' })
  work.projects.setFolder(project.id, repo); work.projects.setAccess(project.id, 'full'); work.projects.setReview(project.id, 'reviewer')
  const task = work.projects.createTask({ projectId: project.id, name: 'Feature', agentId: author.id })
  const finishedAt = Date.now()
  work.projects.record(task.id, { status: 'Review', worktree: repo, branch, pushRepo: 'a/b', pr: pr.url, reviewTree: tree,
    ...(options.viaReview ? { reviewAttempt: 'review' } : { dispatchState: 'awaiting_merge', approvalBy: 'reviewer', approvedHead: options.approvedHead === 'earlier' ? earlier : head, reviewedBy: 'Reviewer', reviewedAt: finishedAt, reviewNotice: options.notice ?? CATCH_UP_NOTICE }) })
  const record = { id: 'review', projectId: project.id, taskId: task.id, round: 1, agentId: 'reviewer', agentName: 'Reviewer', nodeId: work.nodes.self().id, nodeName: 'Here', source: reviewSource(work.projects.task(task.id)!), prompt: 'Review', state: 'queued' as const, note: '', createdAt: Date.now() }
  work.projects.createReview(record); work.projects.recordReview(record, { state: 'approved', finishedAt })
  const now = () => ctx!.projects.task(task.id)!
  const restart = async () => { await ctx!.fiber.dispose(); return (await boot()).work }
  return { ctx: work, restart, project, task, repo, origin, head, tree, previousRemote, earlier, journal, puts, now, runs: () => existsSync(ran) ? readFileSync(ran, 'utf8').length : 0, mainSha: () => git(origin, 'rev-parse', 'main') }
}

const caught = (journal: { mock: { calls: unknown[][] } }, event: string) => journal.mock.calls.filter(call => call[1] === event)
const noRepairTry = (task: Task) => { expect(task.repair?.count ?? 0).toBe(0); expect(task.repair?.times ?? []).toEqual([]) }

it.each(['lost', 'refused'])('fences the reviewer-owned merge submission after a %s response', async outcome => {
  let sent = 0
  let landed: string | undefined
  let destination = 'other'
  let recorded: Task['ownerMergeSubmission']
  let fixture: Awaited<ReturnType<typeof approved>>
  fixture = await approved({
    onMerge: () => {},
    github: async (args, fallback) => {
      if (args.includes('PUT')) {
        sent += 1
        recorded = fixture.now().ownerMergeSubmission
        if (outcome === 'refused') return JSON.stringify({ merged: false })
        const { repo, origin, now, mainSha } = fixture
        const base = mainSha(), head = now().approvedHead!
        const tree = git(repo, 'merge-tree', '--write-tree', base, head)
        landed = git(repo, 'commit-tree', tree, '-p', base, '-p', head, '-m', 'Fixture merge')
        git(repo, 'push', origin, `${landed}:refs/heads/receipt-fixture`)
        throw new Error('The provider reply was lost after committing the merge.')
      }
      if (landed && args[1] === 'repos/a/b/pulls/1') {
        const open = JSON.parse(await fallback())
        return JSON.stringify({ ...open, state: 'closed', merged: true, merge_commit_sha: landed,
          base: { ...open.base, ref: destination } })
      }
      if (args[1]?.startsWith('repos/a/b/compare/')) return JSON.stringify({ status: 'behind' })
      return fallback()
    },
  })
  const { task, now, origin, restart } = fixture
  await fixture.ctx.work.catchUp(task.id)
  expect(sent).toBe(1)
  expect(recorded).toMatchObject({ pr: now().pr, head: now().approvedHead, baseRef: 'main', base: fixture.mainSha(),
    repository: 'a/b', branch: 'task', receiptId: expect.stringMatching(/^[0-9a-f]{64}$/) })
  if (outcome === 'refused') {
    expect(now().ownerMergeSubmission).toBeUndefined()
    expect(now().reviewNotice).toContain('GitHub refused the merge')
    return
  }

  expect(now().reviewNotice).toContain(MERGE_RESULT_UNCONFIRMED)
  const restarted = await restart()
  expect(now().ownerMergeSubmission).toEqual(recorded)
  const before = now()
  expect(() => restarted.work.sendBack(task.id, 'Revise the requested change.', 'person')).toThrow(MERGE_RESULT_UNCONFIRMED)
  expect(now()).toEqual(before)
  await restarted.work.checkMerges()
  expect(now().status).toBe('Review')
  destination = 'main'
  await restarted.work.checkMerges()
  expect(now().status).toBe('Review')
  await expect(restarted.work.taskCompletion(now())).rejects.toThrow(MERGE_RESULT_UNCONFIRMED)
  git(origin, 'update-ref', 'refs/heads/main', landed!)
  await restarted.work.checkMerges()
  expect(now()).toMatchObject({ status: 'Done', ownerMergeSubmission: { ...recorded, commit: landed }, completion: { kind: 'pull-request' } })
  expect(sent).toBe(1)
}, 30_000)

it('shows Waiting for you on the task only after the last GitHub retry fails', async () => {
  let release!: () => void
  const last = new Promise<void>(resolve => { release = resolve })
  let attempts = 0
  const error = 'Post "https://api.github.com/graphql": net/http: TLS handshake timeout'
  const { ctx: work, now } = await approved({
    viaReview: true,
    find: async () => {
      await gitModule.hostGithub(['api', 'repos/a/b/pulls/1'], async () => {
        if (++attempts === 4) await last
        return { code: 1, stdout: '', stderr: error }
      })
      return undefined
    },
  })
  const started = work.work.reviewTasks()
  try {
    await expect.poll(() => attempts, mergeWait).toBe(4)
    expect(now().reviewNotice ?? '').not.toContain('Waiting for you')
  } finally {
    release()
    await started
  }
  await expect.poll(() => now().reviewNotice, mergeWait)
    .toBe(`Waiting for you: GitHub could not read pull request: Network retries exhausted: ${error}`)
}, 60_000)

it.each(['perkos/feature-123', 'feature'])('ships a rebuilt approved branch only when PerkOS owns it (%s)', async branch => {
  const { ctx: work, repo, origin, head: from, tree, previousRemote, now, journal, puts, task, project } = await approved({ rebuiltBranch: branch, viaReview: true })

  await work.work.reviewTasks()
  if (branch.startsWith('perkos/')) {
    await expect.poll(() => now().reviewNotice, { timeout: 30_000 }).toBe(MERGED)
    const to = git(origin, 'rev-parse', branch)
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(to)
    expect(git(origin, 'rev-list', '--parents', '-1', branch)).toBe(`${to} ${from} ${previousRemote}`)
    expect(git(origin, 'rev-parse', `${branch}^{tree}`)).toBe(tree)
    expect(git(repo, 'log', '-1', '--format=%an|%cn')).toBe('Test|Test')
    expect(caught(journal, 'task.push_repaired')[0]?.[2]).toMatchObject({ taskId: task.id, data: { from, to } })
    expect(now().approvedHead).toBe(to)
    expect(puts[0]).toContain(`sha=${to}`)
    expect(work.projects.reviewSummaries(project.id).filter(record => record.taskId === task.id)).toHaveLength(1)
  } else {
    await expect.poll(() => now().reviewNotice, { timeout: 30_000 }).toBe('Waiting for you: GitHub refused the push: the branch on GitHub has commits this one does not have')
    expect(git(origin, 'rev-parse', branch)).toBe(previousRemote)
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(from)
    expect(caught(journal, 'task.push_repaired')).toHaveLength(0)
    expect(puts).toHaveLength(0)
  }
  expect(git(repo, 'status', '--porcelain')).toBe('')
  expect(readFileSync(join(repo, 'feature.txt'), 'utf8')).toBe('Rebuilt feature\n')
}, 60_000)

it('catches up a conflicting reviewer-approved pull request by itself and merges it with no new review', async () => {
  const fixture = await approved({ viaReview: true })
  const { ctx: work, head, origin, now, journal, puts, task, project } = fixture
  await work.work.reviewTasks()
  await expect.poll(() => now().reviewNotice, { timeout: 30_000 }).toBe("Merged by PerkOS Runtime after Reviewer's review")
  const pushed = git(origin, 'rev-parse', 'task')
  expect(pushed).not.toBe(head)
  expect(git(origin, 'rev-parse', 'task^1')).toBe(head)
  expect(git(origin, 'rev-parse', 'task^2')).toBe(fixture.mainSha())
  expect(puts).toHaveLength(1)
  expect(puts[0]).toContain(`sha=${pushed}`)
  expect(caught(journal, 'merge.caught_up')).toHaveLength(1)
  expect(caught(journal, 'merge.caught_up')[0]![2]).toMatchObject({ taskId: task.id, data: { from: head, to: pushed, main: fixture.mainSha() } })
  expect(caught(journal, 'merge.attempt_finished').map(call => call[2])).toEqual([
    expect.objectContaining({ data: expect.objectContaining({ attempt: 1, head, outcome: 'blocked', permanent: false }) }),
    expect.objectContaining({ data: expect.objectContaining({ attempt: 2, head: pushed, outcome: 'merged' }) }),
  ])
  expect(caught(journal, 'merge.merged')[0]?.[2]).toMatchObject({ data: { via: 'reviewer', attempts: 2 } })
  // The merge checks ran once, on the new tree, and no second review was asked for.
  expect(fixture.runs()).toBe(1)
  expect(now().mergeCheckReuse).toContain(`Merge checks ran on the builder's computer (${work.nodes.self().name}).`)
  expect(work.projects.reviewSummaries(project.id).filter(record => record.taskId === task.id)).toHaveLength(1)
  expect(now().approvedHead).toBe(pushed)
  expect(now().reviewedBy).toBe('Reviewer')
  expect(now().reviewNotice ?? '').not.toMatch(/manual/i)
  noRepairTry(now())
}, 60_000)

it('does not carry the approval to a head that is not git\'s own merge of the approved head and main', async () => {
  const fixture = await approved({ approvedHead: 'earlier' })
  const { ctx: work, now, journal, puts, task } = fixture
  await work.work.catchUp(task.id)
  // Main is in the pull request now, but the approval named another head: it is reviewed in full.
  expect(git(fixture.origin, 'rev-parse', 'task^2')).toBe(fixture.mainSha())
  expect(caught(journal, 'merge.caught_up')).toHaveLength(0)
  expect(puts).toHaveLength(0)
  expect(now().reviewedBy).toBeUndefined()
  expect(now().dispatchState ?? null).toBeNull()
  expect(now().approvedHead).toBe(fixture.earlier)
  // Reviewing it again is not a repair try and does not touch the daily budget.
  noRepairTry(now())
}, 60_000)

it('sends an approved catch-up conflict to an able replacement for a marked builder', async () => {
  const fixture = await approved({ conflict: true })
  const { ctx: work, now, task, repo } = fixture
  const replacement = work.bots.create({ name: 'Replacement', role: 'builder', runtime: 'fake', model: '', instructions: '' })
  work.bots.observeCommand(replacement.id, 'ran')
  work.bots.observeCommand(now().agentId!, 'denied', task.projectId)
  const start = vi.spyOn(work.work, 'start').mockImplementation(() => {})
  await work.work.catchUp(task.id)
  await expect.poll(() => now().agentId).toBe(replacement.id)
  expect(start).toHaveBeenCalledWith(task.id, expect.anything())
  expect(now().feedback).toBe(resolveConflictsNote(['shared.txt'], true))
  expect(now().catchUps).toBe(1)
  expect(() => git(repo, 'rev-parse', '-q', '--verify', 'MERGE_HEAD')).not.toThrow()
}, 60_000)

it('sends a real conflict to its builder, leaves the merge open, counts it and spends no repair try', async () => {
  const fixture = await approved({ conflict: true })
  const { ctx: work, now, journal, task, repo } = fixture
  const start = vi.spyOn(work.work, 'start').mockImplementation(() => {})
  await work.work.catchUp(task.id)
  expect(start).toHaveBeenCalledWith(task.id, expect.anything())
  expect(now().feedback).toBe(resolveConflictsNote(['shared.txt'], true))
  expect(now().feedback).toContain('Change only these files: the rest of the change is already approved, and a change anywhere else is reviewed again in full.')
  expect(() => git(repo, 'rev-parse', '-q', '--verify', 'MERGE_HEAD')).not.toThrow()
  expect(now().catchUps).toBe(1)
  expect(now().catchUp).toEqual({ from: fixture.head, tree: fixture.tree, main: fixture.mainSha(), files: ['shared.txt'], reviewer: 'Reviewer', reviewedAt: expect.any(Number) })
  expect(caught(journal, 'merge.conflicts_to_builder')[0]![2]).toMatchObject({ data: { files: ['shared.txt'], round: 1 } })
  expect(now().feedback).not.toContain('Merge the latest main')
  noRepairTry(now())
}, 60_000)

/** A conflict sent to its builder, who has not resolved it yet; a reviewer that gives `verdict` to what it reads is added by `review`. */
async function conflicted(verdict = 'Checked the resolution.\nVERDICT: approve', personApproved = false) {
  const fixture = await approved({ conflict: true })
  const { ctx: work, task, project, repo, now } = fixture
  // A builder start puts the task in progress, as it does for real.
  vi.spyOn(work.work, 'start').mockImplementation(id => { work.projects.record(id, { status: 'In progress' }) })
  if (personApproved) {
    await work.plugin(Repair, { everyMs: 0 })
    work.projects.setMerger(project.id, { nodeId: work.nodes.self().id, agentId: 'merger', name: 'Merger' })
    const approved = work.projects.record(task.id, { approvalBy: 'person', reviewNotice: 'Person decided.' })
    work.projects.recordMerge(approved, {
      id: 'person-card', pr: approved.pr!, head: approved.approvedHead!, state: 'blocked',
      summary: '', reason: MERGE_CARD_CONFLICT, blockedAt: Date.now() - 6 * 60_000,
    })
    await work.repair.pass()
  } else await work.work.catchUp(task.id)
  const asked: string[] = []
  const reviews = () => work.projects.reviews(project.id).filter(record => record.id !== 'review')
  /** The builder resolves the file (and changes `also`) and finishes the merge; the task waits for review. */
  const resolve = (content: string, also?: string) => {
    writeFileSync(join(repo, 'shared.txt'), content)
    if (also) writeFileSync(join(repo, also), 'Extra\n')
    git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'Resolve')
    work.projects.record(task.id, { status: 'Review', dispatchState: null, approvalBy: null, reviewAttempt: null, reviewNotice: null, result: 'Resolved shared.txt' })
  }
  const review = async (count: number) => {
    if (asked.length === 0 && work.bots.list().every(bot => bot.role !== 'reviewer')) {
      const runtime: BotRuntime = {
        id: 'builtin',
        route: async () => ({ id: 'test', label: 'test', baseURL: '', apiKey: '', model: 'm', contextWindow: 60000, maxTokens: 1000 }),
        status: async () => ({ id: 'builtin', label: 'builtin', where: 'Test', local: true, state: 'ready', detail: '', models: ['m'], defaultModel: 'm', actions: [] }),
        async *chat(request) { asked.push(request.messages[0]!.content); yield { type: 'text', delta: verdict } },
      }
      work.effect(() => work.runtimes.add(runtime))
      work.bots.create({ name: 'Reviewer', role: 'reviewer', runtime: 'builtin', model: '', instructions: '' })
    }
    await work.work.reviewTasks()
    await expect.poll(() => reviews().length, mergeWait).toBe(count)
    return reviews().at(-1)!
  }
  return { ...fixture, resolve, review, reviews, asked }
}

it('records what the approval covered when main conflicts with an approved change', async () => {
  const { now, head, tree, mainSha } = await conflicted()
  expect(now().catchUp).toEqual({ from: head, tree, main: mainSha(), files: ['shared.txt'], reviewer: 'Reviewer', reviewedAt: expect.any(Number) })
}, 60_000)

it('reviews only the files its builder resolved, names the earlier reviewer, and merges its approval', async () => {
  const fixture = await conflicted()
  const { now, head, puts, journal } = fixture
  fixture.resolve('one\ntask\nmain\nthree\n')
  const review = await fixture.review(1)
  expect(review.resolves).toEqual({ from: head, files: ['shared.txt'] })
  expect(review.covers).toBeUndefined()
  // Only that file's two diffs: against main and against the approved change.
  expect(review.prompt.match(/diff --git /g)).toHaveLength(2)
  expect(review.prompt).toContain('diff --git a/shared.txt b/shared.txt')
  expect(review.prompt).toContain('Reviewer approved the rest of this change on')
  expect(review.prompt).toContain('send back only for a problem in the resolution')
  expect(caught(journal, 'review.resolution_full')).toHaveLength(0)
  await expect.poll(() => now().reviewNotice, mergeWait).toBe("Merged by PerkOS Runtime after Reviewer's review")
  expect(puts).toHaveLength(1)
  expect(now().catchUp).toBeUndefined()
}, 90_000)

it('records and pushes a person-approved conflict resolution, then reviews and merges it', async () => {
  const fixture = await conflicted(undefined, true)
  const { ctx: work, task, repo, now, puts } = fixture
  expect(now()).toMatchObject({ status: 'In progress', agentId: task.agentId, conflictFiles: ['shared.txt'] })
  expect(git(repo, 'rev-parse', 'MERGE_HEAD')).toBe(fixture.mainSha())
  writeFileSync(join(repo, 'shared.txt'), 'one\ntask\nmain\nthree\n')
  const finisher = work.work as unknown as { finishMerge(id: string, folder: string, fields: object): Promise<unknown> }
  expect(await finisher.finishMerge(task.id, repo, {})).toEqual([expect.objectContaining({ status: 'passed', label: 'Latest main' })])
  expect(git(fixture.origin, 'rev-parse', 'task^2')).toBe(fixture.mainSha())
  work.projects.record(task.id, { status: 'Review', dispatchState: null, result: 'Resolved shared.txt' })
  await fixture.review(1)
  await expect.poll(() => now().reviewNotice, mergeWait).toBe("Merged by PerkOS Runtime after Reviewer's review")
  expect(puts).toHaveLength(1)
}, 90_000)

async function personApprovedConflict() {
  const fixture = await approved({ conflict: true })
  const { ctx: work, project, task } = fixture
  work.projects.setMerger(project.id, { nodeId: work.nodes.self().id, agentId: 'merger', name: 'Merger' })
  work.projects.record(task.id, { approvalBy: 'person', reviewNotice: 'Person decided.' })
  await work.work.checkMerges()
  return fixture
}

it('shows why a person-approved pull request cannot merge and what happens next on the task card', async () => {
  const { now, head, project } = await personApprovedConflict()
  expect(now()).toMatchObject({
    status: 'Review', dispatchState: 'awaiting_merge', approvalBy: 'person', approvedHead: head,
    mergeRequest: { state: 'blocked', reason: MERGE_CARD_CONFLICT, head },
  })
  expect(reviewCardLine(project.review, now(), undefined, project.selfRepair !== false))
    .toBe('Its pull request conflicts with main. Sparky brings in main, then sends any conflicts to its builder.')
}, 60_000)

it('hands a person-approved conflict to its builder after an aborted repair without another decision', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const { ctx: work, task, repo, now, head, mainSha } = await personApprovedConflict()
  await work.plugin(Repair, { everyMs: 0 })
  const start = vi.spyOn(work.work, 'start').mockImplementation(() => {})
  await work.repair.pass()
  expect(start).not.toHaveBeenCalled()
  expect(now().mergeRequest?.reason).toBe(MERGE_CARD_CONFLICT)

  // GitHub becomes unreadable when Repair rechecks the PR after opening the merge.
  later(6 * minute)
  let openedMerge: string | undefined
  const reconcile = vi.spyOn(work.work, 'reconcilePullRequest')
    .mockResolvedValueOnce('OPEN').mockImplementationOnce(async () => {
      openedMerge = git(repo, 'rev-parse', '--verify', 'MERGE_HEAD')
      return undefined
    })
  try {
    await work.repair.pass()
    expect(reconcile).toHaveBeenCalledTimes(2)
    expect(openedMerge).toBe(mainSha())
    expect(start).not.toHaveBeenCalled()
    expect(now().mergeRequest?.reason).toBe(MERGE_CARD_CONFLICT)
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(head)
    expect(git(repo, 'status', '--porcelain')).toBe('')
    expect(() => git(repo, 'rev-parse', '--verify', 'MERGE_HEAD')).toThrow()
  } finally {
    reconcile.mockRestore()
  }

  later(6 * 60 * minute)
  await work.repair.pass()
  expect(start).toHaveBeenCalledExactlyOnceWith(task.id, { kind: 'sparky' })
  expect(now()).toMatchObject({
    agentId: task.agentId, conflictFiles: ['shared.txt'], feedbackBy: 'sparky',
    feedback: resolveConflictsNote(['shared.txt']),
  })
  expect(now().mergeRequest).toBeUndefined()
  expect(git(repo, 'rev-parse', 'MERGE_HEAD')).toBe(mainSha())
}, 60_000)

it('does not count a waiting person-approved conflict as an active merge while polling', async () => {
  const { ctx: work, now, puts } = await personApprovedConflict()
  expect(now().mergeRequest?.reason).toBe(MERGE_CARD_CONFLICT)
  let finishPoll!: (state: 'OPEN') => void
  const polling = new Promise<'OPEN'>(resolve => { finishPoll = resolve })
  const reconcile = vi.spyOn(work.work, 'reconcilePullRequest').mockReturnValueOnce(polling)
  const pass = work.work.checkMerges()
  try {
    await expect.poll(() => reconcile.mock.calls[0]?.[0].id).toBe(now().id)
    expect(work.work.load().merges).toBe(0)
    expect(work.work.checkingMerges()).toBe(false)
    expect(work.work.computerBusy()).toBe(false)
  } finally {
    finishPoll('OPEN')
    await pass
  }
  expect(now().mergeRequest?.reason).toBe(MERGE_CARD_CONFLICT)
  expect(puts).toHaveLength(0)
}, 60_000)

it('reviews in full, journals why and clears the catch-up when the builder changed another file too', async () => {
  const fixture = await conflicted()
  const { now, journal } = fixture
  fixture.resolve('one\ntask\nmain\nthree\n', 'extra.txt')
  const review = await fixture.review(1)
  expect(review.resolves).toBeUndefined()
  expect(review.covers).toBeDefined()
  expect(review.prompt).not.toContain('approved the rest of this change')
  expect(caught(journal, 'review.resolution_full')[0]![2]).toMatchObject({ data: { outside: ['extra.txt'] } })
  expect(now().catchUp).toBeUndefined()
}, 90_000)

it('keeps the catch-up when a resolution is sent back, and reviews the next resolution the same way', async () => {
  const fixture = await conflicted('The resolution loses main\'s line.\nREASON: correctness\nVERDICT: send back')
  const { now, head, journal } = fixture
  fixture.resolve('one\ntask\nthree\n')
  const first = await fixture.review(1)
  expect(first.resolves).toEqual({ from: head, files: ['shared.txt'] })
  await expect.poll(() => now().feedback, mergeWait).toContain('loses main')
  expect(now().catchUp).toMatchObject({ from: head, files: ['shared.txt'] })
  fixture.resolve('one\ntask\nmain\nthree\n')
  const second = await fixture.review(2)
  expect(second.resolves).toEqual({ from: head, files: ['shared.txt'] })
  expect(caught(journal, 'review.resolution_full')).toHaveLength(0)
}, 90_000)

it('reviews in full when git cannot merge the approved head with main', async () => {
  const fixture = await conflicted()
  const { now, journal } = fixture
  fixture.resolve('one\ntask\nmain\nthree\n')
  const real = gitModule.git
  vi.spyOn(gitModule, 'git').mockImplementation((folder, args, ...rest) => args.includes('--name-only') && args[0] === 'merge-tree'
    ? Promise.resolve({ code: 128, stdout: '', stderr: 'fatal' } as Awaited<ReturnType<typeof real>>) : real(folder, args, ...rest))
  const review = await fixture.review(1)
  expect(review.resolves).toBeUndefined()
  expect(review.prompt).not.toContain('approved the rest of this change')
  expect(caught(journal, 'review.resolution_full')).toHaveLength(1)
  expect(now().catchUp).toBeUndefined()
}, 90_000)

it('gives the person the fourth conflict instead of sending it back', async () => {
  const fixture = await approved({ conflict: true })
  const { ctx: work, now, task, repo } = fixture
  work.projects.record(task.id, { catchUps: 3 })
  const start = vi.spyOn(work.work, 'start').mockImplementation(() => {})
  await work.work.catchUp(task.id)
  expect(now().reviewNotice).toBe('Main conflicted with it again after 3 resolutions. The person needs to look.')
  expect(reviewExit(now().reviewNotice)).toMatchObject({ kind: 'person', reason: 'main conflicted with it again after 3 resolutions' })
  expect(start).not.toHaveBeenCalled()
  expect(() => git(repo, 'rev-parse', '-q', '--verify', 'MERGE_HEAD')).toThrow()
  noRepairTry(now())
}, 60_000)

it('gives the person the fourth conflict found before a review, without sending it back', async () => {
  const fixture = await approved({ conflict: true, viaReview: true })
  const { ctx: work, now, task, repo } = fixture
  work.projects.record(task.id, { catchUps: 3 })
  const start = vi.spyOn(work.work, 'start').mockImplementation(() => {})
  await work.work.reviewTasks()
  expect(now().reviewNotice).toBe('Main conflicted with it again after 3 resolutions. The person needs to look.')
  expect(reviewExit(now().reviewNotice)).toMatchObject({ kind: 'person' })
  expect(start).not.toHaveBeenCalled()
  expect(now().feedback).toBeUndefined()
  expect(() => git(repo, 'rev-parse', '-q', '--verify', 'MERGE_HEAD')).toThrow()
  noRepairTry(now())
}, 60_000)

it('keeps the approval and pushes nothing when the first fetch fails and the pushed branch already holds main', async () => {
  const fixture = await approved({ notice: CATCH_UP_NOTICE })
  const { ctx: work, now, task, repo, origin, head } = fixture
  git(repo, 'fetch', '-q', 'origin'); git(repo, 'merge', '-q', '--no-edit', 'origin/main'); git(repo, 'push', '-q', 'origin', 'task')
  const pushed = git(origin, 'rev-parse', 'task')
  const original = work.work.bringUpToDate.bind(work.work)
  const update = vi.spyOn(work.work, 'bringUpToDate').mockRejectedValueOnce(new Error('Could not resolve host')).mockImplementation(original)
  await work.work.catchUp(task.id)
  expect(update).toHaveBeenCalledTimes(2)
  expect(git(origin, 'rev-parse', 'task')).toBe(pushed)
  expect(caught(fixture.journal, 'merge.caught_up')).toHaveLength(0)
  expect(now().approvedHead).toBe(head)
  expect(now().reviewedBy).toBe('Reviewer')
  noRepairTry(now())
}, 60_000)

it.each([
  'Network retries exhausted: Could not resolve host: github.com',
  'HTTP 401: bad credentials',
  'CONFLICT (content): Merge conflict in app.ts',
  'GitHub refused the push: the branch on GitHub has commits this one does not have',
])('does not replay catch-up after Git stops with %s', async reason => {
  const { ctx: work, now, task, repo, origin, head } = await approved({ notice: CATCH_UP_NOTICE })
  const update = vi.spyOn(work.work, 'bringUpToDate').mockRejectedValue(new Error(reason))
  await work.work.catchUp(task.id)
  expect(update).toHaveBeenCalledOnce()
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(head)
  expect(git(origin, 'rev-parse', 'task')).toBe(head)
  expect(now().approvedHead).toBe(head)
  expect(now().reviewNotice).toBe(`Waiting for you: the latest main could not be brought in: ${reason}.`)
  noRepairTry(now())
}, 60_000)

it('undoes the merge while an update waits, tries again later, and never sends the old main note', async () => {
  const fixture = await approved({ conflict: true })
  const { ctx: work, now, task, repo, head } = fixture
  const start = vi.spyOn(work.work, 'start').mockImplementation(() => {})
  work.nodes.updater = { updating: true, applying: false, beforeWork: async () => true } as never
  await work.work.catchUp(task.id)
  expect(start).not.toHaveBeenCalled()
  expect(now().feedback).toBeUndefined()
  expect(now().catchUps).toBeUndefined()
  expect(now().reviewNotice).toBe(CATCH_UP_NOTICE)
  expect(() => git(repo, 'rev-parse', '-q', '--verify', 'MERGE_HEAD')).toThrow()
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(head)
  expect(git(repo, 'status', '--porcelain')).toBe('')
  // The next look, with the update gone, sends it to its builder.
  work.nodes.updater = undefined
  await work.work.catchUp(task.id)
  expect(start).toHaveBeenCalledTimes(1)
  expect(now().feedback).toBe(resolveConflictsNote(['shared.txt'], true))
  expect(now().catchUps).toBe(1)
}, 60_000)

const MERGED = "Merged by PerkOS Runtime after Reviewer's review"
const minute = 60_000
type Inside = { reviewerMerge(...args: unknown[]): Promise<string | undefined>; mergeAgain(id: string): Promise<boolean>; merging: Set<string>; braked(): boolean }
const inside = (work: Context) => work.work as unknown as Inside
const later = (ms: number) => vi.setSystemTime(Date.now() + ms)

it('resumes an approved merge with the saved GitHub refusal on the startup pass', async () => {
  const notice = 'Waiting for you: GitHub could not merge pull request: Gh: Base branch was modified. Review and try the merge again. (HTTP 405)'
  const { now, puts, runs } = await approved({ notice })
  expect(now().reviewNotice).toBe(notice)
  expect(puts).toHaveLength(0)
  await expect.poll(() => now().reviewNotice, { timeout: 25_000 }).toBe(MERGED)
  expect(puts).toHaveLength(1)
  expect(runs()).toBe(1)
  expect(now().approvalBy).toBe('reviewer')
  noRepairTry(now())
}, 30_000)

it('automatically retries a saved five-base-moves notice after 15 minutes', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const { ctx: work, now, puts } = await approved({ notice: MERGE_BASE_MOVED_BLOCK, onMerge: () => {} })
  later(15 * minute - 1)
  await work.work.checkMerges()
  expect(now().reviewNotice).toBe(MERGE_BASE_MOVED_STOP)
  expect(canRetryOwnerMerge(now())).toBe(false)
  expect(puts).toHaveLength(0)
  later(1)
  await work.work.checkMerges()
  expect(now().reviewNotice).toBe(MERGED)
  expect(puts).toHaveLength(1)
  expect(now().mergeAgain).toBeUndefined()
}, 30_000)

it('backs off between five merge tries, retries after each wait, and asks the person after the final round', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const triesAt: number[] = []
  let moveMain: () => void
  const { ctx: work, project, now, task, puts, repo, mainSha } = await approved({
    notice: 'Waiting for you: GitHub could not merge pull request: Gh: Base branch was modified.',
    onMerge: () => {
      triesAt.push(performance.now())
      moveMain()
      throw new Error('Base branch was modified. Review and try the merge again.')
    },
  })
  moveMain = () => {
    const parent = mainSha()
    const next = git(repo, 'commit-tree', parent + '^{tree}', '-p', parent, '-m', 'Main advances')
    git(repo, 'push', '-q', 'origin', next + ':refs/heads/main')
  }
  await work.plugin(Roster)
  await work.plugin(Coordinator)
  await work.plugin(Repair, { everyMs: 0 })
  const questions = () => work.coordinator.messages(project.id).filter(message => message.kind === 'question' && message.to === 'person' && message.taskId === task.id)
  const expectRound = (round: number) => {
    expect(puts).toHaveLength(round * 5)
    const times = triesAt.slice((round - 1) * 5)
    for (const [index, pause] of [250, 500, 750, 1_000].entries()) {
      expect(times[index + 1]! - times[index]!).toBeGreaterThanOrEqual(pause - 5)
    }
  }
  await work.work.checkMerges()
  expectRound(1)
  for (const [index, wait] of [15, 30, 60].entries()) {
    expect(now().reviewNotice).toBe(MERGE_BASE_MOVED_STOP)
    expect(canRetryOwnerMerge(now())).toBe(false)
    expect(reviewCardLine(project.review, now())).toContain('The merge runs again by itself.')
    later(wait * minute - 1)
    await work.work.checkMerges()
    expect(puts).toHaveLength((index + 1) * 5)
    await work.repair.pass()
    expect(questions()).toHaveLength(0)
    later(1)
    await work.work.checkMerges()
    expectRound(index + 2)
    expect(now().mergeAgain?.tries).toBe(index + 1)
  }
  expect(now().reviewNotice).toBe(MERGE_BASE_MOVED_BLOCK)
  expect(canRetryOwnerMerge(now())).toBe(true)
  await work.repair.pass()
  expect(questions()).toEqual([expect.objectContaining({ text: 'Main moved during five merge attempts' })])
  later(120 * minute)
  await work.work.checkMerges()
  expect(puts).toHaveLength(20)
  noRepairTry(now())
}, 60_000)

it('shows the GitHub refusal on the approved task when the live main is unchanged', async () => {
  const reason = 'Base branch was modified. Review and try the merge again.'
  const { ctx: work, now, puts, journal, mainSha } = await approved({
    notice: 'Waiting for you: GitHub could not merge pull request: ' + reason,
    onMerge: () => { throw new Error(reason) },
  })
  const base = mainSha()
  // The merge asks GitHub again after 5 and 20 seconds; this test does not wait them out.
  const realSetTimeout = globalThis.setTimeout
  const asked: number[] = []
  const timers = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms !== 5_000 && ms !== 20_000) return realSetTimeout(callback, ms, ...args)
    asked.push(ms)
    return realSetTimeout(callback, 0, ...args)
  }) as typeof setTimeout)
  try {
    await work.work.checkMerges()
  } finally { timers.mockRestore() }
  expect(asked).toEqual([5_000, 20_000])
  expect(now().reviewNotice).toBe('Waiting for you: GitHub declined to merge the pull request: ' + reason)
  expect(puts).toHaveLength(3)
  expect(mainSha()).toBe(base)
  expect(caught(journal, 'merge.base_moved')).toEqual([['info', 'merge.base_moved', expect.objectContaining({
    data: expect.objectContaining({
      comparison: 'GitHub merge', expected: base, actual: base, actualBase: base,
      reason: 'GitHub declined to merge the pull request: ' + reason,
    }),
  })]])
}, 30_000)

it.each(['Waiting for you: default branch changed during checks', 'Waiting for you: fetch: fatal: unable to access'])('merges an approved task again by itself after "%s", keeping its approval and its repair tries', async notice => {
  const { ctx: work, now, journal, puts, task, project } = await approved({ notice })
  vi.useFakeTimers({ toFake: ['Date'] })
  later(minute)
  await work.work.checkMerges()
  expect(now().reviewNotice).toBe(notice)
  expect(puts).toHaveLength(0)
  later(90_000)
  await work.work.checkMerges()
  await expect.poll(() => now().reviewNotice, { timeout: 30_000 }).toBe(MERGED)
  expect(puts).toHaveLength(1)
  expect(now()).toMatchObject({ reviewedBy: 'Reviewer', approvalBy: 'reviewer' })
  expect(now().mergeAgain).toBeUndefined()
  expect(work.projects.reviewSummaries(project.id).filter(record => record.taskId === task.id)).toHaveLength(1)
  noRepairTry(now())
  expect(caught(journal, 'merge.again')).toHaveLength(1)
  expect(caught(journal, 'merge.again')[0]![2]).toMatchObject({ taskId: task.id, data: { reason: notice.includes('fetch') ? 'GitHub or git failed for a moment' : 'the work changed during the review', attempt: 1, stuckMs: expect.any(Number) } })
}, 60_000)

it('tries untouched test failures again at 15, 30 and 60 minutes when the check line is idle, then tells the person', async () => {
  const untouched = 'Merge checks failed in tests this task did not change: tests/flaky.test.ts'
  const { ctx: work, now, journal, task } = await approved({ notice: untouched })
  const merge = vi.spyOn(inside(work), 'reviewerMerge').mockImplementation(async (...args) => {
    work.projects.record((args[1] as Task).id, { reviewNotice: untouched })
    return untouched
  })
  vi.useFakeTimers({ toFake: ['Date'] })
  for (const [wait, tries] of [[15, 1], [30, 2], [60, 3]] as const) {
    later((wait - 1) * minute)
    await work.work.checkMerges()
    expect(merge).toHaveBeenCalledTimes(tries - 1)
    later(minute)
    await work.work.checkMerges()
    expect(merge).toHaveBeenCalledTimes(tries)
    // Asks the check line for an idle turn.
    expect(merge.mock.calls.at(-1)![4]).toBe(true)
  }
  expect(now().reviewNotice).toBe('Merge checks keep failing in tests this task did not change: tests/flaky.test.ts')
  expect(reviewExit(now().reviewNotice).kind).toBe('person')
  later(120 * minute)
  await work.work.checkMerges()
  expect(merge).toHaveBeenCalledTimes(3)
  expect(caught(journal, 'merge.again').map(call => (call[2] as { data: { attempt: number } }).data.attempt)).toEqual([1, 2, 3])
  expect(caught(journal, 'merge.again')[0]![2]).toMatchObject({ taskId: task.id, data: { reason: 'untouched tests failed' } })
  noRepairTry(now())
}, 60_000)

it.each(['passes on main', 'fails on main', 'different files'] as const)('handles a second untouched test failure (%s)', async untouchedTests => {
  const { ctx: work, now, task, puts } = await approved({ untouchedTests })
  const start = vi.spyOn(work.work, 'start').mockImplementation(() => {})
  const runs = () => readFileSync(join(dir, 'ran'), 'utf8')
  const notice = 'Merge checks failed in tests this task did not change: alpha.test.ts, beta.test.ts'
  await work.work.catchUp(task.id)
  expect(now().reviewNotice).toBe(notice)
  expect(runs()).toBe('x')
  expect(start).not.toHaveBeenCalled()

  vi.useFakeTimers({ toFake: ['Date'] })
  later(15 * minute)
  await work.work.checkMerges()
  expect(runs()).toBe('xxb')
  expect(puts).toHaveLength(0)
  if (untouchedTests !== 'fails on main') {
    const secondFile = untouchedTests === 'different files' ? 'gamma.test.ts' : 'beta.test.ts'
    const feedback = `This change breaks tests it did not edit\n\nFailing files: alpha.test.ts, ${secondFile}\nFirst error: AssertionError: expected 1 to equal 2`
    expect(now().feedback).toBe(feedback)
    expect(now().sendBackNotes).toContain(feedback)
    expect(now().approvalBy).toBeUndefined()
    expect(now().reviewNotice).toBeUndefined()
    expect(start).toHaveBeenCalledExactlyOnceWith(task.id, { kind: 'sparky' })
  } else {
    expect(now().reviewNotice).toBe('Merge checks keep failing in tests this task did not change: alpha.test.ts, beta.test.ts')
    expect(now().approvalBy).toBe('reviewer')
    expect(now().checksWithout).toBeUndefined()
    expect(start).not.toHaveBeenCalled()
    later(120 * minute)
    await work.work.checkMerges()
    expect(runs()).toBe('xxb')
  }
}, 60_000)

it('names the other tasks when a combined merge check starts', async () => {
  const { ctx: work, project, now } = await approved()
  const followers = ['first', 'second'].map(approvedHead => {
    const task = work.projects.createTask({ projectId: project.id, name: approvedHead, status: 'Review' })
    work.projects.record(task.id, { approvedHead, approvalBy: 'reviewer', dispatchState: 'awaiting_merge' })
    return work.projects.task(task.id)!
  })
  await work.work['inMergeLine'](now(), async ({ groupStarted }) => {
    groupStarted?.(followers.map(task => task.approvedHead!))
    expect(now().reviewNotice).toBe(`Running merge checks together with ${followers[0]!.code} and ${followers[1]!.code}`)
  })
})

it.each(['Running merge checks', 'Running merge checks together with TASK-12 and TASK-13'])('retries a merge cut short by a restart with notice %s', async notice => {
  const { ctx: work, now, journal, puts } = await approved({ notice })
  vi.useFakeTimers({ toFake: ['Date'] })
  later(minute)
  await work.work.checkMerges()
  expect(puts).toHaveLength(0)
  later(2 * minute)
  await work.work.checkMerges()
  await expect.poll(() => now().reviewNotice, { timeout: 30_000 }).toBe(MERGED)
  expect(caught(journal, 'merge.again')[0]![2]).toMatchObject({ data: { reason: 'the merge was cut short', attempt: 1 } })
  noRepairTry(now())
}, 60_000)

it('ships and merges a task a reviewer approved that was never shipped', async () => {
  const { ctx: work, now, journal, puts, task } = await approved()
  work.projects.record(task.id, { dispatchState: null, approvalBy: null, reviewNotice: null, pr: null, approvedHead: null })
  expect(now()).toMatchObject({ reviewedBy: 'Reviewer' })
  vi.useFakeTimers({ toFake: ['Date'] })
  later(minute)
  await work.work.checkMerges()
  expect(puts).toHaveLength(0)
  later(2 * minute)
  await work.work.checkMerges()
  await expect.poll(() => now().reviewNotice, { timeout: 30_000 }).toBe(MERGED)
  expect(now()).toMatchObject({ approvalBy: 'reviewer', dispatchState: 'awaiting_merge' })
  expect(caught(journal, 'merge.again')[0]![2]).toMatchObject({ taskId: task.id, data: { reason: 'approved and never shipped', attempt: 1 } })
}, 60_000)

it('refuses to merge again without its approving record, for a person approval, under the emergency stop and while merging', async () => {
  const { ctx: work, now, task } = await approved({ notice: 'Waiting for you: fetch: fatal' })
  const merge = vi.spyOn(inside(work), 'reviewerMerge').mockResolvedValue('Waiting for you: fetch: fatal')
  const again = () => inside(work).mergeAgain(task.id)
  const approvedAt = now().reviewedAt!
  work.projects.record(task.id, { reviewedAt: approvedAt + 1 })
  expect(await again()).toBe(false)
  work.projects.record(task.id, { reviewedAt: approvedAt, approvalBy: 'person' })
  expect(await again()).toBe(false)
  work.projects.record(task.id, { approvalBy: 'reviewer' })
  const braked = vi.spyOn(inside(work), 'braked').mockReturnValue(true)
  expect(await again()).toBe(false)
  braked.mockRestore()
  inside(work).merging.add(task.id)
  expect(await again()).toBe(false)
  inside(work).merging.delete(task.id)
  expect(merge).not.toHaveBeenCalled()
  expect(now().mergeAgain).toBeUndefined()
  expect(await again()).toBe(true)
  expect(merge).toHaveBeenCalledTimes(1)
  expect(now().mergeAgain?.tries).toBe(1)
})

it('picks up a task that shows the old manual-merge conflict line at the merge look', async () => {
  const fixture = await approved({ notice: OLD_CONFLICT })
  const { ctx: work, now, journal, puts, task } = fixture
  await work.work.checkMerges()
  await expect.poll(() => now().reviewNotice, { timeout: 30_000 }).toBe("Merged by PerkOS Runtime after Reviewer's review")
  expect(caught(journal, 'merge.caught_up')).toHaveLength(1)
  expect(puts).toHaveLength(1)
  expect(now().mergeRequest).toBeUndefined()
  noRepairTry(now())
}, 60_000)

it('tries the update once more after a failed fetch, and pushes what the folder holds', async () => {
  const fixture = await approved({ notice: CATCH_UP_NOTICE })
  const { ctx: work, now, task, repo, origin } = fixture
  // Main is already in the local branch but was never pushed: the first try fails, the second finds it current.
  git(repo, 'fetch', '-q', 'origin'); git(repo, 'merge', '-q', '--no-edit', 'origin/main')
  const original = work.work.bringUpToDate.bind(work.work)
  const update = vi.spyOn(work.work, 'bringUpToDate').mockRejectedValueOnce(new Error('Could not resolve host')).mockImplementation(original)
  await work.work.catchUp(task.id)
  expect(update).toHaveBeenCalledTimes(2)
  expect(git(origin, 'rev-parse', 'task')).toBe(git(repo, 'rev-parse', 'HEAD'))
  // The head is git's own merge of main into the approved head, so the approval is carried to it.
  expect(now().approvedHead).toBe(git(repo, 'rev-parse', 'HEAD'))
}, 60_000)

it('records each task and keeps one project question for a shared base failure', async () => {
  dir = mkdtempSync(join(tmpdir(), 'perkos-merge-question-'))
  ctx = new Context()
  await ctx.plugin(Log, { dataDir: dir })
  await ctx.plugin(Runtimes); await ctx.plugin(Orgs, { dataDir: dir }); await ctx.plugin(Bots, { dataDir: dir }); await ctx.plugin(Chats, { dataDir: dir })
  await sharedData(ctx, dir)
  await ctx.plugin(Projects, { dataDir: dir })
  await ctx.plugin(Work, { dataDir: dir })
  await ctx.plugin(Roster)
  await ctx.plugin(Coordinator)
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Merge' })
  const tasks = ['First', 'Second'].map(name => ctx!.projects.createTask({ projectId: project.id, name }))
  const work = ctx.work as unknown as { mergeOptions(task: Task, controller: AbortController): MergeOptions }
  const failure = { checks: ['Typecheck'], firstError: 'error TS2688: Cannot find types', base: 'base', key: 'abcdef0123456789' }
  for (const task of tasks) {
    const options = work.mergeOptions(task, new AbortController())
    options.failedWithout!(failure)
    options.failedWithout!(failure)
    expect(ctx.projects.task(task.id)?.checksWithout).toMatchObject({ ...failure, at: expect.any(Number) })
  }
  const questions = ctx.coordinator.messages(project.id).filter(message => message.kind === 'question' && message.ok !== true)
  expect(questions).toEqual([expect.objectContaining({
    key: failure.key,
    text: expect.stringContaining(`Approved tasks wait for it: ${tasks.map(task => task.code).join(', ')}.`),
  })])
  const journal = await ctx.log.query({ eventPrefix: 'merge.checks_without' })
  expect(journal.entries).toHaveLength(2)
  expect(journal.entries.map(entry => entry.taskId).sort()).toEqual(tasks.map(task => task.id).sort())
  for (const entry of journal.entries) expect(entry.data).toEqual({ key: failure.key, base: failure.base, checks: failure.checks })
})

it.each(['passes', 'fails', 'person'] as const)('rechecks a shared base failure when the check line is idle (%s)', async outcome => {
  dir = mkdtempSync(join(tmpdir(), 'perkos-test-base-recheck-'))
  vi.stubEnv('TMPDIR', dir); vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null'); vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  const origin = join(dir, 'origin.git'), repo = join(dir, 'repo'), runs = join(dir, 'runs')
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin); git(dir, 'clone', '-q', origin, repo)
  git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@example.com')
  writeFileSync(join(repo, 'perkos.json'), JSON.stringify({
    setup: 'touch prepared',
    checks: [
      { label: 'Typecheck', command: `test -f prepared && git rev-parse HEAD >> "${runs}"${outcome === 'fails' ? ' && exit 1' : ''}` },
      { label: 'Other', command: `echo unexpected >> "${runs}"` },
    ],
  }))
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'Initial'); git(repo, 'push', '-qu', 'origin', 'main')
  const base = git(repo, 'rev-parse', 'HEAD')
  ctx = new Context()
  await ctx.plugin(Log, { dataDir: dir })
  const journal = vi.spyOn(ctx.log, 'write')
  await ctx.plugin(Runtimes); await ctx.plugin(Orgs, { dataDir: dir }); await ctx.plugin(Bots, { dataDir: dir }); await ctx.plugin(Chats, { dataDir: dir })
  await sharedData(ctx, dir); await ctx.plugin(Projects, { dataDir: dir })
  const github = vi.fn(async () => JSON.stringify({ default_branch: 'main' }))
  await ctx.plugin(Work, { dataDir: dir, github })
  await ctx.plugin(Roster); await ctx.plugin(Coordinator)
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Merge' })
  ctx.projects.setFolder(project.id, repo); ctx.projects.setAccess(project.id, 'full'); ctx.projects.setReview(project.id, 'reviewer')
  if (outcome === 'person') ctx.projects.setMerger(project.id, { nodeId: ctx.nodes.self().id, agentId: 'merger', name: 'Merger' })
  const work = ctx.work
  const merge = vi.spyOn(work as unknown as { mergeAgain(id: string, since: number): Promise<boolean> }, 'mergeAgain').mockResolvedValue(true)
  const at = Date.now(), minute = 60_000
  vi.useFakeTimers({ toFake: ['Date'], now: at })
  const failure = { checks: ['Typecheck'], firstError: 'missing types', base, key: 'types', at }
  const notice = CHECKS_WITHOUT_CHANGE + ' Typecheck: missing types'
  const tasks = (outcome === 'person' ? ['First'] : ['First', 'Second']).map(name => {
    const task = ctx!.projects.createTask({ projectId: project.id, name })
    ctx!.projects.record(task.id, { status: 'Review', dispatchState: 'awaiting_merge', approvalBy: outcome === 'person' ? 'person' : 'reviewer', pushRepo: 'a/b', pr: 'pr',
      checksWithout: failure, ...(outcome === 'person' ? {} : { reviewNotice: notice }) })
    if (outcome === 'person') ctx!.projects.recordMerge(task, { id: 'card', head: 'approved', pr: 'pr', summary: '', state: 'blocked', reason: notice })
    return task.id
  })
  const questionId = ctx.coordinator.notify(project.id, notice, undefined, failure.key)
  const question = () => ctx!.coordinator.messages(project.id).find(message => message.id === questionId)
  const look = async (after: number) => { vi.setSystemTime(at + after * minute); await work.recheckBase(project.id) }
  await look(9)
  expect(github).not.toHaveBeenCalled()
  expect(existsSync(runs)).toBe(false)
  const setting = checkLine.setting
  checkLine.choose(2)
  let release!: () => void
  const busy = checkLine.run({ code: 'BUSY' }, () => new Promise<void>(resolve => { release = resolve }))
  const checking = look(10)
  try {
    await expect.poll(() => caught(journal, 'check.waiting').length).toBe(1)
    expect(existsSync(runs)).toBe(false)
    await work.recheckBase(project.id)
  } finally {
    vi.setSystemTime(at + 10 * minute)
    release(); await busy; checkLine.choose(setting)
    await checking
  }
  expect(readFileSync(runs, 'utf8').trim()).toBe(base)
  if (outcome === 'fails') {
    expect(question()?.ok).not.toBe(true)
    expect(merge).not.toHaveBeenCalled()
    expect(caught(journal, 'merge.checks_back')).toHaveLength(0)
    for (const id of tasks) expect(ctx.projects.task(id)).toMatchObject({ reviewNotice: notice, checksWithout: { base, at: at + 10 * minute } })
    git(repo, 'commit', '--allow-empty', '-qm', 'New head'); git(repo, 'push', '-q', 'origin', 'main')
    const moved = git(repo, 'rev-parse', 'HEAD')
    await look(19)
    expect(readFileSync(runs, 'utf8').trim()).toBe(base)
    await look(20)
    for (const [after, count] of [[29, 2], [30, 3], [59, 3], [60, 4], [119, 4], [120, 5]] as const) {
      await look(after)
      expect(readFileSync(runs, 'utf8').trim().split('\n'), `checks at ${after} minutes`).toHaveLength(count)
    }
    expect(readFileSync(runs, 'utf8').trim().split('\n')).toEqual([base, moved, moved, moved, moved])
    for (const id of tasks) expect(ctx.projects.task(id)).toMatchObject({ reviewNotice: notice, checksWithout: { base: moved, at: at + 120 * minute } })
    expect(question()?.ok).not.toBe(true)
    expect(merge).not.toHaveBeenCalled()
  } else {
    for (const id of tasks) expect(ctx.projects.task(id)?.checksWithout).toBeUndefined()
    expect(question()).toMatchObject({ ok: true, answer: 'The checks pass again.' })
    expect(caught(journal, 'merge.checks_back')).toEqual([['info', 'merge.checks_back', expect.objectContaining({ data: { key: failure.key, waitedMs: 10 * minute, tasks: expect.arrayContaining(tasks) } })]])
    expect(merge).toHaveBeenCalledTimes(outcome === 'person' ? 0 : tasks.length)
    if (outcome !== 'person') for (const id of tasks) expect(merge).toHaveBeenCalledWith(id, at)
    if (outcome === 'person') expect(ctx.projects.task(tasks[0]!)?.mergeRequest).toMatchObject({ state: 'retry', head: 'approved' })
  }
}, 30_000)
