import { execFileSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { findCli } from '../src/main/core/cli'
import { projectWorktreeRoots } from '../src/main/core/git'
import { Log } from '../src/main/core/log'
import { readDiskUsage, releaseWorkFolderTemp, removeMergeTemp, sweepMergeTemps, useWorkFolderTemp } from '../src/main/core/run-temp'
import { Work } from '../src/main/core/work'
import { WorkFolder } from '../src/main/core/work-folder'
import { createApi } from '../src/main/api'
import { leftover, LEFTOVER_GRACE_MS, wasMerged } from '../src/shared/leftover'
import { sharedData } from './shared-data'

vi.mock(import('node:fs/promises'), { spy: true })

let dataDir: string
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'perkos-tidy-')) })
afterEach(() => { rmSync(dataDir, { recursive: true, force: true }) })

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const merged = { status: 'passed' as const, label: 'Merged', note: 'https://github.com/acme/site/pull/3', at: 1 }
const HOUR = 60 * 60_000
const DAY = 24 * HOUR
const WEEK = 7 * DAY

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
    const names = ['Merged', 'By hand', 'In review', 'Deleted', 'Moved away', 'Moved away with edits', 'Staged', 'Untracked', 'Sent back', 'In progress', 'Merged earlier', 'Fork', 'Local commits', 'Moved and started', 'Custom grace', 'Ignored file', 'Hidden edit']
    const [wasMergedTask, byHand, going, deleted, movedAway, movedWithEdits, staged, untracked, sentBack, running, mergedEarlier, fork, local, movedStarted, custom, ignored, hidden] = names.map(name => {
      const task = ctx.projects.createTask({ projectId: project.id, name })
      const branch = name.toLowerCase().replaceAll(' ', '-')
      const worktree = join(dataDir, 'worktrees', project.id, task.id)
      git(repo, 'worktree', 'add', '-qb', branch, worktree)
      return ctx.projects.record(task.id, { status: 'Review', branch, worktree })
    })
    const branches = (): string[] => git(repo, 'branch', '--format=%(refname:short)').split('\n')

    const complete = (id: string) => ctx.projects.record(id, { status: 'Done', proof: [merged] })
    const mergedTask = complete(wasMergedTask!.id)
    writeFileSync(join(repo, '.git', 'info', 'exclude'), 'node_modules/\nlocal.env\n')
    mkdirSync(join(mergedTask.worktree!, 'node_modules'))
    writeFileSync(join(mergedTask.worktree!, 'node_modules', 'dep.js'), ' '.repeat(1024))
    complete(ignored!.id)
    writeFileSync(join(ignored!.worktree!, 'local.env'), 'unsaved')
    complete(hidden!.id)
    git(hidden!.worktree!, 'update-index', '--assume-unchanged', 'shared.txt')
    writeFileSync(join(hidden!.worktree!, 'shared.txt'), 'unsaved')
    complete(local!.id)
    for (const task of [fork!, local!]) {
      git(task.worktree!, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'Commit outside main')
    }
    git(repo, 'worktree', 'remove', mergedEarlier!.worktree!)
    ctx.projects.record(mergedEarlier!.id, { status: 'Done', proof: [merged], worktree: null })
    ctx.projects.record(fork!.id, { status: 'Done', pushRepo: 'contributor/site' })
    ctx.projects.record(byHand!.id, { status: 'Done' })
    utimesSync(deleted!.worktree!, 1, 1)
    ctx.projects.removeTask(deleted!.id)
    const unknown = join(dataDir, 'worktrees', project.id, 'unknown')
    git(repo, 'worktree', 'add', '-qb', 'unknown', unknown)
    ctx.projects.record(sentBack!.id, { status: 'Backlog', dispatchState: 'held' })
    ctx.projects.record(running!.id, { status: 'In progress' })
    const scope = `project:${project.id}`
    ctx.oplog.write(scope, 'task', movedAway!.id, { ownerNode: 'studio', status: 'In progress', dispatchState: 'queued', worktree: null })
    ctx.oplog.write(scope, 'task', movedStarted!.id, { ownerNode: 'studio', status: 'In progress', dispatchState: 'queued', worktree: null })
    const draft = join(movedWithEdits!.worktree!, 'shared.txt')
    writeFileSync(draft, 'Uncommitted edit.')
    ctx.oplog.write(scope, 'task', movedWithEdits!.id, { ownerNode: 'studio', status: 'In progress', dispatchState: 'queued', worktree: null })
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
    writeFileSync(join(listings, 'local-commits'), git(repo, 'rev-parse', 'main') + '\trefs/heads/local-commits\n')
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

    expect(await ctx.work.tidy()).toBe(0)
    expect(existsSync(movedStarted!.worktree!)).toBe(true)
    ctx.oplog.write(scope, 'task', movedStarted!.id, { dispatchState: 'working', attempt: { attemptId: `${movedStarted!.id}:1`, runNumber: 1, runId: 'run', agentId: 'builder' } })
    expect(await ctx.work.tidy()).toBe(1)
    expect(existsSync(movedStarted!.worktree!)).toBe(false)
    expect(existsSync(movedAway!.worktree!)).toBe(true)

    expect(ctx.projects.project(project.id)).toMatchObject({ cleanupFinishedTasks: true, cleanupGraceHours: 24 })
    expect(await ctx.work.tidy(mergedTask.statusAt! + DAY - 1)).toBe(0)
    expect(existsSync(wasMergedTask!.worktree!)).toBe(true)
    const api = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined }).handlers
    const time = Date.now()
    expect(await api['projects.update']!(project.id, { cleanupFinishedTasks: false })).toMatchObject({ cleanupFinishedTasks: false })
    expect(await ctx.work.tidy(time + WEEK)).toBe(0)
    expect(branches()).toContain(mergedEarlier!.branch)
    expect(existsSync(deleted!.worktree!)).toBe(true)
    expect(await api['projects.update']!(project.id, { cleanupFinishedTasks: true })).toMatchObject({ cleanupFinishedTasks: true, cleanupGraceHours: 24 })
    expect(await ctx.work.tidy(time + DAY)).toBe(1)
    expect(existsSync(wasMergedTask!.worktree!)).toBe(false)
    expect(branches()).not.toContain(wasMergedTask!.branch)
    const customTask = complete(custom!.id)
    expect(await api['projects.update']!(project.id, { cleanupGraceHours: 2 })).toMatchObject({ cleanupFinishedTasks: true, cleanupGraceHours: 2 })
    expect(await ctx.work.tidy(customTask.statusAt! + 2 * HOUR - 1)).toBe(0)
    expect(await ctx.work.tidy(customTask.statusAt! + 2 * HOUR)).toBe(1)
    for (const task of [wasMergedTask!, custom!]) {
      expect(existsSync(task.worktree!)).toBe(false)
      expect(ctx.projects.task(task.id)?.worktree).toBeUndefined()
    }
    expect(await ctx.work.tidy(mergedTask.statusAt! + WEEK - 1)).toBe(0)
    expect(existsSync(deleted!.worktree!)).toBe(true)
    expect(await ctx.work.tidy(time + WEEK)).toBe(4)
    for (const task of [byHand!, deleted!, movedAway!, fork!]) {
      expect(existsSync(task.worktree!)).toBe(false)
    }
    for (const task of [deleted!, movedAway!, movedStarted!, fork!, staged!, local!]) {
      expect(branches()).toContain(task.branch)
    }
    for (const task of [wasMergedTask!, mergedEarlier!, custom!]) {
      expect(branches()).not.toContain(task.branch)
      expect(ctx.projects.task(task.id)?.branch).toBeUndefined()
    }
    expect(ctx.projects.task(wasMergedTask!.id)?.worktree).toBeUndefined()
    expect(existsSync(unknown)).toBe(true)
    for (const task of [going!, movedWithEdits!, staged!, untracked!, sentBack!, running!, local!, ignored!, hidden!]) {
      expect(existsSync(task.worktree!)).toBe(true)
    }
    const { entries } = await ctx.log.query({ eventPrefix: 'task.tidied' })
    expect(entries).toHaveLength(10)
    for (const task of [wasMergedTask!, custom!, byHand!, deleted!, movedAway!, movedStarted!, fork!]) {
      expect(entries).toContainEqual(expect.objectContaining({ taskCode: task.code, data: { path: task.worktree, bytes: expect.any(Number) } }))
    }
    const journalData = entries.find(entry => entry.taskCode === mergedTask.code && (entry.data as { path?: string }).path === mergedTask.worktree)?.data
    expect((journalData as { bytes: number } | undefined)?.bytes).toBeGreaterThan(1024)
    const retained = (await ctx.log.query({ eventPrefix: 'task.tidy_kept' })).entries
    expect(retained).toEqual(expect.arrayContaining([staged!, untracked!, movedWithEdits!].map(task =>
      expect.objectContaining({ taskCode: task.code, msg: 'The folder has unsaved changes.' }))))
    expect(retained).toContainEqual(expect.objectContaining({ taskCode: local!.code, msg: expect.stringContaining('could not be verified in main or on the remote') }))
    expect(retained).toContainEqual(expect.objectContaining({ taskCode: ignored!.code, msg: expect.stringContaining('ignored files') }))
    expect(retained).toContainEqual(expect.objectContaining({ taskCode: hidden!.code, msg: expect.stringContaining('skip checking some tracked files') }))
    expect(await ctx.work.tidy(time + 2 * WEEK)).toBe(0)

    complete(going!.id)
    ctx.projects.removeTask(sentBack!.id)
    expect(await ctx.work.tidy()).toBe(0)
    await api['projects.update']!(project.id, { cleanupFinishedTasks: false })
    expect(await ctx.work.tidyForDisk()).toBe(0)
    await api['projects.update']!(project.id, { cleanupFinishedTasks: true })
    expect(await ctx.work.tidyForDisk()).toBe(2)
    expect(existsSync(going!.worktree!)).toBe(false)
    expect(existsSync(sentBack!.worktree!)).toBe(false)
    expect(existsSync(running!.worktree!)).toBe(true)
    expect(existsSync(staged!.worktree!)).toBe(true)
  } finally {
    await ctx.fiber.dispose()
    if (originalPath === undefined) delete process.env.PATH
    else process.env.PATH = originalPath
    delete process.env.PERKOS_TIDY_GIT
    delete process.env.PERKOS_TIDY_LISTINGS
  }
}, 60_000)

it('measures the app’s task folders, SQLite files, backups and temporary copies', async () => {
  const data = join(dataDir, 'app')
  mkdirSync(data)
  const root = join(dataDir, 'tmp')
  const [worktrees, legacy] = projectWorktreeRoots(data, 'project')
  const backups = join(data, 'backups')
  const copy = join(root, 'perkos-merge-peer-ABC123')
  const extraCopy = join(root, 'perkos-agent-gh-ABC123')
  const task = join(worktrees, 'task')
  const oldTask = join(legacy, 'old-task')
  for (const dir of [task, oldTask, backups, copy, extraCopy]) mkdirSync(dir, { recursive: true })
  const bytes = Buffer.alloc(4096, 1)
  const empty = await readDiskUsage(data, root)
  writeFileSync(join(task, 'file'), bytes)
  writeFileSync(join(oldTask, 'file'), bytes)
  writeFileSync(join(data, 'perkos.db'), bytes)
  writeFileSync(join(data, 'perkos.db-wal'), bytes)
  writeFileSync(join(backups, 'snapshot.db'), bytes)
  writeFileSync(join(copy, 'checkout'), bytes)
  writeFileSync(join(extraCopy, 'checkout'), bytes)
  const usage = await readDiskUsage(data, root)
  expect(usage.worktrees).toBe(2)
  expect(usage.worktreesBytes - empty.worktreesBytes).toBeGreaterThanOrEqual(8192)
  expect(usage.databaseBytes).toBeGreaterThanOrEqual(8192)
  expect(usage.backupsBytes).toBeGreaterThanOrEqual(4096)
  expect(usage.temporaryBytes - empty.temporaryBytes).toBeGreaterThanOrEqual(8192)

  linkSync(join(task, 'file'), join(oldTask, 'same-file'))
  writeFileSync(join(root, 'other-program'), Buffer.alloc(1024 ** 2, 1))
  const alias = join(dataDir, 'alias')
  symlinkSync(data, alias, 'junction')
  expect(await readDiskUsage(alias, root)).toEqual(usage)
})

it('skips other users’ temporary folders and measures what it can read', async () => {
  const data = join(dataDir, 'app')
  const root = join(dataDir, 'tmp')
  const copy = join(root, 'perkos-owned')
  const foreign = join(root, 'perkos-foreign')
  const unreadable = join(root, 'perkos-unreadable')
  const bytes = Buffer.alloc(4096, 1)
  mkdirSync(data)
  // The usage reads the data folder by its real path, which differs where the temporary folder is behind a link.
  const wal = join(realpathSync(data), 'perkos.db-wal')
  mkdirSync(copy, { recursive: true })
  writeFileSync(join(data, 'perkos.db'), bytes)
  writeFileSync(join(copy, 'checkout'), bytes)
  const readable = await readDiskUsage(data, root)

  const uid = process.getuid?.()
  if (uid !== undefined) {
    mkdirSync(foreign)
    writeFileSync(join(foreign, 'checkout'), bytes)
  }
  mkdirSync(unreadable)
  writeFileSync(join(unreadable, 'checkout'), bytes)
  writeFileSync(wal, bytes)
  const { lstat, readdir } = await vi.importActual<typeof fsPromises>('node:fs/promises')
  const dir = await lstat(unreadable)
  const stat = vi.mocked(fsPromises.lstat).mockImplementation(async (path, options) => {
    if (path === wal) throw Object.assign(new Error('Permission denied'), { code: 'EACCES' })
    const entry = await lstat(path, options)
    if (path === foreign && uid !== undefined) entry.uid = uid + 1
    return entry
  })
  const list = vi.mocked(fsPromises.readdir).mockImplementation(async (path, options) => {
    if (path === unreadable) throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' })
    return readdir(path, options)
  })
  try {
    expect(await readDiskUsage(data, root)).toEqual({
      ...readable, temporaryBytes: readable.temporaryBytes + (dir.blocks === undefined ? dir.size : dir.blocks * 512),
    })
    expect(list).not.toHaveBeenCalledWith(foreign)
  } finally {
    stat.mockReset()
    list.mockReset()
  }
})

it('counts everything in the work folder\'s temporary folder and only the app\'s own folders elsewhere', async () => {
  const data = join(dataDir, 'app')
  const other = join(dataDir, 'tmp')
  const work = join(dataDir, 'work', '.perkos-tmp')
  for (const path of [data, join(other, 'other-program'), join(work, 'vitest-run')]) mkdirSync(path, { recursive: true })
  const bytes = Buffer.alloc(4096, 1)
  const before = await readDiskUsage(data, [other, work])
  writeFileSync(join(other, 'other-program', 'cache'), bytes)
  writeFileSync(join(work, 'vitest-run', 'cache'), bytes)
  writeFileSync(join(work, 'npm.log'), bytes)
  const after = await readDiskUsage(data, [other, work])
  expect(after.temporaryBytes - before.temporaryBytes).toBeGreaterThanOrEqual(8192)
  expect(after.temporaryBytes - before.temporaryBytes).toBeLessThan(12288)
})

it('includes this user’s legacy PerkOS folders in the default temporary usage', async () => {
  const data = join(dataDir, 'app')
  const chosen = join(dataDir, 'chosen')
  const previous = join(dataDir, 'previous')
  const system = join(dataDir, 'system')
  for (const path of [data, chosen, previous, system]) mkdirSync(path)
  const folder = new WorkFolder(data)
  folder.select(previous)
  folder.select(chosen)
  // Keep the fixture itself outside the system scan of PerkOS directories.
  for (const name of ['TMPDIR', 'TMP', 'TEMP']) vi.stubEnv(name, system)
  useWorkFolderTemp(folder)
  try {
    const before = await readDiskUsage(data)
    let expected = 0
    for (const root of [chosen, previous]) {
      const legacy = join(root, 'tmp')
      const copy = join(legacy, 'perkos-merge-old')
      const payload = join(copy, 'checkout')
      const bytes = Buffer.alloc(4096, 1)
      mkdirSync(copy, { recursive: true })
      writeFileSync(payload, bytes)
      mkdirSync(join(legacy, 'other-program'))
      writeFileSync(join(legacy, 'other-program', 'cache'), bytes)
      writeFileSync(join(legacy, 'perkos-log.txt'), bytes)
      for (const path of [copy, payload]) {
        const entry = await fsPromises.lstat(path)
        expected += entry.blocks === undefined ? entry.size : entry.blocks * 512
      }
    }
    expect(expected).toBeGreaterThan(0)
    expect((await readDiskUsage(data)).temporaryBytes - before.temporaryBytes).toBe(expected)
  } finally {
    releaseWorkFolderTemp(folder)
    vi.unstubAllEnvs()
  }
})

it('counts task folders at the chosen and previous locations with available disks', async () => {
  const data = join(dataDir, 'app')
  mkdirSync(data)
  const workFolder = new WorkFolder(data)
  const tmp = join(dataDir, 'scratch')
  const makeTask = (root: string) => {
    const task = join(root, 'project', 'task')
    mkdirSync(task, { recursive: true })
    writeFileSync(join(task, 'file'), Buffer.alloc(4096, 1))
  }
  makeTask(workFolder.worktreeRoots[0]!)
  makeTask(join(data, 'worktrees'))
  const old = join(dataDir, 'old')
  const missing = join(dataDir, 'missing')
  const chosen = join(dataDir, 'chosen')
  for (const path of [old, missing, chosen]) {
    mkdirSync(path)
    workFolder.select(path)
    makeTask(workFolder.worktreeRoots[0]!)
  }
  const before = await readDiskUsage(data, tmp, undefined, workFolder)
  expect(before.worktrees).toBe(5)

  rmSync(join(missing, '.perkos-work-folder'))
  const withChosen = await readDiskUsage(data, tmp, undefined, workFolder)
  expect(withChosen.worktrees).toBe(4)
  expect(before.worktreesBytes - withChosen.worktreesBytes).toBeGreaterThanOrEqual(4096)

  rmSync(join(chosen, '.perkos-work-folder'))
  const withoutChosen = await readDiskUsage(data, tmp, undefined, workFolder)
  expect(withoutChosen.worktrees).toBe(3)
  expect(withChosen.worktreesBytes - withoutChosen.worktreesBytes).toBeGreaterThanOrEqual(4096)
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
