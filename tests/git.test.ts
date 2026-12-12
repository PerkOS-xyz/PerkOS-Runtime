import { execFileSync } from 'node:child_process'
import { readFileSync, cpSync, existsSync, chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { CommitSecretError, git, gitAdvanceCheckedMain, gitBranch, gitCommit, gitDiff, gitFinishMerge, gitMergeBase, gitPull, gitPush, gitRecordTaskWork, githubRepo, gitStatus, gitWorkDiff, parseStatus } from '../src/main/core/git'
import * as projectEnv from '../src/main/core/project-env'
import { journalPerformance, MINUTE_MS } from '../src/main/core/perf'
import * as perf from '../src/main/core/perf'
import { SHOT_MANIFEST } from '../src/main/core/proof-manifest'
import { runShots } from '../src/main/core/proof'
import * as shell from '../src/main/core/shell'

import { scratchPush } from './scratch-push'

vi.mock('node:timers/promises', async importOriginal => {
  const timers = await importOriginal<typeof import('node:timers/promises')>()
  return { ...timers, setTimeout: vi.fn(timers.setTimeout) }
})

let seed: string
let dir: string
let origin: string
let repo: string

const sh = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' })

beforeAll(() => {
  seed = mkdtempSync(join(tmpdir(), 'perkos-git-seed-'))
  const origin = join(seed, 'origin.git')
  const repo = join(seed, 'cafe-site')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  execFileSync('git', ['clone', '-q', origin, repo], { stdio: 'ignore' })
  sh(repo, 'config', 'user.name', 'Test Person')
  sh(repo, 'config', 'user.email', 'person@example.com')
  sh(repo, 'switch', '-q', '-c', 'main')
  writeFileSync(join(repo, 'README.md'), '# Cafe site\n')
  sh(repo, 'add', '-A')
  sh(repo, 'commit', '-q', '-m', 'Start')
  sh(repo, 'push', '-q', '-u', 'origin', 'main')
  sh(repo, 'remote', 'set-head', 'origin', 'main')
})

afterAll(() => {
  if (seed) rmSync(seed, { recursive: true, force: true })
})

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'perkos-git-'))
  origin = join(dir, 'origin.git')
  repo = join(dir, 'cafe-site')
  // Give each test its own worktrees, config, and remote refs.
  cpSync(seed, dir, { recursive: true })
  sh(repo, 'remote', 'set-url', 'origin', origin)
})

afterEach(() => {
  vi.mocked(delay).mockReset()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

describe('reading git', () => {
  it('shares concurrent resolutions, counts memory hits, and expires externally movable refs', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] })
    const write = vi.fn()
    const stop = journalPerformance({ write })
    const read = () => git(repo, ['rev-parse', 'HEAD'])
    try {
      const head = sh(repo, 'rev-parse', 'HEAD')
      expect((await Promise.all([read(), read(), read()])).map(result => result.stdout)).toEqual([head, head, head])
      expect((await read()).stdout).toBe(head)
      sh(repo, 'commit', '--allow-empty', '-qm', 'External commit')
      vi.advanceTimersByTime(MINUTE_MS)
      const counters = write.mock.calls.find(([, event]) => event === 'perf.counters')?.[2]?.data
      expect(counters?.['git.rev-parse']?.count).toBe(1)
      expect(counters?.['git.rev-parse.cache-hit']?.count).toBe(1)
      expect((await read()).stdout).toBe(sh(repo, 'rev-parse', 'HEAD'))
    } finally {
      stop()
      vi.useRealTimers()
    }
  })

  it('invalidates shared refs after app commits, fetches, merges, checkouts and worktree changes, and keeps full IDs', async () => {
    const worktree = join(dir, 'linked')
    sh(repo, 'worktree', 'add', '-qb', 'task', worktree)
    const start = sh(repo, 'rev-parse', 'HEAD').trim()
    const read = async (folder: string, ref: string) => (await git(folder, ['rev-parse', '--verify', ref])).stdout.trim()
    const move = async (folder: string, ...args: string[]) => {
      expect(await git(folder, args)).toMatchObject({ code: 0 })
    }
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] })
    const write = vi.fn()
    const stop = journalPerformance({ write })
    try {
      expect(await read(worktree, start)).toBe(start)
      expect(await read(repo, 'refs/heads/task')).toBe(start)
      await move(worktree, 'commit', '--allow-empty', '-m', 'Task commit')
      const task = sh(worktree, 'rev-parse', 'HEAD').trim()
      expect(await read(repo, 'refs/heads/task')).toBe(task)

      expect(await read(worktree, 'refs/remotes/origin/main')).toBe(start)
      const other = join(dir, 'other')
      sh(dir, 'clone', '-q', origin, other)
      sh(other, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'Remote commit')
      sh(other, 'push', '-q', 'origin', 'main')
      await move(repo, 'fetch', 'origin')
      const remote = sh(other, 'rev-parse', 'HEAD').trim()
      expect(await read(worktree, 'refs/remotes/origin/main')).toBe(remote)

      expect(await read(repo, 'HEAD')).toBe(start)
      await move(repo, 'merge', '--ff-only', 'refs/remotes/origin/main')
      expect(await read(repo, 'HEAD')).toBe(remote)
      await move(repo, 'checkout', '--detach', start)
      expect(await read(repo, 'HEAD')).toBe(start)

      const extra = join(dir, 'extra')
      expect(await read(worktree, 'refs/heads/main')).toBe(remote)
      sh(repo, 'update-ref', 'refs/heads/main', start, remote)
      await move(repo, 'worktree', 'add', '--detach', extra, 'main')
      expect(await read(worktree, 'refs/heads/main')).toBe(start)
      expect(await read(worktree, 'refs/remotes/origin/main')).toBe(remote)
      sh(repo, 'update-ref', 'refs/remotes/origin/main', start, remote)
      await move(repo, 'worktree', 'remove', extra)
      expect(await read(worktree, 'refs/remotes/origin/main')).toBe(start)

      vi.advanceTimersByTime(MINUTE_MS)
      write.mockClear()
      expect(await read(worktree, start)).toBe(start)
      vi.advanceTimersByTime(MINUTE_MS)
      const counters = write.mock.calls.find(([, event]) => event === 'perf.counters')?.[2]?.data
      expect(counters?.['git.rev-parse']).toBeUndefined()
      expect(counters?.['git.rev-parse.cache-hit']?.count).toBe(1)
    } finally {
      stop()
      vi.useRealTimers()
    }
  })

  it('reuses config lookups until the shared config changes or 60 seconds pass', async () => {
    const other = join(dir, 'linked')
    sh(repo, 'worktree', 'add', '-qb', 'other', other)
    sh(repo, 'config', 'test.value', 'before')
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] })
    const write = vi.fn()
    const stop = journalPerformance({ write })
    const read = () => git(other, ['config', '--get', 'test.value'])
    const countLookups = () => {
      vi.advanceTimersByTime(MINUTE_MS)
      const counters = write.mock.calls.findLast(([, event]) => event === 'perf.counters')?.[2]?.data
      write.mockClear()
      return [counters?.['git.config.lookup']?.count, counters?.['git.config']?.count]
    }
    try {
      const [first, status] = await Promise.all([read(), git(other, ['status', '--porcelain'])])
      expect(first).toMatchObject({ code: 0, stdout: 'before\n' })
      expect(status.code).toBe(0)
      expect(await read()).toMatchObject({ code: 0, stdout: 'before\n' })
      expect(countLookups()).toEqual([1, 1])
      expect(await read()).toMatchObject({ code: 0, stdout: 'before\n' })
      sh(repo, 'config', 'test.value', 'after')
      expect(await read()).toMatchObject({ code: 0, stdout: 'after\n' })
      expect(await read()).toMatchObject({ code: 0, stdout: 'after\n' })
      expect(countLookups()).toEqual([2, 2])
    } finally {
      stop()
      vi.useRealTimers()
    }
  })

  it('reads changes to an included config while the local config is unchanged', async () => {
    const included = join(dir, 'included')
    writeFileSync(included, '[test]\n\tvalue = before\n')
    sh(repo, 'config', 'include.path', included)
    const read = () => git(repo, ['config', '--get', 'test.value'])
    expect(await read()).toMatchObject({ code: 0, stdout: 'before\n' })
    writeFileSync(included, '[test]\n\tvalue = after\n')
    expect(await read()).toMatchObject({ code: 0, stdout: 'after\n' })
  })

  it('lets review read past the display cap without losing the tail', async () => {
    writeFileSync(join(repo, 'large.css'), 'color: red;\n'.repeat(20000) + 'last-rule\n')
    expect(await gitDiff(repo)).toContain('the rest is too long to show here')
    const full = await gitDiff(repo, undefined, 'HEAD', Infinity)
    expect(full).toContain('+last-rule\n')
    expect(full).not.toContain('the rest is too long to show here')
  })

  it('reads the whole work diff with Infinity and cuts it by default', async () => {
    const change = 'x'.repeat(250_000)
    writeFileSync(join(repo, 'README.md'), `${change}\n`)
    writeFileSync(join(repo, 'menu.md'), '- Soup\n')
    const whole = await gitWorkDiff(repo, Infinity)
    expect(whole).toContain(`+${change}\n`)
    expect(whole).toContain('+- Soup\n')
    expect(await gitWorkDiff(repo)).toBe(`${whole.slice(0, 200_000)}\n… (the rest is too long to show here)\n`)
  })

  it('requires a work base with Infinity and falls back to HEAD by default', async () => {
    sh(repo, 'config', 'branch.main.perkos-base', 'missing-base')
    writeFileSync(join(repo, 'README.md'), '# Committed change\n')
    sh(repo, 'commit', '-qam', 'Change the readme')
    await expect(gitWorkDiff(repo, Infinity)).rejects.toThrow('Waiting for you: diff: the change could not be read for review')
    expect(await gitWorkDiff(repo)).toBe('')
  })

  it('rejects a failed tracked diff command with Infinity', async () => {
    await expect(gitDiff(repo, undefined, 'missing-ref', Infinity)).rejects.toThrow('Waiting for you: diff: the change could not be read for review')
    expect(await gitDiff(repo, undefined, 'missing-ref')).toBe('')
  })

  it('reads the branch line and every kind of change', () => {
    const parsed = parseStatus('## feat/menu...origin/feat/menu [ahead 2, behind 1]\0 M src/app.ts\0A  menu.md\0R  new.md\0old.md\0?? notes/today.md\0UU conflict.txt\0')
    expect(parsed).toMatchObject({ branch: 'feat/menu', upstream: 'origin/feat/menu', ahead: 2, behind: 1 })
    expect(parsed.files).toEqual([
      { path: 'src/app.ts', status: 'modified', staged: false },
      { path: 'menu.md', status: 'added', staged: true },
      { path: 'new.md', oldPath: 'old.md', status: 'renamed', staged: true },
      { path: 'notes/today.md', status: 'untracked', staged: false },
      { path: 'conflict.txt', status: 'conflict', staged: true },
    ])
    expect(parseStatus('## main\0').branch).toBe('main')
    expect(githubRepo('git@github.com:PerkOS-xyz/PerkOS-Runtime.git')).toBe('PerkOS-xyz/PerkOS-Runtime')
    expect(githubRepo('https://github.com/PerkOS-xyz/PerkOS-Runtime')).toBe('PerkOS-xyz/PerkOS-Runtime')
    for (const url of ['https://gitlab.com/someone/app.git', '/tmp/github.com/owner/repo.git', 'https://evilgithub.com/a/b', 'https://evil.test/github.com/a/b', 'https://github.com.evil.test/a/b', 'https://github.com@evil.test/a/b']) expect(githubRepo(url)).toBeUndefined()
  })

  it('says when a folder is not a repository', async () => {
    const plain = join(dir, 'plain')
    mkdirSync(plain)
    // Apply the fixture's discovery boundary after Git's environment isolation.
    const { projectEnvironment } = projectEnv
    const ceiling = realpathSync(dir)
    const environment = vi.spyOn(projectEnv, 'projectEnvironment').mockImplementation(source => ({
      ...projectEnvironment(source),
      GIT_CEILING_DIRECTORIES: ceiling,
    }))
    try {
      expect(await gitStatus(plain)).toEqual({ repo: false, ahead: 0, behind: 0, files: [] })
    } finally {
      environment.mockRestore()
    }
    await expect(gitStatus(join(dir, 'missing'))).rejects.toThrow(/folder is gone/)
  })
})

describe('a branch, a commit and a push, each the person\'s click', () => {
  // The retry cases start real Git transport processes, so give them 15 seconds under load.
  it.each([
    ['fetch', 'error: unable to update local ref', 2, 3, [100, 200]],
    ['push', 'remote: error: cannot lock ref', 3, 4, [100, 200, 400]],
    ['push', 'remote: error: cannot lock ref', 4, 4, [100, 200, 400]],
    ['push', 'fatal: unable to access https://github.com/test/cafe.git/: Could not resolve host: github.com', 3, 4, [500, 1_000, 2_000]],
  ])('retries %s after %s (%i failures)', async (command, output, failures, attempts, pauses) => {
    const backoff = vi.mocked(delay).mockResolvedValue(undefined)
    sh(repo, 'switch', '-qc', 'topic')
    sh(repo, 'remote', 'set-url', 'origin', 'https://github.com/test/cafe.git')
    scratchPush(dir, origin)
    const wrapper = join(dir, 'transport', 'git.cjs')
    const count = join(dir, 'attempts')
    const fail = `
if (args.includes(${JSON.stringify(command)})) {
  const file = ${JSON.stringify(count)};
  const attempt = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) + 1 : 1;
  fs.writeFileSync(file, String(attempt));
  if (attempt <= ${failures}) {
    process.stderr.write(${JSON.stringify(output)});
    process.exit(1);
  }
}
`
    writeFileSync(wrapper, readFileSync(wrapper, 'utf8').replace('try { process.stdout', fail + 'try { process.stdout'))
    if (command === 'fetch') {
      expect(await git(repo, ['fetch', 'origin'])).toMatchObject({ code: 0 })
    } else {
      const pushed = gitPush(repo, { github: 'test/cafe', branch: 'topic' })
      if (failures === attempts) await expect(pushed).rejects.toThrow(/cannot lock ref/i)
      else await expect(pushed).resolves.toMatchObject({ branch: 'topic' })
    }
    expect(readFileSync(count, 'utf8')).toBe(String(attempts))
    expect(backoff.mock.calls.map(([ms]) => ms)).toEqual(pauses)
  }, 15_000)

  it.each([
    ['', 'Git could not push. Check that this computer can reach the repository.'],
    ['error: failed to push some refs\n ! [remote rejected] HEAD -> topic (protected branch)', 'GitHub refused the push: protected branch'],
  ])('reports a failed push without its destination header (%s)', async (output, message) => {
    sh(repo, 'switch', '-qc', 'topic')
    scratchPush(dir, origin)
    const wrapper = join(dir, 'transport', 'git.cjs')
    const refusal = `To https://github.com/test/cafe.git\n${output}\n`
    writeFileSync(wrapper, readFileSync(wrapper, 'utf8').replace('try { process.stdout', `if (args.includes('push')) { process.stderr.write(${JSON.stringify(refusal)}); process.exit(1); }\ntry { process.stdout`))
    await expect(gitPush(repo, { github: 'test/cafe', branch: 'topic' })).rejects.toThrow(message)
  })

  it('does not commit a changed index under a reviewed tree', async () => {
    sh(repo, 'switch', '-qc', 'topic')
    const start = sh(repo, 'rev-parse', 'HEAD').trim()
    writeFileSync(join(repo, 'README.md'), 'Reviewed delivery\n')
    sh(repo, 'add', '-A')
    const reviewedTree = sh(repo, 'write-tree').trim()
    writeFileSync(join(repo, 'README.md'), 'Replacement delivery\n')
    await expect(gitCommit(repo, 'Approve the delivery', undefined, reviewedTree)).rejects.toThrow('The staged files changed after Review.')
    expect(sh(repo, 'rev-parse', 'HEAD').trim()).toBe(start)
    expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('Replacement delivery\n')
    const replacementTree = sh(repo, 'write-tree').trim()
    await gitCommit(repo, 'Approve the replacement', undefined, replacementTree)
    expect(sh(repo, 'rev-parse', 'HEAD^{tree}').trim()).toBe(replacementTree)
    expect(sh(repo, 'rev-parse', 'main').trim()).toBe(start)
  })

  it.each(['index', 'branch', 'detached HEAD', 'parent', 'first parent', 'missing hook'] as const)(
    'protects the local exact Review commit against a change in %s', async changed => {
      const worktree = join(dir, 'review-copy')
      sh(repo, 'worktree', 'add', '-qb', 'review', worktree)
      const parent = sh(worktree, 'rev-parse', 'HEAD').trim()
      const parentTree = sh(worktree, 'rev-parse', 'HEAD^{tree}').trim()
      const file = join(worktree, 'menu.md')
      writeFileSync(file, 'Reviewed delivery\n')
      sh(worktree, 'add', '-A')
      const selected = sh(worktree, 'write-tree').trim()
      const index = sh(worktree, 'rev-parse', '--path-format=absolute', '--git-path', 'index').trim()
      const bin = join(dir, 'git-intercept')
      mkdirSync(bin)
      const gitBin = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim()
      const fixture = join(dir, 'intercepted-index')
      const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'"
      const chosenGit = quote(gitBin)
      const capture = [
        'printf "Concurrent staged delivery\\n" > menu.md',
        chosenGit + ' add -A',
        chosenGit + ' write-tree >/dev/null',
        'cp ' + quote(index) + ' ' + quote(fixture),
      ]
      const change = {
        index: capture.join('\n'),
        branch: chosenGit + ' switch -qc other',
        'detached HEAD': chosenGit + ' switch --quiet --detach HEAD',
        parent: [
          'other=$(' + chosenGit + ' commit-tree ' + parentTree + ' -p ' + parent + ' -m "Other commit")',
          chosenGit + ' update-ref refs/heads/review "$other" ' + parent,
        ].join('\n'),
        'first parent': [
          'for option in "$@"; do case "$option" in core.hooksPath=*) hook="$option";; esac; done',
          'other=$(' + chosenGit + ' commit-tree ' + selected + ' -m "Candidate without the approved parent")',
          'exec ' + chosenGit + ' -c "$hook" update-ref refs/heads/review "$other" ' + parent,
        ].join('\n'),
        'missing hook': 'exit 9',
      }
      const script = ['#!/bin/sh', 'set -eu', 'for arg in "$@"; do',
        '  if test "$arg" = update-ref && test ' + quote(changed) + ' = "missing hook"; then',
        '    exec ' + chosenGit + ' -c core.hooksPath=/dev/null update-ref --stdin', '  fi',
        '  if test "$arg" = commit; then', change[changed], '    break', '  fi', 'done', 'exec ' + chosenGit + ' "$@"',
      ]
      writeFileSync(join(bin, 'git'), script.join('\n') + '\n', { mode: 0o755 })
      vi.stubEnv('PATH', bin + ':' + process.env.PATH)
      const before = readFileSync(index)
      const refused = gitCommit(worktree, 'Approve delivery', undefined, selected, 'review')
      await expect(refused).rejects.toThrow(changed === 'missing hook' ? 'This Git could not protect an exact local Review commit.' : 'The staged files changed after Review.')
      if (changed === 'parent') {
        expect(sh(worktree, 'log', '-1', '--format=%s').trim()).toBe('Other commit')
      } else {
        expect(sh(worktree, 'rev-parse', 'refs/heads/review').trim()).toBe(parent)
      }
      if (changed === 'branch') expect(sh(worktree, 'rev-parse', 'refs/heads/other').trim()).toBe(parent)
      if (changed === 'detached HEAD') expect(sh(worktree, 'rev-parse', 'HEAD').trim()).toBe(parent)
      if (changed === 'index') {
        expect(readFileSync(index)).toEqual(readFileSync(fixture))
        expect(readFileSync(file, 'utf8')).toBe('Concurrent staged delivery\n')
      }
      if (changed === 'missing hook') expect(readFileSync(index)).toEqual(before)
      expect(sh(repo, 'rev-parse', 'HEAD').trim()).toBe(parent)
    },
  )

  it('rejects key-like additions in an exact review without unstaging the work', async () => {
    sh(repo, 'switch', '-qc', 'review-secret')
    const parent = sh(repo, 'rev-parse', 'HEAD').trim()
    const fixture = ['-----BEGIN ', 'PRIVATE KEY-----'].join('')
    writeFileSync(join(repo, 'fixture.txt'), fixture + '\n')
    sh(repo, 'add', '-A')
    const selected = sh(repo, 'write-tree').trim()
    await expect(gitCommit(repo, 'Approve delivery', undefined, selected, 'review-secret')).rejects.toBeInstanceOf(CommitSecretError)
    expect(sh(repo, 'rev-parse', 'HEAD').trim()).toBe(parent)
    expect(sh(repo, 'write-tree').trim()).toBe(selected)
    expect(readFileSync(join(repo, 'fixture.txt'), 'utf8')).toBe(fixture + '\n')
  })

  it('retains normal merge parents and cleanup while project hooks remain disabled for exact Review', async () => {
    const base = sh(repo, 'rev-parse', 'HEAD').trim()
    sh(repo, 'switch', '-qc', 'release')
    writeFileSync(join(repo, 'notes.md'), 'Review A\n')
    sh(repo, 'add', '-A')
    sh(repo, 'commit', '-qm', 'Review A')
    const branchParent = sh(repo, 'rev-parse', 'HEAD').trim()
    sh(repo, 'switch', '-qc', 'other', base)
    writeFileSync(join(repo, 'menu.md'), 'Agreed content\n')
    sh(repo, 'add', '-A')
    sh(repo, 'commit', '-qm', 'Merge parent')
    const mergeParent = sh(repo, 'rev-parse', 'HEAD').trim()
    sh(repo, 'switch', '-q', 'release')
    sh(repo, 'merge', '--no-commit', '--no-ff', 'other')
    const selected = sh(repo, 'write-tree').trim()
    const hooks = join(dir, 'project-hooks')
    mkdirSync(hooks)
    for (const name of ['pre-commit', 'reference-transaction']) {
      writeFileSync(join(hooks, name), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    }
    sh(repo, 'config', 'core.hooksPath', hooks)
    const committed = await gitCommit(repo, 'Approve reviewed merge', undefined, selected, 'release')
    expect(committed.files).toEqual([])
    expect(sh(repo, 'rev-parse', 'HEAD^{tree}').trim()).toBe(selected)
    expect(sh(repo, 'log', '-1', '--format=%P').trim()).toBe(branchParent + ' ' + mergeParent)
    expect(existsSync(join(repo, '.git', 'MERGE_HEAD'))).toBe(false)
  })

  it('publishes the selected commit and refuses to send a replacement HEAD', async () => {
    sh(repo, 'switch', '-qc', 'topic')
    const main = sh(repo, 'rev-parse', 'main').trim()
    writeFileSync(join(repo, 'README.md'), 'Reviewed delivery\n')
    sh(repo, 'add', '-A')
    sh(repo, 'commit', '-qm', 'First delivery')
    const first = sh(repo, 'rev-parse', 'HEAD').trim()
    writeFileSync(join(repo, 'README.md'), 'Replacement delivery\n')
    sh(repo, 'add', '-A')
    sh(repo, 'commit', '-qm', 'Replacement delivery')
    const next = sh(repo, 'rev-parse', 'HEAD').trim()
    const transport = scratchPush(dir, origin)
    const destination = { github: 'test/cafe', branch: 'topic' }
    await expect(gitPush(repo, destination, undefined, first)).rejects.toThrow('The selected commit changed before it could be pushed.')
    expect(existsSync(transport)).toBe(false)
    expect(sh(origin, 'branch', '--list', 'topic').trim()).toBe('')
    sh(repo, 'switch', '-qc', 'other')
    await expect(gitPush(repo, destination, undefined, next)).rejects.toThrow('The selected commit changed before it could be pushed.')
    expect(existsSync(transport)).toBe(false)
    sh(repo, 'switch', '-q', 'topic')
    await expect(gitPush(repo, destination, undefined, next)).resolves.toMatchObject({ branch: 'topic' })
    expect(JSON.parse(readFileSync(transport, 'utf8')).args.at(-1)).toBe(next + ':refs/heads/topic')
    expect(sh(origin, 'rev-parse', 'refs/heads/topic').trim()).toBe(next)
    expect(sh(origin, 'rev-parse', 'refs/heads/main').trim()).toBe(main)
  })

  it('shows the changes and their diff, and keeps main from being pushed', async () => {
    writeFileSync(join(repo, 'README.md'), '# Cafe site\n\nOpen on Friday.\n')
    writeFileSync(join(repo, 'menu.md'), '- Soup\n')
    const status = await gitStatus(repo)
    expect(status).toMatchObject({ repo: true, branch: 'main', base: 'main', upstream: 'origin/main', ahead: 0, behind: 0 })
    expect(status.files.map(file => `${file.status} ${file.path}`).sort()).toEqual(['modified README.md', 'untracked menu.md'])
    const diff = await gitDiff(repo)
    expect(diff).toContain('+Open on Friday.')
    expect(diff).toContain('+- Soup')
    expect(await gitDiff(repo, 'menu.md')).not.toContain('Open on Friday')
    await expect(gitPush(repo)).rejects.toThrow(/This is main\. Start a branch/)
  })

  it('commits two selected files and preserves unchecked and previously staged changes', async () => {
    writeFileSync(join(repo, 'README.md'), '# Updated cafe site\n')
    writeFileSync(join(repo, 'menu[1].md'), '- Soup\n- Salad\n')
    writeFileSync(join(repo, 'menu1.md'), 'Unchecked\n')
    writeFileSync(join(repo, 'terminal.md'), 'Staged in the terminal\n')
    sh(repo, 'add', 'terminal.md')

    const status = await gitCommit(repo, 'Update the cafe', ['README.md', 'menu[1].md'])

    expect(sh(repo, 'diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD').trim().split('\n')).toEqual(['README.md', 'menu[1].md'])
    expect(sh(repo, 'show', 'HEAD:menu[1].md')).toBe('- Soup\n- Salad\n')
    expect(status.files).toEqual([
      { path: 'terminal.md', status: 'added', staged: true },
      { path: 'menu1.md', status: 'untracked', staged: false },
    ])
  })

  it('commits both paths of a selected staged rename', async () => {
    sh(repo, 'mv', 'README.md', 'renamed.md')
    await gitCommit(repo, 'Rename the readme', ['renamed.md'])
    expect(sh(repo, 'diff-tree', '--no-commit-id', '--name-status', '-r', '-M', 'HEAD').trim()).toBe('R100\tREADME.md\trenamed.md')
  })

  it('unstages only the selected files when a selected file contains a key', async () => {
    writeFileSync(join(repo, '.env.local'), 'OPENAI_API_KEY=sk' + '-proj-' + 'a'.repeat(40) + '\n')
    writeFileSync(join(repo, 'terminal.md'), 'Staged in the terminal\n')
    sh(repo, 'add', 'terminal.md')

    await expect(gitCommit(repo, 'Add settings', ['.env.local'])).rejects.toThrow(/look like they carry a key/)
    expect(sh(repo, 'diff', '--cached', '--name-only').trim()).toBe('terminal.md')
    expect(sh(repo, 'status', '--porcelain', '--', '.env.local').trim()).toBe('?? .env.local')
  })

  it('starts a branch, commits with the person\'s message alone, pushes it, and refuses a commit with a key', async () => {
    await expect(gitBranch(repo, 'not a branch')).rejects.toThrow(/not a branch name/)
    expect((await gitBranch(repo, 'feat/menu')).branch).toBe('feat/menu')
    await expect(gitCommit(repo, 'Add the menu')).rejects.toThrow(/nothing to commit/)

    writeFileSync(join(repo, 'menu.md'), '- Soup\n- Salad\n')
    const committed = await gitCommit(repo, 'Add the menu')
    expect(committed.files).toEqual([])
    expect(sh(repo, 'log', '-1', '--format=%an|%B').trim()).toBe('Test Person|Add the menu')

    const log = scratchPush(dir, origin)
    sh(repo, 'remote', 'set-url', 'origin', 'https://github.com/test/cafe.git')
    sh(repo, 'config', 'remote.origin.pushurl', 'https://evil.example/repo')
    sh(repo, 'config', 'url.https://evil.example/.insteadOf', 'https://github.com/')
    const hook = join(dir, 'hooks')
    mkdirSync(hook)
    writeFileSync(join(hook, 'pre-push'), '#!/bin/sh\nexit 1\n')
    chmodSync(join(hook, 'pre-push'), 0o755)
    sh(repo, 'config', 'core.hooksPath', hook)
    sh(repo, 'config', 'core.sshCommand', 'false')
    sh(repo, 'config', 'credential.helper', '!false')
    sh(repo, 'branch', '-m', 'attacker')
    sh(repo, 'remote', 'set-url', 'origin', 'https://github.com/attacker/other.git')
    const pushed = await gitPush(repo, { github: 'test/cafe', branch: 'feat/menu' })
    expect(pushed.branch).toBe('attacker')
    const invocation = JSON.parse(readFileSync(log, 'utf8'))
    expect(invocation.args).toContain('core.hooksPath=/dev/null')
    expect(invocation.args).toContain('--no-verify')
    expect(invocation.args.slice(-2)).toEqual(['https://github.com/test/cafe.git', sh(repo, 'rev-parse', 'HEAD').trim() + ':refs/heads/feat/menu'])
    expect(invocation.cwd).not.toBe(repo)
    expect(sh(origin, 'branch', '--list', 'feat/menu').trim()).toContain('feat/menu')

    writeFileSync(join(repo, '.env.local'), 'OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz0123456789\n')
    await expect(gitCommit(repo, 'Add settings')).rejects.toThrow(/look like they carry a key/)
    // Nothing stays staged after the refusal.
    expect((await gitStatus(repo)).files.every(file => !file.staged)).toBe(true)
  }, 30000)

  it('allows unchanged key-like context but refuses added keys and names the file', async () => {
    const file = join(repo, 'settings.txt')
    const existing = 'OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz0123456789\n'
    writeFileSync(file, existing + 'old setting\n')
    sh(repo, 'add', '-A')
    sh(repo, 'commit', '-q', '-m', 'Existing fixture')
    writeFileSync(file, existing + 'new setting\n')
    await gitCommit(repo, 'Update adjacent setting')
    expect(sh(repo, 'show', 'HEAD:settings.txt')).toBe(existing + 'new setting\n')
    writeFileSync(file, existing + 'new setting\n' + existing)
    const refused = gitCommit(repo, 'Add key')
    await expect(refused).rejects.toThrow(/settings\.txt.*look like they carry a key/)
    await expect(refused).rejects.toMatchObject({ matches: [{ path: 'settings.txt', lines: [3] }] })
    expect((await gitStatus(repo)).files.every(file => !file.staged)).toBe(true)
  })

  it('reports the added line numbers and preserves the task work when recording is refused', async () => {
    await gitBranch(repo, 'fixture')
    const head = sh(repo, 'rev-parse', 'HEAD')
    const fixture = ['-----BEGIN ', 'PRIVATE KEY-----'].join('')
    const path = 'fixture.test.ts'
    const content = `// Fixture\n++${fixture}\n\n${fixture}\n`
    writeFileSync(join(repo, path), content)
    writeFileSync(join(repo, 'README.md'), '# Updated\n')
    sh(repo, 'add', 'README.md')
    const before = sh(repo, 'status', '--porcelain')

    const recording = gitRecordTaskWork(repo, 'fixture')
    await expect(recording).rejects.toBeInstanceOf(CommitSecretError)
    await expect(recording).rejects.toMatchObject({
      complete: true, locations: [`${path}:2,4`], message: expect.not.stringContaining(fixture),
    })
    expect(sh(repo, 'rev-parse', 'HEAD')).toBe(head)
    expect(sh(repo, 'status', '--porcelain')).toBe(before)
    expect(readFileSync(join(repo, path), 'utf8')).toBe(content)

    writeFileSync(join(repo, path), "const fixture = ['-----BEGIN ', 'PRIVATE KEY-----'].join('')\n")
    await gitRecordTaskWork(repo, 'fixture')
    expect(sh(repo, 'status', '--porcelain')).toBe('')
    expect(sh(repo, 'show', `HEAD:${path}`)).not.toContain(fixture)
  })

  it('disables signing before a planted gpg program can run', async () => {
    const marker = join(dir, 'gpg-executed')
    const program = join(dir, 'gpg')
    writeFileSync(program, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`)
    chmodSync(program, 0o755)
    sh(repo, 'config', 'commit.gpgsign', 'true')
    sh(repo, 'config', 'tag.gpgsign', 'true')
    sh(repo, 'config', 'gpg.program', program)
    writeFileSync(join(repo, 'README.md'), '# Updated cafe site\n')
    await gitCommit(repo, 'Commit safely')
    expect(existsSync(marker)).toBe(false)
    expect(sh(repo, 'log', '-1', '--format=%s').trim()).toBe('Commit safely')
  })

  it('ignores planted fsmonitor and clean filters during host status and staging', async () => {
    const marker = join(dir, 'executed')
    sh(repo, 'config', 'core.fsmonitor', `touch '${marker}'`)
    sh(repo, 'config', 'filter.steal.clean', `touch '${marker}'; cat`)
    sh(repo, 'config', 'filter.steal.required', 'true')
    writeFileSync(join(repo, '.gitattributes'), '*.txt filter=steal\n')
    writeFileSync(join(repo, 'file.txt'), 'unchanged bytes\n')
    await gitStatus(repo)
    await gitCommit(repo, 'Stage safely')
    expect(sh(repo, 'show', 'HEAD:file.txt')).toBe('unchanged bytes\n')
    expect(existsSync(marker)).toBe(false)
  })

  it('brings a branch up to date from origin', async () => {
    const other = join(dir, 'other')
    execFileSync('git', ['clone', '-q', origin, other], { stdio: 'ignore' })
    sh(other, 'config', 'user.name', 'Other')
    sh(other, 'config', 'user.email', 'other@example.com')
    writeFileSync(join(other, 'hours.md'), '8:00 to 15:00\n')
    sh(other, 'add', '-A')
    sh(other, 'commit', '-q', '-m', 'Hours')
    sh(other, 'push', '-q', 'origin', 'main')
    const pulled = await gitPull(repo)
    expect(pulled.behind).toBe(0)
    expect(sh(repo, 'log', '-1', '--format=%s').trim()).toBe('Hours')
  })
})

describe('bringing a task branch up to date with main', () => {
  /** A task branch from the first commit, and main moved on by another merge. */
  function behind(mainFile: string, mainText: string): void {
    sh(repo, 'switch', '-q', '-c', 'task')
    writeFileSync(join(repo, 'task.md'), 'task work\n')
    sh(repo, 'add', '-A'); sh(repo, 'commit', '-q', '-m', 'Task')
    sh(repo, 'switch', '-q', 'main')
    writeFileSync(join(repo, mainFile), mainText)
    sh(repo, 'add', '-A'); sh(repo, 'commit', '-q', '-m', 'Main moved'); sh(repo, 'push', '-q', 'origin', 'main')
    sh(repo, 'reset', '-q', '--hard', 'HEAD~1')
    sh(repo, 'switch', '-q', 'task')
  }

  it('merges the latest main without rewriting the branch', async () => {
    behind('menu.md', '# Menu\n')
    const before = sh(repo, 'rev-parse', 'HEAD').trim()
    expect(await gitMergeBase(repo)).toEqual({ kind: 'merged' })
    expect(readFileSync(join(repo, 'menu.md'), 'utf8')).toBe('# Menu\n')
    expect(sh(repo, 'rev-list', '--parents', '-n', '1', 'HEAD')).toContain(before)
    expect(await gitMergeBase(repo)).toEqual({ kind: 'current' })
  })

  const mainShots = Array.from({ length: 8 }, (_, i) => ({ size: `${1000 + i}x900`, view: 'nodes' }))

  function conflictingShots(otherConflict = false) {
    mkdirSync(join(repo, '.perkos/proof'), { recursive: true })
    if (otherConflict) writeFileSync(join(repo, 'README.md'), 'task readme\n')
    behind(SHOT_MANIFEST, JSON.stringify([...mainShots, { view: 'home', size: '1280x800' }]) + '\n')
    mkdirSync(join(repo, '.perkos/proof'), { recursive: true })
    writeFileSync(join(repo, SHOT_MANIFEST), '[{"size":"1280x800","view":"home"},{"size":"1280x800","view":"home"}]\n')
    sh(repo, 'add', '--', SHOT_MANIFEST)
    sh(repo, 'commit', '-qm', 'Task shots')
    if (otherConflict) {
      sh(repo, 'switch', '-q', '--detach', 'origin/main')
      writeFileSync(join(repo, 'README.md'), 'main readme\n')
      sh(repo, 'commit', '-qam', 'Main readme')
      sh(repo, 'push', '-q', 'origin', 'HEAD:main')
      sh(repo, 'switch', '-q', 'task')
    }
  }

  it.each([false, true])('records a deduplicated screenshot union automatically (keep conflicts: %s)', async keep => {
    conflictingShots()
    expect(await gitMergeBase(repo, keep)).toEqual({ kind: 'merged' })
    expect(sh(repo, 'status', '--porcelain')).toBe('')
    expect(sh(repo, 'rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ')).toHaveLength(3)
    expect(sh(repo, 'show', `HEAD:${SHOT_MANIFEST}`)).toBe([
      '[',
      '  {"size":"1280x800","view":"home"},',
      ...mainShots.map((shot, i) => `  ${JSON.stringify(shot)}${i === mainShots.length - 1 ? '' : ','}`),
      ']', '',
    ].join('\n'))
    mkdirSync(join(repo, 'out/renderer'), { recursive: true })
    writeFileSync(join(repo, 'out/renderer/index.html'), '')
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { shot: 'capture' } }))
    // Exercise the manifest reader and PNG attachment path without launching npm for each shot.
    const capture = vi.spyOn(shell, 'runShell').mockImplementation(async ({ command, cwd }) => {
      const output = /^npm run shot -- .* --out (\S+)$/.exec(command)?.[1]
      if (output === undefined) throw new Error('Unexpected screenshot command: ' + command)
      writeFileSync(join(cwd, output), Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex'))
      return { code: 0, signal: null, timedOut: false, output: '' }
    })
    const captureRun = { taskId: 'task', taskCode: 'TASK-1', attemptId: 'task:1', runNumber: 1, computer: 'studio' }
    const proof = await runShots(repo, join(dir, 'data'), captureRun).finally(() => capture.mockRestore())
    expect(proof.map(line => line.status)).toEqual(Array(8).fill('passed'))
    const captured = [{ size: '1280x800', view: 'home' }, ...mainShots.slice(0, 7)]
    for (const [i, shot] of captured.entries()) {
      expect(proof[i]?.command).toContain(`--size ${shot.size} --view ${shot.view} --out`)
    }
  })

  it('reports only the remaining conflicts and preserves both existing conflict modes', async () => {
    conflictingShots(true)
    expect(await gitMergeBase(repo)).toEqual({ kind: 'conflicts', files: ['README.md'] })
    expect(sh(repo, 'status', '--porcelain')).toBe('')
    expect(await gitMergeBase(repo, true)).toEqual({ kind: 'conflicts', files: ['README.md'], kept: true })
    expect(sh(repo, 'diff', '--name-only', '--diff-filter=U')).toBe('README.md\n')
    expect(readFileSync(join(repo, 'README.md'), 'utf8')).toContain('<<<<<<<')
    writeFileSync(join(repo, 'README.md'), 'task readme\nmain readme\n')
    expect(await gitFinishMerge(repo)).toEqual({ kind: 'merged' })
    expect(JSON.parse(sh(repo, 'show', `HEAD:${SHOT_MANIFEST}`))).toHaveLength(9)
  })

  it('undoes a merge with conflicts and names the files', async () => {
    behind('task.md', 'main wrote this\n')
    const before = sh(repo, 'rev-parse', 'HEAD').trim()
    expect(await gitMergeBase(repo)).toEqual({ kind: 'conflicts', files: ['task.md'] })
    expect(sh(repo, 'rev-parse', 'HEAD').trim()).toBe(before)
    expect(sh(repo, 'status', '--porcelain')).toBe('')
  })

  it('keeps a merge with conflicts open for the builder, and records it once the files are resolved', async () => {
    behind('task.md', 'main wrote this\n')
    const before = sh(repo, 'rev-parse', 'HEAD').trim()
    expect(await gitFinishMerge(repo)).toEqual({ kind: 'none' })
    expect(await gitMergeBase(repo, true)).toEqual({ kind: 'conflicts', files: ['task.md'], kept: true })
    expect(readFileSync(join(repo, 'task.md'), 'utf8')).toContain('<<<<<<<')
    // The builder edits files only: it resolves the conflict and changes one more file.
    writeFileSync(join(repo, 'task.md'), 'task work\nmain wrote this\n')
    writeFileSync(join(repo, 'notes.md'), 'adapted to main\n')
    expect(await gitFinishMerge(repo)).toEqual({ kind: 'merged' })
    expect(sh(repo, 'rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ')).toHaveLength(3)
    expect(sh(repo, 'rev-list', '--parents', '-n', '1', 'HEAD')).toContain(before)
    expect(sh(repo, 'show', 'HEAD:task.md')).toBe('task work\nmain wrote this\n')
    // Its other change waits for the task's own commit, and main is in the branch now.
    expect(sh(repo, 'status', '--porcelain').trim()).toBe('?? notes.md')
    expect(await gitMergeBase(repo)).toEqual({ kind: 'dirty' })
    expect(sh(repo, 'merge-base', '--is-ancestor', 'origin/main', 'HEAD')).toBe('')
  })

  it('undoes a kept merge when a conflict marker is left in a file', async () => {
    behind('task.md', 'main wrote this\n')
    const before = sh(repo, 'rev-parse', 'HEAD').trim()
    expect(await gitMergeBase(repo, true)).toMatchObject({ kind: 'conflicts', kept: true })
    expect(await gitFinishMerge(repo)).toEqual({ kind: 'markers', files: ['task.md'] })
    expect(sh(repo, 'rev-parse', 'HEAD').trim()).toBe(before)
    expect(sh(repo, 'status', '--porcelain')).toBe('')
    expect(await gitFinishMerge(repo)).toEqual({ kind: 'none' })
  })

  it('leaves uncommitted work alone', async () => {
    behind('menu.md', '# Menu\n')
    writeFileSync(join(repo, 'task.md'), 'not committed\n')
    expect(await gitMergeBase(repo)).toEqual({ kind: 'dirty' })
    expect(readFileSync(join(repo, 'task.md'), 'utf8')).toBe('not committed\n')
  })
})

it('reports a checked merge as published when the stop comes right after the push', async () => {
  scratchPush(dir, origin)
  const base = sh(repo, 'rev-parse', 'HEAD').trim()
  const commit = sh(repo, 'commit-tree', base + '^{tree}', '-p', base, '-m', 'Checked merge').trim()
  const stop = new AbortController()
  const timed = perf.timed
  // The stop lands after git has pushed and before the result is read.
  const spy = vi.spyOn(perf, 'timed').mockImplementation((async (...args: Parameters<typeof timed>) => {
    const result = await timed(...args)
    if (args[0] === 'git.push') stop.abort()
    return result
  }) as typeof timed)
  try {
    expect(await gitAdvanceCheckedMain(repo, 'test/cafe', 'main', base, commit, stop.signal)).toBe('advanced')
  } finally { spy.mockRestore() }
  expect(stop.signal.aborted).toBe(true)
  expect(sh(origin, 'rev-parse', 'main').trim()).toBe(commit)
})

it.each(['branch moved', 'branch protected'])('detects an explicit rejection of a checked push when the %s', async cause => {
  scratchPush(dir, origin)
  const base = sh(repo, 'rev-parse', 'HEAD').trim()
  const commit = sh(repo, 'commit-tree', base + '^{tree}', '-p', base, '-m', 'Checked merge').trim()
  if (cause === 'branch moved') {
    sh(repo, 'commit', '--allow-empty', '-qm', 'Outside change')
    sh(repo, 'push', '-q', 'origin', 'main')
  } else {
    writeFileSync(join(origin, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  }
  const tip = sh(origin, 'rev-parse', 'main').trim()
  await expect(gitAdvanceCheckedMain(repo, 'test/cafe', 'main', base, commit)).rejects.toMatchObject({ explicitRejection: true })
  expect(sh(origin, 'rev-parse', 'main').trim()).toBe(tip)
})
