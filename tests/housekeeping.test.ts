import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { stat, statfs } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Knowledge } from '../src/main/core/knowledge'
import { Log } from '../src/main/core/log'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { readDiskUsage, tempRoot, withTaskStep } from '../src/main/core/run-temp'
import { writeJson } from '../src/main/core/store'
import { Work } from '../src/main/core/work'
import { WorkFolder } from '../src/main/core/work-folder'
import { sharedData } from './shared-data'
import { Housekeeping, type HousekeepingOptions, type ReclaimOutcome } from '../src/main/core/housekeeping'

/** Folders reported as being on another disk than the data folder. */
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
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, stat: vi.fn(fs.stat), statfs: vi.fn() }
})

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
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-housekeeping-')))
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
afterEach(() => {
  otherDisks.length = 0
  vi.mocked(stat).mockReset()
  vi.mocked(statfs).mockReset()
  rmSync(dir, { recursive: true, force: true })
})

function make(over: Partial<HousekeepingOptions> = {}, state = { now: Date.now() }) {
  const log = vi.fn()
  const tidy = vi.fn(async () => 1)
  const housekeeping = new Housekeeping({
    dataDir: data, workFolder: new WorkFolder(data), busy: () => false, repos: () => [repo], keepBranch: () => false,
    expiredProofImages: () => ['a'.repeat(64)], tidy, log, now: () => state.now,
    temporaryFolder: temp, inUse: async path => path.endsWith('perkos-merge-group-open'), ...over,
  })
  return { housekeeping, log, tidy, state }
}

const KINDS = ['review', 'node-key', 'agent-gh', 'agent-work', 'train-push']

function syncObject(hex: string): { hash: string; path: string } {
  const hash = hex.repeat(64)
  const folder = join(data, 'knowledge-sync', 'objects', hash.slice(0, 2))
  mkdirSync(folder, { recursive: true })
  const path = join(folder, hash)
  writeFileSync(path, 'Cached note text')
  return { hash, path }
}

describe('housekeeping', () => {
  it('gives free database pages back weekly after the compaction, also when nothing moved, never on a first or manual run', async () => {
    const order: string[] = []
    const compact = vi.fn(async () => { order.push('compact'); return 0 })
    const reclaim = vi.fn(async (current: () => boolean) => { order.push(current() ? 'reclaim' : 'reclaim while busy'); return { vacuumMs: 5, freedBytes: 3 * 1024 * 1024 } })
    const diskChanged = vi.fn()
    const { housekeeping, log, state } = make({ compact, reclaim, diskChanged, repos: () => [] })
    const report = join(data, 'housekeeping.json')
    expect(await housekeeping.run()).toMatchObject({ dryRun: true })
    expect(reclaim).not.toHaveBeenCalled()

    state.now += DAY + 1
    expect(await housekeeping.run()).toMatchObject({ dryRun: false, compactedChanges: 0 })
    expect(order).toEqual(['compact', 'compact', 'reclaim'])
    expect(log).toHaveBeenCalledWith('housekeeping.vacuumed', expect.stringContaining('rewrote the database file in 5 ms and gave 3 MB back'), expect.objectContaining({ vacuumMs: 5, freedBytes: 3 * 1024 * 1024, durationMs: expect.any(Number) }))
    expect(diskChanged).toHaveBeenCalledTimes(1)
    const vacuumedAt = state.now
    expect(JSON.parse(readFileSync(report, 'utf8'))).toMatchObject({ lastVacuumAt: vacuumedAt, lastVacuumAttemptAt: vacuumedAt, lastAt: vacuumedAt })

    // The next days sweep, and the database waits for its week.
    for (let day = 1; day < 7; day++) {
      state.now = vacuumedAt + day * DAY
      expect(await housekeeping.run()).toMatchObject({ dryRun: false })
    }
    expect(reclaim).toHaveBeenCalledTimes(1)
    expect(JSON.parse(readFileSync(report, 'utf8'))).toMatchObject({ lastVacuumAt: vacuumedAt })

    // A week on, the person's own cleanup leaves the database alone and keeps its schedule.
    state.now = vacuumedAt + 7 * DAY + 60_000
    vi.mocked(statfs).mockResolvedValue({ type: 0, bsize: 4096, frsize: 4096, blocks: 1000, bfree: 100, bavail: 100, files: 0, ffree: 0 })
    expect(housekeeping.cleanUp()).toEqual({ status: 'running' })
    await vi.waitFor(() => expect(housekeeping.cleanupStatus()).toMatchObject({ status: 'done' }))
    expect(reclaim).toHaveBeenCalledTimes(1)
    expect(JSON.parse(readFileSync(report, 'utf8'))).toMatchObject({ lastVacuumAt: vacuumedAt, lastVacuumAttemptAt: vacuumedAt })

    expect(await housekeeping.run()).toMatchObject({ dryRun: false })
    expect(reclaim).toHaveBeenCalledTimes(2)
    expect(JSON.parse(readFileSync(report, 'utf8'))).toMatchObject({ lastVacuumAt: state.now })
  })

  it('waits a day after a failed, unfinished or crowded pass, and a week after a file too large to rewrite', async () => {
    const report = join(data, 'housekeeping.json')
    const { housekeeping, log, state } = make({ repos: () => [] })
    const start = state.now
    // Each pass comes the day after the last sweep, which may have run a little after the pass before.
    const day = (count: number): number => start + count * (DAY + 60 * 60_000)
    const saved = { firstAt: start - 10 * DAY, compactFirstAt: start - 10 * DAY, lastAt: start - DAY, last: { trashFiles: 0, syncObjects: 0 } }
    writeFileSync(report, JSON.stringify(saved))
    const reclaim = vi.fn(async (): Promise<ReclaimOutcome> => {
      // The attempt is on disk before the pass starts, so even a pass that takes the app down waits a day.
      expect(JSON.parse(readFileSync(report, 'utf8'))).toMatchObject({ lastVacuumAttemptAt: state.now })
      throw new Error('database is locked')
    })
    const restarted = (): Housekeeping => make({ repos: () => [], reclaim, log }, state).housekeeping
    expect(await restarted().run()).toMatchObject({ dryRun: false })
    expect(log).toHaveBeenCalledWith('housekeeping.failed', expect.stringContaining('tries again tomorrow'), { reason: 'Error: database is locked' })
    expect(JSON.parse(readFileSync(report, 'utf8'))).toMatchObject({ lastVacuumAttemptAt: start })
    expect(JSON.parse(readFileSync(report, 'utf8'))).not.toHaveProperty('lastVacuumAt')

    // A sweep again the same day, as after a restart, does not try again.
    writeFileSync(report, JSON.stringify({ ...saved, lastVacuumAttemptAt: start }))
    state.now = start + 10 * 60_000
    expect(await restarted().run()).toMatchObject({ dryRun: false })
    expect(reclaim).toHaveBeenCalledTimes(1)

    state.now = day(1)
    reclaim.mockResolvedValueOnce({ stopped: true })
    expect(await restarted().run()).toMatchObject({ dryRun: false })
    expect(reclaim).toHaveBeenCalledTimes(2)
    expect(JSON.parse(readFileSync(report, 'utf8'))).toMatchObject({ lastVacuumAttemptAt: day(1) })
    expect(JSON.parse(readFileSync(report, 'utf8'))).not.toHaveProperty('lastVacuumAt')
    expect(log).not.toHaveBeenCalledWith('housekeeping.vacuumed', expect.any(String), expect.any(Object))

    state.now = day(2)
    reclaim.mockResolvedValueOnce({ skippedBytes: 300 * 1024 * 1024, freeBytes: 500 * 1024 * 1024, neededBytes: 856 * 1024 * 1024 })
    expect(await restarted().run()).toMatchObject({ dryRun: false })
    expect(log).toHaveBeenCalledWith('housekeeping.vacuumed', expect.stringContaining('needs 856 MB free on its disk, and 500 MB is free'), expect.objectContaining({ skippedBytes: 300 * 1024 * 1024 }))
    expect(JSON.parse(readFileSync(report, 'utf8'))).not.toHaveProperty('lastVacuumAt')

    state.now = day(3)
    reclaim.mockResolvedValueOnce({ skippedBytes: 300 * 1024 * 1024, freeBytes: 100 * 1024 * 1024, neededBytes: 300 * 1024 * 1024, tempFolder: '/tmp' })
    expect(await restarted().run()).toMatchObject({ dryRun: false })
    expect(log).toHaveBeenCalledWith('housekeeping.vacuumed', expect.stringContaining('needs 300 MB free in the temporary folder /tmp, and 100 MB is free'), expect.objectContaining({ tempFolder: '/tmp' }))
    expect(JSON.parse(readFileSync(report, 'utf8'))).not.toHaveProperty('lastVacuumAt')

    state.now = day(4)
    reclaim.mockResolvedValueOnce({ skippedBytes: 1100 * 1024 * 1024, limitBytes: 512 * 1024 * 1024 })
    expect(await restarted().run()).toMatchObject({ dryRun: false })
    expect(log).toHaveBeenCalledWith('housekeeping.vacuumed', expect.stringContaining('1100 MB database file as it is: rewriting it would take too long'), expect.objectContaining({ limitBytes: 512 * 1024 * 1024 }))
    expect(JSON.parse(readFileSync(report, 'utf8'))).toMatchObject({ lastVacuumAt: day(4), lastVacuumAttemptAt: day(4) })
    expect(reclaim).toHaveBeenCalledTimes(5)
  })

  it('stops the weekly pass between steps when the person starts Clean up now', async () => {
    const report = join(data, 'housekeeping.json')
    const steps: boolean[] = []
    let release!: () => void
    const waiting = new Promise<void>(resolve => { release = resolve })
    const reclaim = vi.fn(async (current: () => boolean): Promise<ReclaimOutcome> => {
      steps.push(current())
      await waiting
      steps.push(current())
      return current() ? {} : { stopped: true }
    })
    const { housekeeping, state } = make({ reclaim, repos: () => [] })
    writeFileSync(report, JSON.stringify({ firstAt: state.now - 10 * DAY, compactFirstAt: state.now - 10 * DAY, lastAt: state.now - DAY }))
    vi.mocked(statfs).mockResolvedValue({ type: 0, bsize: 4096, frsize: 4096, blocks: 1000, bfree: 100, bavail: 100, files: 0, ffree: 0 })
    const daily = housekeeping.run()
    await vi.waitFor(() => expect(reclaim).toHaveBeenCalled())
    expect(housekeeping.cleanUp()).toEqual({ status: 'running' })
    release()
    expect(await daily).toMatchObject({ dryRun: false })
    expect(steps).toEqual([true, false])
    await vi.waitFor(() => expect(housekeeping.cleanupStatus()).toMatchObject({ status: 'done' }))
    expect(reclaim).toHaveBeenCalledTimes(1)
    // Stopped for the person: it tries again the next day.
    expect(JSON.parse(readFileSync(report, 'utf8'))).toMatchObject({ lastVacuumAttemptAt: state.now })
    expect(JSON.parse(readFileSync(report, 'utf8'))).not.toHaveProperty('lastVacuumAt')
  })

  it('does not start the weekly pass once the computer got busy during the sweep', async () => {
    let busy = false
    const compact = vi.fn(async () => { busy = true; return 0 })
    const reclaim = vi.fn(async () => ({}))
    const { housekeeping, state } = make({ busy: () => busy, compact, reclaim, repos: () => [] })
    const report = join(data, 'housekeeping.json')
    writeFileSync(report, JSON.stringify({ firstAt: state.now - 10 * DAY, compactFirstAt: state.now - 10 * DAY, lastAt: state.now - DAY }))
    expect(await housekeeping.run()).toMatchObject({ dryRun: false })
    expect(reclaim).not.toHaveBeenCalled()
    expect(JSON.parse(readFileSync(report, 'utf8'))).not.toHaveProperty('lastVacuumAttemptAt')
  })

  it('only reports on its first run, then removes the next day', async () => {
    const compact = vi.fn(async () => 2)
    const { housekeeping, log, tidy, state } = make({ compact })
    const first = await housekeeping.run()
    expect(first).toMatchObject({ dryRun: true, tempFolders: 1 + KINDS.length, worktrees: 1, proofImages: 1 })
    expect(first!.branches).toBe(1)
    expect(log).toHaveBeenCalledWith('housekeeping.reported', expect.any(String), expect.objectContaining({ dryRun: true }))
    expect(existsSync(join(temp, 'perkos-update-old'))).toBe(true)
    expect(branches()).toContain('perkos/merged')
    expect(tidy).toHaveBeenCalledWith(expect.any(Number), true)
    expect(first!.tasks).toBe(1)
    expect(first!.compactedChanges).toBe(2)
    expect(first!.compactReportOnly).toBe(true)
    expect(compact).toHaveBeenCalledWith(state.now, true)
    expect(await housekeeping.run()).toBeUndefined()

    state.now += DAY + 1
    age(join(temp, 'perkos-update-old'), 4)
    const fresh = new Date(state.now)
    utimesSync(join(temp, 'perkos-merge-new'), fresh, fresh)
    const second = await housekeeping.run()
    expect(second).toMatchObject({ dryRun: false, tempFolders: 1 + KINDS.length, worktrees: 1, proofImages: 1, tasks: 1 })
    expect(log).toHaveBeenCalledWith('housekeeping.swept', expect.any(String), expect.objectContaining({ dryRun: false }))
    expect(compact).toHaveBeenLastCalledWith(state.now, false)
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

  it('keeps an image a board uses again, a redirected proof folder, and branches left to a finished project', async () => {
    const image = join(data, 'proof-images', `${'a'.repeat(64)}.png`)
    const keepBranch = vi.fn((_branch: string, folder: string) => folder === repo)
    const { housekeeping, state } = make({ keepBranch, keepProofImage: () => true })
    await housekeeping.run()
    state.now += DAY + 1
    expect(await housekeeping.run()).toMatchObject({ dryRun: false, proofImages: 0, branches: 0 })
    expect(existsSync(image)).toBe(true)
    expect(branches()).toContain('perkos/merged')
    expect(keepBranch).toHaveBeenCalledWith('perkos/merged', repo)

    const elsewhere = join(dir, 'elsewhere')
    renameSync(join(data, 'proof-images'), elsewhere)
    symlinkSync(elsewhere, join(data, 'proof-images'))
    const { housekeeping: redirected, state: later } = make({}, { now: state.now })
    later.now += DAY + 1
    expect(await redirected.run()).toMatchObject({ dryRun: false, proofImages: 0 })
    expect(existsSync(join(elsewhere, `${'a'.repeat(64)}.png`))).toBe(true)
  })

  it('only reports compaction on the first sweep after an update, on a computer that swept before', async () => {
    const compact = vi.fn(async () => 3)
    const { housekeeping, log, state } = make({ compact })
    writeFileSync(join(data, 'housekeeping.json'), JSON.stringify({ firstAt: state.now - 10 * DAY, lastAt: state.now - 2 * DAY }))
    const first = await housekeeping.run()
    expect(first).toMatchObject({ dryRun: false, compactedChanges: 3, compactReportOnly: true })
    expect(compact).toHaveBeenCalledWith(state.now, true)
    expect(log).toHaveBeenLastCalledWith('housekeeping.swept', expect.stringContaining('would compact 3'), expect.objectContaining({ compactReportOnly: true }))
    state.now += DAY + 1
    expect(await housekeeping.run()).toMatchObject({ dryRun: false, compactReportOnly: false })
    expect(compact).toHaveBeenLastCalledWith(state.now, false)
  })

  it.each(['selected', 'previous'])('skips pruning a repository with checkouts on an unavailable %s work folder', async selection => {
    const disk = join(dir, 'Other disk')
    const disconnected = disk + '-disconnected'
    mkdirSync(disk)
    const workFolder = new WorkFolder(data)
    workFolder.select(disk)
    const root = workFolder.worktreeRoots[0]!
    const task = join(root, 'project', 'task')
    sh(repo, 'worktree', 'add', '-q', '-b', 'perkos/external', task)
    sh(repo, 'worktree', 'add', '-q', '--detach', join(root, 'second-task'))
    writeFileSync(join(task, 'draft.txt'), 'unsaved')
    if (selection === 'previous') workFolder.select(null)
    renameSync(disk, disconnected)
    mkdirSync(disk)
    expect(workFolder.available(task)).toBe(false)

    const other = join(dir, 'other-repo')
    const otherDead = join(dir, 'other-dead')
    sh(dir, 'clone', '-q', repo, other)
    sh(other, 'worktree', 'add', '-q', '--detach', otherDead)
    rmSync(otherDead, { recursive: true })
    const linkedProject = join(dir, 'in-use')
    const { housekeeping, state, log } = make({ workFolder, repos: () => [linkedProject, other] })
    expect(await housekeeping.run()).toMatchObject({ dryRun: true, worktrees: 1 })
    log.mockClear()
    state.now += DAY + 1
    expect(await housekeeping.run()).toMatchObject({ dryRun: false, worktrees: 1 })
    expect(log.mock.calls.filter(([event]) => event === 'housekeeping.prune_skipped')).toEqual([
      ['housekeeping.prune_skipped', expect.stringContaining(root), { repo: linkedProject, root }],
    ])
    expect(sh(repo, 'worktree', 'list')).toContain(task)
    expect(sh(repo, 'worktree', 'list')).toContain(join(dir, 'dead'))
    expect(sh(other, 'worktree', 'list')).not.toContain(otherDead)

    rmSync(disk, { recursive: true })
    renameSync(disconnected, disk)
    state.now += DAY + 1
    expect(await housekeeping.run()).toMatchObject({ worktrees: 1 })
    expect(sh(task, 'status', '--porcelain')).toBe('?? draft.txt')
    expect(sh(repo, 'worktree', 'list')).not.toContain(join(dir, 'dead'))
  })

  it('keeps locked records on a retired disk while pruning stale records in the same repository', async () => {
    const disk = join(dir, 'Other disk')
    const disconnected = disk + '-disconnected'
    mkdirSync(disk)
    otherDisks.push(disk)
    const workFolder = new WorkFolder(data)
    workFolder.select(disk)
    const root = workFolder.worktreeRoots[0]!
    const older = join(root, 'project', 'older')
    const own = join(root, 'project', 'own-lock')
    const local = join(workFolder.defaultWorktreeRoot, 'project', 'local')
    sh(repo, 'worktree', 'add', '-q', '-b', 'perkos/older', older)
    sh(repo, 'worktree', 'add', '-q', '--detach', own)
    sh(repo, 'worktree', 'lock', '--reason', 'kept by hand', own)
    sh(repo, 'worktree', 'add', '-q', '--detach', local)
    writeFileSync(join(older, 'draft.txt'), 'unsaved')
    const locks = (): Record<string, string | undefined> => Object.fromEntries(sh(repo, 'worktree', 'list', '--porcelain').split('\n\n')
      .map(block => [block.split('\n')[0]!.slice('worktree '.length), /^locked ?(.*)$/m.exec(block)?.[1]]))
    const { housekeeping, state } = make({ workFolder })
    expect(await housekeeping.run()).toMatchObject({ dryRun: true, worktrees: 1 })
    expect(locks()).toMatchObject({ [older]: 'PerkOS work folder', [own]: 'kept by hand', [local]: undefined })

    workFolder.select(null)
    renameSync(disk, disconnected)
    mkdirSync(disk)
    expect(workFolder.worktreeRootAvailable(root)).toBe(false)
    state.now += DAY + 1
    expect(await housekeeping.run()).toMatchObject({ dryRun: false, worktrees: 1 })
    expect(sh(repo, 'worktree', 'list')).not.toContain(join(dir, 'dead'))
    expect(locks()).toMatchObject({ [older]: 'PerkOS work folder', [own]: 'kept by hand' })

    sh(repo, 'worktree', 'prune', '--expire', 'now')
    expect(locks()).toMatchObject({ [older]: 'PerkOS work folder', [own]: 'kept by hand' })

    rmSync(disk, { recursive: true })
    renameSync(disconnected, disk)
    expect(sh(older, 'status', '--porcelain')).toBe('?? draft.txt')
  })

  it('releases app-locked records of checkouts deleted by hand on a plugged-in disk, unless they hold staged work', async () => {
    const disk = join(dir, 'Other disk')
    mkdirSync(disk)
    otherDisks.push(disk)
    const workFolder = new WorkFolder(data)
    workFolder.select(disk)
    const root = workFolder.worktreeRoots[0]!
    const deleted = join(root, 'project', 'deleted')
    const staged = join(root, 'project', 'staged')
    const byHand = join(root, 'project', 'by-hand')
    sh(repo, 'worktree', 'add', '-q', '--lock', '--reason', 'PerkOS work folder', '-b', 'perkos/deleted', deleted)
    sh(repo, 'worktree', 'add', '-q', '--lock', '--reason', 'PerkOS work folder', '-b', 'perkos/staged', staged)
    sh(repo, 'worktree', 'add', '-q', '--lock', '--reason', 'kept by hand', '-b', 'perkos/by-hand', byHand)
    writeFileSync(join(staged, 'draft.txt'), 'staged')
    sh(staged, 'add', 'draft.txt')
    for (const path of [deleted, staged, byHand]) rmSync(path, { recursive: true })
    const { housekeeping, state, log } = make({ workFolder })
    expect(await housekeeping.run()).toMatchObject({ dryRun: true, worktrees: 3 })
    expect(sh(repo, 'worktree', 'list')).toContain(deleted)

    state.now += DAY + 1
    expect(await housekeeping.run()).toMatchObject({ dryRun: false, worktrees: 2 })
    const list = sh(repo, 'worktree', 'list')
    expect(list).not.toContain(deleted)
    expect(list).not.toContain(join(dir, 'dead'))
    expect(list).toContain(staged)
    expect(list).toContain(byHand)
    expect(branches()).not.toContain('perkos/deleted')
    expect(branches()).toEqual(expect.arrayContaining(['perkos/staged', 'perkos/by-hand']))
    expect(log.mock.calls.filter(([event]) => event === 'housekeeping.prune_skipped')).toEqual([])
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

  it('also sweeps everything old and closed in the work folder\'s temporary folder', async () => {
    const work = join(dir, '.perkos-tmp')
    mkdirSync(work)
    mkdirSync(join(work, 'vitest-old'))
    writeFileSync(join(work, 'npm-old.log'), 'x')
    mkdirSync(join(work, 'perkos-merge-group-open'))
    mkdirSync(join(work, 'fresh'))
    for (const name of ['vitest-old', 'npm-old.log', 'perkos-merge-group-open']) age(join(work, name), 4)
    const { housekeeping, state } = make({ workTemporaryFolder: () => work })
    expect((await housekeeping.run())!.tempFolders).toBe(1 + KINDS.length + 2)
    state.now += DAY + 1
    for (const name of ['vitest-old', 'npm-old.log']) age(join(work, name), 5)
    for (const fresh of [join(work, 'fresh'), join(temp, 'perkos-merge-new')]) utimesSync(fresh, new Date(state.now), new Date(state.now))
    expect((await housekeeping.run())!.tempFolders).toBe(1 + KINDS.length + 2)
    expect(existsSync(join(work, 'vitest-old'))).toBe(false)
    expect(existsSync(join(work, 'npm-old.log'))).toBe(false)
    expect(existsSync(join(work, 'perkos-merge-group-open'))).toBe(true)
    expect(existsSync(join(work, 'fresh'))).toBe(true)
    // In the system's temporary folder only the app's own folders go.
    expect(existsSync(join(temp, 'unrelated'))).toBe(true)
  })

  it('removes a task\'s abandoned temporary folder and keeps one a running step uses, however old', async () => {
    const storage = new WorkFolder(data)
    const work = storage.workTmp()
    const abandoned = storage.taskTmp('crashed-task')
    mkdirSync(join(abandoned, 'b-AbC123'))
    const busy = storage.taskTmp('running-task')
    const ageAll = (folder: string): void => {
      for (const path of [folder, ...readdirSync(folder, { recursive: true, encoding: 'utf8' }).map(name => join(folder, name))]) age(path, 5)
    }
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    let started!: (path: string) => void
    const stepMade = new Promise<string>(resolve => { started = resolve })
    const step = withTaskStep('running-task', 'build', () => storage.taskTmp('running-task'), async () => {
      started(tempRoot())
      await held
    })
    try {
      const stepFolder = await stepMade
      const state = { now: Date.now() }
      const { housekeeping } = make({ workTemporaryFolder: () => work }, state)
      for (const folder of [abandoned, busy]) ageAll(folder)
      await housekeeping.run()
      state.now += DAY + 1
      for (const folder of [abandoned, busy]) ageAll(folder)
      await housekeeping.run()
      expect(existsSync(abandoned)).toBe(false)
      expect(existsSync(stepFolder)).toBe(true)
      expect(readdirSync(work).filter(name => name.startsWith('perkos-task-cleanup-'))).toEqual([])
    } finally {
      release()
      await step
    }
    expect(existsSync(busy)).toBe(true)
  })

  it('keeps an old folder whose files changed recently, and gives the work folder\'s temporary folder three days', async () => {
    const work = join(dir, '.perkos-tmp')
    mkdirSync(join(work, 'mktemp-old', 'deep'), { recursive: true })
    writeFileSync(join(work, 'mktemp-old', 'deep', 'session.json'), 'x')
    mkdirSync(join(work, 'two-days'))
    mkdirSync(join(work, 'abandoned', 'deep'), { recursive: true })
    writeFileSync(join(work, 'abandoned', 'deep', 'old.json'), 'x')
    mkdirSync(join(temp, 'perkos-review-busy'))
    writeFileSync(join(temp, 'perkos-review-busy', 'index'), 'x')
    // Each folder is old by its own date; the files inside mktemp-old and perkos-review-busy changed minutes ago.
    for (const path of [join(work, 'mktemp-old'), join(work, 'mktemp-old', 'deep'), join(temp, 'perkos-review-busy')]) age(path, 9)
    age(join(work, 'two-days'), 1.5)
    for (const path of [join(work, 'abandoned'), join(work, 'abandoned', 'deep'), join(work, 'abandoned', 'deep', 'old.json')]) age(path, 9)
    const state = { now: Date.now() }
    const { housekeeping } = make({ workTemporaryFolder: () => work }, state)
    await housekeeping.run()
    state.now += DAY + 1
    age(join(work, 'two-days'), 1.5)
    // The files inside changed just now, by the housekeeping clock that moved a day on.
    for (const fresh of [join(work, 'mktemp-old', 'deep', 'session.json'), join(temp, 'perkos-review-busy', 'index')]) utimesSync(fresh, new Date(state.now), new Date(state.now))
    await housekeeping.run()
    expect(existsSync(join(work, 'mktemp-old', 'deep', 'session.json'))).toBe(true)
    expect(existsSync(join(temp, 'perkos-review-busy', 'index'))).toBe(true)
    expect(existsSync(join(work, 'two-days'))).toBe(true)
    expect(existsSync(join(work, 'abandoned'))).toBe(false)
  })

  it('never sweeps another program\'s files in a generic tmp folder, only the app\'s own old leftovers', async () => {
    // A work folder like ~/Library/Application Support: its `tmp` was made by earlier versions or belongs to another program.
    const support = join(dir, 'Application Support')
    const generic = join(support, 'tmp')
    mkdirSync(generic, { recursive: true })
    mkdirSync(join(generic, 'other-program-cache'))
    writeFileSync(join(generic, 'other-program.lock'), 'x')
    mkdirSync(join(generic, 'perkos-review-old'))
    for (const name of ['other-program-cache', 'other-program.lock', 'perkos-review-old']) age(join(generic, name), 9)
    // Even given as the work folder's temporary folder, a folder not named for the app is swept only for the app's own.
    for (const over of [{ legacyTemporaryFolders: () => [generic] }, { workTemporaryFolder: () => generic }]) {
      const state = { now: Date.now() }
      const { housekeeping } = make(over, state)
      await housekeeping.run()
      state.now += DAY + 1
      await housekeeping.run()
      expect(existsSync(join(generic, 'other-program-cache'))).toBe(true)
      expect(existsSync(join(generic, 'other-program.lock'))).toBe(true)
      expect(existsSync(join(generic, 'perkos-review-old'))).toBe(false)
      mkdirSync(join(generic, 'perkos-review-old'))
      age(join(generic, 'perkos-review-old'), 9)
      rmSync(join(data, 'housekeeping.json'), { force: true })
    }
  })

  it('leaves the work folder\'s temporary folder alone while its disk is missing', async () => {
    const { housekeeping } = make({ workTemporaryFolder: () => undefined })
    expect((await housekeeping.run())!.tempFolders).toBe(1 + KINDS.length)
  })

  it('does nothing while a build, review, merge check or merge runs', async () => {
    const { housekeeping, log, tidy } = make({ busy: () => true })
    expect(await housekeeping.run()).toBeUndefined()
    expect(log).not.toHaveBeenCalled()
    expect(tidy).not.toHaveBeenCalled()
    expect(existsSync(join(temp, 'perkos-update-old'))).toBe(true)
    expect(housekeeping.cleanUp()).toEqual({ status: 'running' })
    await vi.waitFor(() => expect(housekeeping.cleanupStatus()).toEqual({ status: 'busy', freedBytes: 0 }))
    expect(existsSync(join(temp, 'perkos-update-old'))).toBe(true)
  })

  it('runs manually on the same day as the report and measures the space freed', async () => {
    const diskChanged = vi.fn()
    const workFolder = new WorkFolder(data)
    const chosen = join(dir, 'chosen')
    mkdirSync(chosen)
    workFolder.select(chosen)
    const { housekeeping, tidy } = make({ diskChanged, workFolder })
    await housekeeping.run()
    const { stat: actualStat } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    vi.mocked(stat).mockImplementation(async (...args) => {
      const entry = await actualStat(...args)
      if (entry !== undefined && args[0] === workFolder.path) entry.dev = Number(entry.dev) + 1
      return entry
    })
    const volume = { type: 0, bsize: 4096, frsize: 4096, blocks: 1000, bfree: 100, bavail: 100, files: 0, ffree: 0 }
    vi.mocked(statfs)
      .mockResolvedValueOnce(volume).mockResolvedValueOnce(volume)
      .mockResolvedValueOnce({ ...volume, bavail: 125 }).mockResolvedValueOnce({ ...volume, bavail: 150 })
    expect(housekeeping.cleanUp()).toEqual({ status: 'running' })
    expect(housekeeping.cleanUp()).toEqual({ status: 'running' })
    await vi.waitFor(() => expect(housekeeping.cleanupStatus()).toEqual({ status: 'done', freedBytes: 75 * 4096 }))
    expect(vi.mocked(statfs).mock.calls).toEqual([[data], [workFolder.path], [data], [workFolder.path]])
    expect(existsSync(join(temp, 'perkos-update-old'))).toBe(false)
    expect(existsSync(join(temp, 'perkos-merge-new'))).toBe(true)
    expect(existsSync(join(temp, 'perkos-merge-group-open'))).toBe(true)
    expect(tidy).toHaveBeenCalledTimes(2)
    expect(tidy).toHaveBeenLastCalledWith(expect.any(Number), false)
    expect(diskChanged).toHaveBeenCalledOnce()
  })

  it('a manual run only reports compaction and leaves the daily schedule alone', async () => {
    const compact = vi.fn(async () => 4)
    const { housekeeping, log, state } = make({ compact })
    const report = join(data, 'housekeeping.json')
    const saved = { firstAt: state.now - 10 * DAY, compactFirstAt: state.now - 10 * DAY, lastAt: state.now - 60_000 }
    writeFileSync(report, JSON.stringify(saved))
    vi.mocked(statfs).mockResolvedValue({ type: 0, bsize: 4096, frsize: 4096, blocks: 1000, bfree: 100, bavail: 100, files: 0, ffree: 0 })
    expect(housekeeping.cleanUp()).toEqual({ status: 'running' })
    await vi.waitFor(() => expect(housekeeping.cleanupStatus()).toMatchObject({ status: 'done' }))
    expect(compact).toHaveBeenCalledOnce()
    expect(compact).toHaveBeenCalledWith(state.now, true)
    expect(existsSync(join(temp, 'perkos-update-old'))).toBe(false)
    expect(JSON.parse(readFileSync(report, 'utf8'))).toMatchObject({ ...saved, last: { dryRun: false, compactReportOnly: true, compactedChanges: 4 } })
    expect(log).toHaveBeenLastCalledWith('housekeeping.swept', expect.stringContaining('the daily pass compacts 4'), expect.objectContaining({ compactReportOnly: true }))
    state.now += DAY + 1
    expect(await housekeeping.run()).toMatchObject({ compactReportOnly: false })
    expect(compact).toHaveBeenLastCalledWith(state.now, false)
  })

  it('a manual run never prunes or removes checkouts on an unplugged work-folder disk', async () => {
    const disk = join(dir, 'Other disk')
    const disconnected = disk + '-disconnected'
    mkdirSync(disk)
    const workFolder = new WorkFolder(data)
    workFolder.select(disk)
    const root = workFolder.worktreeRoots[0]!
    const task = join(root, 'project', 'task')
    sh(repo, 'worktree', 'add', '-q', '-b', 'perkos/external', task)
    writeFileSync(join(task, 'draft.txt'), 'unsaved')
    renameSync(disk, disconnected)
    mkdirSync(disk)
    const { housekeeping, log } = make({ workFolder })
    vi.mocked(statfs).mockResolvedValue({ type: 0, bsize: 4096, frsize: 4096, blocks: 1000, bfree: 100, bavail: 100, files: 0, ffree: 0 })
    expect(housekeeping.cleanUp()).toEqual({ status: 'running' })
    await vi.waitFor(() => expect(housekeeping.cleanupStatus()).toMatchObject({ status: 'done' }))
    expect(log.mock.calls.filter(([event]) => event === 'housekeeping.prune_skipped')).toEqual([
      ['housekeeping.prune_skipped', expect.stringContaining(root), { repo, root }],
    ])
    expect(sh(repo, 'worktree', 'list')).toContain(task)
    expect(branches()).toContain('perkos/external')
    rmSync(disk, { recursive: true })
    renameSync(disconnected, disk)
    expect(sh(task, 'status', '--porcelain')).toBe('?? draft.txt')
  })

  it.each([false, true])('previews trash before deleting expired notes (existing housekeeping: %s)', async existing => {
    const vault = join(data, 'knowledge')
    const project = join(vault, 'Business', 'Renamed Project')
    const oldGlobal = join(vault, '.trash', 'Global', 'Old global note.md')
    const oldProject = join(vault, '.trash', 'Business', 'Former Name', 'Learned', 'Old project note.md')
    const oldScopeTrash = join(project, '.trash', 'Notes', 'Old scope note.md')
    const oldAttachment = join(project, '.trash', 'Notes', 'Old attachment.txt')
    const emptyFolder = join(project, '.trash', 'Former Category')
    const recent = join(dirname(oldProject), 'Recent note.md')
    const live = join(project, 'Live note.md')
    const outside = join(dir, 'Outside note.md')
    const expired = [oldGlobal, oldProject, oldScopeTrash, oldAttachment]
    const paths = [...expired, recent, live, outside]
    for (const path of paths) {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, 'Note body')
    }
    mkdirSync(join(emptyFolder, 'Subcategory'), { recursive: true })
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
    expect(existsSync(join(emptyFolder, 'Subcategory'))).toBe(true)
    expect(JSON.parse(readFileSync(report, 'utf8')).last).toMatchObject({ trashDryRun: true, trashFiles: 4 })

    state.now += DAY
    const { housekeeping: restarted } = make({ repos: () => [] }, state)
    expect(await restarted.run()).toMatchObject({ dryRun: false, trashDryRun: false, trashFiles: 4 })
    for (const path of expired) expect(existsSync(path)).toBe(false)
    expect(existsSync(dirname(oldGlobal))).toBe(false)
    expect(readdirSync(join(project, '.trash'))).toEqual([])
    for (const path of [recent, live, outside]) expect(readFileSync(path, 'utf8')).toBe('Note body')
  })

  it('previews and sweeps trash in the configured knowledge folder outside the data folder', async () => {
    const vault = join(dir, 'server', 'notes')
    const trash = join(vault, '.trash')
    const moved = join(trash, 'Global', 'Old note.md')
    const fallback = join(data, 'knowledge', '.trash', 'Global', 'Other note.md')
    for (const path of [moved, fallback]) {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, 'Note body')
    }

    const state = { now: Date.now() + 31 * DAY }
    const { housekeeping } = make({ repos: () => [], knowledgeDir: () => vault }, state)
    expect(await housekeeping.run()).toMatchObject({ trashDryRun: true, trashFiles: 1 })
    expect(readFileSync(moved, 'utf8')).toBe('Note body')

    state.now += DAY
    expect(await housekeeping.run()).toMatchObject({ trashDryRun: false, trashFiles: 1 })
    expect(readdirSync(trash)).toEqual([])
    expect(readFileSync(fallback, 'utf8')).toBe('Note body')
  })

  it('reports unreferenced sync objects on the first run and removes only those objects the next day', async () => {
    const orphan = syncObject('a')
    const base = syncObject('b')
    const received = syncObject('c')
    const discarded = syncObject('d')
    const sync = join(data, 'knowledge-sync')
    writeJson(join(sync, 'peers', 'offline-peer', 'project-kitchen.json'), {
      recipe: { id: 'recipe', path: 'Recipe.md', hash: base.hash },
    })
    writeJson(join(sync, 'reviews', 'scope.json'), {
      received: { received: { path: 'Received.md', hash: received.hash, changedAt: 123 } },
      discarded: { discarded: { id: 'discarded', path: 'Discarded.md', hash: discarded.hash } },
    })
    const { housekeeping, log, state } = make()
    expect(await housekeeping.run()).toMatchObject({ dryRun: true, syncObjectsDryRun: true, syncObjects: 1 })
    expect(log).toHaveBeenCalledWith('housekeeping.reported', expect.stringContaining('Would remove 1 old note versions from the sync cache'), expect.objectContaining({ syncObjects: 1 }))
    expect(existsSync(orphan.path)).toBe(true)

    state.now += DAY + 1
    expect(await housekeeping.run()).toMatchObject({ dryRun: false, syncObjectsDryRun: false, syncObjects: 1 })
    expect(existsSync(orphan.path)).toBe(false)
    for (const kept of [base, received, discarded]) expect(existsSync(kept.path), kept.hash).toBe(true)
  })

  it('previews sync object pruning on a computer that already ran housekeeping', async () => {
    const { housekeeping, log, state } = make()
    const firstAt = state.now - 2 * DAY
    writeJson(join(data, 'housekeeping.json'), { firstAt, lastAt: firstAt, last: { trashFiles: 0 } })
    const orphan = syncObject('a')

    expect(await housekeeping.run()).toMatchObject({ dryRun: false, syncObjectsDryRun: true, syncObjects: 1 })
    expect(log).toHaveBeenCalledWith('housekeeping.swept', expect.stringContaining('Would remove 1 old note versions from the sync cache'), expect.any(Object))
    expect(existsSync(orphan.path)).toBe(true)
    state.now += DAY + 1
    expect(await housekeeping.run()).toMatchObject({ syncObjectsDryRun: false, syncObjects: 1 })
    expect(existsSync(orphan.path)).toBe(false)
  })

  it('a manual run previews sync object pruning first, then removes on the next manual run', async () => {
    const { housekeeping, state } = make()
    const report = join(data, 'housekeeping.json')
    writeJson(report, { firstAt: state.now - 10 * DAY, lastAt: state.now - 60_000, last: { trashFiles: 0 } })
    const orphan = syncObject('a')
    vi.mocked(statfs).mockResolvedValue({ type: 0, bsize: 4096, frsize: 4096, blocks: 1000, bfree: 100, bavail: 100, files: 0, ffree: 0 })

    expect(housekeeping.cleanUp()).toEqual({ status: 'running' })
    await vi.waitFor(() => expect(housekeeping.cleanupStatus()).toMatchObject({ status: 'done' }))
    expect(JSON.parse(readFileSync(report, 'utf8')).last).toMatchObject({ dryRun: false, syncObjectsDryRun: true, syncObjects: 1 })
    expect(existsSync(orphan.path)).toBe(true)

    expect(housekeeping.cleanUp()).toEqual({ status: 'running' })
    await vi.waitFor(() => expect(housekeeping.cleanupStatus()).toMatchObject({ status: 'done' }))
    expect(JSON.parse(readFileSync(report, 'utf8')).last).toMatchObject({ syncObjectsDryRun: false, syncObjects: 1 })
    expect(existsSync(orphan.path)).toBe(false)
  })

  it('journals a sync prune that cannot read its references, keeps every object, and still only reports on the next pass', async () => {
    const { housekeeping, log, state } = make()
    const report = join(data, 'housekeeping.json')
    writeJson(report, { firstAt: state.now - 2 * DAY, lastAt: state.now - 2 * DAY, last: { trashFiles: 0 } })
    const orphan = syncObject('a')
    const peer = join(data, 'knowledge-sync', 'peers', 'peer')
    mkdirSync(peer, { recursive: true })
    writeFileSync(join(peer, 'scope.json'), '{ half written')

    const failed = await housekeeping.run()
    expect(failed).toMatchObject({ dryRun: false, syncObjectsDryRun: true, proofImages: 1, tasks: 1 })
    expect(failed).not.toHaveProperty('syncObjects')
    expect(log).toHaveBeenCalledWith('housekeeping.sync_prune_skipped', expect.any(String), { reason: expect.stringContaining('JSON') })
    expect(log).toHaveBeenCalledWith('housekeeping.swept', expect.stringContaining('Skipped the sync cache'), expect.not.objectContaining({ syncObjects: expect.anything() }))
    expect(JSON.parse(readFileSync(report, 'utf8')).last).not.toHaveProperty('syncObjects')
    expect(existsSync(orphan.path)).toBe(true)

    rmSync(join(peer, 'scope.json'))
    state.now += DAY + 1
    expect(await housekeeping.run()).toMatchObject({ syncObjectsDryRun: true, syncObjects: 1 })
    expect(existsSync(orphan.path)).toBe(true)
    state.now += DAY + 1
    expect(await housekeeping.run()).toMatchObject({ syncObjectsDryRun: false, syncObjects: 1 })
    expect(existsSync(orphan.path)).toBe(false)
  })

  it('prunes the sync folder it is given, beside a knowledge folder outside the data folder', async () => {
    const elsewhere = join(dir, 'server', 'knowledge-sync')
    const hash = 'e'.repeat(64)
    const moved = join(elsewhere, 'objects', 'ee', hash)
    mkdirSync(dirname(moved), { recursive: true })
    writeFileSync(moved, 'Cached note text')
    const untouched = syncObject('a')
    const { housekeeping, state } = make({ knowledgeSyncDir: () => elsewhere })
    expect(await housekeeping.run()).toMatchObject({ syncObjectsDryRun: true, syncObjects: 1 })
    state.now += DAY + 1
    expect(await housekeeping.run()).toMatchObject({ syncObjectsDryRun: false, syncObjects: 1 })
    expect(existsSync(moved)).toBe(false)
    expect(existsSync(untouched.path)).toBe(true)
  })

  it('keeps a newly trashed note whose contents were last edited 60 days ago', async () => {
    const vault = join(data, 'knowledge')
    const live = join(vault, 'Global', 'Old note.md')
    const trashed = join(vault, '.trash', 'Global', 'Old note.md')
    mkdirSync(dirname(live), { recursive: true })
    mkdirSync(dirname(trashed), { recursive: true })
    writeFileSync(live, 'Keep for undo')
    age(live, 60)
    const beforeRename = statSync(live)
    await delay(1_100)
    renameSync(live, trashed)
    const afterRename = statSync(trashed)

    const { housekeeping, state } = make({ repos: () => [] })
    expect(afterRename.mtimeMs).toBe(beforeRename.mtimeMs)
    expect(afterRename.mtimeMs).toBeLessThan(state.now - 59 * DAY)
    expect(afterRename.ctimeMs).toBeGreaterThan(beforeRename.ctimeMs)
    await housekeeping.run()
    // The pre-rename ctime is already expired at this sweep; the rename ctime is still within retention.
    state.now = Math.floor(afterRename.ctimeMs + 30 * DAY) - 1
    expect(state.now - 30 * DAY).toBeGreaterThan(beforeRename.ctimeMs)
    expect(await housekeeping.run()).toMatchObject({ trashDryRun: false, trashFiles: 0 })
    expect(readFileSync(trashed, 'utf8')).toBe('Keep for undo')

    state.now += DAY
    expect(await housekeeping.run()).toMatchObject({ trashDryRun: false, trashFiles: 1 })
    expect(existsSync(trashed)).toBe(false)
    expect(readdirSync(join(vault, '.trash'))).toEqual([])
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

it('counts disk use across available work-folder roots even when the selected disk is unplugged', async () => {
  const workFolder = new WorkFolder(data)
  const makeRoot = (disk: string): { root: string; bytes: number } => {
    mkdirSync(disk)
    workFolder.select(disk)
    const root = workFolder.worktreeRoots[0]!
    const project = join(root, 'project')
    const task = join(project, 'task')
    const payload = join(task, 'payload')
    mkdirSync(task, { recursive: true })
    writeFileSync(payload, Buffer.alloc(32 * 1024, 1))
    const bytes = [root, project, task, payload].reduce((total, path) => total + lstatSync(path).blocks * 512, 0)
    return { root, bytes }
  }
  const previous = makeRoot(join(dir, 'earlier disk'))
  const chosen = join(dir, 'chosen disk')
  const selected = makeRoot(chosen)
  expect((await readDiskUsage(data, temp)).worktreesBytes).toBe(previous.bytes + selected.bytes)

  renameSync(chosen, chosen + '-disconnected')
  mkdirSync(selected.root, { recursive: true })
  writeFileSync(join(selected.root, 'replacement'), Buffer.alloc(64 * 1024, 1))
  expect(workFolder.available(previous.root)).toBe(false)
  expect((await readDiskUsage(data, temp)).worktreesBytes).toBe(previous.bytes)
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
