import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Log } from '../src/main/core/log'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { checkGroup, groupCovers, mergeChain } from '../src/main/core/merge-group'
import * as shell from '../src/main/core/shell'

let repo: string
let base: string

const sh = (...args: string[]) => execFileSync('git', args, {
  cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
}).trim()

function commitFile(file: string, contents: string) {
  writeFileSync(join(repo, file), contents)
  sh('add', '--', file)
  sh('commit', '-qm', 'Update ' + file)
  return sh('rev-parse', 'HEAD')
}

function branch(name: string, file = name, contents = name) {
  sh('switch', '-qc', name, base)
  const head = commitFile(file, contents + '\n')
  sh('switch', '-q', 'main')
  return head
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'perkos-test-merge-group-'))
  sh('init', '-qb', 'main')
  sh('config', 'user.name', 'Test')
  sh('config', 'user.email', 'test@example.com')
  base = commitFile('shared', 'base\n')
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(repo, { recursive: true, force: true })
})

it('builds the same ordered merge tree as Git without changing the checkout or refs', async () => {
  const heads = ['one', 'two', 'three'].map(name => branch(name))
  const refs = sh('show-ref')
  const worktrees = sh('worktree', 'list', '--porcelain')

  const chain = await mergeChain(repo, base, heads)
  expect(chain?.heads).toEqual(heads)
  expect(sh('rev-parse', 'HEAD')).toBe(base)
  expect(sh('symbolic-ref', 'HEAD')).toBe('refs/heads/main')
  expect(sh('status', '--porcelain')).toBe('')
  expect(sh('show-ref')).toBe(refs)
  expect(sh('worktree', 'list', '--porcelain')).toBe(worktrees)
  expect(sh('rev-parse', chain!.commit + '^{tree}')).toBe(chain?.tree)

  let commit = chain!.commit
  for (const head of [...heads].reverse()) {
    expect(sh('rev-parse', commit + '^2')).toBe(head)
    commit = sh('rev-parse', commit + '^1')
  }
  expect(commit).toBe(base)
  for (const head of heads) sh('merge', '--no-ff', '--no-edit', head)
  expect(chain?.tree).toBe(sh('rev-parse', 'HEAD^{tree}'))
})

it.each(['conflict', 'missing'])('can skip a %s head and continue merging', async kind => {
  const first = branch('first', 'shared', 'first edit')
  const skipped = kind === 'conflict' ? branch('conflict', 'shared', 'other edit') : 'missing-head'
  const last = branch('last')
  const heads = [first, skipped, last]
  expect(await mergeChain(repo, base, heads)).toBeUndefined()

  const onConflict = vi.fn()
  const chain = await mergeChain(repo, base, heads, { skipConflicts: true, onConflict })
  if (kind === 'conflict') expect(onConflict).toHaveBeenCalledExactlyOnceWith(skipped, ['shared'])
  else expect(onConflict).not.toHaveBeenCalled()
  expect(chain?.heads).toEqual([first, last])
  expect(sh('ls-tree', '--name-only', chain!.tree)).toBe('last\nshared')
  expect(sh('show', chain!.tree + ':shared')).toBe('first edit')
})

it('returns the base and its tree when the head is already contained', async () => {
  const previous = base
  base = commitFile('another', 'another\n')
  expect(await mergeChain(repo, base, [previous])).toEqual({
    commit: base,
    tree: sh('rev-parse', 'HEAD^{tree}'),
    heads: [],
  })
})

it('covers the next head while the remaining merges reproduce the checked tree', async () => {
  const a = branch('a')
  const b = branch('b')
  const c = branch('c')
  const group = (await mergeChain(repo, base, [a, b, c]))!
  const outside = branch('outside')

  expect(await groupCovers(repo, group, base, a)).toBe(true)
  expect(await groupCovers(repo, group, base, b)).toBe(false)
  expect(await groupCovers(repo, group, base, outside)).toBe(false)

  sh('merge', '--no-ff', '--no-edit', a)
  const afterA = sh('rev-parse', 'HEAD')
  expect(await groupCovers(repo, group, afterA, b)).toBe(true)
  expect(await groupCovers(repo, group, afterA, a)).toBe(false)

  sh('merge', '--no-ff', '--no-edit', b)
  expect(await groupCovers(repo, group, sh('rev-parse', 'HEAD'), c)).toBe(true)

  const changed = commitFile('extra', 'extra\n')
  for (const head of group.heads) {
    expect(await groupCovers(repo, group, changed, head)).toBe(false)
  }
})

it('returns false when Git cannot read the base or an earlier head', async () => {
  const a = branch('a')
  const b = branch('b')
  const group = (await mergeChain(repo, base, [a, b]))!

  expect(await groupCovers(repo, group, 'missing-base', a)).toBe(false)
  expect(await groupCovers(repo, { ...group, heads: ['missing-head', b] }, base, b)).toBe(false)
})

it.each([
  { outcome: 'passes', code: 0, change: undefined, passed: true },
  { outcome: 'fails', code: 1, change: undefined, passed: false },
  { outcome: 'leaves an unstaged change', code: 0, change: 'unstaged', passed: false },
  { outcome: 'leaves a staged change', code: 0, change: 'staged', passed: false },
])('checks the combined tree once and cleans up when the check $outcome', async ({ code, change, passed }) => {
  const chain = (await mergeChain(repo, base, [branch('first'), branch('second')]))!
  const worktrees = sh('worktree', 'list', '--porcelain')
  const checked: { folder: string; tree: string }[] = []
  const run = vi.spyOn(shell, 'runShell').mockImplementation(async ({ cwd }) => {
    const gitAt = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
    checked.push({ folder: cwd, tree: gitAt('rev-parse', 'HEAD^{tree}') })
    if (change) writeFileSync(join(cwd, 'shared'), 'changed by check\n')
    if (change === 'staged') gitAt('add', 'shared')
    return { code, signal: null, timedOut: false, output: 'Tests  3 passed (3)' }
  })

  const write = vi.fn<Log['write']>()
  const onExecution = vi.fn()
  expect(await checkGroup({
    folder: repo, projectRoot: repo, base, chain, checks: [{ label: 'Check', command: 'npm run check' }],
    full: true, turn: { code: 'GROUP-1', log: { write } as unknown as Log }, onExecution,
  })).toBe(passed)
  expect(run).toHaveBeenCalledTimes(1)
  expect(onExecution).toHaveBeenCalledOnce()
  expect(onExecution).toHaveBeenCalledWith(expect.objectContaining({ command: 'npm run check' }),
    expect.objectContaining({ exitCode: code, testTotals: 'Tests  3 passed (3)' }))
  expect(checked).toEqual([{ folder: expect.stringContaining('/perkos-merge-group-'), tree: chain.tree }])
  expect(sh('worktree', 'list', '--porcelain')).toBe(worktrees)
  expect(existsSync(checked[0]!.folder)).toBe(false)
  expect(write).toHaveBeenCalledWith('info', 'merge.temp_removed', {
    data: { path: checked[0]!.folder, bytes: expect.any(Number) },
  })
})
