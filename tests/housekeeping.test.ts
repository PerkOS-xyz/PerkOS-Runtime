import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
  mkdirSync(join(temp, 'unrelated'))
  for (const name of ['perkos-update-old', 'perkos-merge-group-open', 'unrelated']) age(join(temp, name), 2)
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

describe('housekeeping', () => {
  it('only reports on its first run, then removes the next day', async () => {
    const { housekeeping, log, tidy, state } = make()
    const first = await housekeeping.run()
    expect(first).toMatchObject({ dryRun: true, tempFolders: 1, worktrees: 1, proofImages: 1 })
    expect(first!.branches).toBe(1)
    expect(log).toHaveBeenCalledWith('housekeeping.reported', expect.any(String), expect.objectContaining({ dryRun: true }))
    expect(existsSync(join(temp, 'perkos-update-old'))).toBe(true)
    expect(branches()).toContain('perkos/merged')
    expect(tidy).not.toHaveBeenCalled()
    expect(await housekeeping.run()).toBeUndefined()

    state.now += DAY + 1
    age(join(temp, 'perkos-update-old'), 4)
    const fresh = new Date(state.now)
    utimesSync(join(temp, 'perkos-merge-new'), fresh, fresh)
    const second = await housekeeping.run()
    expect(second).toMatchObject({ dryRun: false, tempFolders: 1, worktrees: 1, proofImages: 1, tasks: 1 })
    expect(log).toHaveBeenCalledWith('housekeeping.swept', expect.any(String), expect.objectContaining({ dryRun: false }))
    expect(existsSync(join(temp, 'perkos-update-old'))).toBe(false)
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
})
