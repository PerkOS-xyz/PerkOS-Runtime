import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Roster } from '../src/main/core/roster'
import { Runtimes } from '../src/main/core/runtimes'
import { Work, reviewSource } from '../src/main/core/work'
import { checkLine } from '../src/main/core/check-line'
import { Coordinator } from '../src/main/core/coordinator'
import type { MergeOptions } from '../src/main/core/reviewer-merge'
import { Log } from '../src/main/core/log'
import type { Task } from '../src/shared/contract'
import { sharedData } from './shared-data'
import { scratchPush } from './scratch-push'

let dir: string
let ctx: Context | undefined
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
afterEach(async () => { await ctx?.fiber.dispose(); ctx = undefined; vi.unstubAllEnvs(); if (dir) rmSync(dir, { recursive: true, force: true }) })

// Shipping and preparing a merge worktree spawn many Git processes under full-suite load.
const mergeWait = { timeout: 30_000 }
const changes = ['none', 'name', 'prompt', 'agentId', 'send back', 'reviewTree', 'approvedHead', 'pr', 'status', 'review mode', 'sensitive paths', 'line limit', 'diff limit']
it.each([{ change: 'update', phase: 'queued' }, ...changes.flatMap(change => ['queued', 'checked'].map(phase => ({ change, phase }))), ...['queued', 'running', 'checked'].map(phase => ({ change: 'stop', phase }))])('reviewer approval through Work: $change ($phase)', async ({ change, phase }) => {
  dir = mkdtempSync(join(tmpdir(), 'perkos-review-merge-work-'))
  vi.stubEnv('TMPDIR', dir); vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null'); vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  const origin = join(dir, 'origin.git'), repo = join(dir, 'repo')
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin); git(dir, 'clone', '-q', origin, repo)
  git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@example.com')
  const checking = join(dir, 'checking')
  const check = phase === 'running' ? `node -e "require('node:fs').writeFileSync('${checking}', 'running'); setTimeout(() => {}, 30000)"` : 'node -e "process.exit(0)"'
  writeFileSync(join(repo, 'perkos.json'), JSON.stringify({ checks: [check] }))
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'Initial'); git(repo, 'push', '-qu', 'origin', 'main')
  const base = git(repo, 'rev-parse', 'HEAD')
  git(repo, 'switch', '-qc', 'task'); writeFileSync(join(repo, 'feature.txt'), 'Feature\n')
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'Feature'); git(repo, 'push', '-qu', 'origin', 'task')
  const head = git(repo, 'rev-parse', 'HEAD'), tree = git(repo, 'rev-parse', 'HEAD^{tree}')
  scratchPush(dir, origin)
  let merged = false
  let mutate = () => {}
  ctx = new Context()
  await ctx.plugin(Log, { dataDir: dir })
  const journal = vi.spyOn(ctx.log, 'write')
  await ctx.plugin(Runtimes); await ctx.plugin(Orgs, { dataDir: dir }); await ctx.plugin(Bots, { dataDir: dir }); await ctx.plugin(Chats, { dataDir: dir })
  await sharedData(ctx, dir); await ctx.plugin(Projects, { dataDir: dir })
  const pr = { number: 1, url: 'https://github.com/a/b/pull/1', title: 'Feature', state: 'OPEN', headRefOid: head }
  await ctx.plugin(Work, { dataDir: dir, mergeCheckMs: 3_600_000,
    pullRequests: { find: async () => pr, view: async () => pr, open: async () => pr },
    github: async args => {
      if (args.includes('PUT')) { merged = true; return JSON.stringify({ merged: true }) }
      if (args[1] === 'repos/a/b') return JSON.stringify({ default_branch: 'main' })
      if (args[1] === 'repos/a/b/pulls/1') return JSON.stringify({ number: 1, state: 'open', head: { sha: head, ref: 'task', repo: { full_name: 'a/b' } }, base: { ref: 'main', repo: { full_name: 'a/b' } } })
      if (args[1] === 'repos/a/b/git/ref/heads/main') { if (phase === 'checked') mutate(); return JSON.stringify({ object: { sha: base } }) }
      throw new Error(`Unexpected GitHub call ${args}`)
    },
  })
  const author = ctx.bots.create({ name: 'Author', role: '', runtime: 'fake', model: '', instructions: '' })
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Merge' })
  ctx.projects.setFolder(project.id, repo); ctx.projects.setAccess(project.id, 'full'); ctx.projects.setReview(project.id, 'reviewer')
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Feature', agentId: author.id })
  ctx.projects.record(task.id, { status: 'Review', worktree: repo, branch: 'task', pushRepo: 'a/b', pr: pr.url, reviewTree: tree, reviewAttempt: 'review' })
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
      else if (change === 'sensitive paths' || change === 'line limit') ctx!.projects.setMergePolicy(project.id, change === 'sensitive paths' ? ['feature.txt'] : [], change === 'line limit' ? 1 : 600)
      else if (change === 'diff limit') ctx!.projects.setMergePolicy(project.id, project.mergeSensitivePaths!, project.mergeMaxLines!, 80_000)
      else if (change === 'name' || change === 'prompt') ctx!.projects.updateTask(task.id, { [change]: 'Changed' })
      else if (change === 'send back') {
        // Exercise the send-back writes without starting a builder in this merge fixture.
        const start = vi.spyOn(ctx!.work, 'start').mockImplementation(() => {})
        try { ctx!.work.sendBack(task.id, 'Please change this', 'person') } finally { start.mockRestore() }
      } else if (change !== 'none') ctx!.projects.record(task.id, { [change]: change === 'status' ? 'Backlog' : 'Changed' } as Partial<Task>)
    }
    if (phase === 'queued') mutate()
    ctx.projects.record(task.id, { mergeCheckOutput: 'Previous check output' })
    release(); await busy
    if (phase === 'running') {
      await expect.poll(() => existsSync(checking), mergeWait).toBe(true)
      expect(ctx.projects.task(task.id)?.reviewNotice).toBe('Running merge checks')
      mutate()
    }
    await expect.poll(() => ctx!.projects.task(task.id)?.reviewNotice, mergeWait).toBe(change === 'stop' ? 'Merge stopped by the person.' : (change === 'none' || change === 'update') ? "Merged by PerkOS Runtime after Reviewer's review" : 'Waiting for you: task or project changed during checks')
    // Wait for cleanup as Stop publishes its notice before the merge promise settles.
    await expect.poll(() => (ctx!.work as unknown as { mergeCheckStops: Map<string, Set<AbortController>> }).mergeCheckStops.size, mergeWait).toBe(0)
    expect(merged).toBe(change === 'none' || change === 'update')
    if (change === 'stop') {
      expect(journal).toHaveBeenCalledWith('info', 'merge.stopped', expect.objectContaining({ taskId: task.id, by: { kind: 'person' } }))
      expect(journal).not.toHaveBeenCalledWith('info', 'merge.retried', expect.anything())
      await ctx.work.reviewTasks()
      expect(ctx.projects.task(task.id)?.reviewNotice).toBe('Merge stopped by the person.')
      expect(merged).toBe(false)
    }
    if (change === 'none') expect(ctx.projects.task(task.id)?.mergeCheckOutput).toBeUndefined()
  } finally { release(); await busy; checkLine.setting = 'auto' }
}, 90_000)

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
