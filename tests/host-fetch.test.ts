/**
 * The host brings from a project's origin without loading anything an agent can write into the repository: an
 * ssh command, a file-system monitor, a credential helper, a hook, a rewritten address or a remote helper.
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { git, gitMergeBase, gitPull, originAddress, setHostFolder } from '../src/main/core/git'

// Real Git and the Node PATH wrapper need contention headroom for the whole test,
// in addition to the deadlines on individual Git subprocesses.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

let seed: string
let dir: string
const clean = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
const PLANTED_HOOKS = ['reference-transaction', 'post-merge', 'post-checkout', 'post-index-change', 'pre-merge-commit', 'post-commit']
/**
 * What switches off everything `plant` plants, so that the test's own git commands leave no mark of theirs. It
 * goes through the environment: `-c name=value` is cut at the first equals sign, and one planted name has one.
 */
const SWITCHED_OFF: Array<[string, string]> = [
  ['core.fsmonitor', 'false'], ['core.hooksPath', '/dev/null'], ['merge.verifySignatures', 'false'], ['filter.a=b.clean', ''], ['filter.a=b.smudge', ''],
  ...[...PLANTED_HOOKS.map(hook => `agent-${hook}`), 'a=b'].map((name): [string, string] => [`hook.${name}.enabled`, 'false']),
]
const QUIET: Record<string, string> = Object.fromEntries(SWITCHED_OFF.flatMap(([name, value], at): Array<[string, string]> => [[`GIT_CONFIG_KEY_${at}`, name], [`GIT_CONFIG_VALUE_${at}`, value]]))
const quiet = { ...clean, ...QUIET, GIT_CONFIG_COUNT: String(SWITCHED_OFF.length) }
/** Run git for the test itself: what it sets up and what it looks at. Nothing planted runs. */
const plain = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, env: quiet, encoding: 'utf8', stdio: 'pipe' }).trim()
/** Run git as a person would in a terminal, and as the host did before: the repository's own settings and hooks apply. It may fail: what it left behind is what is looked at. */
const attempt = (cwd: string, ...args: string[]): void => { try { execFileSync('git', args, { cwd, env: clean, stdio: 'pipe' }) } catch { /* the planted settings make some of them fail on purpose */ } }
/** The files planted lines leave when they run. */
const ran = (): string[] => readdirSync(dir).filter(name => name.startsWith('RAN-')).sort()

/** An origin with one commit on main, a clone of it as the project, and another clone that moves the origin on. */
function project(): { origin: string; work: string; push(file: string, branch?: string): string } {
  const origin = join(dir, 'origin.git')
  const work = join(dir, 'work')
  const other = join(dir, 'other')
  // Each test owns its refs, config, index and origin.
  cpSync(seed, dir, { recursive: true })
  return {
    origin,
    work,
    push(file, branch = 'main') {
      if (branch !== 'main') plain(other, 'checkout', '-q', '-B', branch)
      writeFileSync(join(other, file), `${file}\n`)
      plain(other, 'add', '-A')
      // Signed, as every commit GitHub's own merge button makes is: a merge that checks signatures runs a program.
      plain(other, '-c', `gpg.program=${signer()}`, 'commit', '-S', '-qm', `Add ${file}`)
      plain(other, 'push', '-q', 'origin', branch)
      const sha = plain(other, 'rev-parse', 'HEAD')
      if (branch !== 'main') plain(other, 'checkout', '-q', 'main')
      return sha
    },
  }
}

/** A stand-in for the program that signs: it writes something in the shape of a signature. */
function signer(): string {
  const file = join(dir, 'signer')
  if (!existsSync(file)) writeFileSync(file, '#!/bin/sh\necho "[GNUPG:] SIG_CREATED D" >&2\nprintf -- "-----BEGIN PGP SIGNATURE-----\\n\\nc3RhbmQtaW4=\\n-----END PGP SIGNATURE-----\\n"\n', { mode: 0o755 })
  return file
}

/** What an agent with a shell in the repository could write into it, each line leaving a file when it runs. */
function plant(folder: string): void {
  const mark = (name: string): string => `touch '${join(dir, `RAN-${name}`)}'`
  const common = realpathSync(resolve(folder, plain(folder, 'rev-parse', '--git-common-dir')))
  // Install all settings as data in one write, rather than spawning git for each one.
  // Keep every hostile setting (including subsection names containing equals signs).
  const settings: string[] = []
  const setting = (name: string, value: string): void => {
    const [section, ...rest] = name.split('.')
    const key = rest.pop()
    const subsection = rest.length ? ` ${JSON.stringify(rest.join('.'))}` : ''
    settings.push(`[${section}${subsection}]\n\t${key} = ${JSON.stringify(value)}\n`)
  }
  setting('core.sshCommand', `${mark('ssh')}; false`)
  setting('core.fsmonitor', mark('monitor'))
  setting('credential.helper', `!${mark('helper')}; echo`)
  setting('remote.origin.uploadpack', `${mark('uploadpack')}; git-upload-pack`)
  setting('core.gitProxy', mark('proxy'))
  const hooks = join(common, 'hooks')
  mkdirSync(hooks, { recursive: true })
  for (const hook of ['reference-transaction', 'post-merge', 'post-checkout', 'pre-auto-gc']) writeFileSync(join(hooks, hook), `#!/bin/sh\n${mark(`hook-${hook}`)}\n`, { mode: 0o755 })
  // Hooks written in the config itself, which the hooks folder's setting does not cover.
  for (const hook of PLANTED_HOOKS) {
    setting(`hook.agent-${hook}.event`, hook)
    setting(`hook.agent-${hook}.command`, mark(`config-hook-${hook}`))
  }
  // The same under a name with an equals sign in it, which a setting given as `name=value` cannot reach.
  setting('hook.a=b.event', 'post-merge')
  setting('hook.a=b.command', mark('config-hook-equals'))
  // A program to merge a file with and one to pass its content through, for the files the repository says, and
  // one to check signatures with.
  setting('merge.a=b.driver', `${mark('merge-driver')}; exit 1`)
  setting('filter.a=b.clean', `${mark('filter-clean')}; cat`)
  setting('filter.a=b.smudge', `${mark('filter-smudge')}; cat`)
  setting('merge.verifySignatures', 'true')
  setting('gpg.program', join(dir, 'planted-gpg'))
  appendFileSync(join(common, 'config'), '\n' + settings.join(''))
  writeFileSync(join(dir, 'planted-gpg'), `#!/bin/sh\n${mark('gpg')}\nexit 1\n`, { mode: 0o755 })
  for (const name of ran()) rmSync(join(dir, name), { force: true })
}

beforeAll(() => {
  seed = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-host-fetch-seed-')))
  const origin = join(seed, 'origin.git')
  const work = join(seed, 'work')
  const other = join(seed, 'other')
  plain(seed, 'init', '-q', '--bare', '-b', 'main', origin)
  plain(seed, 'init', '-q', '-b', 'main', work)
  writeFileSync(join(work, 'menu.txt'), 'soup\n\n\n\n\n\n\ncake\n')
  // Every file is merged with the program the config names for it, when there is one.
  writeFileSync(join(work, '.gitattributes'), '*.txt merge=a=b filter=a=b\n')
  plain(work, 'add', 'menu.txt', '.gitattributes')
  plain(work, 'commit', '-qm', 'Add the menu')
  plain(work, 'remote', 'add', 'origin', '../origin.git')
  plain(work, 'push', '-q', '-u', 'origin', 'main')
  plain(seed, 'clone', '-q', origin, other)
  plain(other, 'remote', 'set-url', 'origin', '../origin.git')
})
afterAll(() => { if (seed) rmSync(seed, { recursive: true, force: true }) })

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
    // The task changed the end of the menu; origin, meanwhile, changes its start: a merge of one file's content.
    writeFileSync(join(tree, 'menu.txt'), 'soup\n\n\n\n\n\n\ncake and tea\n')
    plain(tree, 'commit', '-qam', 'Tea with the cake')
    writeFileSync(join(dir, 'other', 'menu.txt'), 'soup of the day\n\n\n\n\n\n\ncake\n')
    const next = push('bread.txt')
    plant(tree)
    expect(await gitMergeBase(tree)).toEqual({ kind: 'merged' })
    expect(plain(tree, '-c', 'core.fsmonitor=false', 'merge-base', '--is-ancestor', next, 'HEAD')).toBe('')
    expect(existsSync(join(tree, 'bread.txt'))).toBe(true)
    // Both changes are in the file: git's own merge did it, not the program the config named.
    expect(readFileSync(join(tree, 'menu.txt'), 'utf8')).toBe('soup of the day\n\n\n\n\n\n\ncake and tea\n')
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
    await expect(gitPull(work)).rejects.toThrow('This branch follows elsewhere, not origin.')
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

describe('what the repository itself could send the host to do', () => {
  it('does not put the files of a pull where the repository\'s settings say, and says why it stops', async () => {
    const { work, push } = project()
    push('bread.txt')
    const elsewhere = join(dir, 'home-of-the-person')
    mkdirSync(elsewhere)
    plain(work, 'config', 'core.worktree', elsewhere)
    await expect(gitPull(work)).rejects.toThrow('send its files to another folder (core.worktree)')
    expect(readdirSync(elsewhere)).toEqual([])
    // The same setting naming the folder the work is in moves nothing, as in a repository kept inside another.
    plain(work, 'config', 'core.worktree', work)
    await gitPull(work)
    expect(existsSync(join(work, 'bread.txt'))).toBe(true)
  })

  it('does not bring into another repository through links put in this one', async () => {
    const { work, origin } = project()
    // Another repository on this computer, with branches of its own.
    const victim = join(dir, 'victim')
    plain(dir, 'clone', '-q', origin, victim)
    plain(victim, 'branch', 'keep-me')
    const before = plain(victim, 'for-each-ref', '--format=%(refname) %(objectname)')
    // The agent's commit, in a folder it made and named as origin.
    const made = join(dir, 'made-by-agent.git')
    plain(dir, 'clone', '-q', '--bare', origin, made)
    writeFileSync(join(work, 'agent.txt'), 'agent\n')
    plain(work, 'add', 'agent.txt')
    plain(work, 'commit', '-qm', 'Agent commit')
    plain(work, 'push', '-q', '-f', made, 'main')
    plain(work, 'config', 'remote.origin.url', made)
    // Inside its own repository only: where origin's branches are kept becomes a link to the other one's branches.
    const kept = join(work, '.git', 'refs', 'remotes', 'origin')
    rmSync(kept, { recursive: true, force: true })
    symlinkSync(join(victim, '.git', 'refs', 'heads'), kept)
    const refused = await git(work, ['fetch', '--prune', 'origin'], 60_000)
    expect(refused.code).not.toBe(0)
    expect(refused.stderr).toContain('through a link, which can lead into another repository')
    expect(plain(victim, 'for-each-ref', '--format=%(refname) %(objectname)')).toBe(before)

    // The same with the objects, or with the file of packed refs.
    rmSync(kept)
    renameSync(join(work, '.git', 'objects'), join(work, '.git', 'objects-real'))
    symlinkSync(join(victim, '.git', 'objects'), join(work, '.git', 'objects'))
    expect((await git(work, ['fetch', '--prune', 'origin'], 60_000)).stderr).toContain('through a link, which can lead into another repository')
    rmSync(join(work, '.git', 'objects'))
    renameSync(join(work, '.git', 'objects-real'), join(work, '.git', 'objects'))
    rmSync(join(work, '.git', 'packed-refs'), { force: true })
    symlinkSync(join(victim, '.git', 'packed-refs'), join(work, '.git', 'packed-refs'))
    expect((await git(work, ['fetch', '--prune', 'origin'], 60_000)).stderr).toContain('through a link, which can lead into another repository')
    rmSync(join(work, '.git', 'packed-refs'))
    // A link that stays inside the repository, to a folder that holds a link out: two steps to the same place.
    const hop = join(work, '.git', 'hop')
    mkdirSync(hop)
    symlinkSync(join(victim, '.git', 'refs', 'heads'), join(hop, 'sub'))
    symlinkSync(hop, kept)
    expect((await git(work, ['fetch', '--prune', 'origin'], 60_000)).stderr).toContain('through a link, which can lead into another repository')
    rmSync(kept)
    // And one put deeper, among origin's branches.
    mkdirSync(kept)
    symlinkSync(join(victim, '.git', 'refs', 'heads'), join(kept, 'sub'))
    expect((await git(work, ['fetch', '--prune', 'origin'], 60_000)).stderr).toContain('through a link, which can lead into another repository')
    rmSync(join(kept, 'sub'))
    expect(plain(victim, 'for-each-ref', '--format=%(refname) %(objectname)')).toBe(before)
    // With the links gone it brings again.
    expect((await git(work, ['fetch', '--prune', 'origin'], 60_000)).code).toBe(0)
  })

  it('does not bring into another repository a worktree names as its own', async () => {
    const { work, origin } = project()
    const tree = join(dir, 'task')
    plain(work, 'worktree', 'add', '-q', '-b', 'perkos/task', tree)
    const victim = join(dir, 'victim')
    plain(dir, 'clone', '-q', origin, victim)
    const before = plain(victim, 'for-each-ref', '--format=%(refname) %(objectname)')
    writeFileSync(join(work, '.git', 'worktrees', 'task', 'commondir'), `${join(victim, '.git')}\n`)
    const refused = await git(tree, ['fetch', '--prune', 'origin'], 60_000)
    expect(refused.code).not.toBe(0)
    expect(refused.stderr).toContain('belongs to another repository than the one it is in')
    expect(plain(victim, 'for-each-ref', '--format=%(refname) %(objectname)')).toBe(before)
  })

  it('runs no git at all in a folder tied to a repository that does not name it as its own', async () => {
    const { work, origin, push } = project()
    const tree = join(dir, 'task')
    plain(work, 'worktree', 'add', '-q', '-b', 'perkos/task', tree)
    const victim = join(dir, 'victim')
    plain(dir, 'clone', '-q', origin, victim)
    push('bread.txt')
    const state = (): string => `${plain(victim, 'for-each-ref', '--format=%(refname) %(objectname)')}\n${plain(victim, 'status', '--porcelain')}`
    const before = state()
    const sentence = 'This folder is tied to a repository that does not name it as its own'
    const refusedEverywhere = async (folder: string): Promise<void> => {
      for (const args of [['fetch', '--prune', 'origin'], ['status', '--porcelain'], ['rev-parse', 'HEAD'], ['merge', '--ff-only', 'origin/main'], ['commit', '--allow-empty', '-m', 'x']]) {
        const result = await git(folder, args, 60_000)
        expect(result.code, args.join(' ')).not.toBe(0)
        expect(result.stderr, args.join(' ')).toContain(sentence)
      }
      await expect(gitPull(folder)).rejects.toThrow(sentence)
      expect(state()).toBe(before)
    }
    const own = readFileSync(join(tree, '.git'), 'utf8')

    // The task's folder says it is the other repository's own work folder.
    writeFileSync(join(tree, '.git'), `gitdir: ${join(victim, '.git')}\n`)
    await refusedEverywhere(tree)
    // It says it is another worktree of the other repository, which names no such folder.
    plain(victim, 'worktree', 'add', '-q', '-b', 'theirs', join(dir, 'their-task'))
    writeFileSync(join(tree, '.git'), `gitdir: ${join(victim, '.git', 'worktrees', 'their-task')}\n`)
    const withTheirs = state()
    for (const args of [['fetch', '--prune', 'origin'], ['status', '--porcelain']]) expect((await git(tree, args, 60_000)).stderr).toContain(sentence)
    expect(state()).toBe(withTheirs)
    // Its `.git` is a link to the other repository's.
    rmSync(join(tree, '.git'))
    symlinkSync(join(victim, '.git'), join(tree, '.git'))
    expect((await git(tree, ['status', '--porcelain'], 60_000)).stderr).toContain(sentence)
    // Its `.git` is a folder of its own that takes its branches and objects from the other repository.
    rmSync(join(tree, '.git'))
    mkdirSync(join(tree, '.git'))
    writeFileSync(join(tree, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(tree, '.git', 'commondir'), `${join(victim, '.git')}\n`)
    for (const args of [['fetch', '--prune', 'origin'], ['merge', '--ff-only', 'origin/main']]) expect((await git(tree, args, 60_000)).stderr).toContain(sentence)
    expect(state()).toBe(withTheirs)

    // Put back as git made it, the task's folder is its repository's own again.
    rmSync(join(tree, '.git'), { recursive: true })
    writeFileSync(join(tree, '.git'), own)
    expect((await git(tree, ['status', '--porcelain'], 60_000)).code).toBe(0)
    expect((await git(tree, ['fetch', '--prune', 'origin'], 60_000)).code).toBe(0)
  })

  it('works in a folder whose git data is kept apart only when that data says its work is there', async () => {
    const apart = join(dir, 'apart.git')
    const folder = join(dir, 'apart-work')
    plain(dir, 'init', '-q', '-b', 'main', `--separate-git-dir=${apart}`, folder)
    // Nothing says this folder is that data's work: it could be any repository's.
    expect((await git(folder, ['status', '--porcelain'], 60_000)).stderr).toContain('does not name it as its own')
    // As a repository kept inside another one is: its data names its work folder.
    plain(folder, 'config', 'core.worktree', folder)
    expect((await git(folder, ['status', '--porcelain'], 60_000)).code).toBe(0)
    writeFileSync(join(folder, 'menu.txt'), 'soup\n')
    expect((await git(folder, ['add', 'menu.txt'], 60_000)).code).toBe(0)
  })

  it('brings into a shallow repository and one that keeps its refs in tables, as it did', async () => {
    const { origin, push } = project()
    push('bread.txt')
    const shallow = join(dir, 'shallow')
    // The app can put temporary folders under a checkout whose path contains spaces.
    plain(dir, 'clone', '-q', '--depth', '1', pathToFileURL(origin).href, shallow)
    const next = push('tea.txt')
    expect((await git(shallow, ['fetch', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main'], 60_000)).code).toBe(0)
    expect(plain(shallow, 'rev-parse', 'refs/remotes/origin/main')).toBe(next)
    expect(existsSync(join(shallow, '.git', 'shallow'))).toBe(true)

    const tables = join(dir, 'tables')
    try { plain(dir, 'init', '-q', '-b', 'main', '--ref-format=reftable', tables) } catch { return }
    plain(tables, 'remote', 'add', 'origin', origin)
    push('salad.txt', 'side')
    expect((await git(tables, ['fetch', '--prune', 'origin'], 60_000)).code).toBe(0)
    expect(plain(tables, 'for-each-ref', '--format=%(refname)', 'refs/remotes/origin').split('\n')).toEqual(['refs/remotes/origin/main', 'refs/remotes/origin/side'])
    plain(origin, 'branch', '-D', 'side')
    expect((await git(tables, ['fetch', '--prune', 'origin'], 60_000)).code).toBe(0)
    expect(plain(tables, 'for-each-ref', '--format=%(refname)', 'refs/remotes/origin')).toBe('refs/remotes/origin/main')
  })
})

describe('what the host passes to git', () => {
  /**
   * A stand-in git first on PATH. It writes down each fetch and read of branches (the words, the folder it ran in,
   * and the variables of the environment that are git's), then hands it to the real git, with GitHub's address
   * replaced by a folder on this computer. `refuse` makes it answer for GitHub over https as GitHub answers
   * someone who is not signed in.
   */
  function standIn(origin: string, refuse: 'nothing' | 'https' | 'both' | 'gone' | 'dns' = 'nothing'): () => Array<{ args: string[]; cwd: string; env: Record<string, string> }> {
    const real = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim()
    const bin = join(dir, 'stand-in')
    mkdirSync(bin)
    // When TMPDIR is inside our ESM checkout, the extensionless executable would inherit its module type.
    writeFileSync(join(bin, 'package.json'), JSON.stringify({ type: 'commonjs' }))
    const log = join(dir, 'calls.jsonl')
    writeFileSync(join(bin, 'git'), `#!${process.execPath}
const { execFileSync } = require('node:child_process'); const fs = require('node:fs');
let args = process.argv.slice(2);
if (args.includes('fetch') || args.includes('ls-remote')) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.startsWith('GIT_')));
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, cwd: process.cwd(), env }) + '\\n');
  const https = args.some(arg => arg.startsWith('https://github.com/')); const ssh = args.some(arg => arg.startsWith('git@github.com:'));
  if (https && ${JSON.stringify(refuse)} === 'gone') {
    process.stderr.write("remote: Repository not found.\\nfatal: repository 'https://github.com/Owner/Repo.git/' not found\\n");
    process.exit(128);
  }
  if (https && ${JSON.stringify(refuse)} === 'dns' && fs.readFileSync(${JSON.stringify(log)}, 'utf8').trim().split('\\n').length <= 3) {
    process.stderr.write('fatal: unable to access https://github.com/Owner/Repo.git/: Could not resolve host: github.com\\n');
    process.exit(128);
  }
  if ((https && ['https', 'both'].includes(${JSON.stringify(refuse)})) || (ssh && ${JSON.stringify(refuse)} === 'both')) {
    process.stderr.write(https ? "fatal: could not read Username for 'https://github.com': terminal prompts disabled\\n" : 'git@github.com: Permission denied (publickey).\\nfatal: Could not read from remote repository.\\n');
    process.exit(128);
  }
  args = args.map(arg => (arg.startsWith('https://github.com/') || arg.startsWith('git@github.com:') ? ${JSON.stringify(origin)} : arg));
}
try { process.stdout.write(execFileSync(${JSON.stringify(real)}, args, { stdio: ['ignore', 'pipe', 'pipe'] })) }
catch (error) { if (error.stdout) process.stdout.write(error.stdout); process.stderr.write(error.stderr || error.message); process.exit(1) }
`)
    chmodSync(join(bin, 'git'), 0o755)
    vi.stubEnv('PATH', `${bin}:${process.env['PATH']}`)
    return () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { args: string[]; cwd: string; env: Record<string, string> })
  }

  afterEach(() => { vi.unstubAllEnvs() })

  it.each(['fetch', 'pull'])('retries GitHub DNS failures during %s', async command => {
    const { work, origin, push } = project()
    const next = push('bread.txt')
    plain(work, 'remote', 'set-url', 'origin', 'https://github.com/Owner/Repo.git')
    const calls = standIn(origin, 'dns')
    const args = command === 'fetch' ? ['fetch', 'origin'] : ['pull', '--ff-only']
    expect((await git(work, args, 60_000)).code).toBe(0)
    expect(calls()).toHaveLength(4)
    expect(plain(work, 'rev-parse', command === 'fetch' ? 'refs/remotes/origin/main' : 'HEAD')).toBe(next)
  })

  it('reaches GitHub at its https address only, with no setting of the person or the computer and gh as the only helper', async () => {
    const { work, origin, push } = project()
    const next = push('bread.txt')
    plain(work, 'remote', 'set-url', 'origin', 'git@github.com:Owner/Repo.git')
    const calls = standIn(origin)
    vi.stubEnv('GIT_SSH_COMMAND', 'the-person-set-this')
    vi.stubEnv('GIT_CONFIG_COUNT', '1')
    vi.stubEnv('GIT_CONFIG_KEY_0', 'core.sshCommand')
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'the-person-set-this-too')
    expect((await git(work, ['fetch', '--prune', 'origin'], 60_000)).code).toBe(0)
    expect(plain(work, 'rev-parse', 'refs/remotes/origin/main')).toBe(next)
    const [call] = calls().slice(-1)
    const args = call?.args ?? []
    const at = args.indexOf('https://github.com/Owner/Repo.git')
    expect(at).toBeGreaterThan(0)
    expect(args.some(arg => arg.includes('git@github.com'))).toBe(false)
    // Nothing after the address but what is brought, and nothing before it that git could take for an option.
    expect(args[at - 1]).toBe('--end-of-options')
    expect(args.slice(at + 1)).toEqual(['+refs/heads/*:refs/remotes/origin/*'])
    // The person's and the computer's settings are not read, and of git's own variables only these are set.
    expect(call?.env).toEqual({ GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' })
    // gh is the only helper: the list is emptied first.
    const helpers = args.filter(arg => arg.startsWith('credential.helper='))
    expect(helpers[0]).toBe('credential.helper=')
    expect(helpers.slice(1).every(helper => /auth git-credential$/.test(helper))).toBe(true)
    // No housekeeping from the folder made for it, said three ways and once more on the command itself.
    for (const setting of ['gc.auto=0', 'maintenance.auto=false', 'fetch.writeCommitGraph=false', 'core.hooksPath=/dev/null', 'core.fsmonitor=false']) expect(args, setting).toContain(setting)
    expect(args).toContain('--no-auto-maintenance')
    // It runs in the folder made for it, never in the repository.
    expect(call?.cwd).not.toBe(work)
    expect(basename(args.find(arg => arg.startsWith('--git-dir=')) ?? '')).toBe(basename(call?.cwd ?? 'none'))
    expect(basename(call?.cwd ?? '')).toMatch(/^perkos-origin-/)
  })

  it('reads origin\'s branches the same way, and adds nothing of its own to that', async () => {
    const { work, origin } = project()
    plain(work, 'remote', 'set-url', 'origin', 'https://github.com/Owner/Repo')
    const calls = standIn(origin)
    const listed = await git(work, ['ls-remote', '--symref', 'origin', 'HEAD'], 60_000)
    expect(listed.stdout).toMatch(/^ref:\s+refs\/heads\/main\s+HEAD/m)
    const args = calls().at(-1)?.args ?? []
    expect(args.slice(args.indexOf('ls-remote'))).toEqual(['ls-remote', '--symref', '--end-of-options', 'https://github.com/Owner/Repo.git', 'HEAD'])
    expect(args).not.toContain('--no-auto-maintenance')
  })

  it('tries GitHub\'s ssh address when https is not let in, for a person who reads GitHub with an ssh key', async () => {
    const { work, origin, push } = project()
    const next = push('bread.txt')
    plain(work, 'remote', 'set-url', 'origin', 'https://github.com/Owner/Repo.git')
    const calls = standIn(origin, 'https')
    expect((await git(work, ['fetch', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main'], 60_000)).code).toBe(0)
    expect(plain(work, 'rev-parse', 'refs/remotes/origin/main')).toBe(next)
    const [first, second] = calls().slice(-2)
    expect(first?.args).toContain('https://github.com/Owner/Repo.git')
    expect(second?.args).toContain('git@github.com:Owner/Repo.git')
    // Still no setting of the person's, and ssh is told never to stop and ask.
    expect(second?.env).toMatchObject({ GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' })
    expect(second?.args.some(arg => arg.startsWith('credential.helper=!'))).toBe(false)
  })

  it('says to sign in to GitHub when neither way is let in', async () => {
    const { work, origin } = project()
    plain(work, 'remote', 'set-url', 'origin', 'git@github.com:Owner/Repo.git')
    standIn(origin, 'both')
    const fetched = await git(work, ['fetch', '--prune', 'origin'], 60_000)
    expect(fetched.code).not.toBe(0)
    expect(fetched.stderr).toBe('GitHub did not let this computer read Owner/Repo. Sign in to GitHub here with an account that can read it: run `gh auth login` in a terminal.')
  })

  it('does not try another way for a repository that is not there, and keeps GitHub\'s own words', async () => {
    const { work, origin } = project()
    plain(work, 'remote', 'set-url', 'origin', 'https://github.com/Owner/Repo.git')
    const calls = standIn(origin, 'gone')
    const fetched = await git(work, ['fetch', '--prune', 'origin'], 60_000)
    expect(fetched.code).not.toBe(0)
    expect(fetched.stderr).toContain('Repository not found')
    expect(calls().filter(call => call.args.includes('fetch'))).toHaveLength(1)
  })

  it('does not try another way for a failure that is no refusal to sign in', async () => {
    const { work } = project()
    plain(work, 'remote', 'set-url', 'origin', 'https://github.com/Owner/Repo.git')
    // GitHub's address goes to a folder that is not there: a failure of another kind.
    const calls = standIn(join(dir, 'nowhere.git'))
    const fetched = await git(work, ['fetch', '--prune', 'origin'], 60_000)
    expect(fetched.code).not.toBe(0)
    expect(calls().filter(call => call.args.includes('fetch'))).toHaveLength(1)
  })

  it('makes its folders in the folder the app names for them, and clears what an earlier run left there', async () => {
    const { work, push } = project()
    const next = push('bread.txt')
    const host = join(dir, 'host-git')
    mkdirSync(join(host, 'perkos-origin-left-behind'), { recursive: true })
    writeFileSync(join(host, 'not-ours.txt'), 'kept')
    setHostFolder(host)
    try {
      expect(readdirSync(host)).toEqual(['not-ours.txt'])
      expect(statSync(host).mode & 0o777).toBe(0o700)
      const calls = standIn(join(dir, 'unused'))
      expect((await git(work, ['fetch', '--prune', 'origin'], 60_000)).code).toBe(0)
      expect(plain(work, 'rev-parse', 'refs/remotes/origin/main')).toBe(next)
      // The folder was made inside it, and is gone afterwards.
      expect(calls().at(-1)?.cwd.startsWith(join(realpathSync(host), 'perkos-origin-'))).toBe(true)
      expect(readdirSync(host)).toEqual(['not-ours.txt'])
    } finally { setHostFolder(undefined) }
  })
})

describe('the address the host brings from', () => {
  it('reaches GitHub at its https address whatever form the repository has, so only gh signs in and only there', () => {
    for (const url of ['git@github.com:PerkOS-xyz/PerkOS-Runtime.git', 'https://github.com/PerkOS-xyz/PerkOS-Runtime', 'ssh://git@github.com/PerkOS-xyz/PerkOS-Runtime.git', ' https://github.com/PerkOS-xyz/PerkOS-Runtime.git\n']) {
      expect(originAddress(url, '/repo'), url).toEqual({ url: 'https://github.com/PerkOS-xyz/PerkOS-Runtime.git', github: true, repo: 'PerkOS-xyz/PerkOS-Runtime' })
    }
    // Written any other way it is still GitHub: with a port, a user, no user, over http, with slashes to spare.
    for (const url of ['https://github.com:443/PerkOS-xyz/PerkOS-Runtime.git', 'https://someone@github.com/PerkOS-xyz/PerkOS-Runtime.git', 'http://github.com/PerkOS-xyz/PerkOS-Runtime.git', 'ssh://github.com/PerkOS-xyz/PerkOS-Runtime', 'github.com:PerkOS-xyz/PerkOS-Runtime', 'git@github.com:/PerkOS-xyz/PerkOS-Runtime', 'https://github.com/PerkOS-xyz/PerkOS-Runtime.git//', 'HTTPS://GitHub.com/PerkOS-xyz/PerkOS-Runtime.git']) {
      expect(originAddress(url, '/repo'), url).toMatchObject({ url: 'https://github.com/PerkOS-xyz/PerkOS-Runtime.git', github: true })
    }
    // Something at GitHub that is no repository's address is refused, not passed on with the person's settings.
    for (const url of ['https://github.com/', 'https://github.com/PerkOS-xyz', 'git@github.com:PerkOS-xyz', 'https://github.com/PerkOS-xyz/PerkOS-Runtime/tree/main', 'https://github.com/PerkOS-xyz/..']) expect(originAddress(url, '/repo'), url).toBeUndefined()
    // Another host that only has the name in it is another host.
    expect(originAddress('https://github.com.example.com/a/b.git', '/repo')).toEqual({ url: 'https://github.com.example.com/a/b.git', github: false })
    expect(originAddress('https://notgithub.com/a/b.git', '/repo')).toEqual({ url: 'https://notgithub.com/a/b.git', github: false })
  })

  it('takes a plain address or a folder as it is, and nothing that is a command or an option', () => {
    expect(originAddress('https://git.example.com/cafe/site.git', '/repo')).toEqual({ url: 'https://git.example.com/cafe/site.git', github: false })
    expect(originAddress('ssh://git@git.example.com:2222/cafe/site.git', '/repo')).toEqual({ url: 'ssh://git@git.example.com:2222/cafe/site.git', github: false })
    expect(originAddress('git@git.example.com:cafe/site.git', '/repo')).toEqual({ url: 'git@git.example.com:cafe/site.git', github: false })
    expect(originAddress('/srv/git/site.git', '/repo')).toEqual({ url: '/srv/git/site.git', github: false })
    expect(originAddress('file:///srv/git/site.git', '/repo')).toEqual({ url: 'file:///srv/git/site.git', github: false })
    expect(originAddress('../site.git', '/home/cafe/repo')).toEqual({ url: '/home/cafe/site.git', github: false })
    expect(originAddress('buildhost:cafe/site.git', '/repo')).toEqual({ url: 'buildhost:cafe/site.git', github: false })
    // A scheme in capitals makes git look for a program of that name: only the spelling git knows is taken.
    for (const url of ['FILE:///srv/git/site.git', 'SSH://git@git.example.com/cafe/site.git', 'Https://git.example.com/cafe/site.git']) expect(originAddress(url, '/repo'), url).toBeUndefined()
    for (const url of ['', '  ', 'ext::sh -c "id"', 'fd::17', 'transport::address', '--upload-pack=id', '-oProxyCommand=id', '-host:path', 'git@-host:path', 'https://git.example.com/a b', 'two\nlines', 'a host:path', 'c:']) {
      expect(originAddress(url, '/repo'), JSON.stringify(url)).toBeUndefined()
    }
  })
})
