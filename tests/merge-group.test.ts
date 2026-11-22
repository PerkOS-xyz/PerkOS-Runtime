import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { mergeChain } from '../src/main/core/merge-group'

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
  repo = mkdtempSync(join(tmpdir(), 'perkos-merge-group-'))
  sh('init', '-qb', 'main')
  sh('config', 'user.name', 'Test')
  sh('config', 'user.email', 'test@example.com')
  base = commitFile('shared', 'base\n')
})

afterEach(() => rmSync(repo, { recursive: true, force: true }))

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

  const chain = await mergeChain(repo, base, heads, { skipConflicts: true })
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
