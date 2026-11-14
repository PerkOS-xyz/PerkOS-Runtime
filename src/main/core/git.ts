/**
 * Git and GitHub for a project's folder: what changed, a branch for the work,
 * a commit, a push, and a pull request. Every step is the person's click; the
 * app runs git and the GitHub CLI (`gh`) signed in on this computer, and never
 * holds a token. Work goes on a branch: pushing straight to the base branch
 * (main) is refused, and so is a commit that looks like it carries a key.
 */
import { execFile } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { appendFile, copyFile, mkdir, readFile, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { GitFile, GitPullRequest, GitStatus } from '../../shared/contract'
import { agentEnvironment } from './agent-env'
import { findCli } from './cli'
import { looksSecret } from './knowledge/note'

/** The longest a git or gh command may take; pushes and pull requests reach the network. */
const LOCAL_MS = 20_000
const NETWORK_MS = 120_000
/** The most diff text sent to a window. */
const MOST_DIFF = 200_000

interface Run {
  code: number | null
  stdout: string
  stderr: string
}

function run(binary: string, args: readonly string[], cwd: string, timeoutMs = LOCAL_MS, env?: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<Run> {
  return new Promise(resolve => {
    execFile(binary, args, {
      cwd,
      signal,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      // Never stop to ask for a password in a terminal nobody sees.
      env: { ...(env ?? process.env), GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', GIT_OPTIONAL_LOCKS: '0' },
    }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === 'number' ? (error as unknown as { code: number }).code : null
      resolve({ code, stdout: String(stdout), stderr: String(stderr) || (error !== null && code === null ? error.message : '') })
    })
  })
}

function gitBinary(): string {
  return findCli('git') ?? 'git'
}

export async function git(folder: string, args: readonly string[], timeoutMs?: number, signal?: AbortSignal): Promise<Run> {
  // Bringing from the project's origin is the host's to do, with the host's sign-in: see `fromOrigin`.
  if (['fetch', 'pull', 'ls-remote'].includes(args[0] ?? '')) return fromOrigin(folder, args, timeoutMs)
  const isolated = agentEnvironment()
  for (const key of Object.keys(isolated.env)) if (key.startsWith('GIT_')) delete isolated.env[key]
  isolated.env.LC_ALL = 'C'
  isolated.env.LANG = 'C'
  try {
    // Read filter names as data, then override every executable driver before touching files.
    const config = await run(gitBinary(), ['-c', 'safe.bareRepository=explicit', 'config', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process|required)$'], folder, timeoutMs, isolated.env, signal)
    const overrides = config.stdout.split('\n').filter(Boolean).flatMap(key => ['-c', key + (key.endsWith('.required') ? '=false' : '=')])
    return await run(gitBinary(), ['-c', 'safe.bareRepository=explicit', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...overrides, ...(args[0] === 'diff' ? ['diff', '--no-ext-diff', '--no-textconv', ...args.slice(1)] : args)], folder, timeoutMs, isolated.env, signal)
  } finally { isolated.dispose() }
}

/** A failed run with one sentence, for the callers that show git's first line. */
const refused = (sentence: string): Run => ({ code: 1, stdout: '', stderr: sentence })

/**
 * Where the host brings from, for a repository's origin as its config names it.
 *
 * A repository on GitHub is always reached at its https address, whatever form the config has, so that the only
 * sign-in used is the host's own `gh` and it is only ever offered to github.com. Another host or a folder is
 * reached as it is written, when it is one of the plain forms: a web or ssh address, `user@host:path`, or a
 * folder. Anything else is refused: a remote helper (`ext::...`) runs a command of the config's choosing.
 * @param url - `remote.origin.url` as the config has it.
 * @param folder - the repository's folder, for an address that is a folder next to it.
 * @returns the address and whether it is GitHub, or undefined when it is none the host fetches from.
 */
export function originAddress(url: string, folder: string): { url: string; github: boolean } | undefined {
  const text = url.trim()
  // One line, and nothing git would read as an option or as a remote helper.
  // eslint-disable-next-line no-control-regex
  if (text === '' || text.startsWith('-') || /[\u0000-\u001f\u007f]/.test(text)) return undefined
  const repo = githubRepo(text)
  if (repo !== undefined) return { url: `https://github.com/${repo}.git`, github: true }
  if (/^(https?|ssh|git|file):\/\/[^\s]+$/i.test(text)) return { url: text, github: false }
  if (isAbsolute(text)) return { url: text, github: false }
  if (text.includes('::')) return undefined
  // `user@host:path`, as ssh writes it. A host is letters, digits, dots and dashes, and does not start with a dash.
  if (/^(?:[\w.+-]+@)?[A-Za-z0-9][A-Za-z0-9.-]*:(?!\/\/)\S+$/.test(text)) return { url: text, github: false }
  // A folder written from the repository's own.
  if (!text.includes(':')) return { url: resolve(folder, text), github: false }
  return undefined
}

/** The parts of a repository a clean folder shares with it, so that what is brought lands in the repository itself. */
const SHARED = ['objects', 'refs', 'packed-refs', 'shallow', 'reftable'] as const

/**
 * Run `git fetch`, `git ls-remote` or `git pull --ff-only` against the project's origin, as the host and with the
 * host's sign-in, without loading anything an agent can write.
 *
 * An agent works in a worktree of the project's repository and can write its config and its hooks. A plain
 * `git fetch` there reads them: an ssh command, a credential helper, a file-system monitor, a hook or a rewritten
 * address would run with the host's environment and its sign-in to GitHub. So the command does not run in the
 * repository. It runs in a folder made for it, whose config is written here and has no hooks, and which shares
 * the repository's objects and refs: what is fetched lands in the repository, and nothing of the repository's
 * own settings is read. The address is read from the config as data and checked (see `originAddress`).
 *
 * Checked with git 2.54 on macOS: refs kept loose and packed, a pruned branch, a linked worktree, and a
 * repository with an ssh command, a monitor, a credential helper, a hook and a rewritten address planted in it.
 * Not tried on Windows, where sharing a file needs a link the system may refuse: there the packed refs are
 * copied, and a branch the origin dropped may stay listed until the next fetch that can link.
 *
 * @param folder - the project's folder or a task's worktree.
 * @param args - `fetch [--no-tags] [--prune] origin [refspec...]`, `ls-remote [--symref] origin [ref...]` or
 * `pull --ff-only`.
 */
async function fromOrigin(folder: string, args: readonly string[], timeoutMs?: number): Promise<Run> {
  const [command, ...rest] = args
  const flags = rest.filter(arg => arg.startsWith('-'))
  const words = rest.filter(arg => !arg.startsWith('-'))
  const allowed = command === 'fetch' ? ['--no-tags', '--prune'] : command === 'ls-remote' ? ['--symref'] : ['--ff-only']
  if (flags.some(flag => !allowed.includes(flag))) throw new Error(`git ${args.join(' ')} is not a way the host brings from origin.`)
  if (command === 'pull') {
    if (!flags.includes('--ff-only') || words.length > 0) throw new Error('The host only pulls when the branch can move forward without a merge.')
    // What the branch follows, read as data: only a branch of origin is brought.
    const branch = (await git(folder, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim()
    const [remote, merge] = branch === '' ? [] : await Promise.all(['remote', 'merge'].map(async key => (await git(folder, ['config', '--get', `branch.${branch}.${key}`])).stdout.trim()))
    const name = merge?.startsWith('refs/heads/') === true ? merge.slice('refs/heads/'.length) : ''
    if (remote !== 'origin' || name === '' || (await git(folder, ['check-ref-format', `refs/heads/${name}`])).code !== 0) return refused('This branch does not follow a branch of origin, so there is nothing to bring it up to date from.')
    const fetched = await fromOrigin(folder, ['fetch', '--no-tags', 'origin', `+refs/heads/${name}:refs/remotes/origin/${name}`], timeoutMs)
    if (fetched.code !== 0) return fetched
    return git(folder, ['merge', '--ff-only', `refs/remotes/origin/${name}`], timeoutMs)
  }
  if (words[0] !== 'origin') throw new Error('The host brings from origin only.')
  const refs = words.slice(1)

  const [common, origin, objectFormat, refStorage] = await Promise.all([
    git(folder, ['rev-parse', '--git-common-dir']),
    git(folder, ['config', '--get', 'remote.origin.url']),
    git(folder, ['config', '--get', 'extensions.objectformat']),
    git(folder, ['config', '--get', 'extensions.refstorage']),
  ])
  if (common.code !== 0) return common
  const address = origin.code === 0 ? originAddress(origin.stdout, folder) : undefined
  if (address === undefined) return refused(origin.code === 0 ? 'This project\'s origin is not an address this computer brings from. Set it to a web or ssh address, or a folder.' : 'This project has no origin to bring from.')
  // How the repository keeps its objects and refs, which the clean folder has to say too. Only the known ways.
  const hash = objectFormat.stdout.trim().toLowerCase()
  const storage = refStorage.stdout.trim().toLowerCase()
  if ((hash !== '' && hash !== 'sha1' && hash !== 'sha256') || (storage !== '' && storage !== 'files' && storage !== 'reftable')) return refused('This repository is kept in a way this version of PerkOS Runtime does not bring into.')
  const extensions = [...(hash === '' ? [] : [`\tobjectformat = ${hash}`]), ...(storage === '' ? [] : [`\trefstorage = ${storage}`])]

  const shared = realpathSync(resolve(folder, common.stdout.trim()))
  const clean = await mkdtemp(join(tmpdir(), 'perkos-origin-'))
  try {
    await writeFile(join(clean, 'HEAD'), 'ref: refs/heads/perkos-host-brings\n')
    await writeFile(join(clean, 'config'), `[core]\n\trepositoryformatversion = ${extensions.length > 0 ? 1 : 0}\n\tbare = true\n${extensions.length > 0 ? `[extensions]\n${extensions.join('\n')}\n` : ''}`)
    for (const name of SHARED) {
      const target = join(shared, name)
      const found = statSync(target, { throwIfNoEntry: false })
      if (found === undefined) continue
      // A folder is linked as a junction on Windows, which needs no special right there.
      await symlink(target, join(clean, name), found.isDirectory() ? 'junction' : 'file').catch(async (error: unknown) => {
        if (found.isDirectory()) throw error
        await copyFile(target, join(clean, name))
      })
    }
    const env = { ...process.env }
    for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key]
    Object.assign(env, { GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', LANG: 'C' })
    const settings = [
      '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
      // No housekeeping from here: this folder does not see the worktrees' own heads, and would take their work for unused.
      '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'fetch.writeCommitGraph=false',
    ]
    if (address.github) {
      // GitHub: no settings of the person's or the computer's either, and gh as the only helper, as for a push.
      Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' })
      const gh = findCli('gh')
      settings.push('-c', 'credential.helper=', ...(gh === undefined ? [] : ['-c', `credential.helper=!"${gh.replaceAll('"', '\\"')}" auth git-credential`]))
    }
    const spec = command === 'fetch' && refs.length === 0 ? ['+refs/heads/*:refs/remotes/origin/*'] : refs
    return await run(gitBinary(), [`--git-dir=${clean}`, ...settings, command ?? '', ...flags, '--end-of-options', address.url, ...spec], clean, timeoutMs, env)
  } finally { await rm(clean, { recursive: true, force: true }) }
}

/** The first useful line of what git or gh printed when it failed. */
function failure(result: Run, fallback: string): Error {
  const line = `${result.stderr}\n${result.stdout}`.split('\n').map(each => each.trim().replace(/^(fatal|error|hint):\s*/i, '')).find(each => each !== '')
  return new Error(line === undefined ? fallback : line.charAt(0).toUpperCase() + line.slice(1))
}

function ensureFolder(folder: string): void {
  if (statSync(folder, { throwIfNoEntry: false })?.isDirectory() !== true) throw new Error('The project\'s folder is gone (it was moved or deleted). Choose it again on the project.')
}

/**
 * @param url - a remote's address, such as `git@github.com:PerkOS-xyz/PerkOS-Runtime.git`.
 * @returns `owner/repo` when it is on GitHub.
 */
export function githubRepo(url: string): string | undefined {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url.trim())
  return match === null || match[2] === '.' || match[2] === '..' ? undefined : `${match[1]}/${match[2]}`
}

const KIND: Record<string, GitFile['status']> = { M: 'modified', T: 'modified', A: 'added', D: 'deleted', R: 'renamed', C: 'added', U: 'conflict', '?': 'untracked' }

/**
 * Read `git status --porcelain=v1 -b -z`.
 * @param output - what git printed.
 * @returns the branch line's parts and the changed files.
 */
export function parseStatus(output: string): { branch?: string; upstream?: string; ahead: number; behind: number; files: GitFile[] } {
  const entries = output.split('\0')
  const head = entries[0]?.startsWith('## ') === true ? entries.shift()?.slice(3) ?? '' : ''
  const branchMatch = /^(?:No commits yet on )?([^.\s]+(?:\.(?!\.)[^.\s]+)*)(?:\.\.\.(\S+))?(?: \[(.*)\])?$/.exec(head)
  const flags = branchMatch?.[3] ?? ''
  const files: GitFile[] = []
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index] ?? ''
    if (entry.length < 4) continue
    const x = entry[0] ?? ' '
    const y = entry[1] ?? ' '
    const path = entry.slice(3)
    // A rename or copy carries the old path in the next entry.
    if (x === 'R' || x === 'C') index += 1
    const conflict = x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')
    const code = conflict ? 'U' : x === '?' ? '?' : x !== ' ' ? x : y
    files.push({ path, status: KIND[code] ?? 'modified', staged: x !== ' ' && x !== '?' })
  }
  return {
    ...(branchMatch?.[1] === undefined || branchMatch[1] === 'HEAD' ? {} : { branch: branchMatch[1] }),
    ...(branchMatch?.[2] === undefined ? {} : { upstream: branchMatch[2] }),
    ahead: Number(/ahead (\d+)/.exec(flags)?.[1] ?? 0),
    behind: Number(/behind (\d+)/.exec(flags)?.[1] ?? 0),
    files,
  }
}

/**
 * @param folder - a project's folder.
 * @returns whether it is a git repository, its branch, what changed, and where it lives on GitHub.
 */
export async function gitStatus(folder: string): Promise<GitStatus> {
  ensureFolder(folder)
  const inside = await git(folder, ['rev-parse', '--is-inside-work-tree'])
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') return { repo: false, ahead: 0, behind: 0, files: [] }
  const [status, origin, base] = await Promise.all([
    git(folder, ['status', '--porcelain=v1', '-b', '-z', '--untracked-files=all']),
    git(folder, ['config', '--get', 'remote.origin.url']),
    baseBranch(folder),
  ])
  if (status.code !== 0) throw failure(status, 'Git could not read this folder.')
  const parsed = parseStatus(status.stdout)
  const github = origin.code === 0 ? githubRepo(origin.stdout) : undefined
  return { repo: true, ...parsed, ...(base === undefined ? {} : { base }), ...(github === undefined ? {} : { github }) }
}

/** The branch work starts from: what origin calls its default, or main, or master. */
async function baseBranch(folder: string): Promise<string | undefined> {
  const remote = await git(folder, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])
  if (remote.code === 0 && remote.stdout.trim() !== '') return remote.stdout.trim().replace(/^origin\//, '')
  for (const name of ['main', 'master']) {
    if ((await git(folder, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`])).code === 0) return name
  }
  return undefined
}

/**
 * @param folder - a project's folder.
 * @param path - one file, or every change when absent.
 * @param from - the commit to compare with; the last one when absent.
 * @returns the diff against that commit, new files included, shortened when it is long.
 */
export async function gitDiff(folder: string, path?: string, from = 'HEAD'): Promise<string> {
  ensureFolder(folder)
  const status = await gitStatus(folder)
  const untracked = status.files.filter(file => file.status === 'untracked' && (path === undefined || file.path === path))
  const hasHead = (await git(folder, ['rev-parse', '--verify', '--quiet', 'HEAD'])).code === 0
  const tracked = await git(folder, hasHead ? ['diff', from, '--', ...(path === undefined ? [] : [path])] : ['diff', '--cached', '--', ...(path === undefined ? [] : [path])])
  let text = tracked.stdout
  for (const file of untracked) {
    // A new file shows as all added lines.
    const added = await git(folder, ['diff', '--no-index', '--', '/dev/null', file.path])
    text += added.stdout
  }
  return text.length > MOST_DIFF ? `${text.slice(0, MOST_DIFF)}\n… (the rest is too long to show here)\n` : text
}

/**
 * Start a branch for the work, from where the folder is now.
 * @param folder - a project's folder.
 * @param name - the branch, such as `feat/menu-page`.
 */
export async function gitBranch(folder: string, name: string): Promise<GitStatus> {
  ensureFolder(folder)
  const clean = name.trim()
  if ((await git(folder, ['check-ref-format', '--branch', clean])).code !== 0 || clean.startsWith('-')) throw new Error('That is not a branch name git accepts. Try one like feat/menu-page.')
  const result = await git(folder, ['switch', '-c', clean])
  if (result.code !== 0) throw failure(result, 'Git could not start the branch.')
  return gitStatus(folder)
}

/**
 * Commit every change in the folder with the person's message. The author is
 * whoever git is set up for on this computer; nothing is added to the message.
 * @param folder - a project's folder.
 * @param message - the commit message.
 */
export async function gitCommit(folder: string, message: string): Promise<GitStatus> {
  ensureFolder(folder)
  const text = message.trim()
  if (text === '') throw new Error('Write what the change does, as the commit message.')
  const before = await gitStatus(folder)
  if (!before.repo) throw new Error('This folder is not a git repository.')
  if (before.files.length === 0) throw new Error('There is nothing to commit: no file changed.')
  if (before.files.some(file => file.status === 'conflict')) throw new Error('Some files still have merge conflicts. Resolve them first.')
  const added = await git(folder, ['add', '-A'])
  if (added.code !== 0) throw failure(added, 'Git could not stage the changes.')
  for (const file of before.files) {
    const staged = await git(folder, ['diff', '--cached', '--', `:(literal)${file.path}`])
    if (staged.code !== 0) throw failure(staged, 'Git could not read the staged changes.')
    const additions = staged.stdout.split('\n').filter(line => line.startsWith('+') && !line.startsWith('+++')).map(line => line.slice(1)).join('\n')
    if (looksSecret(additions)) {
      await git(folder, ['reset', '-q'])
      throw new Error(`These changes in ${file.path} look like they carry a key, a token or a password. Take it out (keys belong in Settings or an ignored .env file), then commit.`)
    }
  }
  const result = await git(folder, ['commit', '-q', '-m', text])
  if (result.code !== 0) throw failure(result, 'Git could not commit.')
  return gitStatus(folder)
}

/**
 * Push the exact commit to the canonical GitHub URL with isolated configuration. The base branch (main) is never pushed from here:
 * work goes on a branch and reaches main through a pull request.
 * @param folder - a project's folder.
 */
export async function gitPush(folder: string, destination?: { github: string; branch: string }): Promise<GitStatus> {
  const status = await gitStatus(folder)
  if (destination) {
    if (githubRepo(`https://github.com/${destination.github}.git`) !== destination.github || (await git(folder, ['check-ref-format', `refs/heads/${destination.branch}`])).code !== 0) throw new Error('Invalid task push destination.')
    status.github = destination.github
    status.branch = destination.branch
  }
  if (!status.repo) throw new Error('This folder is not a git repository.')
  if (status.branch === undefined) throw new Error('Git is not on a branch here. Start a branch first.')
  if (status.base !== undefined && status.branch === status.base) throw new Error(`This is ${status.base}. Start a branch for the work, then push it and open a pull request.`)
  if (status.github === undefined) throw new Error('Push needs a github.com repository.')
  const head = await git(folder, ['rev-parse', '--verify', 'HEAD^{commit}'])
  const sha = head.stdout.trim()
  if (head.code !== 0 || !/^[a-f0-9]{40,64}$/.test(sha)) throw new Error('Git could not resolve the commit to push.')
  const objects = await git(folder, ['rev-parse', '--git-path', 'objects'])
  if (objects.code !== 0) throw failure(objects, 'Git could not find the commit objects.')
  // No repository, global or system config from the writable worktree is loaded.
  // The host's gh is the only credential helper; URL rewrites and pushurl cannot redirect it.
  const isolated = await mkdtemp(join(tmpdir(), 'perkos-push-'))
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key]
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OBJECT_DIRECTORY: resolve(folder, objects.stdout.trim()) })
  try {
    const initialized = await run(gitBinary(), ['-c', 'init.templateDir=', 'init', '--bare', isolated], isolated, LOCAL_MS, env)
    if (initialized.code !== 0) throw failure(initialized, 'Git could not prepare the push.')
    const helper = `!"${ghBinary().replaceAll('"', '\\"')}" auth git-credential`
    const result = await run(gitBinary(), ['-c', 'core.hooksPath=/dev/null', '-c', 'credential.helper=', '-c', `credential.helper=${helper}`, 'push', '--no-verify', `https://github.com/${status.github}.git`, `${sha}:refs/heads/${status.branch}`], isolated, NETWORK_MS, env)
    if (result.code !== 0) throw failure(result, 'Git could not push. Check that this computer can reach the repository.')
  } finally { await rm(isolated, { recursive: true, force: true }) }
  return gitStatus(folder)
}

/** What bringing a task branch up to date with its base did. */
export type MergeBaseResult = { kind: 'current' | 'merged' | 'dirty' } | { kind: 'conflicts'; files: string[]; kept?: true }

/**
 * Bring a task's branch up to date with its base by merging the latest base into it. A merge, not a rebase: the
 * pull request is never rewritten, so the push that follows is a plain one. Uncommitted work is never touched, and
 * a merge with conflicts is undone, naming the files.
 * @param folder - a task's worktree.
 * @param keepConflicts - leave a merge with conflicts open in the folder, its markers in the files, for the builder
 *   to resolve there; `gitFinishMerge` records it afterwards. A builder often cannot run git itself.
 */
export async function gitMergeBase(folder: string, keepConflicts = false): Promise<MergeBaseResult> {
  ensureFolder(folder)
  const status = await gitStatus(folder)
  if (!status.repo) throw new Error('This folder is not a git repository.')
  if (status.files.length > 0) return { kind: 'dirty' }
  const base = (await baseBranch(folder)) ?? 'main'
  if ((await git(folder, ['check-ref-format', `refs/heads/${base}`])).code !== 0) throw new Error('The base branch has an invalid name.')
  const fetched = await git(folder, ['fetch', '--no-tags', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`], NETWORK_MS)
  if (fetched.code !== 0) throw failure(fetched, `Git could not fetch the latest ${base}.`)
  if ((await git(folder, ['merge-base', '--is-ancestor', `origin/${base}`, 'HEAD'])).code === 0) return { kind: 'current' }
  const merged = await git(folder, ['merge', '--no-edit', '-m', `Merge the latest ${base} into this task`, `origin/${base}`])
  if (merged.code === 0) return { kind: 'merged' }
  const files = (await git(folder, ['diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').map(line => line.trim()).filter(Boolean)
  if (keepConflicts && files.length > 0) return { kind: 'conflicts', files, kept: true }
  await git(folder, ['merge', '--abort'])
  return { kind: 'conflicts', files }
}

/** What finishing a merge left open for the builder did. */
export type MergeFinish = { kind: 'none' | 'merged' } | { kind: 'markers'; files: string[] }

/**
 * Finish a merge of the base that was left open in a task's worktree. With every conflict resolved it becomes the
 * merge commit. With a conflict marker left in a file the merge is undone, so the folder never stays half merged,
 * and the files are named.
 * @param folder - a task's worktree.
 */
export async function gitFinishMerge(folder: string): Promise<MergeFinish> {
  ensureFolder(folder)
  if ((await git(folder, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code !== 0) return { kind: 'none' }
  const unmerged = (await git(folder, ['diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').map(line => line.trim()).filter(Boolean)
  const marked: string[] = []
  for (const file of unmerged) {
    const text = await readFile(join(folder, file), 'utf8').catch(() => '')
    if (/^(<{7}|>{7})( |$)/m.test(text)) marked.push(file)
  }
  if (marked.length > 0) {
    await git(folder, ['merge', '--abort'])
    return { kind: 'markers', files: marked }
  }
  // Only the resolved files go into the merge commit: the builder's other changes stay for the task's own commit.
  const added = await git(folder, ['add', '-A', '--', ...unmerged.map(file => `:(literal)${file}`)])
  if (added.code !== 0) throw failure(added, 'Git could not stage the merge.')
  for (const file of unmerged) {
    const staged = await git(folder, ['diff', '--cached', '--', `:(literal)${file}`])
    const additions = staged.stdout.split('\n').filter(line => line.startsWith('+') && !line.startsWith('+++')).map(line => line.slice(1)).join('\n')
    if (looksSecret(additions)) throw new Error(`The merge of ${file} looks like it carries a key, a token or a password. Take it out, then finish the merge.`)
  }
  const committed = await git(folder, ['commit', '-q', '--no-edit'])
  if (committed.code !== 0) throw failure(committed, 'Git could not record the merge.')
  return { kind: 'merged' }
}

/**
 * Bring the branch up to date from origin, only when it can move forward without a merge.
 * @param folder - a project's folder.
 */
export async function gitPull(folder: string): Promise<GitStatus> {
  ensureFolder(folder)
  const result = await git(folder, ['pull', '--ff-only'], NETWORK_MS)
  if (result.code !== 0) throw failure(result, 'Git could not bring the branch up to date.')
  return gitStatus(folder)
}

function ghBinary(): string {
  const binary = findCli('gh')
  if (binary === undefined) throw new Error('Pull requests need the GitHub CLI. Install it (brew install gh), run gh auth login in a terminal, and try again.')
  return binary
}

function readPullRequest(output: string): GitPullRequest | undefined {
  try {
    const value = JSON.parse(output) as Record<string, unknown>
    return typeof value['number'] === 'number' && typeof value['url'] === 'string'
      ? { number: value['number'], url: value['url'], state: String(value['state'] ?? 'OPEN'), title: String(value['title'] ?? '') }
      : undefined
  } catch {
    return undefined
  }
}

/**
 * @param folder - a project's folder.
 * @returns the pull request open for its branch, if there is one.
 */
export async function gitPullRequest(folder: string): Promise<GitPullRequest | undefined> {
  ensureFolder(folder)
  const result = await run(ghBinary(), ['pr', 'view', '--json', 'number,url,state,title'], folder, NETWORK_MS)
  return result.code === 0 ? readPullRequest(result.stdout) : undefined
}

/**
 * @param folder - a project's folder or a task's worktree.
 * @param ref - a pull request's number or address.
 * @returns that pull request as GitHub has it now, or undefined when gh cannot read it.
 */
export async function gitPullRequestAt(folder: string, ref: string): Promise<GitPullRequest | undefined> {
  ensureFolder(folder)
  const result = await run(ghBinary(), ['pr', 'view', ref, '--json', 'number,url,state,title'], folder, NETWORK_MS)
  return result.code === 0 ? readPullRequest(result.stdout) : undefined
}

/** Find only an open PR from this repository's exact task branch to its default branch.
 * Use the host CLI outside the agent-controlled worktree's gh configuration.
 */
export async function gitFindPullRequest(_folder: string, destination: { github: string; branch: string }): Promise<GitPullRequest | undefined> {
  const binary = ghBinary()
  const base = await run(binary, ['repo', 'view', destination.github, '--json', 'defaultBranchRef'], tmpdir(), NETWORK_MS)
  if (base.code !== 0) throw failure(base, 'GitHub could not read the default branch.')
  const branch = (JSON.parse(base.stdout) as { defaultBranchRef?: { name?: string } }).defaultBranchRef?.name
  if (!branch) throw new Error('GitHub did not return a default branch.')
  const result = await run(binary, ['pr', 'list', '--repo', destination.github, '--head', destination.branch, '--base', branch, '--state', 'open', '--json', 'number,url,state,title,headRefName,baseRefName,headRepository,headRepositoryOwner,isCrossRepository'], tmpdir(), NETWORK_MS)
  if (result.code !== 0) throw failure(result, 'GitHub could not look up the task pull request.')
  const values = JSON.parse(result.stdout) as Array<{ state: string; headRefName: string; baseRefName: string; isCrossRepository: boolean; headRepository?: { name: string }; headRepositoryOwner?: { login: string } }>
  const found = values.find(pr => pr.state === 'OPEN' && pr.headRefName === destination.branch && pr.baseRefName === branch
    && pr.isCrossRepository === false
    && `${pr.headRepositoryOwner?.login}/${pr.headRepository?.name}`.toLowerCase() === destination.github.toLowerCase())
  return found === undefined ? undefined : readPullRequest(JSON.stringify(found))
}

/**
 * Where a task's branch started: the base recorded when its worktree was made,
 * or origin's default branch.
 * @param folder - a task's worktree.
 * @returns the commit the branch's work is measured from, or undefined.
 */
async function workBase(folder: string): Promise<string | undefined> {
  const branch = (await git(folder, ['branch', '--show-current'])).stdout.trim()
  const stored = branch === '' ? '' : (await git(folder, ['config', '--get', `branch.${branch}.perkos-base`])).stdout.trim()
  const base = stored !== '' ? stored : `origin/${(await baseBranch(folder)) ?? 'main'}`
  const merge = await git(folder, ['merge-base', 'HEAD', base])
  return merge.code === 0 && merge.stdout.trim() !== '' ? merge.stdout.trim() : undefined
}

/**
 * @param folder - a task's worktree.
 * @returns everything its branch changed since it started, committed or not, new files included.
 */
export async function gitWorkDiff(folder: string): Promise<string> {
  ensureFolder(folder)
  return gitDiff(folder, undefined, (await workBase(folder)) ?? 'HEAD')
}

/** Files that must not be sent to a model: lockfiles, binaries, .env*, keys and certificates. */
const shouldSkipForPrompt = (filePath: string): boolean => {
  const name = filePath.split('/').pop() ?? filePath
  if (/^(?:\.npmrc|\.pypirc|\.netrc|secrets\..*|credentials.*|id_.*)$/i.test(name) || /\.min\.[^/]+$/i.test(name)) return true
  if (/^(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|Gemfile\.lock|composer\.lock|go\.sum|poetry\.lock|bun\.lockb)$/.test(name)) return true
  if (/\.(lock|sum|snap|lockb|png|jpg|jpeg|gif|svg|ico|woff|woff2|ttf|eot|pdf|zip|gz|tar|dmg|app|exe|bin|so|dll|dylib)$/i.test(filePath)) return true
  if (/(^|\/)\.env[^/]*/i.test(filePath) || /\.(pem|key|p12|pfx|p8|der|crt|cer)$/i.test(filePath)) return true
  return false
}

/**
 * @param folder - a task's worktree.
 * @returns a bounded diff context for a model call: a stat summary plus a bounded
 * excerpt per changed file, skipping lockfiles, binaries, .env* and secret-looking content.
 */
export async function gitWorkDiffContext(folder: string, expired: () => boolean = () => false, budget?: number): Promise<string> {
  budget = Math.min(3000, budget ?? 3000)
  ensureFolder(folder)
  if (expired()) return ''
  const base = await workBase(folder)
  if (expired()) return ''
  const baseArg = base ?? 'HEAD'

  const statResult = await git(folder, ['diff', '--stat', baseArg])
  const stat = statResult.code === 0 ? (() => {
    const lines = statResult.stdout.trimEnd().split('\n')
    const summary = lines.pop() ?? ''
    const kept: string[] = []
    if (summary.length > Math.min(1000, budget)) return ''
    let size = summary.length
    for (const line of lines) {
      if (size + line.length + 1 > Math.min(1000, budget)) break
      kept.push(line); size += line.length + 1
    }
    return [...kept, summary].join('\n')
  })() : ''

  if (expired()) return stat
  const namesResult = await git(folder, ['diff', '--name-only', '-z', baseArg])
  if (expired() || namesResult.code !== 0) return stat
  const trackedFiles = namesResult.code === 0 ? namesResult.stdout.split('\0').filter(f => f !== '') : []
  const status = await gitStatus(folder)
  if (expired()) return stat
  const untrackedFiles = status.files.filter(f => f.status === 'untracked').map(f => f.path)
  const textFiles = [...new Set([...trackedFiles, ...untrackedFiles])].filter(p => !shouldSkipForPrompt(p))

  if (textFiles.length === 0 || textFiles.length > 50) return stat

  // Scan the complete bounded output once before cutting any excerpts.
  const tracked = textFiles.filter(file => trackedFiles.includes(file))
  const diffs: string[] = []
  if (tracked.length > 0) {
    if (expired()) return stat
    const result = await git(folder, ['diff', baseArg, '--', ...tracked.map(file => ':(literal)' + file)])
    if (expired() || result.code !== 0) return stat
    diffs.push(result.stdout)
  }
  for (const file of textFiles.filter(file => !trackedFiles.includes(file))) {
    if (expired()) return stat
    const result = await git(folder, ['diff', '--no-index', '--', '/dev/null', file])
    if (expired() || (result.code !== 0 && result.code !== 1)) return stat
    diffs.push(result.stdout)
  }
  const diff = diffs.join('\n')
  if (looksSecret(diff) || /sk_(?:live|test)_|npm_[A-Za-z0-9]+|:\/\/[^\s/:]+:[^\s@]+@|(?:password|secret|token|api[_-]?key)[\w-]*[\s"']*[:=]\s*[^\s]+/i.test(diff)) return stat
  const perFile = Math.max(1, Math.floor(budget / textFiles.length))
  const parts: string[] = stat !== '' ? [stat] : []
  for (const fileDiff of diff.split(/(?=^diff --git )/m).filter(part => part.trim() !== '').slice(0, 10)) {
    parts.push(fileDiff.slice(0, perFile))
  }
  return parts.join('\n').slice(0, budget)
}

/**
 * @param folder - a task's worktree.
 * @returns how many commits its branch has that its base does not.
 */
export async function gitCommitsAhead(folder: string): Promise<number> {
  ensureFolder(folder)
  const base = await workBase(folder)
  const count = await git(folder, ['rev-list', '--count', base === undefined ? 'HEAD' : `${base}..HEAD`])
  return count.code === 0 ? Number(count.stdout.trim()) || 0 : 0
}

/**
 * Keep a path out of every commit of a repository, without changing its `.gitignore`.
 * @param folder - the repository or one of its worktrees.
 * @param pattern - such as `.perkos/`.
 */
export async function gitExclude(folder: string, pattern: string): Promise<void> {
  const where = await git(folder, ['rev-parse', '--git-path', 'info/exclude'])
  if (where.code !== 0) throw failure(where, 'Git could not find where this repository keeps its ignores.')
  const file = isAbsolute(where.stdout.trim()) ? where.stdout.trim() : join(folder, where.stdout.trim())
  const current = await readFile(file, 'utf8').catch(() => '')
  if (current.split('\n').some(line => line.trim() === pattern)) return
  await mkdir(dirname(file), { recursive: true })
  await appendFile(file, `${current === '' || current.endsWith('\n') ? '' : '\n'}${pattern}\n`)
}

/**
 * Open a pull request from the branch to the base branch. The branch is pushed
 * first when GitHub does not have its last commit yet.
 * @param folder - a project's folder.
 * @param title - the pull request's title.
 * @param body - its description.
 * @returns the pull request, or the one already open for the branch.
 */
export async function gitOpenPullRequest(folder: string, title: string, body: string, destination?: { github: string; branch: string }): Promise<GitPullRequest> {
  const status = await gitStatus(folder)
  if (destination) Object.assign(status, destination)
  if (status.github === undefined) throw new Error('This repository has no GitHub origin, so there is nowhere to open a pull request.')
  if (status.branch === undefined || status.branch === status.base) throw new Error('Start a branch for the work first; a pull request goes from a branch to main.')
  if (title.trim() === '') throw new Error('Give the pull request a title.')
  const view = async (): Promise<GitPullRequest | undefined> => {
    if (!destination) return gitPullRequest(folder)
    return gitFindPullRequest(folder, destination)
  }
  const existing = await view()
  if (existing !== undefined && existing.state === 'OPEN') return existing
  if (!destination && (status.upstream === undefined || status.ahead > 0)) await gitPush(folder)
  const result = await run(ghBinary(), ['pr', 'create', '--repo', status.github, '--title', title.trim(), '--body', body.trim(), '--head', status.branch, ...(status.base === undefined ? [] : ['--base', status.base])], folder, NETWORK_MS)
  if (result.code !== 0) throw failure(result, 'GitHub did not open the pull request. Check that gh is signed in (gh auth status).')
  return (await view()) ?? { number: 0, url: result.stdout.trim().split('\n').pop() ?? '', state: 'OPEN', title: title.trim() }
}

/** Per repository, the tail of the git steps that must not overlap (fetch, worktree add/remove). */
const queues = new Map<string, Promise<unknown>>()

function serialized<T>(repoPath: string, task: () => Promise<T>): Promise<T> {
  const result = (queues.get(repoPath) ?? Promise.resolve()).then(task, task)
  const tail = result.catch(() => undefined)
  queues.set(repoPath, tail)
  void tail.then(() => { if (queues.get(repoPath) === tail) queues.delete(repoPath) })
  return result
}

/** Keep letters, digits, dot, dash and underscore, so an id is safe in a branch name and a path. */
function safeId(id: string): string {
  const clean = id.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/\.{2,}/g, '-').replace(/-{2,}/g, '-').replace(/^[-.]+|[-.]+$/g, '').replace(/\.lock$/i, '')
  return clean === '' ? 'x' : clean
}

/** A task's name as a branch-name part: lowercase letters, digits and single dashes, at most 40 characters. */
export function slugify(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 40).replace(/-+$/, '')
  return slug === '' ? 'task' : slug
}

/** The remote's default branch: origin/HEAD, or what the remote itself reports. */
async function defaultBranch(repoPath: string): Promise<string | undefined> {
  const local = await git(repoPath, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])
  if (local.code === 0 && local.stdout.trim() !== '') return local.stdout.trim().replace(/^origin\//, '')
  const remote = await git(repoPath, ['ls-remote', '--symref', 'origin', 'HEAD'], NETWORK_MS)
  const match = remote.code === 0 ? /^ref:\s+refs\/heads\/(\S+)\s+HEAD/m.exec(remote.stdout) : null
  return match?.[1]
}

/**
 * Give a task its own working copy of the repository on a new branch, cut from
 * the remote's default branch (or the current HEAD when there is no remote).
 * @param options.repoPath - the project's repository.
 * @param options.dataDir - the app's data folder; worktrees live in `<dataDir>/worktrees/<projectId>/<taskId>`.
 * A task that already has a branch (`options.branch`, or one that exists under
 * the name this task would get) gets its worktree back on that branch.
 * The base is recorded in git config as `branch.<branch>.perkos-base`.
 * @param options.name - the task's name; the branch is `perkos/<slug of name>-<shortId>`.
 * @param options.branch - the task's existing branch, when it has one.
 * @returns the worktree's folder, its branch, and the ref it started from.
 */
export async function worktreeAdd(options: { repoPath: string; dataDir: string; projectId: string; taskId: string; shortId: string; name?: string; branch?: string }): Promise<{ worktreePath: string; branch: string; baseRef: string }> {
  const { repoPath } = options
  ensureFolder(repoPath)
  const task = safeId(options.taskId)
  const branch = options.branch !== undefined && options.branch !== '' ? options.branch : `perkos/${slugify(options.name ?? options.taskId)}-${safeId(options.shortId)}`
  const worktreePath = join(options.dataDir, 'worktrees', safeId(options.projectId), task)
  return serialized(repoPath, async () => {
    const existing = (await git(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).code === 0
    const stored = existing ? await git(repoPath, ['config', '--get', `branch.${branch}.perkos-base`]) : undefined
    let baseRef = stored?.code === 0 && stored.stdout.trim() !== '' ? stored.stdout.trim() : undefined
    if (baseRef === undefined) {
      baseRef = 'HEAD'
      const remotes = await git(repoPath, ['remote'])
      if (remotes.code === 0 && remotes.stdout.split('\n').some(each => each.trim() === 'origin')) {
        // An existing branch is not cut again, so it needs no fresh fetch for its tip.
        const fetched = await git(repoPath, ['fetch', '--prune', 'origin'], NETWORK_MS)
        if (fetched.code !== 0 && !existing) throw failure(fetched, 'Git could not fetch from origin.')
        const name = await defaultBranch(repoPath)
        if (name === undefined && !existing) throw new Error('Could not tell which branch is origin\'s default.')
        if (name !== undefined) baseRef = `origin/${name}`
      }
    }
    await mkdir(dirname(worktreePath), { recursive: true })
    if (existing) {
      // The folder is gone but git still lists it; forget it so the branch can be checked out again.
      await git(repoPath, ['worktree', 'prune'])
      const added = await git(repoPath, ['worktree', 'add', worktreePath, branch], NETWORK_MS)
      if (added.code !== 0) throw failure(added, 'Git could not recreate the worktree on its branch.')
    } else {
      const added = await git(repoPath, ['worktree', 'add', '-b', branch, worktreePath, baseRef], NETWORK_MS)
      if (added.code !== 0) {
        // It may have made the branch before failing; leave nothing behind.
        await git(repoPath, ['branch', '-D', branch])
        throw failure(added, 'Git could not create the worktree.')
      }
    }
    await git(repoPath, ['config', `branch.${branch}.perkos-base`, baseRef])
    return { worktreePath, branch, baseRef }
  })
}

/**
 * Take a task's worktree away. The branch stays unless asked: it may hold work not pushed yet.
 * @param options.deleteBranch - also delete `branch` (force, since it may be unmerged).
 */
export async function worktreeRemove(options: { repoPath: string; worktreePath: string; branch?: string; deleteBranch?: boolean }): Promise<void> {
  const { repoPath, worktreePath, branch, deleteBranch = false } = options
  ensureFolder(repoPath)
  await serialized(repoPath, async () => {
    const removed = await git(repoPath, ['worktree', 'remove', '--force', worktreePath])
    // A folder already gone is fine; prune below clears git's record of it.
    if (removed.code !== 0 && statSync(worktreePath, { throwIfNoEntry: false }) !== undefined) throw failure(removed, 'Git could not remove the worktree.')
    await git(repoPath, ['worktree', 'prune'])
    if (deleteBranch && branch !== undefined && branch !== '') {
      const deleted = await git(repoPath, ['branch', '-D', branch])
      if (deleted.code !== 0) throw failure(deleted, 'Git could not delete the branch.')
    }
  })
}

/** Host-only API call using this computer's GitHub login. Never exposed to agents. */
export async function hostGithub(args: string[], runner = (command: string[]) => run(ghBinary(), command, tmpdir(), NETWORK_MS)): Promise<string> {
  const route = args[1] === '--method' ? args[3] : args[1]
  const repo = 'repos/[\\w.-]+/[\\w.-]+'
  const read = args.length === 2 && args[0] === 'api'
  const merge = args.length === 8 && args[0] === 'api' && args[1] === '--method' && args[2] === 'PUT' && args[4] === '-f' && args[5] === 'merge_method=merge' && args[6] === '-f' && /^sha=[a-f0-9]{40,64}$/.test(args[7] ?? '')
  const operation = read && new RegExp('^' + repo + '$').test(route ?? '') ? 'read repository'
    : read && new RegExp('^' + repo + '/pulls/[1-9][0-9]*$').test(route ?? '') ? 'read pull request'
    : read && new RegExp('^' + repo + '/pulls/[1-9][0-9]*/files\\?per_page=100$').test(route ?? '') ? 'read pull request files'
    : read && new RegExp('^' + repo + '/commits/[a-fA-F0-9]{40,64}/check-runs\\?per_page=100$').test(route ?? '') ? 'read check runs'
    : read && new RegExp('^' + repo + '/commits/[a-fA-F0-9]{40,64}/status$').test(route ?? '') ? 'read commit status'
    : read && new RegExp('^' + repo + '/git/ref/heads/[^\\s]+$').test(route ?? '') ? 'read default branch'
    : merge && new RegExp('^' + repo + '/pulls/[1-9][0-9]*/merge$').test(route ?? '') ? 'merge pull request' : undefined
  if (!operation) throw new Error('Unsupported host GitHub operation.')
  const result = await runner(args)
  if (result.code !== 0) throw new Error('GitHub could not ' + operation + ': ' + failure(result, 'request failed').message)
  return result.stdout
}
