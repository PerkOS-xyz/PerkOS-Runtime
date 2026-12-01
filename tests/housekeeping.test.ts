import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Knowledge } from '../src/main/core/knowledge'
import { Log } from '../src/main/core/log'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { Work } from '../src/main/core/work'
import { sharedData } from './shared-data'
import { Housekeeping, type HousekeepingOptions } from '../src/main/core/housekeeping'

const DAY = 24 * 60 * 60_000
let dir: string
let repo: string
let data: string
let temp: string

const sh = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const commit = (file: string): void => {
  writeFileSync(join(repo, file), file)
  sh(repo, 'add', '-A')
  sh(repo, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', file)
}
const age = (path: string, days: number): void => { const at = (Date.now() - days * DAY) / 1000; utimesSync(path, at, at) }
const branches = (): string[] => sh(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/perkos/').split('\n').filter(Boolean)

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'perkos-housekeeping-'))
  repo = join(dir, 'repo')
  data = join(dir, 'data')
  temp = join(dir, 'tmp')
  for (const folder of [repo, data, temp]) mkdirSync(folder)
  sh(repo, 'init', '-q', '-b', 'main')
  commit('a')
  sh(repo, 'branch', 'perkos/merged')
  sh(repo, 'branch', 'perkos/in-use')
  sh(repo, 'worktree', 'add', '-q', join(dir, 'in-use'), 'perkos/in-use')
  sh(repo, 'worktree', 'add', '-q', join(dir, 'dead'), '-b', 'perkos/dead-tree')
  rmSync(join(dir, 'dead'), { recursive: true })
  mkdirSync(join(temp, 'perkos-update-old'))
  mkdirSync(join(temp, 'perkos-merge-new'))
  mkdirSync(join(temp, 'perkos-merge-group-open'))
  for (const kind of KINDS) mkdirSync(join(temp, `perkos-${kind}-old`))
  mkdirSync(join(temp, 'unrelated'))
  for (const name of ['perkos-update-old', 'perkos-merge-group-open', 'unrelated', ...KINDS.map(kind => `perkos-${kind}-old`)]) age(join(temp, name), 2)
  mkdirSync(join(data, 'proof-images'))
  writeFileSync(join(data, 'proof-images', `${'a'.repeat(64)}.png`), 'x')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function make(over: Partial<HousekeepingOptions> = {}, state = { now: Date.now() }) {
  const log = vi.fn()
  const tidy = vi.fn(async () => 1)
  const housekeeping = new Housekeeping({
    dataDir: data, busy: () => false, repos: () => [repo], keepBranch: () => false,
    expiredProofImages: () => ['a'.repeat(64)], tidy, log, now: () => state.now,
    temporaryFolder: temp, inUse: async path => path.endsWith('perkos-merge-group-open'), ...over,
  })
  return { housekeeping, log, tidy, state }
}

const KINDS = ['review', 'node-key', 'agent-gh', 'agent-work', 'train-push']

describe('housekeeping', () => {
  it('only reports on its first run, then removes the next day', async () => {
    const { housekeeping, log, tidy, state } = make()
    const first = await housekeeping.run()
    expect(first).toMatchObject({ dryRun: true, tempFolders: 1 + KINDS.length, worktrees: 1, proofImages: 1 })
    expect(first!.branches).toBe(1)
    expect(log).toHaveBeenCalledWith('housekeeping.reported', expect.any(String), expect.objectContaining({ dryRun: true }))
    expect(existsSync(join(temp, 'perkos-update-old'))).toBe(true)
    expect(branches()).toContain('perkos/merged')
    expect(tidy).toHaveBeenCalledWith(expect.any(Number), true)
    expect(first!.tasks).toBe(1)
    expect(await housekeeping.run()).toBeUndefined()

    state.now += DAY + 1
    age(join(temp, 'perkos-update-old'), 4)
    const fresh = new Date(state.now)
    utimesSync(join(temp, 'perkos-merge-new'), fresh, fresh)
    const second = await housekeeping.run()
    expect(second).toMatchObject({ dryRun: false, tempFolders: 1 + KINDS.length, worktrees: 1, proofImages: 1, tasks: 1 })
    expect(log).toHaveBeenCalledWith('housekeeping.swept', expect.any(String), expect.objectContaining({ dryRun: false }))
    expect(existsSync(join(temp, 'perkos-update-old'))).toBe(false)
    for (const kind of KINDS) expect(existsSync(join(temp, `perkos-${kind}-old`))).toBe(false)
    expect(existsSync(join(temp, 'perkos-merge-new'))).toBe(true)
    expect(existsSync(join(temp, 'perkos-merge-group-open'))).toBe(true)
    expect(existsSync(join(temp, 'unrelated'))).toBe(true)
    expect(existsSync(join(data, 'proof-images', `${'a'.repeat(64)}.png`))).toBe(false)
    expect(sh(repo, 'worktree', 'list')).not.toContain('dead')
    expect(branches()).toContain('perkos/in-use')
    expect(branches()).not.toContain('perkos/merged')
  })

  it('keeps a branch with unmerged work and a branch whose task is not finished', async () => {
    sh(repo, 'checkout', '-q', '-b', 'perkos/unmerged')
    commit('b')
    sh(repo, 'checkout', '-q', 'main')
    const { housekeeping, state } = make({ keepBranch: branch => branch === 'perkos/merged' })
    await housekeeping.run()
    state.now += DAY + 1
    await housekeeping.run()
    expect(branches()).toEqual(expect.arrayContaining(['perkos/unmerged', 'perkos/merged', 'perkos/in-use']))
  })

  it('does nothing while a build, review, merge check or merge runs', async () => {
    const { housekeeping, log, tidy } = make({ busy: () => true })
    expect(await housekeeping.run()).toBeUndefined()
    expect(log).not.toHaveBeenCalled()
    expect(tidy).not.toHaveBeenCalled()
    expect(existsSync(join(temp, 'perkos-update-old'))).toBe(true)
  })

  it.each([false, true])('previews trash before deleting expired notes (existing housekeeping: %s)', async existing => {
    const vault = join(data, 'knowledge')
    const project = join(vault, 'Business', 'Renamed Project')
    const oldGlobal = join(vault, '.trash', 'Global', 'Old global note.md')
    const oldProject = join(vault, '.trash', 'Business', 'Former Name', 'Learned', 'Old project note.md')
    const oldScopeTrash = join(project, '.trash', 'Notes', 'Old scope note.md')
    const oldAttachment = join(project, '.trash', 'Notes', 'Old attachment.txt')
    const recent = join(dirname(oldProject), 'Recent note.md')
    const live = join(project, 'Live note.md')
    const outside = join(dir, 'Outside note.md')
    const expired = [oldGlobal, oldProject, oldScopeTrash, oldAttachment]
    const paths = [...expired, recent, live, outside]
    for (const path of paths) {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, 'Note body')
    }
    writeFileSync(join(project, '_index.md'), '---\nperkos-scope: project:site\n---\n')
    symlinkSync(dir, join(vault, '.trash', 'linked-folder'), 'dir')

    const report = join(data, 'housekeeping.json')
    const state = { now: Date.now() + 30 * DAY + 1_000 }
    // Give the recent note a timestamp one day before the simulated preview.
    const recentAt = new Date(state.now - DAY)
    utimesSync(recent, recentAt, recentAt)
    if (existing) writeFileSync(report, JSON.stringify({ firstAt: state.now - 3 * DAY, lastAt: state.now - 2 * DAY }))
    const { housekeeping, log } = make({ repos: () => [] }, state)
    expect(await housekeeping.run()).toMatchObject({ dryRun: !existing, trashDryRun: true, trashFiles: 4 })
    expect(log).toHaveBeenCalledWith(existing ? 'housekeeping.swept' : 'housekeeping.reported', expect.stringContaining('Would remove 4 files from knowledge trash'), expect.objectContaining({ trashDryRun: true }))
    expect(paths.every(existsSync)).toBe(true)
    expect(JSON.parse(readFileSync(report, 'utf8')).last).toMatchObject({ trashDryRun: true, trashFiles: 4 })

    state.now += DAY
    const { housekeeping: restarted } = make({ repos: () => [] }, state)
    expect(await restarted.run()).toMatchObject({ dryRun: false, trashDryRun: false, trashFiles: 4 })
    for (const path of expired) expect(existsSync(path)).toBe(false)
    for (const path of [recent, live, outside]) expect(readFileSync(path, 'utf8')).toBe('Note body')
  })

  it('keeps a newly trashed note whose contents were last edited 60 days ago', async () => {
    const vault = join(data, 'knowledge')
    const live = join(vault, 'Global', 'Old note.md')
    const trashed = join(vault, '.trash', 'Global', 'Old note.md')
    mkdirSync(dirname(live), { recursive: true })
    mkdirSync(dirname(trashed), { recursive: true })
    writeFileSync(live, 'Keep for undo')
    age(live, 60)
    renameSync(live, trashed)

    const { housekeeping, state } = make({ repos: () => [] })
    expect(statSync(trashed).mtimeMs).toBeLessThan(state.now - 59 * DAY)
    await housekeeping.run()
    state.now += DAY
    expect(await housekeeping.run()).toMatchObject({ trashDryRun: false, trashFiles: 0 })
    expect(readFileSync(trashed, 'utf8')).toBe('Keep for undo')
  })

  it('starts the retention window when an old note is moved to trash', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(Orgs, { dataDir: data })
      await ctx.plugin(Bots, { dataDir: data })
      await sharedData(ctx, data)
      await ctx.plugin(Projects, { dataDir: data })
      const vault = join(data, 'knowledge')
      await ctx.plugin(Knowledge, { dir: vault })
      const note = ctx.knowledge.write('global', { title: 'Old note deleted today', body: 'Keep for undo' })
      const path = join(vault, note.path)
      age(path, 31)
      const contents = readFileSync(path, 'utf8')
      const beforeDelete = Date.now()
      ctx.knowledge.remove('global', note.id)
      const trashed = join(vault, '.trash', note.path)
      expect(readFileSync(trashed, 'utf8')).toBe(contents)
      expect(statSync(trashed).mtimeMs).toBeGreaterThanOrEqual(beforeDelete - 1)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('housekeeping with the real task folder pass', () => {
  it('removes an old orphan task folder and keeps one with unsaved work', async () => {
    const ctx = new Context()
    await ctx.plugin(Log, { dataDir: data })
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir: data })
    await ctx.plugin(Bots, { dataDir: data })
    await ctx.plugin(Chats, { dataDir: data })
    await sharedData(ctx, data)
    await ctx.plugin(Projects, { dataDir: data })
    await ctx.plugin(Work, { dataDir: data, tidyMs: 0 })
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Site', goal: '' })
    ctx.projects.setFolder(project.id, repo)
    ctx.projects.setAccess(project.id, 'full')
    const make1 = (name: string) => {
      const task = ctx.projects.createTask({ projectId: project.id, name })
      const worktree = join(data, 'worktrees', project.id, task.id)
      sh(repo, 'worktree', 'add', '-q', '-b', `task-${name}`, worktree)
      return ctx.projects.record(task.id, { status: 'Review', branch: `task-${name}`, worktree })
    }
    const clean = make1('clean')
    const dirty = make1('dirty')
    writeFileSync(join(dirty.worktree!, 'draft.txt'), 'unsaved')
    ctx.projects.removeTask(clean.id)
    ctx.projects.removeTask(dirty.id)
    const state = { now: Date.now() + 30 * DAY }
    const { housekeeping } = make({ tidy: (now, dryRun) => ctx.work.tidy(now, undefined, dryRun), repos: () => [], expiredProofImages: () => [] }, state)
    const first = await housekeeping.run()
    expect(first).toMatchObject({ dryRun: true, tasks: 1 })
    expect(existsSync(clean.worktree!)).toBe(true)
    state.now += 2 * DAY
    const second = await housekeeping.run()
    expect(second).toMatchObject({ dryRun: false, tasks: 1 })
    expect(existsSync(clean.worktree!)).toBe(false)
    expect(existsSync(dirty.worktree!)).toBe(true)
  })
})
