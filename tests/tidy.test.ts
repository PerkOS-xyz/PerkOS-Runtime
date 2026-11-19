import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import type { BotRuntime } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { Work } from '../src/main/core/work'
import { leftover, LEFTOVER_GRACE_MS, wasMerged } from '../src/shared/leftover'
import { sharedData } from './shared-data'

let dataDir: string
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'perkos-tidy-')) })
afterEach(() => { rmSync(dataDir, { recursive: true, force: true }) })

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const merged = { status: 'passed' as const, label: 'Merged', note: 'https://github.com/acme/site/pull/3', at: 1 }

it('lets a folder go once its task is over, and a branch only when its work was merged', () => {
  const now = 10 * LEFTOVER_GRACE_MS
  const done = { status: 'Done' as const, updatedAt: 0 }
  expect(leftover({ status: 'Review', updatedAt: 0 }, now)).toBe('keep')
  expect(leftover({ status: 'In progress', updatedAt: 0 }, now)).toBe('keep')
  // Only just finished: what still closes it is not cut short.
  expect(leftover({ ...done, updatedAt: now - 60_000, proof: [merged] }, now)).toBe('keep')
  expect(leftover({ ...done, proof: [merged] }, now)).toBe('folder and branch')
  expect(leftover({ ...done, reviewNotice: "Merged by PerkOS Runtime after Reviewer's review" }, now)).toBe('folder and branch')
  expect(leftover({ ...done, mergeRequest: { id: 'm', head: 'h', pr: 'p', summary: '', state: 'merged', reason: '', mergedAt: 5 } }, now)).toBe('folder and branch')
  // Done by hand or through its parts: the branch may hold work that is nowhere else.
  expect(leftover(done, now)).toBe('folder')
  expect(wasMerged({ proof: [{ ...merged, status: 'failed' }] })).toBe(false)
  // A deleted task: the folder goes once it has been still for a while, the branch never.
  expect(leftover(undefined, now, now - 60_000)).toBe('keep')
  expect(leftover(undefined, now, 0)).toBe('folder')
})

it('takes away the folders and merged branches that finished and deleted tasks left on this computer', async () => {
  const repo = join(dataDir, 'repo')
  const origin = join(dataDir, 'origin.git')
  git(dataDir, 'init', '-q', '--bare', '-b', 'main', origin)
  git(dataDir, 'clone', '-q', origin, repo)
  writeFileSync(join(repo, 'shared.txt'), 'original')
  git(repo, 'add', '.')
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Initial')
  git(repo, 'push', '-qu', 'origin', 'main')
  const fake: BotRuntime = {
    id: 'fake', worksInFolders: true,
    status: async () => ({ id: 'fake', label: 'Fake', where: 'In the test', local: true, state: 'ready', detail: 'Ready.', models: ['m'], defaultModel: 'm', actions: [] }),
    async *chat() { yield { type: 'text', delta: 'Finished' } },
  }
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Work, { builderSpacingMs: 0, dataDir, tidyMs: 0, github: async () => { throw new Error('Fake GitHub: unexpected call') } })
  ctx.effect(() => ctx.runtimes.add(fake))
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Site', goal: '' })
    ctx.projects.setReview(project.id, 'person')
    ctx.projects.setFolder(project.id, repo)
    ctx.projects.setAccess(project.id, 'full')
    const names = ['Merged', 'By hand', 'Going', 'Deleted', 'Merged earlier', 'Moved away', 'Moved away with edits']
    const agents = names.map(name => ctx.bots.create({ name: `Agent ${name}`, role: '', runtime: 'fake', model: '', instructions: '' }))
    const tasks = names.map((name, index) => ctx.projects.createTask({ projectId: project.id, name, agentId: agents[index]!.id }))
    for (const task of tasks) ctx.work.start(task.id)
    await expect.poll(() => tasks.every(task => ctx.projects.task(task.id)?.status === 'Review'), { timeout: 20_000 }).toBe(true)
    await expect.poll(() => ctx.work.states(), { timeout: 20_000 }).toEqual([])
    const [wasMergedTask, byHand, going, deleted, earlier, movedAway, movedWithEdits] = tasks.map(task => ctx.projects.task(task.id)!)
    const branches = (): string[] => git(repo, 'branch', '--format=%(refname:short)').split('\n')
    for (const task of [wasMergedTask!, byHand!, going!, deleted!, earlier!]) { expect(existsSync(task.worktree!)).toBe(true); expect(branches()).toContain(task.branch) }

    ctx.projects.record(wasMergedTask!.id, { status: 'Done', proof: [merged] })
    ctx.projects.record(byHand!.id, { status: 'Done' })
    // Its folder went when it was merged, as the merge check does; its branch stayed.
    git(repo, 'worktree', 'remove', '--force', earlier!.worktree!)
    ctx.projects.record(earlier!.id, { status: 'Done', proof: [merged], worktree: null })
    ctx.projects.removeTask(deleted!.id)
    // Given to another computer, which finished it: its folder here is nobody's any more.
    ctx.oplog.write(`project:${project.id}`, 'task', movedAway!.id, { ownerNode: 'studio', ownerName: 'Mac Studio', status: 'Done' })
    expect(ctx.projects.owns(ctx.projects.task(movedAway!.id)!)).toBe(false)
    const draft = join(movedWithEdits!.worktree!, 'draft.txt')
    writeFileSync(draft, 'An uncommitted edit from the previous builder.')
    ctx.oplog.write(`project:${project.id}`, 'task', movedWithEdits!.id, { ownerNode: 'studio', ownerName: 'Mac Studio', status: 'Done', worktree: null })

    // Nothing goes while a task only just finished.
    expect(await ctx.work.tidy()).toBe(0)
    expect(existsSync(wasMergedTask!.worktree!)).toBe(true)

    const later = Date.now() + LEFTOVER_GRACE_MS + 60_000
    expect(await ctx.work.tidy(later)).toBe(5)
    // Merged: the folder and the local branch go, and the task forgets them.
    expect(existsSync(wasMergedTask!.worktree!)).toBe(false)
    expect(branches()).not.toContain(wasMergedTask!.branch)
    expect(ctx.projects.task(wasMergedTask!.id)?.worktree).toBeUndefined()
    expect(ctx.projects.task(wasMergedTask!.id)?.branch).toBeUndefined()
    expect(branches()).not.toContain(earlier!.branch)
    expect(ctx.projects.task(earlier!.id)?.branch).toBeUndefined()
    // Done by hand, or deleted: the folder goes, the branch stays with whatever it holds.
    expect(existsSync(byHand!.worktree!)).toBe(false)
    expect(branches()).toContain(byHand!.branch)
    expect(ctx.projects.task(byHand!.id)?.branch).toBe(byHand!.branch)
    expect(existsSync(deleted!.worktree!)).toBe(false)
    expect(branches()).toContain(deleted!.branch)
    // Moved to another computer and Done there: the folder goes; its branch and its record are not this computer's.
    expect(existsSync(movedAway!.worktree!)).toBe(false)
    expect(branches()).toContain(movedAway!.branch)
    expect(existsSync(draft)).toBe(true)
    // Still going: untouched.
    expect(existsSync(going!.worktree!)).toBe(true)
    expect(ctx.projects.task(going!.id)?.worktree).toBe(going!.worktree)
    // Nothing is left to take away.
    expect(await ctx.work.tidy(later + LEFTOVER_GRACE_MS)).toBe(0)
  } finally {
    await ctx.fiber.dispose()
  }
}, 60_000)
