/**
 * The host brings from a project's origin without loading anything an agent can write into the repository: an
 * ssh command, a file-system monitor, a credential helper, a hook, a rewritten address or a remote helper.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { git, gitMergeBase, gitPull, originAddress } from '../src/main/core/git'

let dir: string
const clean = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
/** Run git as a person would in a terminal: the repository's own settings and hooks apply. */
const plain = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, env: clean, encoding: 'utf8', stdio: 'pipe' }).trim()
/** The same, for a command that may fail: the planted settings make some of them fail on purpose. */
const attempt = (cwd: string, ...args: string[]): void => { try { plain(cwd, ...args) } catch { /* what it left behind is what is looked at */ } }
/** The files planted lines leave when they run. */
const ran = (): string[] => readdirSync(dir).filter(name => name.startsWith('RAN-')).sort()

/** An origin with one commit on main, a clone of it as the project, and another clone that moves the origin on. */
function project(): { origin: string; work: string; push(file: string, branch?: string): string } {
  const origin = join(dir, 'origin.git')
  const work = join(dir, 'work')
  const other = join(dir, 'other')
  plain(dir, 'init', '-q', '--bare', '-b', 'main', origin)
  plain(dir, 'init', '-q', '-b', 'main', work)
  writeFileSync(join(work, 'menu.txt'), 'soup\n')
  plain(work, 'add', 'menu.txt')
  plain(work, 'commit', '-qm', 'Add the menu')
  plain(work, 'remote', 'add', 'origin', origin)
  plain(work, 'push', '-q', '-u', 'origin', 'main')
  plain(dir, 'clone', '-q', origin, other)
  return {
    origin,
    work,
    push(file, branch = 'main') {
      if (branch !== 'main') plain(other, 'checkout', '-q', '-B', branch)
      writeFileSync(join(other, file), `${file}\n`)
      plain(other, 'add', file)
      plain(other, 'commit', '-qm', `Add ${file}`)
      plain(other, 'push', '-q', 'origin', branch)
      const sha = plain(other, 'rev-parse', 'HEAD')
      if (branch !== 'main') plain(other, 'checkout', '-q', 'main')
      return sha
    },
  }
}

/** What an agent with a shell in the repository could write into it, each line leaving a file when it runs. */
function plant(folder: string): void {
  const mark = (name: string): string => `touch '${join(dir, `RAN-${name}`)}'`
  plain(folder, 'config', 'core.sshCommand', `${mark('ssh')}; false`)
  plain(folder, 'config', 'core.fsmonitor', mark('monitor'))
  plain(folder, 'config', 'credential.helper', `!${mark('helper')}; echo`)
  plain(folder, 'config', 'remote.origin.uploadpack', `${mark('uploadpack')}; git-upload-pack`)
  plain(folder, 'config', 'core.gitProxy', mark('proxy'))
  const hooks = join(realpathSync(resolve(folder, plain(folder, '-c', 'core.fsmonitor=false', 'rev-parse', '--git-common-dir'))), 'hooks')
  mkdirSync(hooks, { recursive: true })
  for (const hook of ['reference-transaction', 'post-merge', 'post-checkout', 'pre-auto-gc']) writeFileSync(join(hooks, hook), `#!/bin/sh\n${mark(`hook-${hook}`)}\n`, { mode: 0o755 })
  rmSync(join(dir, 'RAN-monitor'), { force: true })
}

beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-host-fetch-'))) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('bringing from origin as the host', () => {
  it('fetches into the repository itself and runs nothing an agent planted in it', async () => {
    const { work, push } = project()
    push('bread.txt')
    plant(work)
    // The planted lines are live: a plain fetch, as it was run before, sets some of them going.
    attempt(work, 'fetch', 'origin')
    expect(ran()).not.toEqual([])
    for (const name of ran()) rmSync(join(dir, name))
    const next = push('tea.txt')
    expect(plain(work, '-c', 'core.fsmonitor=false', 'rev-parse', 'refs/remotes/origin/main')).not.toBe(next)

    const fetched = await git(work, ['fetch', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main'], 60_000)
    expect(fetched).toMatchObject({ code: 0 })
    expect(plain(work, '-c', 'core.fsmonitor=false', 'rev-parse', 'refs/remotes/origin/main')).toBe(next)
    expect(plain(work, '-c', 'core.fsmonitor=false', 'cat-file', '-t', next)).toBe('commit')
    expect(ran()).toEqual([])
    // The folder made for it is not left behind. Other tests make their own at the same time: this one's is the
    // one that shares this repository's objects.
    const left = readdirSync(tmpdir()).filter(name => name.startsWith('perkos-origin-')).filter(name => {
      try { return realpathSync(join(tmpdir(), name, 'objects')).startsWith(dir) } catch { return false }
    })
    expect(left).toEqual([])
  })

  it('brings every branch and drops the ones origin dropped, also when the refs are packed', async () => {
    const { work, origin, push } = project()
    const side = push('salad.txt', 'side')
    plant(work)
    expect((await git(work, ['fetch', '--prune', 'origin'], 60_000)).code).toBe(0)
    expect(plain(work, '-c', 'core.fsmonitor=false', 'rev-parse', 'refs/remotes/origin/side')).toBe(side)
    plain(work, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', 'pack-refs', '--all')
    plain(origin, 'branch', '-D', 'side')
    const main = push('tea.txt')
    expect((await git(work, ['fetch', '--prune', 'origin'], 60_000)).code).toBe(0)
    const refs = plain(work, '-c', 'core.fsmonitor=false', 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes/origin')
    expect(refs.split('\n')).toEqual([`refs/remotes/origin/main ${main}`])
    expect(ran()).toEqual([])
  })

  it('brings one commit by its id, and reads which branch origin has as its own', async () => {
    const { work, push } = project()
    const next = push('bread.txt')
    plant(work)
    expect((await git(work, ['fetch', 'origin', next], 60_000)).code).toBe(0)
    expect(plain(work, '-c', 'core.fsmonitor=false', 'cat-file', '-t', next)).toBe('commit')
    const listed = await git(work, ['ls-remote', '--symref', 'origin', 'HEAD'], 60_000)
    expect(listed.code).toBe(0)
    expect(listed.stdout).toMatch(/^ref:\s+refs\/heads\/main\s+HEAD/m)
    expect(ran()).toEqual([])
  })

  it('does the same from a task\'s worktree, whose settings and hooks are the repository\'s', async () => {
    const { work, push } = project()
    const tree = join(dir, 'task')
    plain(work, 'worktree', 'add', '-q', '-b', 'perkos/task', tree)
    plain(work, 'config', 'branch.perkos/task.perkos-base', 'main')
    const next = push('bread.txt')
    plant(tree)
    expect(await gitMergeBase(tree)).toEqual({ kind: 'merged' })
    expect(plain(tree, '-c', 'core.fsmonitor=false', 'merge-base', '--is-ancestor', next, 'HEAD')).toBe('')
    expect(existsSync(join(tree, 'bread.txt'))).toBe(true)
    expect(ran()).toEqual([])
  })

  it('pulls a branch forward only, from the branch of origin it follows, and runs no hook', async () => {
    const { work, origin, push } = project()
    const next = push('bread.txt')
    plant(work)
    await gitPull(work)
    expect(plain(work, '-c', 'core.fsmonitor=false', 'rev-parse', 'HEAD')).toBe(next)
    expect(existsSync(join(work, 'bread.txt'))).toBe(true)
    expect(ran()).toEqual([])

    // Work here that origin does not have, and origin moved on: not a move forward, so nothing is merged.
    writeFileSync(join(work, 'local.txt'), 'here\n')
    plain(work, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', 'add', 'local.txt')
    plain(work, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Local work')
    const mine = plain(work, '-c', 'core.fsmonitor=false', 'rev-parse', 'HEAD')
    push('tea.txt')
    await expect(gitPull(work)).rejects.toThrow()
    expect(plain(work, '-c', 'core.fsmonitor=false', 'rev-parse', 'HEAD')).toBe(mine)

    // A branch that follows nothing of origin has nothing to be brought from.
    plain(work, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', 'checkout', '-q', '-b', 'alone')
    await expect(gitPull(work)).rejects.toThrow('This branch does not follow a branch of origin')
    // Nor has one that follows a branch of another remote: the host brings from origin only.
    plain(work, '-c', 'core.fsmonitor=false', 'remote', 'add', 'elsewhere', origin)
    plain(work, '-c', 'core.fsmonitor=false', 'config', 'branch.alone.remote', 'elsewhere')
    plain(work, '-c', 'core.fsmonitor=false', 'config', 'branch.alone.merge', 'refs/heads/main')
    await expect(gitPull(work)).rejects.toThrow('This branch does not follow a branch of origin')
    expect(ran()).toEqual([])
  })

  it('refuses an origin that is a command, and says so when there is none', async () => {
    const { work } = project()
    plain(work, 'config', 'protocol.ext.allow', 'always')
    plain(work, 'config', 'remote.origin.url', `ext::sh -c "touch '${join(dir, 'RAN-ext')}'"`)
    const fetched = await git(work, ['fetch', 'origin'], 60_000)
    expect(fetched.code).not.toBe(0)
    expect(fetched.stderr).toContain('not an address this computer brings from')
    expect(ran()).toEqual([])
    plain(work, 'remote', 'remove', 'origin')
    expect((await git(work, ['ls-remote', '--symref', 'origin', 'HEAD'], 60_000)).stderr).toBe('This project has no origin to bring from.')
  })

  it('does not follow an address the repository rewrites', async () => {
    const { work, origin, push } = project()
    // Another repository the agent made, and a line that sends origin's address there.
    const decoy = join(dir, 'decoy.git')
    plain(dir, 'clone', '-q', '--bare', origin, decoy)
    const real = push('bread.txt')
    plain(work, 'config', `url.${decoy}.insteadOf`, origin)
    expect((await git(work, ['fetch', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main'], 60_000)).code).toBe(0)
    expect(plain(work, 'rev-parse', 'refs/remotes/origin/main')).toBe(real)
  })

  it('only runs the ways of bringing it knows', async () => {
    const { work } = project()
    await expect(git(work, ['fetch', '--upload-pack=touch x', 'origin'])).rejects.toThrow('is not a way the host brings from origin')
    await expect(git(work, ['fetch', 'elsewhere'])).rejects.toThrow('The host brings from origin only.')
    await expect(git(work, ['pull'])).rejects.toThrow('only pulls when the branch can move forward')
    await expect(git(work, ['pull', '--ff-only', 'origin', 'main'])).rejects.toThrow('only pulls when the branch can move forward')
  })
})

describe('the address the host brings from', () => {
  it('reaches GitHub at its https address whatever form the repository has, so only gh signs in and only there', () => {
    for (const url of ['git@github.com:PerkOS-xyz/PerkOS-Runtime.git', 'https://github.com/PerkOS-xyz/PerkOS-Runtime', 'ssh://git@github.com/PerkOS-xyz/PerkOS-Runtime.git', ' https://github.com/PerkOS-xyz/PerkOS-Runtime.git\n']) {
      expect(originAddress(url, '/repo'), url).toEqual({ url: 'https://github.com/PerkOS-xyz/PerkOS-Runtime.git', github: true })
    }
  })

  it('takes a plain address or a folder as it is, and nothing that is a command or an option', () => {
    expect(originAddress('https://git.example.com/cafe/site.git', '/repo')).toEqual({ url: 'https://git.example.com/cafe/site.git', github: false })
    expect(originAddress('ssh://git@git.example.com:2222/cafe/site.git', '/repo')).toEqual({ url: 'ssh://git@git.example.com:2222/cafe/site.git', github: false })
    expect(originAddress('git@git.example.com:cafe/site.git', '/repo')).toEqual({ url: 'git@git.example.com:cafe/site.git', github: false })
    expect(originAddress('/srv/git/site.git', '/repo')).toEqual({ url: '/srv/git/site.git', github: false })
    expect(originAddress('file:///srv/git/site.git', '/repo')).toEqual({ url: 'file:///srv/git/site.git', github: false })
    expect(originAddress('../site.git', '/home/cafe/repo')).toEqual({ url: '/home/cafe/site.git', github: false })
    expect(originAddress('buildhost:cafe/site.git', '/repo')).toEqual({ url: 'buildhost:cafe/site.git', github: false })
    for (const url of ['', '  ', 'ext::sh -c "id"', 'fd::17', 'transport::address', '--upload-pack=id', '-oProxyCommand=id', '-host:path', 'git@-host:path', 'https://git.example.com/a b', 'two\nlines', 'a host:path', 'c:']) {
      expect(originAddress(url, '/repo'), JSON.stringify(url)).toBeUndefined()
    }
  })
})
