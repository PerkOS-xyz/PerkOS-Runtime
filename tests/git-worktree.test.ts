import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { agentWorkspaceBesideData, gitDefaultComparisonBase, prepareAgentWorkspace, releaseDeletedTaskCheckout, removeMergedTaskBranch, worktreeAdd, worktreeRemove } from '../src/main/core/git'
import { fileBox } from '../src/main/core/file-box'
import { journalPerformance } from '../src/main/core/perf'
import { WorkFolder } from '../src/main/core/work-folder'

/** Folders reported as being on another disk. */
const otherDisks = vi.hoisted(() => [] as string[])
vi.mock(import('node:fs'), async importOriginal => {
  const fs = await importOriginal()
  const statSync = ((path: Parameters<typeof fs.statSync>[0], options?: Parameters<typeof fs.statSync>[1]) => {
    const entry = fs.statSync(path, options)
    const text = String(path)
    if (entry === undefined || !otherDisks.some(disk => text === disk || text.startsWith(disk + sep))) return entry
    return Object.assign(Object.create(Object.getPrototypeOf(entry) as object) as object, entry, { dev: Number(entry.dev) + 1 })
  }) as typeof fs.statSync
  return { ...fs, statSync, default: { ...fs, statSync } }
})

let seed: string
let dir: string
let origin: string
let repo: string
let data: string

const sh = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

function commit(cwd: string, file: string): void {
  writeFileSync(join(cwd, file), file)
  sh(cwd, 'add', '-A')
  sh(cwd, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', file)
}

beforeAll(() => {
  seed = mkdtempSync(join(tmpdir(), 'perkos-wt-seed-'))
  const bare = join(seed, 'origin.git')
  const clone = join(seed, 'site')
  sh(seed, 'init', '-q', '--bare', '-b', 'trunk', bare)
  sh(seed, 'clone', '-q', bare, clone)
  sh(clone, 'switch', '-q', '-c', 'trunk')
  commit(clone, 'a.md')
  sh(clone, 'remote', 'set-url', 'origin', '../origin.git')
  sh(clone, 'push', '-q', '-u', 'origin', 'trunk')
})

afterAll(() => {
  if (seed) rmSync(seed, { recursive: true, force: true })
})

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-wt-')))
  origin = join(dir, 'origin.git')
  repo = join(dir, 'site')
  data = join(dir, 'data')
  // Each test can move the remote and its refs without changing the seed.
  cpSync(seed, dir, { recursive: true })
  sh(repo, 'remote', 'set-url', 'origin', origin)
})

afterEach(() => {
  otherDisks.length = 0
  rmSync(dir, { recursive: true, force: true })
})

describe('worktrees', () => {
  const taskOptions = () => ({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 'a', shortId: '1', name: 'Work' })
  const legacy = () => join(data, 'worktrees', 'p', 'a')
  const current = () => join(dir, 'data-worktrees', 'p', 'a')
  it('creates new checkouts on the selected disk and keeps earlier checkouts after a restart', async () => {
    const options = taskOptions()
    const first = await worktreeAdd(options)
    const disk = join(dir, 'Other disk')
    mkdirSync(disk)
    const workFolder = new WorkFolder(data)
    workFolder.select(disk)
    // The app's temporary and cache folders are made on the chosen disk, named for PerkOS.
    expect(existsSync(join(disk, '.perkos-tmp'))).toBe(true)
    expect(existsSync(join(disk, '.perkos-cache'))).toBe(true)
    expect(existsSync(join(disk, 'tmp'))).toBe(false)
    expect(existsSync(join(disk, 'cache'))).toBe(false)

    const restarted = new WorkFolder(data)
    const second = await worktreeAdd({ ...options, workFolder: restarted, taskId: 'b', shortId: '2' })
    expect(second.worktreePath).toBe(join(disk, 'data-worktrees', 'p', 'b'))
    expect(sh(repo, 'worktree', 'list', '--porcelain')).not.toContain('locked PerkOS work folder')
    expect(await worktreeAdd({ ...options, workFolder: restarted, savedPath: first.worktreePath })).toEqual({ ...first, retained: true })

    restarted.select(null)
    expect(await worktreeAdd({ ...options, workFolder: restarted, taskId: 'b', shortId: '2', savedPath: second.worktreePath }))
      .toEqual({ ...second, retained: true })
    renameSync(disk, disk + '-disconnected')
    mkdirSync(disk)
    await expect(worktreeAdd({ ...options, workFolder: restarted, taskId: 'b', shortId: '2' })).rejects.toThrow('work folder is unavailable')
    expect(existsSync(join(dir, 'data-worktrees', 'p', 'b'))).toBe(false)
    expect(sh(repo, 'worktree', 'list')).toContain(second.worktreePath)
  })

  it('locks checkouts on another disk and unlocks them for intentional removal', async () => {
    mkdirSync(data)
    const disk = join(dir, 'Other disk')
    mkdirSync(disk)
    otherDisks.push(disk)
    const workFolder = new WorkFolder(data)
    workFolder.select(disk)
    const options = { ...taskOptions(), workFolder }
    const first = await worktreeAdd(options)
    const { worktreePath, branch } = first
    const list = () => sh(repo, 'worktree', 'list', '--porcelain')
    expect(list()).toContain('locked PerkOS work folder')

    renameSync(disk, disk + '-disconnected')
    sh(repo, 'worktree', 'prune', '--expire', 'now')
    expect(list()).toContain(worktreePath)
    renameSync(disk + '-disconnected', disk)

    const dirty = join(worktreePath, 'draft.txt')
    writeFileSync(dirty, 'unsaved')
    await expect(worktreeRemove({ repoPath: repo, worktreePath })).rejects.toThrow()
    expect(readFileSync(dirty, 'utf8')).toBe('unsaved')
    expect(list()).toContain('locked PerkOS work folder')

    rmSync(worktreePath, { recursive: true })
    expect(await worktreeAdd({ ...options, branch, savedPath: worktreePath })).toEqual(first)
    expect(list()).toContain('locked PerkOS work folder')
    await expect(worktreeRemove({ repoPath: repo, worktreePath, beforeRemove: async () => true })).resolves.toBe(true)
    expect(existsSync(worktreePath)).toBe(false)
    expect(list()).not.toContain(worktreePath)
  })

  const moveToLegacy = (path: string): string => {
    const target = legacy()
    mkdirSync(dirname(target), { recursive: true })
    sh(repo, 'worktree', 'move', path, target)
    return target
  }

  it('moves a clean legacy checkout into the chosen work folder on restart, and puts agent workspaces there', async () => {
    const options = taskOptions()
    const first = await worktreeAdd(options)
    const legacyPath = moveToLegacy(first.worktreePath)
    const disk = join(dir, 'Other disk')
    mkdirSync(disk)
    const workFolder = new WorkFolder(data)
    workFolder.select(disk)
    const moved = await worktreeAdd({ ...options, workFolder, savedPath: legacyPath, restart: new AbortController().signal })
    expect(moved).toEqual({ ...first, worktreePath: join(disk, 'data-worktrees', 'p', 'a'), retained: true, moved: true })
    expect(existsSync(legacyPath)).toBe(false)
    expect(prepareAgentWorkspace(data, 'scratch', workFolder)).toBe(join(disk, 'data-worktrees', '.runtime', 'scratch'))
    // The chat and engine workspaces stay beside the data folder, whatever work folder is chosen.
    expect(agentWorkspaceBesideData(data, 'workspace')).toBe(join(dir, 'data-worktrees', '.runtime', 'workspace'))

    renameSync(disk, disk + '-disconnected')
    expect(prepareAgentWorkspace(data, 'access-checks', workFolder)).toBe(join(dir, 'data-worktrees', '.runtime', 'access-checks'))
    expect(existsSync(disk)).toBe(false)
  })

  it('moves a legacy checkout beside the data folder when the chosen work folder is on another disk', async () => {
    const options = taskOptions()
    const first = await worktreeAdd(options)
    const legacyPath = moveToLegacy(first.worktreePath)
    const disk = join(dir, 'Other disk')
    mkdirSync(disk)
    otherDisks.push(disk)
    const workFolder = new WorkFolder(data)
    workFolder.select(disk)
    const moved = await worktreeAdd({ ...options, workFolder, savedPath: legacyPath, restart: new AbortController().signal })
    expect(moved).toEqual({ ...first, worktreePath: current(), retained: true, moved: true })
    expect(existsSync(legacyPath)).toBe(false)
    expect(existsSync(join(disk, 'data-worktrees', 'p', 'a'))).toBe(false)
    expect(await worktreeAdd({ ...options, workFolder, savedPath: current() })).toEqual({ ...first, worktreePath: current(), retained: true })
  })

  it('keeps a legacy checkout where it is, with one journal line, when both roots are on another disk', async () => {
    const options = taskOptions()
    const first = await worktreeAdd(options)
    const legacyPath = moveToLegacy(first.worktreePath)
    const disk = join(dir, 'Other disk')
    mkdirSync(disk)
    otherDisks.push(disk, join(dir, 'data-worktrees'))
    const workFolder = new WorkFolder(data)
    workFolder.select(disk)
    const events: string[] = []
    const stop = journalPerformance({ write: (_level, event) => { events.push(event) } })
    try {
      const kept = await worktreeAdd({ ...options, workFolder, savedPath: legacyPath, restart: new AbortController().signal })
      expect(kept).toEqual({ ...first, worktreePath: legacyPath, retained: true })
    } finally { stop() }
    expect(events).toEqual(['task.checkout_not_moved'])
    expect(existsSync(legacyPath)).toBe(true)
    expect(sh(legacyPath, 'branch', '--show-current')).toBe(first.branch)
  })

  it('falls back to a private temporary workspace, with one journal line, when the root beside the data folder cannot be used', () => {
    mkdirSync(data)
    writeFileSync(join(dir, 'data-worktrees'), 'not a folder')
    const events: string[] = []
    const stop = journalPerformance({ write: (_level, event) => { events.push(event) } })
    let folder: string
    try { folder = agentWorkspaceBesideData(data, 'scratch') } finally { stop() }
    try {
      expect(events).toEqual(['agent.workspace_fallback'])
      expect(dirname(folder)).toBe(realpathSync(tmpdir()))
      expect(relative(data, folder).startsWith('..')).toBe(true)
      expect(statSync(folder).mode & 0o777).toBe(0o700)
    } finally { rmSync(folder, { recursive: true, force: true }) }
  })

  it.each(['clean', 'dirty', 'legacy'])('reuses a %s retained checkout with its original base after main moves', async state => {
    const options = taskOptions()
    const first = await worktreeAdd(options)
    const { startCommit } = first
    const worktreePath = state === 'legacy' ? moveToLegacy(first.worktreePath) : first.worktreePath
    const index = sh(worktreePath, 'rev-parse', '--git-path', 'index')
    const tracked = join(worktreePath, 'a.md')
    const loose = join(worktreePath, 'loose.bin')
    if (state !== 'clean') {
      writeFileSync(tracked, 'staged\n')
      sh(worktreePath, 'add', 'a.md')
      writeFileSync(tracked, 'unstaged\n')
      writeFileSync(loose, Buffer.from([0, 255, 13, 10]))
    }
    const indexBefore = readFileSync(index)
    const trackedBefore = readFileSync(tracked)
    commit(repo, 'later.md')
    sh(repo, 'push', '-q', 'origin', 'trunk')
    const again = await worktreeAdd({ ...options, savedPath: state === 'legacy' ? worktreePath : undefined, startAt: { ref: 'origin/trunk', commit: sh(repo, 'rev-parse', 'HEAD') } })
    expect(again).toEqual({ ...first, worktreePath, retained: true })
    expect(sh(worktreePath, 'rev-parse', 'HEAD')).toBe(startCommit)
    expect(readFileSync(index)).toEqual(indexBefore)
    expect(readFileSync(tracked)).toEqual(trackedBefore)
    if (state !== 'clean') expect(readFileSync(loose)).toEqual(Buffer.from([0, 255, 13, 10]))
  })

  it.each(['saved path', 'symlink', 'repository', 'branch', 'saved start', 'missing start', 'unrelated start'] as const)(
    'refuses a checkout with the wrong %s without replacing it', async mismatch => {
      const options = taskOptions()
      const candidate = current()
      if (mismatch === 'repository' || mismatch === 'symlink') {
        mkdirSync(dirname(candidate), { recursive: true })
        const foreign = join(dir, 'foreign')
        sh(dir, 'init', '-q', '-b', 'main', foreign)
        commit(foreign, 'untouched')
        if (mismatch === 'repository') sh(foreign, 'worktree', 'add', '-qb', 'perkos/work-1', candidate)
        else symlinkSync(foreign, candidate, 'dir')
        await expect(worktreeAdd(options)).rejects.toThrow(mismatch === 'repository' ? 'project repository' : 'redirected')
        expect(readFileSync(join(candidate, 'untouched'), 'utf8')).toBe('untouched')
        return
      }
      const { branch, worktreePath, startCommit } = await worktreeAdd(options)
      writeFileSync(join(worktreePath, 'loose'), 'untouched')
      let expected = 'base metadata'
      if (mismatch === 'branch') {
        sh(worktreePath, 'switch', '-qc', 'other')
        expected = 'off its expected task branch'
      }
      if (mismatch === 'missing start') sh(repo, 'config', '--unset', `branch.${branch}.perkos-start`)
      if (mismatch === 'unrelated start') {
        commit(repo, 'later.md')
        sh(repo, 'config', `branch.${branch}.perkos-start`, sh(repo, 'rev-parse', 'HEAD'))
        expected = 'does not contain its recorded starting commit'
      }
      const savedPath = mismatch === 'saved path' ? join(data, 'worktrees', 'p', 'another-task') : worktreePath
      if (mismatch === 'saved path') expected = 'outside this task’s app-owned folder'
      const savedStart = mismatch === 'saved start' ? '0'.repeat(startCommit.length) : undefined
      await expect(worktreeAdd({ ...options, branch, savedPath, savedStart })).rejects.toThrow(expected)
      expect(readFileSync(join(worktreePath, 'loose'), 'utf8')).toBe('untouched')
      expect(sh(worktreePath, 'rev-parse', 'HEAD')).toBe(startCommit)
    },
  )

  it('keeps the starting commit for changes viewed after the base branch moves', async () => {
    const result = await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 't', shortId: 's' })
    const start = sh(repo, 'rev-parse', 'origin/trunk')
    expect(sh(repo, 'config', '--get', `branch.${result.branch}.perkos-start`)).toBe(start)
    commit(repo, 'later.md')
    sh(repo, 'push', '-q', 'origin', 'trunk')
    await worktreeRemove({ repoPath: repo, worktreePath: result.worktreePath })
    await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 't', shortId: 's', branch: result.branch })
    expect(sh(repo, 'config', '--get', `branch.${result.branch}.perkos-start`)).toBe(start)
  })

  it('cuts the branch from origin\'s default, including commits only on the remote', async () => {
    // Another clone pushes a newer commit; the local repo has not fetched it.
    const other = join(dir, 'other')
    execFileSync('git', ['clone', '-q', origin, other], { stdio: 'ignore' })
    commit(other, 'newer.md')
    sh(other, 'push', '-q', 'origin', 'trunk')
    const result = await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p1', taskId: 'task 1/../x', shortId: 'ab12' })
    expect(result.baseRef).toBe('origin/trunk')
    expect(result.branch).toBe('perkos/task-1-x-ab12')
    expect(result.worktreePath).toBe(join(dir, 'data-worktrees', 'p1', 'task-1-x'))
    expect(existsSync(join(result.worktreePath, 'newer.md'))).toBe(true)
    expect(sh(result.worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(result.branch)
  })

  it('finds the default through ls-remote when origin/HEAD is not set', async () => {
    sh(repo, 'remote', 'set-head', 'origin', '-d')
    sh(repo, 'branch', 'main')
    const result = await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 't', shortId: 's' })
    expect(result.baseRef).toBe('origin/trunk')
    commit(repo, 'later.md')
    sh(repo, 'push', '-q', 'origin', 'trunk')
    sh(result.worktreePath, 'merge', '--ff-only', 'origin/trunk')
    commit(result.worktreePath, 'task.md')
    expect(await gitDefaultComparisonBase(result.worktreePath)).toBe(sh(repo, 'rev-parse', 'origin/trunk'))
  })

  it('uses the current HEAD when there is no remote', async () => {
    sh(repo, 'remote', 'remove', 'origin')
    const result = await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 't', shortId: 's' })
    expect(result.baseRef).toBe('HEAD')
    expect(existsSync(join(result.worktreePath, 'a.md'))).toBe(true)
  })

  // Real git or two real cores against the clock: under a loaded run it can miss its time once, so it gets another try.
  it('serializes simultaneous adds on one repo', { retry: 2 }, async () => {
    const all = await Promise.all([1, 2, 3, 4].map(n => worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: `t${n}`, shortId: 's' })))
    expect(new Set(all.map(each => each.branch)).size).toBe(4)
    for (const each of all) expect(existsSync(each.worktreePath)).toBe(true)
  })

  it('names the branch from the task name and records the base in git config', async () => {
    const result = await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 'id-1', shortId: 'ab12cd34', name: '  Harden Task Worktrees in git.ts!  ' })
    expect(result.branch).toBe('perkos/harden-task-worktrees-in-git-ts-ab12cd34')
    expect(sh(repo, 'config', '--get', `branch.${result.branch}.perkos-base`)).toBe('origin/trunk')
    const long = await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 'id-2', shortId: 'ef56', name: 'A very long task name that goes on and on and on forever' })
    const slug = long.branch.slice('perkos/'.length, -'-ef56'.length)
    expect(slug.length).toBeLessThanOrEqual(40)
    expect(slug).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/)
    const unnamed = await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 'id-3', shortId: 'x', name: '???' })
    expect(unnamed.branch).toBe('perkos/task-x')
  })

  it('records HEAD as the base when there is no remote', async () => {
    sh(repo, 'remote', 'remove', 'origin')
    const result = await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 't', shortId: 's' })
    expect(sh(repo, 'config', '--get', `branch.${result.branch}.perkos-base`)).toBe('HEAD')
  })

  it.each(['current', 'legacy'])('recreates a missing %s worktree on the task’s existing branch outside the data folder', async location => {
    const options = taskOptions()
    const first = await worktreeAdd(options)
    const saved = location === 'legacy' ? moveToLegacy(first.worktreePath) : first.worktreePath
    writeFileSync(join(saved, 'work.md'), 'w')
    sh(saved, 'add', '-A')
    sh(saved, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'work')
    // The folder is deleted behind git's back, so git still lists it.
    rmSync(saved, { recursive: true, force: true })
    const again = await worktreeAdd({ ...options, branch: first.branch, savedPath: saved, savedStart: first.startCommit })
    expect(again.branch).toBe(first.branch)
    expect(again.worktreePath).toBe(first.worktreePath)
    expect(again.baseRef).toBe('origin/trunk')
    expect(existsSync(join(again.worktreePath, 'work.md'))).toBe(true)
    expect(sh(again.worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(first.branch)
    expect(sh(repo, 'config', '--get', `branch.${first.branch}.perkos-base`)).toBe('origin/trunk')
  })

  it('leaves no branch behind when the worktree cannot be created', async () => {
    const taken = current()
    mkdirSync(taken, { recursive: true })
    writeFileSync(join(taken, 'in-the-way.txt'), 'x')
    await expect(worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 'a', shortId: '1', name: 'Work' })).rejects.toThrow()
    expect(sh(repo, 'branch', '--list', 'perkos/*')).toBe('')
  })

  it('refuses a new worktree root redirected into the data folder', async () => {
    mkdirSync(data)
    symlinkSync(data, join(dir, 'data-worktrees'), 'junction')
    await expect(worktreeAdd(taskOptions())).rejects.toThrow('redirected')
    expect(existsSync(join(data, 'p'))).toBe(false)
    expect(sh(repo, 'branch', '--list', 'perkos/*')).toBe('')
  })

  it('keeps the headless secrets key outside both task worktree roots', async () => {
    const sealed = await fileBox(data).encrypt('test credential')
    const options = taskOptions()
    const first = await worktreeAdd(options)
    const old = moveToLegacy(first.worktreePath)
    const fresh = await worktreeAdd({ ...options, taskId: 'b', shortId: '2' })
    const key = realpathSync(join(data, '.secret-key'))
    for (const path of [old, fresh.worktreePath]) {
      expect(relative(dirname(dirname(path)), key)).toMatch(/^\.\.[/\\]/)
    }
    expect(await fileBox(data).decrypt(sealed)).toBe('test credential')
  })

  it('preserves a missing checkout’s staged work when only its Git index remains', async () => {
    const options = taskOptions()
    const { worktreePath, branch } = await worktreeAdd(options)
    writeFileSync(join(worktreePath, 'a.md'), 'staged work\n')
    sh(worktreePath, 'add', 'a.md')
    const index = sh(worktreePath, 'rev-parse', '--git-path', 'index')
    const before = readFileSync(index)
    rmSync(worktreePath, { recursive: true, force: true })
    await expect(worktreeAdd({ ...options, branch, savedPath: worktreePath })).rejects.toThrow('may still have staged work')
    expect(existsSync(worktreePath)).toBe(false)
    expect(readFileSync(index)).toEqual(before)
  })

  it.each(['detached HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'])(
    'keeps the registration of a deleted app-locked checkout with %s', async state => {
      const path = join(dir, 'checkout')
      sh(repo, 'worktree', 'add', '-q', '--lock', '--reason', 'PerkOS work folder', '-b', 'perkos/check', path)
      const admin = sh(path, 'rev-parse', '--absolute-git-dir')
      const marker = join(admin, state)
      if (state === 'detached HEAD') {
        sh(path, 'switch', '-q', '--detach')
        commit(path, 'detached.md')
      } else if (state.startsWith('rebase-')) mkdirSync(marker)
      else writeFileSync(marker, sh(path, 'rev-parse', 'HEAD') + '\n')
      const head = join(admin, 'HEAD')
      const reflog = join(admin, 'logs', 'HEAD')
      const savedHead = readFileSync(head, 'utf8')
      const savedReflog = readFileSync(reflog, 'utf8')
      rmSync(path, { recursive: true })

      await expect(releaseDeletedTaskCheckout(repo, path, admin, () => true, () => true)).resolves.toBe(false)
      expect(readFileSync(join(admin, 'locked'), 'utf8').trim()).toBe('PerkOS work folder')
      expect(readFileSync(head, 'utf8')).toBe(savedHead)
      expect(readFileSync(reflog, 'utf8')).toBe(savedReflog)
      if (state !== 'detached HEAD') expect(existsSync(marker)).toBe(true)
    },
  )

  it('removes the worktree but keeps the branch unless asked', async () => {
    const first = await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 'a', shortId: '1' })
    writeFileSync(join(first.worktreePath, 'dirty.txt'), 'x')
    await expect(worktreeRemove({ repoPath: repo, worktreePath: first.worktreePath, branch: first.branch })).rejects.toThrow()
    expect(existsSync(join(first.worktreePath, 'dirty.txt'))).toBe(true)
    rmSync(join(first.worktreePath, 'dirty.txt'))
    await worktreeRemove({ repoPath: repo, worktreePath: first.worktreePath, branch: first.branch })
    expect(existsSync(first.worktreePath)).toBe(false)
    expect(sh(repo, 'branch', '--list', first.branch)).not.toBe('')
    expect(sh(repo, 'worktree', 'list', '--porcelain')).not.toContain(first.worktreePath)

    const second = await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 'b', shortId: '2' })
    await worktreeRemove({ repoPath: repo, worktreePath: second.worktreePath, branch: second.branch, deleteBranch: true })
    expect(sh(repo, 'branch', '--list', second.branch)).toBe('')
  })

  it('keeps a merged task branch when its tip moves during cleanup', async () => {
    const first = await worktreeAdd({ repoPath: repo, dataDir: data, projectId: 'p', taskId: 'a', shortId: '1' })
    await expect(worktreeRemove({ repoPath: repo, worktreePath: first.worktreePath, beforeRemove: async () => false })).resolves.toBe(false)
    expect(existsSync(first.worktreePath)).toBe(true)
    await worktreeRemove({ repoPath: repo, worktreePath: first.worktreePath })
    commit(repo, 'local.md')
    const local = sh(repo, 'rev-parse', 'HEAD')
    let checks = 0
    await expect(removeMergedTaskBranch(repo, first.branch, first.startCommit, () => {
      if (++checks === 2) sh(repo, 'update-ref', `refs/heads/${first.branch}`, local)
      return true
    })).rejects.toThrow()
    expect(sh(repo, 'rev-parse', first.branch)).toBe(local)
  })
})
