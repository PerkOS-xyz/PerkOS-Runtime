import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { gitBranch, gitCommit, gitDiff, gitPull, gitPush, githubRepo, gitStatus, parseStatus } from '../src/main/core/git'

let dir: string
let origin: string
let repo: string

const sh = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' })

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'perkos-git-'))
  origin = join(dir, 'origin.git')
  repo = join(dir, 'cafe-site')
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

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('reading git', () => {
  it('reads the branch line and every kind of change', () => {
    const parsed = parseStatus('## feat/menu...origin/feat/menu [ahead 2, behind 1]\0 M src/app.ts\0A  menu.md\0R  new.md\0old.md\0?? notes/today.md\0UU conflict.txt\0')
    expect(parsed).toMatchObject({ branch: 'feat/menu', upstream: 'origin/feat/menu', ahead: 2, behind: 1 })
    expect(parsed.files).toEqual([
      { path: 'src/app.ts', status: 'modified', staged: false },
      { path: 'menu.md', status: 'added', staged: true },
      { path: 'new.md', status: 'renamed', staged: true },
      { path: 'notes/today.md', status: 'untracked', staged: false },
      { path: 'conflict.txt', status: 'conflict', staged: true },
    ])
    expect(parseStatus('## main\0').branch).toBe('main')
    expect(githubRepo('git@github.com:PerkOS-xyz/PerkOS-Runtime.git')).toBe('PerkOS-xyz/PerkOS-Runtime')
    expect(githubRepo('https://github.com/PerkOS-xyz/PerkOS-Runtime')).toBe('PerkOS-xyz/PerkOS-Runtime')
    expect(githubRepo('https://gitlab.com/someone/app.git')).toBeUndefined()
  })

  it('says when a folder is not a repository', async () => {
    const plain = join(dir, 'plain')
    mkdirSync(plain)
    expect(await gitStatus(plain)).toEqual({ repo: false, ahead: 0, behind: 0, files: [] })
    await expect(gitStatus(join(dir, 'missing'))).rejects.toThrow(/folder is gone/)
  })
})

describe('a branch, a commit and a push, each the person\'s click', () => {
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

  it('starts a branch, commits with the person\'s message alone, pushes it, and refuses a commit with a key', async () => {
    await expect(gitBranch(repo, 'not a branch')).rejects.toThrow(/not a branch name/)
    expect((await gitBranch(repo, 'feat/menu')).branch).toBe('feat/menu')
    await expect(gitCommit(repo, 'Add the menu')).rejects.toThrow(/nothing to commit/)

    writeFileSync(join(repo, 'menu.md'), '- Soup\n- Salad\n')
    const committed = await gitCommit(repo, 'Add the menu')
    expect(committed.files).toEqual([])
    expect(sh(repo, 'log', '-1', '--format=%an|%B').trim()).toBe('Test Person|Add the menu')

    const pushed = await gitPush(repo)
    expect(pushed).toMatchObject({ branch: 'feat/menu', upstream: 'origin/feat/menu', ahead: 0 })
    expect(sh(origin, 'branch', '--list', 'feat/menu').trim()).toContain('feat/menu')

    writeFileSync(join(repo, '.env.local'), 'OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz0123456789\n')
    await expect(gitCommit(repo, 'Add settings')).rejects.toThrow(/look like they carry a key/)
    // Nothing stays staged after the refusal.
    expect((await gitStatus(repo)).files.every(file => !file.staged)).toBe(true)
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
