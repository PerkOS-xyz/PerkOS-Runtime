import { execFileSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, mkdtempSync, symlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { findCli } from '../src/main/core/cli'
import { Log } from '../src/main/core/log'
import { readDiskUsage, removeMergeTemp, sweepMergeTemps } from '../src/main/core/run-temp'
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
  expect(leftover(undefined, now, now + 1, 0)).toBe('folder')
  expect(leftover({ ...done, updatedAt: now }, now, 0, 0)).toBe('folder')
  expect(leftover({ status: 'Review', updatedAt: now }, now, 0, 0)).toBe('keep')
})

it('removes published finished and deleted folders and keeps unpublished, dirty, and active work', async () => {
  const repo = join(dataDir, 'repo')
  git(dataDir, 'init', '-q', '-b', 'main', repo)
  writeFileSync(join(repo, 'shared.txt'), 'original')
  git(repo, 'add', '.')
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Initial')
  const ctx = new Context()
  const originalPath = process.env.PATH
  await ctx.plugin(Log, { dataDir })
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Work, { dataDir, tidyMs: 0 })
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Site', goal: '' })
    ctx.projects.setReview(project.id, 'person')
    ctx.projects.setFolder(project.id, repo)
    ctx.projects.setAccess(project.id, 'full')
    const names = ['Merged', 'By hand', 'In review', 'Cancelled', 'Moved away', 'Moved away with edits', 'Staged', 'Untracked', 'Sent back', 'In progress', 'Merged earlier', 'Fork']
    const [wasMergedTask, byHand, going, deleted, movedAway, movedWithEdits, staged, untracked, sentBack, running, mergedEarlier, fork] = names.map(name => {
      const task = ctx.projects.createTask({ projectId: project.id, name })
      const branch = name.toLowerCase().replaceAll(' ', '-')
      const worktree = join(dataDir, 'worktrees', project.id, task.id)
      git(repo, 'worktree', 'add', '-qb', branch, worktree)
      return ctx.projects.record(task.id, { status: 'Review', branch, worktree })
    })
    const branches = (): string[] => git(repo, 'branch', '--format=%(refname:short)').split('\n')

    ctx.projects.record(wasMergedTask!.id, { status: 'Done', proof: [merged] })
    git(repo, 'worktree', 'remove', mergedEarlier!.worktree!)
    ctx.projects.record(mergedEarlier!.id, { status: 'Done', proof: [merged], worktree: null })
    ctx.projects.record(fork!.id, { status: 'Done', pushRepo: 'contributor/site' })
    ctx.projects.record(byHand!.id, { status: 'Done' })
    ctx.projects.removeTask(deleted!.id)
    const unknown = join(dataDir, 'worktrees', project.id, 'unknown')
    git(repo, 'worktree', 'add', '-qb', 'unknown', unknown)
    ctx.projects.record(sentBack!.id, { status: 'Backlog', dispatchState: 'held' })
    ctx.projects.record(running!.id, { status: 'In progress' })
    ctx.oplog.write(`project:${project.id}`, 'task', movedAway!.id, { ownerNode: 'studio', ownerName: 'Mac Studio', status: 'Done' })
    const draft = join(movedWithEdits!.worktree!, 'shared.txt')
    writeFileSync(draft, 'Uncommitted edit.')
    ctx.oplog.write(`project:${project.id}`, 'task', movedWithEdits!.id, { ownerNode: 'studio', ownerName: 'Mac Studio', status: 'Done', worktree: null })
    ctx.projects.record(staged!.id, { status: 'Done', proof: [merged] })
    writeFileSync(join(staged!.worktree!, 'shared.txt'), 'staged')
    git(staged!.worktree!, 'add', 'shared.txt')
    ctx.projects.record(untracked!.id, { status: 'Done' })
    writeFileSync(join(untracked!.worktree!, 'draft.txt'), 'untracked')

    // Use real Git for local operations, and stand in for the authenticated GitHub ref lookup.
    const bin = join(dataDir, 'bin')
    const listings = join(dataDir, 'listings')
    mkdirSync(bin)
    mkdirSync(listings)
    mkdirSync(join(listings, 'fork'))
    writeFileSync(join(listings, 'fork', 'fork'), git(fork!.worktree!, 'rev-parse', 'HEAD') + '\trefs/heads/fork\n')
    const realGit = findCli('git')!
    for (const task of [wasMergedTask!, deleted!, movedAway!, movedWithEdits!, staged!, untracked!, sentBack!, running!, going!]) {
      const head = git(task.worktree!, 'rev-parse', 'HEAD')
      const ref = 'refs/heads/' + task.branch
      const name = ref.split('/').at(-1)!
      writeFileSync(join(listings, name), head + '\t' + ref + '\n')
    }
    writeFileSync(join(listings, 'unknown'), git(unknown, 'rev-parse', 'HEAD') + '\trefs/heads/unknown\n')
    // This remote still has an older/different tip for the Done-by-hand task.
    const byHandRef = 'refs/heads/' + byHand!.branch
    writeFileSync(join(listings, byHandRef.split('/').at(-1)!), '0'.repeat(40) + '\t' + byHandRef + '\n')
    git(repo, 'remote', 'add', 'origin', 'https://github.com/acme/site.git')
    writeFileSync(join(bin, 'git'), [
      '#!/bin/sh',
      'last=""; for arg do last="$arg"; done',
      'previous=""; for arg do',
      '  if [ "$previous" = "--end-of-options" ]; then',
      '    case "$arg" in',
      '      https://github.com/acme/site.git) exec cat "$PERKOS_TIDY_LISTINGS/$(basename "$last")" ;;',
      '      https://github.com/contributor/site.git) exec cat "$PERKOS_TIDY_LISTINGS/fork/$(basename "$last")" ;;',
      '      *) exit 1 ;;',
      '    esac',
      '  fi',
      '  previous="$arg"',
      'done',
      'exec "$PERKOS_TIDY_GIT" "$@"',
    ].join('\n'), { mode: 0o755 })
    process.env.PERKOS_TIDY_GIT = realGit
    process.env.PERKOS_TIDY_LISTINGS = listings
    process.env.PATH = bin + ':' + originalPath

    // Nothing goes while a task only just finished.
    expect(await ctx.work.tidy()).toBe(0)
    expect(existsSync(wasMergedTask!.worktree!)).toBe(true)

    expect(await ctx.work.tidyForDisk()).toBe(4)
    for (const task of [wasMergedTask!, deleted!, movedAway!, fork!]) {
      expect(existsSync(task.worktree!)).toBe(false)
    }
    for (const task of [deleted!, movedAway!, fork!, staged!]) {
      expect(branches()).toContain(task.branch)
    }
    for (const task of [wasMergedTask!, mergedEarlier!]) {
      expect(branches()).not.toContain(task.branch)
      expect(ctx.projects.task(task.id)?.branch).toBeUndefined()
    }
    expect(ctx.projects.task(wasMergedTask!.id)?.worktree).toBeUndefined()
    expect(existsSync(unknown)).toBe(true)
    for (const task of [going!, byHand!, movedWithEdits!, staged!, untracked!, sentBack!, running!]) {
      expect(existsSync(task.worktree!)).toBe(true)
    }
    const { entries } = await ctx.log.query({ eventPrefix: 'task.tidied' })
    expect(entries).toHaveLength(4)
    expect(entries.map(entry => entry.data)).toEqual(expect.arrayContaining(
      [wasMergedTask!, deleted!, movedAway!, fork!].map(task => ({ path: task.worktree, bytes: expect.any(Number) })),
    ))
    expect(await ctx.work.tidy(Date.now() + LEFTOVER_GRACE_MS)).toBe(0)
  } finally {
    await ctx.fiber.dispose()
    if (originalPath === undefined) delete process.env.PATH
    else process.env.PATH = originalPath
    delete process.env.PERKOS_TIDY_GIT
    delete process.env.PERKOS_TIDY_LISTINGS
  }
}, 60_000)

it('measures the app’s task folders, SQLite files, backups and temporary copies', async () => {
  const root = join(dataDir, 'tmp')
  const worktrees = join(dataDir, 'worktrees')
  const backups = join(dataDir, 'backups')
  const copy = join(root, 'perkos-merge-peer-ABC123')
  for (const dir of [worktrees, backups, copy]) mkdirSync(dir, { recursive: true })
  const bytes = Buffer.alloc(4096, 1)
  writeFileSync(join(worktrees, 'task'), bytes)
  writeFileSync(join(dataDir, 'perkos.db'), bytes)
  writeFileSync(join(dataDir, 'perkos.db-wal'), bytes)
  writeFileSync(join(backups, 'snapshot.db'), bytes)
  writeFileSync(join(copy, 'checkout'), bytes)
  const usage = await readDiskUsage(dataDir, root)
  expect(usage.worktreesBytes).toBeGreaterThanOrEqual(4096)
  expect(usage.databaseBytes).toBeGreaterThanOrEqual(8192)
  expect(usage.backupsBytes).toBeGreaterThanOrEqual(4096)
  expect(usage.temporaryBytes).toBeGreaterThanOrEqual(4096)

  linkSync(join(worktrees, 'task'), join(worktrees, 'same-file'))
  writeFileSync(join(root, 'other-program'), Buffer.alloc(1024 ** 2, 1))
  expect(await readDiskUsage(dataDir, root)).toEqual(usage)
})

it('measures finished merge copies and sweeps abandoned copies without touching unrelated entries', async () => {
  const ctx = new Context()
  await ctx.plugin(Log, { dataDir })
  try {
    const names = ['perkos-merge-ABC123', 'perkos-merge-peer-ABC123', 'perkos-merge-group-ABC123', 'perkos-base-recheck-ABC123', 'perkos-merge-base-ABC123', 'perkos-merge-2147483647-ABC123']
    const paths = names.map(name => join(dataDir, name))
    for (const path of paths) {
      mkdirSync(path)
      writeFileSync(join(path, 'scratch'), '12345')
    }
    const other = join(dataDir, 'perkos-merge-unrelated')
    mkdirSync(other)
    const active = join(dataDir, 'perkos-merge-' + process.pid + '-ABC123')
    mkdirSync(active)
    const link = join(dataDir, 'perkos-merge-LINK12')
    symlinkSync(other, link)
    await removeMergeTemp(paths[0]!, ctx.log, {}, async () => { throw new Error('Git unregister failed') })
    expect(existsSync(paths[0]!)).toBe(false)
    await sweepMergeTemps(ctx.log, dataDir)
    for (const path of paths) expect(existsSync(path)).toBe(false)
    expect(existsSync(other)).toBe(true)
    expect(existsSync(link)).toBe(true)
    expect(existsSync(active)).toBe(true)
    const { entries } = await ctx.log.query({ eventPrefix: 'merge.temp_removed' })
    expect(entries.map(entry => entry.data)).toEqual(expect.arrayContaining(paths.map(path => ({ path, bytes: 5 }))))
  } finally { await ctx.fiber.dispose() }
})
