/**
 * Git and GitHub for a project's folder: what changed, a branch for the work,
 * a commit, a push, and a pull request. Every step is the person's click; the
 * app runs git and the GitHub CLI (`gh`) signed in on this computer, and never
 * holds a token. Work goes on a branch: pushing straight to the base branch
 * (main) is refused, and so is a commit that looks like it carries a key.
 */
import { execFile, execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { appendFile, copyFile, mkdir, readFile, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { GitFile, GitPullRequest, GitStatus, Task, TaskDiffFile, TaskDiffVersion } from '../../shared/contract'
import { agentEnvironment } from './agent-env'
import { folderBytes, makeTempOrSystemSync, removeRunTemp, removeRunTempSync, tempEnvironment, tempRootOrSystem } from './run-temp'
import { findCli } from './cli'
import { looksSecret } from './knowledge/note'
import { redact } from './log'
import { projectEnvironment } from './project-env'
import { journalNetworkRetry, journalWarning, timed } from './perf'
import { readRevision, withRefMutation } from './git-revisions'
import { MERGE_TURN_LEASE_MS, type MergeTurnHolder, type MergeTurnLease, type MergeTurnStore } from './merge-turn'
import { SHOT_MANIFEST, unionShotManifests } from './proof-manifest'
import type { WorkFolder } from './work-folder'

/** The longest a git or gh command may take; pushes and pull requests reach the network. */
const LOCAL_MS = 20_000
const NETWORK_MS = 120_000
/** The most diff text sent to a window. */
const MOST_DIFF = 200_000
const REVIEW_DIFF_UNREADABLE = 'Waiting for you: diff: the change could not be read for review'

interface Run {
  code: number | null
  stdout: string
  stderr: string
  timedOut?: boolean
}

type GitFields = { projectId: string; taskCode?: string; taskId?: string; signal?: AbortSignal }
const gitFields = new AsyncLocalStorage<GitFields>()
const githubDispatch = new AsyncLocalStorage<() => void>()

export function withGitTiming<T>(fields: GitFields, run: () => T): T {
  return gitFields.run(fields, run)
}

/** Let a merge check the shared limit immediately before a GitHub API attempt, including transport retries. */
export function guardGithubDispatch<T>(check: () => void, run: () => Promise<T>): Promise<T> {
  return githubDispatch.run(check, run)
}

const gitCommands = new Set([
  'add', 'branch', 'cat-file', 'check-ref-format', 'checkout', 'commit', 'config', 'diff',
  'fetch', 'init', 'log', 'ls-files', 'ls-remote', 'merge', 'merge-base', 'pull', 'push',
  'remote', 'reset', 'rev-list', 'rev-parse', 'show', 'status', 'switch', 'symbolic-ref', 'worktree',
])

function operation(binary: string, args: readonly string[]): string {
  if (/^gh(?:\.(?:cmd|exe))?$/i.test(basename(binary))) {
    const [group, command] = args
    if (group === 'api') return 'gh.api'
    if (group === 'repo' && command === 'view') return 'gh.repo.view'
    if (group === 'pr' && ['view', 'list', 'create', 'close'].includes(command ?? '')) return `gh.pr.${command}`
    return 'gh.other'
  }

  // Skip the fixed Git option forms the host prepends to subprocess commands.
  let index = 0
  while (args[index] === '-c' || args[index]?.startsWith('--git-dir=')) index += args[index] === '-c' ? 2 : 1
  const command = args[index] ?? ''
  if (command === 'config' && args[index + 1] === '-z' && args[index + 2] === '--get-regexp') return 'git.config.lookup'
  return gitCommands.has(command) ? `git.${command}` : 'git.other'
}

function refLockFailure(result: Run): boolean {
  return result.code !== 0 && /cannot lock ref|unable to update local ref/i.test(result.stderr + '\n' + result.stdout)
}

export function isGitRemoteRefusal(output: string): boolean {
  return /\b(?:HTTP(?: error)?[ :]+|returned error: )(?:401|409)\b|bad credentials|authentication failed|not (?:logged|signed) in|gh auth login|permission denied|could not read Username|non-fast-forward|\[(?:remote )?rejected\]|GitHub refused the push:|merge conflicts?|\bCONFLICT \(/i.test(output)
}

export function githubRateLimitRetryAt(message: string, headers = message, now = Date.now()): number | undefined {
  if (!/\bHTTP(?:\/\d+(?:\.\d+)?| error)?[ :]+(?:403|429)\b/i.test(message + '\n' + headers)) return undefined
  const retryAfter = /^retry-after:[ \t]*(.+)$/im.exec(headers)?.[1]?.trim()
  const remaining = /^x-ratelimit-remaining:[ \t]*(\d+)/im.exec(headers)?.[1]
  const reset = /^x-ratelimit-reset:[ \t]*(\d+)/im.exec(headers)?.[1]
  const limited = /\brate limit\b/i.test(message)
  const after = retryAfter === undefined ? NaN : /^\d+$/.test(retryAfter) ? now + Number(retryAfter) * 1000 : Date.parse(retryAfter)
  const resetAt = reset !== undefined && (remaining === undefined || remaining === '0') ? Number(reset) * 1000 : NaN
  const time = Math.max(...[after, resetAt].filter(at => Number.isFinite(at) && at <= 8.64e15))
  if (time > now) return time
  if (limited || remaining === '0' || Number.isFinite(time)) return now + 15 * 60_000
  return undefined
}

export class GithubRateLimitError extends Error {
  constructor(message: string, readonly retryAt: number) { super(message) }
}

function transientNetworkError(result: Run): string | undefined {
  if (result.code === 0) return undefined
  const output = result.stderr || result.stdout
  if (isGitRemoteRefusal(output)) return undefined
  const line = output.split('\n').find(line => /x509:|SSL certificate|failed to verify certificate|certificate (?:verification|verify) failed|could not resolve (?:host|proxy|hostname)|temporary failure in name resolution|no such host|EAI_AGAIN|ENOTFOUND|timed?\s*out|\b(?:ETIMEDOUT|(?:i\/o|TLS handshake|connection|operation|request) timeout|timeout was reached)\b|deadline exceeded/i.test(line))
  return line?.trim().replace(/(https?:\/\/)[^/\s]+@/gi, '$1[redacted]@') || (result.timedOut ? 'The command timed out.' : undefined)
}

async function retryNetwork(op: string, attempt: () => Promise<Run>, signal?: AbortSignal): Promise<Run> {
  const dispatch = (): Promise<Run> => {
    if (op === 'gh.api') githubDispatch.getStore()?.()
    return attempt()
  }
  let result = await dispatch()
  const networkError = () => op === 'gh.api' && result.code !== 0 && githubRateLimitRetryAt(result.stderr + '\n' + result.stdout) !== undefined
    ? undefined : transientNetworkError(result)
  for (const [index, pauseMs] of [500, 1_000, 2_000].entries()) {
    const error = networkError()
    if (!error || signal?.aborted) return result
    const { projectId, taskId, taskCode } = gitFields.getStore() ?? {}
    journalNetworkRetry({ projectId, taskId, taskCode }, { op, retry: index + 1, pauseMs, error })
    try { await delay(pauseMs, undefined, { signal }) }
    catch (error) {
      if (signal?.aborted) return result
      throw error
    }
    if (signal?.aborted) return result
    result = await dispatch()
  }
  const error = networkError()
  return error && !signal?.aborted ? { ...result, stderr: `Network retries exhausted: ${error}` } : result
}

async function run(binary: string, args: readonly string[], cwd: string, timeoutMs = LOCAL_MS, env?: NodeJS.ProcessEnv, signal?: AbortSignal, maxBuffer = 8 * 1024 * 1024, network?: boolean, input?: string): Promise<Run> {
  const op = operation(binary, args)
  const remote = network ?? (op.startsWith('gh.') || op === 'git.push')
  if (remote) signal ??= gitFields.getStore()?.signal
  const attempt = () => runOnce(op, binary, args, cwd, timeoutMs, env, signal, maxBuffer, network, input)
  const runCommand = () => remote ? retryNetwork(op, attempt, signal) : attempt()
  let result = await runCommand()
  if (op === 'git.fetch' || op === 'git.push') {
    for (const wait of [100, 200, 400]) {
      if (signal?.aborted || !refLockFailure(result)) break
      await delay(wait)
      if (signal?.aborted) break
      result = await runCommand()
    }
  }
  return result
}

function runOnce(op: string, binary: string, args: readonly string[], cwd: string, timeoutMs: number, env: NodeJS.ProcessEnv | undefined, signal: AbortSignal | undefined, maxBuffer: number, network: boolean | undefined, input?: string): Promise<Run> {
  const overNetwork = network ?? (op.startsWith('gh.') || op === 'git.push')
  let timeout = false
  return timed(op, () => new Promise<Run>(resolve => {
    const child = execFile(binary, args, {
      cwd,
      signal,
      timeout: timeoutMs,
      maxBuffer,
      // Never stop to ask for a password in a terminal nobody sees. Nothing git or gh starts sees the app's build mode.
      // The host's own commands write their temporary files to the work folder too; an agent environment says so already.
      env: { ...projectEnvironment(env ?? process.env), ...(env === undefined ? tempEnvironment() : {}), GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', GIT_OPTIONAL_LOCKS: '0' },
    }, (error, stdout, stderr) => {
      const code = typeof error?.code === 'number' ? error.code : error === null ? 0 : null
      timeout = error?.killed === true && error.code === null && error.signal != null && !signal?.aborted
      resolve({ code, stdout: String(stdout), stderr: String(stderr) || (timeout ? 'The command timed out.' : error !== null && code === null ? error.message : ''), ...(timeout ? { timedOut: true } : {}) })
    })
    if (input !== undefined) {
      // A Git which rejects the command can close its pipe before reading the input.
      child.stdin?.once('error', () => {})
      child.stdin?.end(input)
    }
  }), {
    ...gitFields.getStore(), thresholdMs: overNetwork ? 15_000 : 2_000,
    // A config pattern with no matches exits 1.
    outcome: result => ({ failed: result.code !== 0 && !(op === 'git.config.lookup' && result.code === 1), timeout }),
  })
}

function gitBinary(): string {
  return findCli('git') ?? 'git'
}

export function git(folder: string, args: readonly string[], timeoutMs?: number, signal?: AbortSignal): Promise<Run> {
  return gitWith(folder, args, { timeoutMs, signal })
}

/** How one git run goes, beyond its folder and its arguments. */
interface GitRun {
  timeoutMs?: number
  signal?: AbortSignal
  /** The person's own git settings from the app's environment, kept for this run: see `ownConfig`. */
  config?: Record<string, string>
  /** The most output read, for a run that may print more than a usual one. */
  maxBuffer?: number
  fresh?: boolean
  /** Set only for the hook owned by Runtime while preparing an exact Review commit. */
  reviewHooksPath?: string
  input?: string
}

/** Read the current answer immediately before acting on it. */
export function gitFresh(folder: string, args: readonly string[], timeoutMs?: number, signal?: AbortSignal): Promise<Run> {
  return gitWith(folder, args, { timeoutMs, signal, fresh: true })
}

/** The updater runs Git in its own environment but can move the same refs. */
export function trackGitMutation<T>(folder: string, args: readonly string[], run: () => Promise<T>): Promise<T> {
  return withRefMutation(() => {
    try { return gitLayout(topOf(folder))?.common }
    catch { /* Silent: if the path can't be inspected, invalidate across repositories. */ }
  }, args, run)
}

async function gitWith(folder: string, args: readonly string[], { timeoutMs, signal, config: own = {}, maxBuffer, fresh, reviewHooksPath, input }: GitRun): Promise<Run> {
  // Bringing from the project's origin is the host's to do, with the host's sign-in: see `fromOrigin`.
  if (['fetch', 'pull', 'ls-remote'].includes(args[0] ?? '')) {
    return trackGitMutation(folder, args, () => fromOrigin(folder, args, timeoutMs, signal))
  }
  // The repository this folder is tied to has to name the folder as its own: see `tieOf`.
  const top = topOf(folder)
  const tie = top === undefined ? 'own' : tieOf(top)
  if (tie === 'elsewhere') return refused(NOT_ITS_OWN)
  const isolated = agentEnvironment()
  for (const key of Object.keys(isolated.env)) if (key.startsWith('GIT_')) delete isolated.env[key]
  Object.assign(isolated.env, own)
  isolated.env.LC_ALL = 'C'
  isolated.env.LANG = 'C'
  try {
    // Read as data, before touching files, everything in the repository's config that runs a program or moves
    // the work when git works: content filters, hooks written in the config, merge drivers, and a work folder
    // set somewhere else. An agent can write that config. A line it adds between this read and the command below
    // is not seen: that stays so for as long as git reads the repository's config at all.
    const binary = gitBinary()
    const lookup = () => run(binary, ['-c', 'safe.bareRepository=explicit', 'config', '-z', '--get-regexp', PROGRAMS_IN_CONFIG], folder, timeoutMs, isolated.env, signal)
    const configIdentity = top && tie === 'own' && !Object.keys(own).length && !signal?.aborted
      ? await configStamp(binary, top, isolated.env) : undefined
    const stamp = configIdentity?.stamp
    let cached = configCache.get(folder)
    if (stamp === undefined || cached?.stamp !== stamp || cached.expires <= performance.now()) cached = undefined
    const pendingKey = stamp !== undefined && !signal && timeoutMs === undefined ? JSON.stringify([folder, stamp]) : undefined
    const pending = pendingKey === undefined ? undefined : configPending.get(pendingKey)
    if (!cached && pending) {
      await pending
      // The shared read may have started before the files changed or this caller arrived.
      const refreshed = configCache.get(folder)
      if (refreshed && refreshed.stamp === stamp && refreshed.expires > performance.now() && top && (await configStamp(binary, top, isolated.env))?.stamp === stamp) {
        cached = refreshed
      }
    }
    const load = async () => {
      const names = configNames(await lookup())
      if (stamp !== undefined && !signal?.aborted && names.cacheable) {
        cached = { stamp, expires: performance.now() + CONFIG_CACHE_MS, names, reads: new Map() }
        configCache.delete(folder)
        configCache.set(folder, cached)
        if (configCache.size > 256) configCache.delete(configCache.keys().next().value!)
      }
      return names
    }
    let names = cached?.names
    if (!names) {
      const loading = load()
      if (pendingKey !== undefined && !pending) configPending.set(pendingKey, loading)
      try { names = await loading }
      finally {
        if (pendingKey !== undefined && configPending.get(pendingKey) === loading) configPending.delete(pendingKey)
      }
    }
    const moved = names.keys.includes('core.worktree')
    // A git folder kept apart from the work says where its work is, or it is not known to be this folder's.
    if (tie === 'apart' && !moved) return refused(NOT_ITS_OWN)
    if (moved && top !== undefined && await worksElsewhere(folder, top, isolated.env)) return refused(WORKS_ELSEWHERE)
    const overrides = new Map<string, string>()
    for (const name of names.keys) {
      if (name.startsWith('filter.')) overrides.set(name, name.endsWith('.required') ? 'false' : '')
      // A merge driver is replaced by git's own merge of a file, run as a driver: with no command at all git
      // would not merge the file, and every merge of it would stop as a conflict.
      if (name.startsWith('merge.')) overrides.set(name, `"${gitBinary().replaceAll('"', '\\"')}" merge-file -q -L ours -L base -L theirs --marker-size=%L %A %O %B`)
      // `core.hooksPath` only covers the hooks folder: one written in the config is switched off by its name.
      if (name.startsWith('hook.')) overrides.set(`${name.replace(/\.(event|command)$/, '')}.enabled`, 'false')
    }
    // Through the environment, not as `-c name=value`: git cuts that at the first equals sign, and a name may
    // have one in it (`hook.a=b.command`), which would leave that one on. After the person's own, which come first.
    let at = Number(own.GIT_CONFIG_COUNT ?? 0)
    for (const [name, value] of overrides) {
      isolated.env[`GIT_CONFIG_KEY_${at}`] = name
      isolated.env[`GIT_CONFIG_VALUE_${at}`] = value
      at += 1
    }
    if (at > 0) isolated.env['GIT_CONFIG_COUNT'] = String(at)
    const key = args.length === 3 && args[0] === 'config' && args[1] === '--get' ? args[2] : undefined
    const answer = key === undefined ? undefined : cached?.reads.get(key)
    if (answer && !signal?.aborted && cached && cached.expires > performance.now()) return { ...answer }
    const execute = () => run(binary, [
      '-c', 'safe.bareRepository=explicit', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=' + (reviewHooksPath ?? '/dev/null'), '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false',
      // A merge that checks signatures runs the program the config names for it.
      '-c', 'merge.verifySignatures=false', '-c', 'log.showSignature=false',
      ...(args[0] === 'diff' ? ['diff', '--no-ext-diff', '--no-textconv', ...args.slice(1)] : args),
    ], folder, timeoutMs, isolated.env, signal, maxBuffer, undefined, input)
    const result = !fresh && !moved && args[0] === 'rev-parse' && configIdentity && names.cacheable
      ? await readRevision(configIdentity.common, JSON.stringify([resolve(folder), configIdentity.stamp]), args, { timeoutMs, signal, maxBuffer }, execute)
      : await trackGitMutation(folder, args, execute)
    if (key !== undefined && cached && cached.reads.size < 128 && !signal?.aborted && cacheableConfigResult(result)) {
      cached.reads.set(key, { ...result })
    }
    return result
  } finally { isolated.dispose() }
}

/**
 * Whether a run was refused because the folder is not its repository's own: tied to another one, or with its
 * files sent to another folder. Whoever reads git for a folder can tell this from a plain failure.
 */
export const notItsOwn = (result: { stderr: string }): boolean => result.stderr === NOT_ITS_OWN || result.stderr === WORKS_ELSEWHERE

/** What a person is told when a folder is tied to a repository that does not name it as its own. */
const NOT_ITS_OWN = 'This folder is tied to a repository that does not name it as its own, so PerkOS Runtime does not run git in it.'

/**
 * The folder that holds the `.git` entry of the work a folder is in, as git finds it: the nearest one going up.
 * @param folder - a folder inside the work.
 * @returns that folder as it really is on disk, or undefined when there is none.
 */
function topOf(folder: string): string | undefined {
  let here: string
  try { here = realpathSync(folder) } catch { return undefined }
  while (lstatSync(join(here, '.git'), { throwIfNoEntry: false }) === undefined) {
    if (dirname(here) === here) return undefined
    here = dirname(here)
  }
  return here
}

/**
 * Whether the repository a work folder is tied to is its own.
 *
 * A folder's `.git` decides which repository every git command in it reads and writes. An agent can write it.
 * Pointed at another repository on this computer, the host's fetch, merge or commit in the agent's folder would
 * land in that other one. So the tie has to hold from both ends:
 * - a `.git` folder is the repository itself, unless it says its branches and objects are somewhere else
 *   (a `commondir` file), which only the folder of a linked worktree does;
 * - a `.git` file of a linked worktree names a folder under `<repository>/worktrees/`, and that folder names this
 *   one back;
 * - any other `.git` file is a git folder kept apart: it is this folder's only when its settings say its work is
 *   here (`core.worktree`), which the caller checks;
 * - a `.git` that is a link is not followed.
 * A swap made after this look is not seen: the look and the command are two steps.
 * @param top - the folder that holds the `.git` entry, as it really is on disk.
 * @returns `own`, `elsewhere`, or `apart` for a git folder kept apart, which is the folder's if its settings say so.
 */
function tieOf(top: string): 'own' | 'elsewhere' | 'apart' {
  const entry = join(top, '.git')
  const found = lstatSync(entry, { throwIfNoEntry: false })
  if (found === undefined) return 'own'
  if (found.isSymbolicLink()) return 'elsewhere'
  if (found.isDirectory()) return existsSync(join(entry, 'commondir')) ? 'elsewhere' : 'own'
  try {
    const named = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(entry, 'utf8'))?.[1]
    if (named === undefined) return 'elsewhere'
    const gitDir = realpathSync(resolve(top, named))
    if (basename(dirname(gitDir)) !== 'worktrees') return 'apart'
    const back = readFileSync(join(gitDir, 'gitdir'), 'utf8').trim()
    return realpathSync(dirname(resolve(gitDir, back))) === top ? 'own' : 'elsewhere'
  } catch { return 'elsewhere' }
}

/** What a person is told when a repository's settings put its files in another folder than the one they are in. */
const WORKS_ELSEWHERE = 'This repository\'s settings send its files to another folder (core.worktree). Remove that setting to work on it here.'

/** Settings that run programs, move the work folder, or bring in other config files. */
const PROGRAMS_IN_CONFIG = '^(filter\\..*\\.(clean|smudge|process|required)|hook\\..*\\.(event|command)|merge\\..*\\.driver|core\\.worktree|include\\.path|includeif\\..*\\.path)$'

const CONFIG_CACHE_MS = 60_000
const configCache = new Map<string, { stamp: string; expires: number; names: ReturnType<typeof configNames>; reads: Map<string, Run> }>()
const configPending = new Map<string, Promise<ReturnType<typeof configNames>>>()
let configFiles: { key: string; paths: Promise<string[] | undefined> } | undefined

function cacheableConfigResult(result: Run): boolean {
  return (result.code === 0 || result.code === 1) && result.stderr === ''
}

function configNames(result: Run) {
  const keys = [...new Set(result.stdout.split('\0').map(entry => entry.split('\n')[0] ?? '').filter(Boolean))]
  return {
    keys,
    cacheable: cacheableConfigResult(result) && !keys.some(key => key === 'include.path' || key.startsWith('includeif.')),
  }
}

function fileStamp(path: string): string {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false })
  if (!stat) return ''
  if (!stat.isFile()) throw new Error('Expected a regular file.')
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
}

function gitLayout(top: string | undefined) {
  if (!top) return undefined
  try {
    const entry = join(top, '.git')
    const kind = lstatSync(entry)
    let gitDir = entry
    if (!kind.isDirectory()) {
      if (!kind.isFile()) return undefined
      const target = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(readFileSync(entry, 'utf8'))?.[1]
      if (!target || target.trim() !== target) return undefined
      gitDir = realpathSync(resolve(top, target))
    }
    const commonFile = join(gitDir, 'commondir')
    const commonStamp = fileStamp(commonFile)
    const commonPath = commonStamp ? readFileSync(commonFile, 'utf8').replace(/\r?\n$/, '') : '.'
    if (!commonPath || commonPath.trim() !== commonPath || /[\r\n]/.test(commonPath)) return undefined
    return { gitDir, commonStamp, common: realpathSync(resolve(gitDir, commonPath)) }
  } catch { /* Silent: an unrecognized layout uses live reads and conservative invalidation. */ }
}

async function configStamp(binary: string, top: string, env: NodeJS.ProcessEnv): Promise<{ stamp: string; common: string } | undefined> {
  try {
    // Ask Git for the paths even when the files don't exist yet. Older versions that can't
    // report them keep using live lookups, as do configs with includes that may depend on HEAD.
    if (!isAbsolute(binary) || Object.keys(env).some(name => /^GIT_/i.test(name))) return undefined
    if ([env.HOME, env.XDG_CONFIG_HOME, env.USERPROFILE].some(path => path && (!isAbsolute(path) || /[\r\n]/.test(path)))) return undefined
    const key = JSON.stringify([binary, fileStamp(binary), env.PATH, env.HOME, env.XDG_CONFIG_HOME, env.USERPROFILE])
    if (configFiles?.key !== key) {
      const paths = Promise.all(['GIT_CONFIG_SYSTEM', 'GIT_CONFIG_GLOBAL'].map(variable =>
        run(binary, ['var', variable], tempRootOrSystem(), LOCAL_MS, env)
      )).then(results => {
        if (results.some(result => result.code !== 0 || result.stderr !== '')) return undefined
        const paths = results.flatMap(result => result.stdout.split(/\r?\n/)).filter(Boolean)
        return paths.length && paths.every(isAbsolute) ? paths : undefined
      })
      configFiles = { key, paths }
    }
    const paths = await configFiles.paths
    if (!paths) return undefined
    const layout = gitLayout(top)
    if (!layout) return undefined
    const { gitDir, common, commonStamp } = layout
    const local = [join(common, 'config'), join(gitDir, 'config.worktree')]
    const stamp = JSON.stringify([key, top, gitDir, commonStamp, ...[...paths, ...local].map(path => [path, fileStamp(path)])])
    return { stamp, common }
  } catch { /* Silent: use the live lookup if the config files can't be identified or checked. */ }
}

/**
 * Whether git would put this folder's files somewhere other than the folder they are in. A repository's config can
 * name another work folder; a repository inside another one names its own, which is no move.
 * @param folder - a folder inside the work.
 * @param here - the folder that holds its `.git` entry, as it really is on disk.
 * @param env - the environment git runs with.
 */
async function worksElsewhere(folder: string, here: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const top = await run(gitBinary(), ['-c', 'safe.bareRepository=explicit', '-c', 'core.fsmonitor=false', 'rev-parse', '--show-toplevel'], folder, undefined, env)
  // A repository with no work folder has nowhere to send files.
  if (top.code !== 0 || top.stdout.trim() === '') return false
  try { return realpathSync(top.stdout.trim()) !== here } catch { return true }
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
export function originAddress(url: string, folder: string): { url: string; github: boolean; repo?: string } | undefined {
  const text = url.trim()
  // One line, and nothing git would read as an option or as a remote helper.
  // eslint-disable-next-line no-control-regex
  if (text === '' || text.startsWith('-') || /[\u0000-\u001f\u007f]/.test(text)) return undefined
  // GitHub, however it is written: with a port, a user, no user, over http. One address is used for all of them.
  const hub = /^(?:https?|ssh|git):\/\/(?:[^@/\s]*@)?github\.com(?::\d+)?\/+([\w-]+)\/([\w.-]+?)(?:\.git)?\/*$/i.exec(text) ?? /^(?:[^@/:\s]+@)?github\.com:\/*([\w-]+)\/([\w.-]+?)(?:\.git)?\/*$/i.exec(text)
  if (hub !== null && hub[2] !== '.' && hub[2] !== '..') return { url: `https://github.com/${hub[1]}/${hub[2]}.git`, github: true, repo: `${hub[1]}/${hub[2]}` }
  // Something at GitHub that is no repository's address is not guessed at.
  if (/(^|[@/])github\.com([:/]|$)/i.test(text)) return undefined
  // The scheme in small letters, as git knows it: any other spelling makes git look for a program of that name.
  if (/^(https?|ssh|git|file):\/\/[^\s]+$/.test(text)) return { url: text, github: false }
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

/** Where the folders the host makes for its own git work go. The system's temporary folder until the app names one. */
let hostFolder: string | undefined

/**
 * Name the folder the host makes its own git folders in: one of the app's own, which an agent kept to its work
 * folder cannot write. In the shared temporary folder, another program of the same person could add to a folder's
 * settings while git reads them. What an earlier run left there is removed: called once, when the app starts,
 * since a second copy of the app on the same data would take away a folder the first is using.
 * @param folder - a folder of the app's data; undefined to go back to the system's temporary folder.
 */
export function setHostFolder(folder: string | undefined): void {
  hostFolder = folder
  if (folder === undefined) return
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') chmodSync(folder, 0o700)
  for (const name of readdirSync(folder)) if (name.startsWith('perkos-')) removeRunTempSync(join(folder, name))
}

/** A new folder for one piece of the host's git work. */
const hostTemp = (prefix: string): Promise<string> => mkdtemp(join(hostFolder ?? tempRootOrSystem(), prefix))

/**
 * Whether a part of the repository is a link, or has one inside. The host writes through these names, and git
 * follows a link wherever it leads: one put there by an agent would have the host write into another repository
 * on this computer. A link that stays inside the repository is refused too, since what it points at can hold a
 * link out. Git's own way of sharing objects between repositories is a file that lists them, not a link, and
 * that keeps working. A link put there after this look is not seen: the look and the fetch are two steps.
 * @param path - the part: a folder or a file.
 * @param depth - how many folders down to look. The refs are looked at whole, since that is where a branch is
 * moved; the objects one folder down, since a repository can hold very many and a link deeper only adds files.
 */
function hasLink(path: string, depth: number): boolean {
  const found = lstatSync(path, { throwIfNoEntry: false })
  if (found === undefined) return false
  if (found.isSymbolicLink()) return true
  return depth > 0 && found.isDirectory() && readdirSync(path).some(name => hasLink(join(path, name), depth - 1))
}

/** What the person is told when GitHub does not let this computer read a repository. */
const signInToGitHub = (repo: string): string => `GitHub did not let this computer read ${repo}. Sign in to GitHub here with an account that can read it: run \`gh auth login\` in a terminal.`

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
 * The shared parts are the repository's own: a part that is a link, or has one inside, is refused, so the host
 * never writes into another repository on an agent's word. That folder is made in a folder of the app's
 * (see `setHostFolder`), and git is told to do no housekeeping from it: it does not see the worktrees' own heads
 * and would take their work for unused.
 *
 * GitHub is reached at its https address with `gh` as the only helper. When that is refused, as for a person who
 * reads their repositories with an ssh key and never signed in with `gh`, it is tried once more at GitHub's ssh
 * address, still with no setting of the repository.
 *
 * Checked with git 2.54 on macOS: refs kept loose and packed, a pruned branch, a linked worktree, and a
 * repository with an ssh command, a monitor, a credential helper, hooks in a folder and in the config, and a
 * rewritten address planted in it. Not tried on Windows, where sharing a file needs a link the system may refuse:
 * there the packed refs are copied, and a branch the origin dropped may stay listed until a fetch that can link.
 *
 * @param folder - the project's folder or a task's worktree.
 * @param args - `fetch [--no-tags] [--prune] origin [refspec...]`, `ls-remote [--symref] origin [ref...]` or
 * `pull --ff-only`.
 */
async function fromOrigin(folder: string, args: readonly string[], timeoutMs?: number, signal?: AbortSignal, published?: { pushRepo?: string }): Promise<Run> {
  const [command, ...rest] = args
  const flags = rest.filter(arg => arg.startsWith('-'))
  const words = rest.filter(arg => !arg.startsWith('-'))
  const allowed = command === 'fetch' ? ['--no-tags', '--prune'] : command === 'ls-remote' ? ['--symref'] : ['--ff-only']
  if (flags.some(flag => !allowed.includes(flag))) throw new Error(`git ${args.join(' ')} is not a way the host brings from origin.`)
  if (command === 'pull') {
    if (!flags.includes('--ff-only') || words.length > 0) throw new Error('The host only pulls when the branch can move forward without a merge.')
    // What the branch follows, read as data: only a branch of origin is brought.
    const head = await git(folder, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
    if (notItsOwn(head)) return head
    const branch = head.stdout.trim()
    const [remote, merge] = branch === '' ? [] : await Promise.all(['remote', 'merge'].map(async key => (await git(folder, ['config', '--get', `branch.${branch}.${key}`])).stdout.trim()))
    const name = merge?.startsWith('refs/heads/') === true ? merge.slice('refs/heads/'.length) : ''
    if (remote !== undefined && remote !== '' && remote !== 'origin') return refused(`This branch follows ${remote.slice(0, 60)}, not origin. This computer brings from origin only: bring it up to date in a terminal.`)
    if (remote !== 'origin' || name === '' || (await git(folder, ['check-ref-format', `refs/heads/${name}`])).code !== 0) return refused('This branch does not follow a branch of origin, so there is nothing to bring it up to date from.')
    const fetched = await fromOrigin(folder, ['fetch', '--no-tags', 'origin', `+refs/heads/${name}:refs/remotes/origin/${name}`], timeoutMs, signal)
    if (fetched.code !== 0) return fetched
    return git(folder, ['merge', '--ff-only', `refs/remotes/origin/${name}`], timeoutMs)
  }
  if (words[0] !== 'origin') throw new Error('The host brings from origin only.')
  const refs = words.slice(1)

  const [common, own, origin, objectFormat, refStorage] = await Promise.all([
    gitFresh(folder, ['rev-parse', '--git-common-dir']),
    gitFresh(folder, ['rev-parse', '--absolute-git-dir']),
    git(folder, ['config', '--get', 'remote.origin.url']),
    git(folder, ['config', '--get', 'extensions.objectformat']),
    git(folder, ['config', '--get', 'extensions.refstorage']),
  ])
  if (common.code !== 0) return common
  const pushUrl = published?.pushRepo === undefined ? undefined : `https://github.com/${published.pushRepo}.git`
  if (pushUrl !== undefined && githubRepo(pushUrl) !== published?.pushRepo) return refused('Invalid task push destination.')
  const address = pushUrl !== undefined ? originAddress(pushUrl, folder) : origin.code === 0 ? originAddress(origin.stdout, folder) : undefined
  if (published !== undefined && !address?.github) return refused('Worktree cleanup needs a GitHub repository.')
  if (address === undefined) return refused(origin.code === 0 ? 'This project\'s origin is not an address this computer brings from. Set it to a web or ssh address, or a folder.' : 'This project has no origin to bring from.')
  // How the repository keeps its objects and refs, which the clean folder has to say too. Only the known ways.
  const hash = objectFormat.stdout.trim().toLowerCase()
  const storage = refStorage.stdout.trim().toLowerCase()
  if ((hash !== '' && hash !== 'sha1' && hash !== 'sha256') || (storage !== '' && storage !== 'files' && storage !== 'reftable')) return refused('This repository is kept in a way this version of PerkOS Runtime does not bring into.')
  const extensions = [...(hash === '' ? [] : [`\tobjectformat = ${hash}`]), ...(storage === '' ? [] : [`\trefstorage = ${storage}`])]

  const shared = realpathSync(resolve(folder, common.stdout.trim()))
  // A worktree's own folder sits inside the repository it belongs to. One that names another repository as its
  // own would have the host bring that repository's origin into it.
  const gitDir = own.code === 0 ? realpathSync(own.stdout.trim()) : shared
  if (gitDir !== shared && dirname(gitDir) !== join(shared, 'worktrees')) return refused('This folder\'s work belongs to another repository than the one it is in. This computer does not bring into it.')
  if (SHARED.some(name => hasLink(join(shared, name), name === 'objects' ? 1 : 64))) return refused('This repository keeps its objects or its branches through a link, which can lead into another repository on this computer. This computer does not bring into it.')

  const clean = await hostTemp('perkos-origin-')
  try {
    await writeFile(join(clean, 'HEAD'), 'ref: refs/heads/perkos-host-brings\n')
    await writeFile(join(clean, 'config'), `[core]\n\trepositoryformatversion = ${extensions.length > 0 ? 1 : 0}\n\tbare = true\n${extensions.length > 0 ? `[extensions]\n${extensions.join('\n')}\n` : ''}`)
    for (const name of SHARED) {
      const target = join(shared, name)
      const found = statSync(target, { throwIfNoEntry: false })
      // The two files are linked also when the repository has none yet: one that git writes then is the repository's.
      if (found === undefined && name !== 'packed-refs' && name !== 'shallow') continue
      // A folder is linked as a junction on Windows, which needs no special right there.
      await symlink(target, join(clean, name), found?.isDirectory() === true ? 'junction' : 'file').catch(async (error: unknown) => {
        // Silent: a file the repository does not have yet needs no link; git writes its own.
        if (found === undefined) return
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
    const spec = command === 'fetch' && refs.length === 0 ? ['+refs/heads/*:refs/remotes/origin/*'] : refs
    const bring = (url: string, more: readonly string[]): Promise<Run> => run(gitBinary(), [
      `--git-dir=${clean}`, ...settings, ...more, command ?? '', ...flags, ...(command === 'fetch' ? ['--no-auto-maintenance'] : []), '--end-of-options', url, ...spec,
    ], clean, timeoutMs, env, signal, undefined, !isAbsolute(url) && !url.startsWith('file://'))
    if (!address.github) return await bring(address.url, [])

    // GitHub: no settings of the person's or the computer's either, and gh as the only helper, as for a push.
    Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' })
    const gh = findCli('gh')
    const first = await bring(address.url, ['-c', 'credential.helper=', ...(gh === undefined ? [] : ['-c', `credential.helper=!"${gh.replaceAll('"', '\\"')}" auth git-credential`])])
    // Only when GitHub asked who is there and got no answer. A repository that is gone or misnamed fails in its
    // own words, and is not tried again.
    if (first.code === 0 || (signal ?? gitFields.getStore()?.signal)?.aborted || !/could not read Username|terminal prompts disabled|Authentication failed|returned error: 401/i.test(first.stderr)) return first
    // Not let in over https. A person who reads GitHub with an ssh key is let in there: the same repository, at
    // GitHub's ssh address, with ssh told never to stop and ask.
    Object.assign(env, { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' })
    const second = await bring(`git@github.com:${address.repo}.git`, [])
    return second.code === 0 || refLockFailure(second) || transientNetworkError(second) ? second : refused(signInToGitHub(address.repo ?? 'the repository'))
  } finally { await removeRunTemp(clean) }
}

function pushRejection(output: string): RegExpMatchArray | null {
  return output.match(/^\s*!\s+\[(?:remote )?rejected\][^\r\n]* \(([^\r\n]+)\)\s*$/m)
}

function missingRemoteHistory(reason: string | undefined): boolean {
  return reason === 'non-fast-forward' || reason === 'fetch first'
}

/** The first useful line of what git or gh printed when it failed. */
function failure(result: Run, fallback: string): Error {
  const output = `${result.stderr}\n${result.stdout}`
  const rejection = pushRejection(output)?.[1]
  if (rejection !== undefined) {
    const reason = missingRemoteHistory(rejection) ? 'the branch on GitHub has commits this one does not have' : rejection
    return new Error(`GitHub refused the push: ${reason}`)
  }
  const line = output.split('\n').map(each => each.trim().replace(/^(fatal|error|hint):\s*/i, '')).find(each => each !== '' && !/^To\s+\S+$/.test(each))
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
    const original = x === 'R' || x === 'C' || y === 'R' || y === 'C' ? entries[++index] : undefined
    const oldPath = x === 'R' || y === 'R' ? original : undefined
    const conflict = x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')
    const code = conflict ? 'U' : x === '?' ? '?' : x !== ' ' ? x : y
    files.push({ path, ...(oldPath === undefined ? {} : { oldPath }), status: KIND[code] ?? 'modified', staged: x !== ' ' && x !== '?' })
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

type CheckedRepository = { origin: string; common: string }
type LocalRepository = { origin?: undefined; path: string; common: string }

/** Identify the configured repository without contacting its origin or running repository programs. */
export function folderRepository(folder: string): CheckedRepository | undefined
export function folderRepository(folder: string, allowLocal: true): CheckedRepository | LocalRepository | undefined
export function folderRepository(folder: string, allowLocal = false): CheckedRepository | LocalRepository | undefined {
  try {
    const checkout = repositoryRoot(folder)
    if (checkout === undefined) return
    const { top, common } = checkout
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
    const read = (...args: string[]) => execFileSync(gitBinary(), args, {
      cwd: top, env, encoding: 'utf8', timeout: 2_000, maxBuffer: 64 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (realpathSync(read('rev-parse', '--show-toplevel')) !== top) return
    let url: string
    try { url = read('config', '--local', '--includes', '--get', 'remote.origin.url') }
    catch (error) {
      if (!allowLocal || (error as { status?: number }).status !== 1) return
      // A missing URL alone is insufficient. Other origin settings and older remote definitions also count.
      try {
        read('config', '--includes', '--get-regexp', '^remote\\.origin\\.')
        return
      } catch (error) {
        if ((error as { status?: number }).status !== 1) return
      }
      if (read('remote').split('\n').includes('origin')) return
      if (read('rev-parse', '--verify', 'HEAD^{commit}')) return { path: top, common }
      return
    }
    if (!url) return
    const origin = originFingerprint(url, top)
    if (origin !== undefined) return { origin, common }
  } catch { // Silent: inaccessible folders and unreadable Git metadata are treated as unready.
    return undefined
  }
}

function repositoryRoot(folder: string): { top: string; common: string } | undefined {
  const top = realpathSync(folder)
  if (!statSync(top).isDirectory() || topOf(top) !== top || tieOf(top) === 'elsewhere') return
  const layout = gitLayout(top)
  if (layout !== undefined) return { top, common: layout.common }
}

function originFingerprint(url: string, top: string): string | undefined {
  const address = originAddress(url, top)
  if (address === undefined) return
  const origin = address.repo === undefined ? address.url : 'github.com/' + address.repo.toLowerCase()
  return createHash('sha256').update(origin).digest('hex')
}

/** Verify an origin in the background for status reporting. */
export async function checkFolderOrigin(folder: string, signal: AbortSignal): Promise<string | undefined> {
  try {
    const checkout = repositoryRoot(folder)
    if (checkout === undefined || signal.aborted) return
    const { top } = checkout
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
    const read = (args: string[]) => run(gitBinary(), args, top, 2_000, env, signal, 64 * 1024)
    const root = await read(['rev-parse', '--show-toplevel'])
    if (root.code !== 0 || realpathSync(root.stdout.trim()) !== top) return
    const url = await read(['config', '--local', '--includes', '--get', 'remote.origin.url'])
    if (url.code === 0 && url.stdout.trim()) return originFingerprint(url.stdout.trim(), top)
  } catch { // Silent: inaccessible folders and unreadable Git metadata are treated as unready.
    return undefined
  }
}

/** The branch work starts from: what origin calls its default, or main, or master. */
export async function baseBranch(folder: string): Promise<string | undefined> {
  const remote = await git(folder, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])
  if (remote.code === 0 && remote.stdout.trim() !== '') return remote.stdout.trim().replace(/^origin\//, '')
  for (const name of ['main', 'master']) {
    if ((await git(folder, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`])).code === 0) return name
  }
  return undefined
}

/** Fetch and pin the base commit used for one build. */
export async function gitBuildBase(folder: string, signal: AbortSignal): Promise<{ ref: string; commit: string } | undefined> {
  const origin = await git(folder, ['config', '--get', 'remote.origin.url'], undefined, signal)
  if (origin.code !== 0 && origin.code !== 1) throw failure(origin, 'Git could not read origin.')
  const base = (await baseBranch(folder)) ?? (origin.code === 0 ? await defaultBranch(folder) : undefined)
  const head = base === undefined ? 'HEAD' : 'refs/heads/' + base
  const ref = origin.code === 0 ? 'refs/remotes/origin/' + (base ?? 'main') : head
  if (origin.code === 0) {
    const fetched = await git(folder, ['fetch', '--no-tags', 'origin', '+' + head + ':' + ref], NETWORK_MS, signal)
    if (fetched.code !== 0) throw failure(fetched, 'Git could not fetch the build base.')
  }
  const commit = await gitFresh(folder, ['rev-parse', '--verify', ref + '^{commit}'], undefined, signal)
  if (commit.code !== 0 && ref !== 'HEAD') throw failure(commit, 'Git could not read the build base.')
  return commit.code === 0 ? { ref: ref.replace(/^refs\/(?:remotes|heads)\//, ''), commit: commit.stdout.trim() } : undefined
}

/** Check the task branch against current main without changing either local branch. */
export async function gitBranchInMain(folder: string, branch: string): Promise<boolean> {
  const head = 'refs/heads/' + branch
  const main = 'refs/heads/main'
  if (head === main) return false
  const unreadable = 'Could not verify the task branch against main.'
  if ((await git(folder, ['check-ref-format', head])).code !== 0) throw new Error(unreadable)
  const origin = await git(folder, ['config', '--get', 'remote.origin.url'])
  if (origin.code !== 0 && origin.code !== 1) throw new Error(unreadable)
  const target = origin.code === 0 ? 'refs/remotes/origin/main' : main
  if (origin.code === 0) {
    const fetched = await git(folder, ['fetch', '--no-tags', 'origin', '+' + main + ':' + target], NETWORK_MS)
    if (fetched.code !== 0) throw new Error(unreadable)
  }
  const comparison = await git(folder, ['merge-base', '--is-ancestor', head, target])
  if (comparison.code === 0) return true
  if (comparison.code === 1) return false
  throw new Error(unreadable)
}

/**
 * @param folder - a project's folder.
 * @param path - one file, or every change when absent.
 * @param from - the commit to compare with; the last one when absent.
 * @param limit - the most diff characters to show, or Infinity for a complete read.
 * @returns the diff against that commit, new files included, shortened when it is long.
 */
export async function gitDiff(folder: string, path?: string, from = 'HEAD', limit = MOST_DIFF): Promise<string> {
  ensureFolder(folder)
  const status = await gitStatus(folder)
  const untracked = status.files.filter(file => file.status === 'untracked' && (path === undefined || file.path === path))
  const hasHead = (await git(folder, ['rev-parse', '--verify', '--quiet', 'HEAD'])).code === 0
  const tracked = await git(folder, hasHead ? ['diff', from, '--', ...(path === undefined ? [] : [path])] : ['diff', '--cached', '--', ...(path === undefined ? [] : [path])])
  if (limit === Infinity && tracked.code !== 0) throw new Error(REVIEW_DIFF_UNREADABLE)
  let text = tracked.stdout
  for (const file of untracked) {
    // A new file shows as all added lines.
    const added = await git(folder, ['diff', '--no-index', '--', '/dev/null', file.path])
    if (limit === Infinity && added.code !== 0 && added.code !== 1) throw new Error(REVIEW_DIFF_UNREADABLE)
    text += added.stdout
  }
  return text.length > limit ? `${text.slice(0, limit)}\n… (the rest is too long to show here)\n` : text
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

/** A refused commit can report locations without retaining the matching text. */
export class CommitSecretError extends Error {
  readonly matches: readonly { path: string; displayPath: string; lines: number[] }[]
  readonly locations: readonly string[]

  constructor(matches: readonly { path: string; lines: number[] }[], readonly complete: boolean) {
    const displayed = matches.map(match => ({
      ...match,
      displayPath: looksSecret(match.path) ? '[redacted path]' : JSON.stringify(match.path).slice(1, -1),
    }))
    super(`These changes in ${displayed[0]!.displayPath} look like they carry a key, a token or a password. Take it out (keys belong in Settings or an ignored .env file), then commit.`)
    this.matches = displayed
    this.locations = displayed.map(({ displayPath, lines }) => `${displayPath}:${lines.map(line => line || '?').join(',')}`)
  }
}

interface ReviewCommit {
  tree: string
  parent: string
  commit: (args: readonly string[]) => Promise<Run>
  diff: (args: readonly string[]) => Promise<Run>
}

const REVIEW_REFUSED = 'PerkOS refused the exact Review ref update.'

// Git runs this host-owned hook before advancing a ref. It still owns the index lock and normal
// commit cleanup. Other hooks (including config-defined hooks) remain disabled.
const REVIEW_REFERENCE_TRANSACTION = '#!/bin/sh\n' + [
  'set -eu',
  'test "$1" = prepared || exit 0',
  'deny() { printf "%s\\n" "$PERKOS_REVIEW_REFUSED" >&2; exit 1; }',
  'new_head=""',
  'new_branch=""',
  'while IFS=" " read -r old new ref; do',
  '  case "$ref" in',
  '    "$PERKOS_REVIEW_REF") new_branch="$new" ;;',
  '    HEAD) new_head="$new" ;;',
  '    refs/heads/*) deny ;;',
  '    *) continue ;;',
  '  esac',
  '  test "$old" = "$PERKOS_REVIEW_PARENT" || deny',
  '  if test -n "$PERKOS_REVIEW_PROBE"; then',
  '    if test "$ref" = "$PERKOS_REVIEW_REF"; then printf "%s\\n" "$PERKOS_REVIEW_PROBE" >&2; fi',
  '    exit 1',
  '  fi',
  '  case "$new" in *[!0-9a-f]*|"") deny ;; esac',
  '  actual=$("$PERKOS_REVIEW_GIT" --no-replace-objects -c core.hooksPath=/dev/null rev-parse --verify "$new^{tree}") || deny',
  '  test "$actual" = "$PERKOS_REVIEW_TREE" || deny',
  '  first_parent=$("$PERKOS_REVIEW_GIT" --no-replace-objects -c core.hooksPath=/dev/null rev-parse --verify "$new^1") || deny',
  '  test "$first_parent" = "$PERKOS_REVIEW_PARENT" || deny',
  'done',
  // Git can clean up internal refs such as AUTO_MERGE in a separate transaction.
  'test -z "$new_head" || test "$new_head" = "$new_branch" || deny',
].join('\n') + '\n'

const COMMIT_OBJECT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const REVIEW_CHANGED = 'The staged files changed after Review.'

async function prepareReviewCommit(folder: string, tree: string, expectedBranch: string | undefined, use: (review: ReviewCommit) => Promise<GitStatus>): Promise<GitStatus> {
  const branch = await gitFresh(folder, ['symbolic-ref', '--quiet', 'HEAD'])
  const ref = branch.stdout.trim()
  if (branch.code !== 0 || !/^refs\/heads\/\S+$/.test(ref) || (expectedBranch !== undefined && ref !== `refs/heads/${expectedBranch}`)) {
    throw new Error('The task branch changed.')
  }
  const resolved = await gitFresh(folder, ['rev-parse', '--verify', `${ref}^{commit}`])
  const parent = resolved.stdout.trim()
  if (resolved.code !== 0 || !COMMIT_OBJECT.test(parent) || !COMMIT_OBJECT.test(tree)) throw new Error('Could not read the exact Review tree.')
  const directory = await hostTemp('perkos-review-commit-')
  try {
    await writeFile(join(directory, 'reference-transaction'), REVIEW_REFERENCE_TRANSACTION, { mode: 0o700, flag: 'wx' })
    const hook = { reviewHooksPath: directory }
    const config = {
      PERKOS_REVIEW_REF: ref, PERKOS_REVIEW_PARENT: parent, PERKOS_REVIEW_TREE: tree,
      PERKOS_REVIEW_GIT: gitBinary(), PERKOS_REVIEW_REFUSED: REVIEW_REFUSED,
    }
    // Verify that this Git and its refs backend actually enter the hook, without changing any ref.
    // Older Gits can ignore a hook they do not recognize, so a successful transaction is not sufficient.
    const probe = `perkos-review-probe-${randomUUID()}`
    const tested = await gitWith(folder, ['update-ref', '--stdin'], {
      ...hook, config: { ...config, PERKOS_REVIEW_PROBE: probe }, input: `start\nverify ${ref} ${parent}\nprepare\nabort\n`,
    })
    if (tested.code === 0 || !tested.stderr.split(/\r?\n/).includes(probe)) {
      if (refLockFailure(tested)) throw new Error('The task branch changed.')
      throw new Error('This Git could not protect an exact local Review commit. Update Git and try again.')
    }
    return await use({
      tree, parent,
      commit: args => gitWith(folder, args, { ...hook, config: { ...config, PERKOS_REVIEW_PROBE: '' } }),
      diff: args => gitWith(folder, ['diff', ...args], { config: { GIT_NO_REPLACE_OBJECTS: '1' } }),
    })
  } finally { await removeRunTemp(directory) }
}

/**
 * Commit selected changes, or every change by default, with the person's message.
 * The author comes from Git's configuration on this computer.
 * @param folder - a project's folder.
 * @param message - the commit message.
 * @param paths - changed paths to commit, when provided.
 */
export async function gitCommit(folder: string, message: string, paths?: readonly string[], expectedTree?: string, expectedBranch?: string): Promise<GitStatus> {
  ensureFolder(folder)
  const text = message.trim()
  if (text === '') throw new Error('Write what the change does, as the commit message.')
  return expectedTree === undefined
    ? commitFiles(folder, text, paths)
    : prepareReviewCommit(folder, expectedTree, expectedBranch, review => commitFiles(folder, text, paths, review))
}

async function commitFiles(folder: string, text: string, paths: readonly string[] | undefined, review?: ReviewCommit): Promise<GitStatus> {
  const before = await gitStatus(folder)
  if (!before.repo) throw new Error('This folder is not a git repository.')
  if (before.files.length === 0) throw new Error('There is nothing to commit: no file changed.')
  if (before.files.some(file => file.status === 'conflict')) throw new Error('Some files still have merge conflicts. Resolve them first.')
  const requested = paths === undefined ? undefined : new Set(paths)
  const files = before.files.filter(file => requested === undefined || requested.has(file.path))
  if (files.length === 0) throw new Error('There is nothing to commit: select a changed file.')
  if (requested !== undefined && files.length !== requested.size) throw new Error('Some selected files have changed status. Refresh and select them again.')
  const committedPaths = new Set(files.flatMap(file => file.oldPath === undefined ? [file.path] : [file.path, file.oldPath]))
  if (paths !== undefined && before.files.some(file => [file.path, file.oldPath].some(path =>
    path !== undefined && !committedPaths.has(path) &&
    [...committedPaths].some(selected => path.startsWith(`${selected}/`) || selected.startsWith(`${path}/`)),
  ))) {
    throw new Error('Select both sides of a file and folder replacement to commit them together.')
  }
  const literal = (path: string): string => `:(top,literal)${path}`
  const pathspecs = [...committedPaths].map(literal)
  const scope = paths === undefined ? [] : ['--', ...pathspecs]
  let toStage = scope
  if (paths !== undefined) {
    // A staged deletion (including the source of a rename) may already be absent from both the index and worktree.
    const candidates = await git(folder, ['ls-files', '--full-name', '-z', '--cached', '--others', '--exclude-standard', ...scope])
    if (candidates.code !== 0) throw failure(candidates, 'Git could not read the selected files.')
    toStage = ['--', ...[...new Set(candidates.stdout.split('\0'))].filter(path => committedPaths.has(path)).map(literal)]
  }
  if (paths === undefined || toStage.length > 1) {
    const added = await git(folder, ['add', '-A', ...toStage])
    if (added.code !== 0) throw failure(added, 'Git could not stage the changes.')
  }
  if (review !== undefined) {
    const staged = await gitFresh(folder, ['write-tree'])
    if (staged.code !== 0 || staged.stdout.trim() !== review.tree) throw new Error(REVIEW_CHANGED)
  }
  // Scan the immutable approved bytes even if another Git process stages changes during the scan.
  const comparison = review === undefined ? ['--cached'] : [review.parent, review.tree]
  const diff = (args: readonly string[]) => review === undefined ? git(folder, ['diff', ...args]) : review.diff(args)
  const stagedFiles = await diff(['--name-only', '--no-renames', '-z', ...comparison, ...scope])
  if (stagedFiles.code !== 0) throw failure(stagedFiles, 'Git could not read the staged changes.')
  const stagedPaths = stagedFiles.stdout.split('\0').filter(path => path !== '' && (paths === undefined || committedPaths.has(path)))
  if (stagedPaths.length === 0) throw new Error('There is nothing to commit: no selected file changed.')
  const stagedSpecs = stagedPaths.map(literal)
  const matches: Array<{ path: string; lines: number[] }> = []
  let complete = true
  for (const path of stagedPaths) {
    const staged = await diff(['--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', ...comparison, '--', literal(path)])
    if (staged.code !== 0) {
      if (matches.length === 0) throw failure(staged, 'Git could not read the staged changes.')
      complete = false
      break
    }
    const diffLines = staged.stdout.split('\n')
    if (!looksSecret(addedText(staged.stdout))) continue

    let lineNumber = 0
    const lines: number[] = []
    for (const line of diffLines) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
      if (hunk !== null) lineNumber = Number(hunk[1])
      else if (lineNumber > 0 && line.startsWith('+')) {
        if (looksSecret(line.slice(1))) lines.push(lineNumber)
        lineNumber += 1
      } else if (lineNumber > 0 && line.startsWith(' ')) lineNumber += 1
    }
    matches.push({ path, lines: lines.length > 0 ? lines : [0] })
  }
  if (matches.length > 0) {
    if (review === undefined) await git(folder, ['reset', '-q', '--', ...stagedSpecs])
    throw new CommitSecretError(matches, complete)
  }
  // A path-limited commit preserves the index entries for other files.
  const args = ['commit', '-q', '-m', text, ...(paths === undefined ? [] : ['--only', '--', ...stagedSpecs])]
  const result = await (review === undefined ? git(folder, args) : review.commit(args))
  if (review !== undefined && result.code !== 0 && result.stderr.split(/\r?\n/).includes(REVIEW_REFUSED)) throw new Error(REVIEW_CHANGED)
  if (result.code !== 0) throw failure(result, 'Git could not commit.')
  return gitStatus(folder)
}

/** The added text of a diff, read from its hunks, so an added line that itself starts with ++ still counts. */
function addedText(diff: string): string {
  return diff.split(/^diff --git /m).flatMap(file => {
    const lines = file.split('\n')
    const hunk = lines.findIndex(line => line.startsWith('@@ '))
    return hunk < 0 ? [] : lines.slice(hunk).filter(line => line.startsWith('+')).map(line => line.slice(1))
  }).join('\n')
}

function checkCommitSecrets(path: string, diff: string): void {
  if (looksSecret(addedText(diff))) throw new Error(`These changes in ${path} look like they carry a key, a token or a password. Take it out (keys belong in Settings or an ignored .env file), then commit.`)
}

/** Record only the saved files, leaving all other index and worktree changes alone. */
export async function gitCommitTaskEdit(folder: string, branch: string, files: readonly string[]): Promise<string[]> {
  await requireTaskBranch(folder, branch)
  const changed: string[] = []
  for (const path of files) {
    const diff = await git(folder, ['diff', '--no-color', '--text', '--no-renames', '--no-ext-diff', '--no-textconv', 'HEAD', '--', `:(literal)${path}`])
    if (diff.code !== 0) throw failure(diff, 'Git could not read the edit.')
    if (!diff.stdout) continue
    checkCommitSecrets(path, diff.stdout)
    changed.push(path)
  }
  if (changed.length === 0) return []
  const commit = await git(folder, ['commit', '-q', '--only', '-m', 'Edited by the person', '--', ...changed.map(path => `:(literal)${path}`)])
  if (commit.code !== 0) throw failure(commit, 'Git could not record the edit.')
  return changed
}

export interface TaskPushRepair {
  from: string
  to: string
}

/**
 * Push to the canonical GitHub URL with isolated configuration. The base branch is never pushed from here.
 * Task callers provide a repair callback to journal a history-only merge when the remote has diverged.
 * @param folder - a project's folder.
 */
export async function gitPush(folder: string, destination?: { github: string; branch: string }, onRepair?: (repair: TaskPushRepair) => void,
  expectedHead?: string): Promise<GitStatus> {
  const status = await gitStatus(folder)
  const localBranch = status.branch
  if (destination) {
    if (githubRepo(`https://github.com/${destination.github}.git`) !== destination.github || (await git(folder, ['check-ref-format', `refs/heads/${destination.branch}`])).code !== 0) throw new Error('Invalid task push destination.')
    status.github = destination.github
    status.branch = destination.branch
  }
  if (!status.repo) throw new Error('This folder is not a git repository.')
  if (status.branch === undefined) throw new Error('Git is not on a branch here. Start a branch first.')
  if (status.base !== undefined && status.branch === status.base) throw new Error(`This is ${status.base}. Start a branch for the work, then push it and open a pull request.`)
  if (status.github === undefined) throw new Error('Push needs a github.com repository.')
  const head = await gitFresh(folder, ['rev-parse', '--verify', 'HEAD^{commit}'])
  const sha = head.stdout.trim()
  if (head.code !== 0 || !/^[a-f0-9]{40,64}$/.test(sha)) throw new Error('Git could not resolve the commit to push.')
  if (expectedHead !== undefined && (sha !== expectedHead || (destination !== undefined && localBranch !== destination.branch))) {
    throw new Error('The selected commit changed before it could be pushed.')
  }
  const objects = await git(folder, ['rev-parse', '--git-path', 'objects'])
  if (objects.code !== 0) throw failure(objects, 'Git could not find the commit objects.')
  // No repository, global or system config from the writable worktree is loaded.
  // The host's gh is the only credential helper; URL rewrites and pushurl cannot redirect it.
  const isolated = await hostTemp('perkos-push-')
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key]
  Object.assign(env, { LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OBJECT_DIRECTORY: resolve(folder, objects.stdout.trim()) })
  try {
    const initialized = await run(gitBinary(), ['-c', 'init.templateDir=', 'init', '--bare', isolated], isolated, LOCAL_MS, env)
    if (initialized.code !== 0) throw failure(initialized, 'Git could not prepare the push.')
    const helper = `!"${ghBinary().replaceAll('"', '\\"')}" auth git-credential`
    const url = `https://github.com/${status.github}.git`
    const ref = `refs/heads/${status.branch}`
    const network = (args: string[]) => run(gitBinary(), ['-c', 'core.hooksPath=/dev/null', '-c', 'credential.helper=', '-c', `credential.helper=${helper}`, ...args], isolated, NETWORK_MS, env, undefined, undefined, true)
    const push = (commit: string) => network(['push', '--no-verify', url, `${commit}:${ref}`])
    const fallback = 'Git could not push. Check that this computer can reach the repository.'
    const result = await push(sha)
    if (result.code !== 0) {
      const rejected = failure(result, fallback)
      if (destination === undefined || onRepair === undefined || localBranch !== destination.branch
        || !destination.branch.startsWith('perkos/') || status.base === undefined
        || !missingRemoteHistory(pushRejection(`${result.stderr}\n${result.stdout}`)?.[1])) throw rejected
      const fetched = await network(['fetch', '--no-tags', '--no-write-fetch-head', url, `${ref}:refs/perkos/push-repair`])
      if (fetched.code !== 0) throw transientNetworkError(fetched) ? failure(fetched, fallback) : rejected
      const remote = await run(gitBinary(), ['rev-parse', '--verify', 'refs/perkos/push-repair^{commit}'], isolated, LOCAL_MS, env)
      const parent = remote.stdout.trim()
      if (remote.code !== 0 || !/^[a-f0-9]{40,64}$/.test(parent)) throw rejected
      let commit = sha
      const ancestor = await git(folder, ['merge-base', '--is-ancestor', parent, sha])
      if (ancestor.code === 1) {
        // Record the same tree as an ours merge without changing the index or worktree.
        const merged = await git(folder, ['commit-tree', `${sha}^{tree}`, '-p', sha, '-p', parent, '-m', 'Keep approved task files while preserving remote branch history'])
        if (merged.code !== 0) throw rejected
        commit = merged.stdout.trim()
        const branch = await git(folder, ['symbolic-ref', '--quiet', 'HEAD'])
        if (branch.code !== 0 || branch.stdout.trim() !== ref || await baseBranch(folder) !== status.base) throw rejected
        const updated = await git(folder, ['update-ref', '--no-deref', ref, commit, sha])
        if (updated.code !== 0) throw rejected
        onRepair({ from: sha, to: commit })
      } else if (ancestor.code !== 0) throw rejected
      const retry = await push(commit)
      if (retry.code !== 0) throw failure(retry, fallback)
    }
  } finally { await removeRunTemp(isolated) }
  return gitStatus(folder)
}

/** What bringing a task branch up to date with its base did. */
export type MergeBaseResult = { kind: 'current' | 'merged' } | { kind: 'dirty'; reason?: string } | { kind: 'conflicts'; files: string[]; kept?: true }

async function requireTaskBranch(folder: string, branch: string): Promise<GitStatus> {
  const status = await gitStatus(folder)
  if (!status.repo || status.branch !== branch || status.branch === status.base) throw new Error('The folder is not on the task’s own branch')
  return status
}

/** Record unfinished work locally, restoring the index if recording fails. */
export async function gitRecordTaskWork(folder: string, branch: string, message = 'Record unfinished task work before updating main'): Promise<void> {
  const status = await requireTaskBranch(folder, branch)
  if (status.files.length === 0) return
  const where = await git(folder, ['rev-parse', '--git-path', 'index'])
  if (where.code !== 0) throw failure(where, 'Git could not find the task index.')
  const index = resolve(folder, where.stdout.trim())
  const before = await readFile(index).catch(error => { if (error.code === 'ENOENT') return undefined; throw error })
  try {
    await gitCommit(folder, message)
  } catch (error) {
    if (before === undefined) await rm(index, { force: true })
    else await writeFile(index, before)
    throw error
  }
}

export function mergeBaseMessage(result: MergeBaseResult): string {
  switch (result.kind) {
    case 'current': return 'Already had the latest main.'
    case 'merged': return 'Brought the latest main.'
    case 'dirty': return `Left as it was: ${result.reason ?? 'the folder has unrecorded work'}.`
    case 'conflicts': return result.kept ? `Conflicts in ${result.files.length} files left for the builder.` : `Conflicts in ${result.files.length} files, undone.`
  }
}

async function resolveShotConflict(folder: string): Promise<boolean> {
  const stages = await git(folder, ['ls-files', '--unmerged', '--', SHOT_MANIFEST])
  if (stages.code !== 0) return false
  const entries = stages.stdout.trimEnd().split('\n')
  // Stage 2 is the task branch. Its shots take priority in the capture queue.
  const sides = [2, 3].flatMap(stage => entries.filter(line => line.split('\t')[0]?.endsWith(` ${stage}`)))
  if (sides.length === 0 || sides.some(line => !/^100(644|755) /.test(line))) return false
  const blobs = await Promise.all(sides.map(line => git(folder, ['cat-file', 'blob', line.split(' ')[1]!])))
  if (blobs.some(blob => blob.code !== 0)) return false
  const manifest = unionShotManifests(blobs.map(blob => blob.stdout))
  if (manifest === undefined || looksSecret(manifest)) return false

  const root = realpathSync(folder)
  const path = join(root, SHOT_MANIFEST)
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile() || realpathSync(path) !== path) return false
  await writeFile(path, manifest)
  const added = await git(folder, ['add', '--', SHOT_MANIFEST])
  if (added.code !== 0) throw failure(added, 'Git could not stage the merged screenshot list.')
  return true
}

function taskMergeMessage(base: string): string {
  return `Merge the latest ${base} into this task`
}

/** Verify an open merge before handing a retained checkout to a builder. */
export async function gitTaskMergePending(folder: string, base: { commit: string } | undefined): Promise<boolean> {
  const layout = gitLayout(topOf(folder))
  if (!layout) throw new WorktreeRecoveryError('Could not verify the task folder’s merge state.')
  const head = join(layout.gitDir, 'MERGE_HEAD')
  const entry = lstatSync(head, { throwIfNoEntry: false })
  if (!entry) return false
  const message = join(layout.gitDir, 'MERGE_MSG')
  if (base !== undefined && entry.isFile() && lstatSync(message, { throwIfNoEntry: false })?.isFile() &&
      readFileSync(head, 'utf8').replace(/\r?\n$/, '') === base.commit &&
      readFileSync(message, 'utf8').split(/\r?\n/, 1)[0] === taskMergeMessage((await baseBranch(folder)) ?? 'main')) return true
  throw new WorktreeRecoveryError('The task folder has an unfinished merge outside the app’s latest-main merge. Finish it in the task folder.')
}

/**
 * Merge the latest base into a task's branch. The task branch history stays intact.
 * @param keepConflicts - leave a conflicting merge open for the builder and `gitFinishMerge`.
 * @param checkedBase - the base commit already fetched and verified by the caller.
 * @param preserveIgnored - refuse the merge if it would overwrite ignored files.
 */
export async function gitMergeBase(folder: string, keepConflicts = false, checkedBase?: string, preserveIgnored = false): Promise<MergeBaseResult> {
  ensureFolder(folder)
  const status = await gitStatus(folder)
  if (!status.repo) throw new Error('This folder is not a git repository.')
  if (status.files.length > 0) return { kind: 'dirty' }
  const base = (await baseBranch(folder)) ?? 'main'
  if (checkedBase === undefined) {
    if ((await git(folder, ['check-ref-format', `refs/heads/${base}`])).code !== 0) throw new Error('The base branch has an invalid name.')
    const fetched = await git(folder, ['fetch', '--no-tags', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`], NETWORK_MS)
    if (fetched.code !== 0) throw failure(fetched, `Git could not fetch the latest ${base}.`)
  }
  const target = checkedBase ?? `origin/${base}`
  if ((await git(folder, ['merge-base', '--is-ancestor', target, 'HEAD'])).code === 0) return { kind: 'current' }
  const merged = await git(folder, ['merge', '--no-edit', ...(preserveIgnored ? ['--no-overwrite-ignore'] : []), '-m', taskMergeMessage(base), target])
  if (merged.code === 0) return { kind: 'merged' }
  const files = (await git(folder, ['diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').map(line => line.trim()).filter(Boolean)
  if (files.includes(SHOT_MANIFEST)) {
    try {
      if (await resolveShotConflict(folder)) {
        files.splice(files.indexOf(SHOT_MANIFEST), 1)
        if (files.length === 0) {
          const committed = await git(folder, ['commit', '-q', '--no-edit'])
          if (committed.code !== 0) throw failure(committed, 'Git could not record the merge.')
          return { kind: 'merged' }
        }
      }
    } catch (error) {
      await git(folder, ['merge', '--abort'])
      throw error
    }
  }
  if (keepConflicts && files.length > 0) return { kind: 'conflicts', files, kept: true }
  await git(folder, ['merge', '--abort'])
  return { kind: 'conflicts', files }
}

/** Compare a clean merge with the current base tree without changing the index or working copy. */
export async function gitChangesNothing(folder: string, base: string, head = 'HEAD'): Promise<boolean> {
  if ((await git(folder, ['check-ref-format', `refs/heads/${base}`])).code !== 0) return false
  const origin = await git(folder, ['config', '--get', 'remote.origin.url'])
  let ref = `refs/heads/${base}`
  if (origin.code === 0) {
    ref = `refs/remotes/origin/${base}`
    const fetched = await git(folder, ['fetch', '--no-tags', 'origin', `+refs/heads/${base}:${ref}`], NETWORK_MS)
    if (fetched.code !== 0) return false
  } else if (origin.code !== 1) return false
  const commit = await gitFresh(folder, ['rev-parse', '--verify', ref])
  if (commit.code !== 0) return false
  const sha = commit.stdout.trim()
  const tree = await git(folder, ['rev-parse', '--verify', `${sha}^{tree}`])
  if (tree.code !== 0) return false
  const baseTree = tree.stdout.trim()
  const merged = await git(folder, ['merge-tree', '--write-tree', '--', sha, head])
  return merged.code === 0 && baseTree !== '' && merged.stdout.trim() === baseTree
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
    // Silent: a file deleted on one side has no text and so no markers.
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

/** Check sign-in and trusted HTTPS access outside any task folder. */
export async function githubPullRequestAccess(): Promise<{ signIn: string; certificate: string }> {
  let binary: string
  try {
    binary = ghBinary()
  } catch {
    return { signIn: 'I could not check sign-in because the GitHub CLI is missing.', certificate: 'I could not verify certificate access through the CLI.' }
  }
  const probeTimeoutMs = 15_000
  const [auth, api] = await Promise.all([
    run(binary, ['auth', 'status', '--hostname', 'github.com'], tempRootOrSystem(), probeTimeoutMs),
    run(binary, ['api', '--hostname', 'github.com', 'graphql', '-f', 'query={ viewer { login } }'], tempRootOrSystem(), probeTimeoutMs),
  ])
  const reachable = api.code === 0 || /HTTP [1-5]\d\d/.test(api.stderr)
  const rejected = /x509|certificate|OSStatus -26276/i.test(api.stderr + auth.stderr + auth.stdout)
  return {
    signIn: api.code === 0 || auth.code === 0 ? 'GitHub CLI sign-in works.' : 'I could not verify GitHub CLI sign-in.',
    certificate: reachable ? 'The CLI reached GitHub over trusted HTTPS.'
      : rejected ? 'The CLI failed to verify GitHub’s certificate.' : 'I could not verify certificate access through the CLI.',
  }
}

function readPullRequest(output: string): GitPullRequest | undefined {
  try {
    const value = JSON.parse(output) as Record<string, unknown>
    const mergedBy = value['mergedBy'] as { login?: unknown } | null
    return typeof value['number'] === 'number' && typeof value['url'] === 'string'
      ? {
          number: value['number'], url: value['url'], state: String(value['state'] ?? 'OPEN'), title: String(value['title'] ?? ''),
          mergedAt: typeof value['mergedAt'] === 'string' ? value['mergedAt'] : null,
          baseRefName: typeof value['baseRefName'] === 'string' ? value['baseRefName'] : undefined,
          headRefOid: typeof value['headRefOid'] === 'string' ? value['headRefOid'] : undefined,
          mergedBy: typeof mergedBy?.login === 'string' ? mergedBy.login : null,
        }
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
  const result = await run(ghBinary(), ['pr', 'view', '--json', 'number,url,state,title,mergedAt,mergedBy,headRefOid'], folder, NETWORK_MS)
  return result.code === 0 ? readPullRequest(result.stdout) : undefined
}

/**
 * @param folder - a project's folder or a task's worktree.
 * @param ref - a pull request's number or address.
 * @returns that pull request as GitHub has it now, or undefined when gh cannot read it.
 */
export async function gitPullRequestAt(folder: string, ref: string): Promise<GitPullRequest | undefined> {
  ensureFolder(folder)
  const result = await run(ghBinary(), ['pr', 'view', ref, '--json', 'number,url,state,title,mergedAt,mergedBy,headRefOid,baseRefName'], folder, NETWORK_MS)
  return result.code === 0 ? readPullRequest(result.stdout) : undefined
}

/** Read only the state of a GitHub PR, without relying on a local project checkout. */
export async function gitHubPullRequestState(url: string): Promise<GitPullRequest['state'] | undefined> {
  if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/.test(url)) return undefined
  const result = await run(ghBinary(), ['pr', 'view', url, '--json', 'state', '--jq', '.state'], tempRootOrSystem(), 8_000)
  const state = result.stdout.trim()
  return result.code === 0 && (state === 'OPEN' || state === 'CLOSED' || state === 'MERGED') ? state : undefined
}

/** Find an open or merged PR from this repository's exact task branch to its default branch.
 * Use the host CLI outside the agent-controlled worktree's gh configuration.
 */
export async function gitFindPullRequest(_folder: string, destination: { github: string; branch: string }, state: 'open' | 'merged' = 'open'): Promise<GitPullRequest | undefined> {
  const binary = ghBinary()
  const base = await run(binary, ['repo', 'view', destination.github, '--json', 'defaultBranchRef'], tempRootOrSystem(), NETWORK_MS)
  if (base.code !== 0) throw failure(base, 'GitHub could not read the default branch.')
  const branch = (JSON.parse(base.stdout) as { defaultBranchRef?: { name?: string } }).defaultBranchRef?.name
  if (!branch) throw new Error('GitHub did not return a default branch.')
  const result = await run(binary, ['pr', 'list', '--repo', destination.github, '--head', destination.branch, '--base', branch, '--state', state, '--json', 'number,url,state,title,headRefOid,headRefName,baseRefName,headRepository,headRepositoryOwner,isCrossRepository'], tempRootOrSystem(), NETWORK_MS)
  if (result.code !== 0) throw failure(result, 'GitHub could not look up the task pull request.')
  const values = JSON.parse(result.stdout) as Array<{ state: string; headRefName: string; baseRefName: string; isCrossRepository: boolean; headRepository?: { name: string }; headRepositoryOwner?: { login: string } }>
  const expectedState = state.toUpperCase()
  const found = values.find(pr => pr.state === expectedState && pr.headRefName === destination.branch && pr.baseRefName === branch
    && pr.isCrossRepository === false
    && `${pr.headRepositoryOwner?.login}/${pr.headRepository?.name}`.toLowerCase() === destination.github.toLowerCase())
  return found === undefined ? undefined : readPullRequest(JSON.stringify(found))
}

/** Close an empty pull request and keep its branch. */
export async function gitClosePullRequest(repo: string, number: number, head: string, base: string, comment: string): Promise<boolean> {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !Number.isSafeInteger(number) || number < 1) throw new Error('Invalid pull request destination.')
  const binary = ghBinary()
  const target = [String(number), '--repo', repo]
  const latest = await run(binary, ['pr', 'view', ...target, '--json', 'number,state,headRefOid,baseRefName'], tempRootOrSystem(), NETWORK_MS)
  if (latest.code !== 0) throw failure(latest, 'GitHub could not check the empty pull request.')
  const pr = JSON.parse(latest.stdout) as { number: number; state: string; headRefOid: string; baseRefName: string }
  if (pr.state !== 'OPEN' || pr.number !== number || pr.headRefOid !== head || pr.baseRefName !== base) return false
  const result = await run(binary, ['pr', 'close', ...target, '--comment', comment], tempRootOrSystem(), NETWORK_MS)
  if (result.code !== 0) throw failure(result, 'GitHub could not close the empty pull request.')
  return true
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

export async function gitTaskBase(folder: string): Promise<string> {
  const root = await git(folder, ['rev-parse', '--show-toplevel'])
  if (root.code !== 0 || realpathSync(root.stdout.trim()) !== realpathSync(folder)) {
    throw new Error('The task folder is no longer a repository root.')
  }
  return (await workBase(folder)) ?? (await git(folder, ['rev-parse', 'HEAD'])).stdout.trim()
}

/** Match the merge comparison using the latest locally known default branch. */
export async function gitDefaultComparisonBase(folder: string, signal?: AbortSignal): Promise<string> {
  const run = (args: string[]) => git(folder, args, undefined, signal)
  const ancestor = async (ref: string): Promise<string | undefined> => {
    const base = await run(['merge-base', 'HEAD', ref])
    return base.code === 0 ? base.stdout.trim() || undefined : undefined
  }
  const remote = await ancestor('refs/remotes/origin/HEAD')
  if (remote !== undefined) return remote
  const current = (await run(['branch', '--show-current'])).stdout.trim()
  const stored = current === '' ? '' : (await run(['config', '--get', `branch.${current}.perkos-base`])).stdout.trim()
  if (stored.startsWith('origin/')) {
    const base = await ancestor(`refs/remotes/${stored}`)
    if (base !== undefined) return base
  }
  const branch = await baseBranch(folder)
  if (branch !== undefined) {
    const base = await ancestor(`refs/remotes/origin/${branch}`) ?? await ancestor(`refs/heads/${branch}`)
    if (base !== undefined) return base
  }
  const start = current === '' ? '' : (await run(['config', '--get', `branch.${current}.perkos-start`])).stdout.trim()
  return start || 'HEAD'
}

/**
 * @param folder - a task's worktree.
 * @param limit - the most diff characters to show, or Infinity to require a complete read from the base.
 * @returns everything its branch changed since it started, committed or not, new files included.
 */
export async function gitWorkDiff(folder: string, limit = MOST_DIFF): Promise<string> {
  ensureFolder(folder)
  const base = await workBase(folder)
  if (limit === Infinity && base === undefined) throw new Error(REVIEW_DIFF_UNREADABLE)
  return gitDiff(folder, undefined, base ?? 'HEAD', limit)
}

// Read without changing the index. NUL records preserve unusual filenames.
export async function gitTaskDiff(folder: string, limit = MOST_DIFF, metadataOnly = false, onlyPath?: string, version?: { base: string; head: string }) {
  return readTaskDiff(folder, limit, metadataOnly, onlyPath, version)
}

async function readTaskDiff(folder: string, limit: number, metadataOnly: boolean, onlyPath?: string, version?: { base: string; head: string }, readHead = () => git(folder, ['rev-parse', 'HEAD'])): Promise<{
  branch: string; base: string; head: string; uncommitted: boolean; files: TaskDiffFile[]; omitted: string[]
}> {
  const checked = async (args: string[]): Promise<string> => {
    const result = await git(folder, args)
    if (result.code !== 0) throw failure(result, 'Git could not read the changes.')
    return result.stdout
  }
  const root = (await checked(['rev-parse', '--show-toplevel'])).trim()
  if (realpathSync(root) !== realpathSync(folder)) throw new Error('The task folder is no longer a repository root.')
  const headResult = await readHead()
  if (headResult.code !== 0) throw failure(headResult, 'Git could not read the changes.')
  const head = headResult.stdout.trim()
  const base = version?.base ?? (await workBase(folder)) ?? head
  const branch = (await checked(['branch', '--show-current'])).trim()
  const status = version ? '' : await checked(['status', '--porcelain=v1', '-z'])
  const conflicts = new Set<string>()
  const records = status.split('\0')
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!
    if (/^(UU|AA|DD|AU|UA|DU|UD)/.test(record)) conflicts.add(record.slice(3))
    if (/^[RC]|^.[RC]/.test(record)) i++
  }
  const names = (await checked(['diff', '--name-status', '-z', '--find-renames', base, ...(version ? [version.head] : []), '--'])).split('\0')
  const entries: Array<Omit<TaskDiffFile, 'diff'>> = []
  for (let i = 0; i < names.length && names[i];) {
    const code = names[i++]!
    const first = names[i++]!
    const renamed = code.startsWith('R') || code.startsWith('C')
    const path = renamed ? names[i++]! : first
    entries.push({ path, ...(renamed ? { oldPath: first } : {}), state: conflicts.has(path) ? 'in conflict' : renamed ? 'renamed' : code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'changed' })
  }
  const untracked = version ? [] : (await checked(['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean)
  for (const path of untracked) if (!entries.some(file => file.path === path)) entries.push({ path, state: 'added' })
  const files: TaskDiffFile[] = []
  const omitted: string[] = []
  let used = 0
  // An exact Review patch has stable file headers even if the checkout configures custom prefixes.
  const prefixes = version === undefined ? [] : ['--no-color', '--src-prefix=a/', '--dst-prefix=b/']
  for (const entry of entries) {
    if (onlyPath !== undefined && entry.path !== onlyPath) continue
    if (metadataOnly) { files.push({ ...entry, diff: '' }); continue }
    const result = await git(folder, untracked.includes(entry.path)
      ? ['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--', '/dev/null', entry.path]
      : ['diff', '--no-ext-diff', '--no-textconv', '--find-renames', ...prefixes, base, ...(version ? [version.head] : []), '--', ...(entry.oldPath ? [`:(literal)${entry.oldPath}`] : []), `:(literal)${entry.path}`])
    if (used + result.stdout.length > limit) { omitted.push(entry.path); continue }
    if (result.code !== 0 && !(untracked.includes(entry.path) && result.code === 1)) throw failure(result, 'Git could not read a file diff.')
    used += result.stdout.length
    files.push({ ...entry, diff: result.stdout })
  }
  return { branch, base, head, uncommitted: status.length > 0, files, omitted }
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
  // Silent: a repository without an exclude file yet has no patterns; the write below makes it.
  const current = await readFile(file, 'utf8').catch(() => '')
  if (current.split('\n').some(line => line.trim() === pattern)) return
  await mkdir(dirname(file), { recursive: true })
  await appendFile(file, `${current === '' || current.endsWith('\n') ? '' : '\n'}${pattern}\n`)
}

/**
 * Which of these paths of a folder git itself lists: a tracked file, a file it does not track and does not ignore,
 * a folder that holds one of those or holds no file at all, and a repository or submodule inside the folder.
 * The project file viewer shows only those and labels the rest Protected, such as secrets kept beside the work.
 * This list is a courtesy to the person looking, not the security boundary: only the computer's own window may
 * read a project's folder (see `WINDOW_ONLY` in `api.ts`). A name is looked up in what git prints, and handed to
 * git only as a literal name, so no name can pass for another one. A name the disk spells
 * another way than git does counts only when both are the very same file on disk. A path is asked of every
 * repository it is in: the one the folder is in, if any, and each one inside the folder on the way to it, such as
 * the repositories of a workspace or a submodule. Each repository has to list the next one on the way, and the last
 * one has to list the path. A path no repository holds is listed. Git reads the settings the app's environment
 * names, as the person's own git does, so an ignore file named there counts too: see `ownConfig`.
 * @param folder - the work's folder.
 * @param paths - paths inside it, relative to it as it really is on disk, with `/` between names.
 * @returns the listed ones. A path a repository cannot answer for is not, so a failure of git hides it.
 */
export async function gitListed(folder: string, paths: readonly string[]): Promise<Set<string>> {
  const listed = new Set<string>()
  if (paths.length === 0) return listed
  let root: string
  try { root = realpathSync(folder) } catch { return listed }
  const config = ownConfig()
  if (config === undefined) return listed
  const outer = topOf(root) === undefined ? [] : ['']
  const inside = new Map<string, string[] | undefined>()
  /** Each repository's listing, asked of git once for all these paths. */
  const listings = new Map<string, Promise<Listing | undefined>>()
  /** Per folder git printed whole, the names in it that git is asked about one by one. */
  const asks = new Map<string, Set<string>>()
  /** Each path every listing allows so far, with what is still to be asked of git: a folder and a name in it. */
  const waiting: Array<{ path: string; asked: Array<[string, string]> }> = []
  for (const path of paths) {
    if (path === '') continue
    const parent = posix.dirname(path)
    if (!inside.has(parent)) inside.set(parent, reposInside(root, parent))
    const found = inside.get(parent)
    if (found === undefined) continue
    // Each repository lists the next one on the way, from the folder that holds it, and the last one the path.
    const chain = [...outer, ...found]
    const asked: Array<[string, string]> = []
    let all = true
    for (let at = 0; at < chain.length && all; at++) {
      const repo = chain[at]!
      const base = join(root, repo)
      const name = within(repo, chain[at + 1] ?? path)
      if (!listings.has(repo)) listings.set(repo, listingOf(base, config))
      const listing = await listings.get(repo)
      if (listing !== undefined && holds(listing.names, base, name)) continue
      if (listing === undefined || !inWhole(listing, base, name)) { all = false; continue }
      const where = join(base, posix.dirname(name))
      asks.set(where, (asks.get(where) ?? new Set<string>()).add(posix.basename(name)))
      asked.push([where, posix.basename(name)])
    }
    if (all) waiting.push({ path, asked })
  }
  const answers = new Map<string, Listing | undefined>()
  for (const [where, names] of asks) answers.set(where, await askedOf(where, [...names], config))
  for (const { path, asked } of waiting) {
    if (asked.every(([where, name]) => {
      const answer = answers.get(where)
      return answer !== undefined && holds(answer.names, where, name)
    })) listed.add(path)
  }
  return listed
}

/** A path inside the project's folder as a repository inside it names it; '' is the repository the folder is in. */
const within = (repo: string, path: string): string => repo === '' ? path : path.slice(repo.length + 1)

/**
 * The variables of the app's environment that point git at the person's own settings: another global or system
 * file (GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM), and settings given to every git run (GIT_CONFIG_PARAMETERS, and
 * GIT_CONFIG_COUNT with its keys and values). An ignore file named there is one the person's own git reads, so a
 * listing reads it too: `git` leaves every GIT_ variable out otherwise. GIT_CONFIG_NOSYSTEM stays out, so the
 * system's settings are read all the same, which can only hide more.
 * @param source - the app's environment.
 * @returns them, or undefined when the count names a setting that is not there, which git would refuse.
 */
function ownConfig(source: NodeJS.ProcessEnv = process.env): Record<string, string> | undefined {
  const kept: Record<string, string> = {}
  for (const name of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_PARAMETERS']) {
    const value = source[name]
    if (value !== undefined) kept[name] = value
  }
  const count = source.GIT_CONFIG_COUNT
  if (count === undefined || count === '') return kept
  if (!/^\d+$/.test(count)) return undefined
  for (let at = 0; at < Number(count); at++) {
    const key = source[`GIT_CONFIG_KEY_${at}`]
    const value = source[`GIT_CONFIG_VALUE_${at}`]
    if (key === undefined || value === undefined) return undefined
    kept[`GIT_CONFIG_KEY_${at}`] = key
    kept[`GIT_CONFIG_VALUE_${at}`] = value
  }
  kept.GIT_CONFIG_COUNT = String(Number(count))
  return kept
}

/** Paths by their folded spelling (see `folded`), each with the spellings git printed. */
type Spellings = Map<string, string[]>

/** What git printed for a folder, as `gitListed` reads it. */
interface Listing {
  /** Every path it printed, and each folder on the way to one. */
  names: Spellings
  /** The folders it printed whole: ones it does not track and does not ignore, whose files it did not print one by one. */
  whole: Spellings
  /** Whether it printed the folder it ran in whole (`./`). */
  all: boolean
}

/** The longest listing read at once: a large repository's files. */
const MOST_LISTING = 256 * 1024 * 1024
/** The most text of names asked of git in one run, so that its arguments stay well under the system's limit. */
const MOST_ASKED = 64 * 1024

/** A spelling to look a name up by: accents composed, letters small. Only a lookup: see `holds`. */
const folded = (path: string): string => path.normalize('NFC').toLowerCase()

/**
 * Whether git printed this path: as it is, or spelled another way that is the very same file on disk, such as a
 * name whose case changed in a rename git did not see, or an accent a Mac app saved decomposed while git prints it
 * composed. Two files that only look alike stay two names.
 * @param spellings - what git printed.
 * @param base - the folder those paths are relative to, as it really is on disk.
 * @param path - the path, relative to it.
 */
function holds(spellings: Spellings, base: string, path: string): boolean {
  return (spellings.get(folded(path)) ?? []).some(name => name === path || sameFile(join(base, name), join(base, path)))
}

/** Whether two paths are one file on disk; a path that cannot be looked at is none. */
function sameFile(one: string, two: string): boolean {
  try {
    const a = lstatSync(one, { bigint: true, throwIfNoEntry: false })
    const b = lstatSync(two, { bigint: true, throwIfNoEntry: false })
    return a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino
  } catch { return false }
}

/** Whether a folder git printed whole holds this path, which is then asked of git by its own name. */
function inWhole(listing: Listing, base: string, path: string): boolean {
  if (listing.all) return true
  const names = path.split('/')
  for (let at = 1; at < names.length; at++) if (holds(listing.whole, base, names.slice(0, at).join('/'))) return true
  return false
}

/**
 * Read what `git ls-files -z` printed.
 * @param stdout - its output.
 * @param listing - a listing to add to, for a run in several parts.
 */
function readListing(stdout: string, listing: Listing = { names: new Map(), whole: new Map(), all: false }): Listing {
  const add = (spellings: Spellings, path: string): void => {
    const key = folded(path)
    const known = spellings.get(key)
    if (known === undefined) spellings.set(key, [path])
    else if (!known.includes(path)) known.push(path)
  }
  const seen = new Set<string>()
  for (const entry of stdout.split('\0')) {
    if (entry === './') { listing.all = true; continue }
    // A folder printed whole comes back as `name/`, and so does a repository inside the folder.
    const path = entry.endsWith('/') ? entry.slice(0, -1) : entry
    const names = path.split('/')
    if (names.some(name => name === '' || name === '.' || name === '..')) continue
    if (path !== entry) add(listing.whole, path)
    // Each folder on the way, the deepest first: one seen before had those above it added then.
    for (let at = names.length; at > 0; at--) {
      const step = names.slice(0, at).join('/')
      if (seen.has(step)) break
      seen.add(step)
      add(listing.names, step)
    }
  }
  return listing
}

/**
 * What git lists in a repository's folder and under it: what it tracks, and what it does not track and does not
 * ignore, with a folder of that kind printed whole (`--directory`), so a folder of many such files is one line and
 * an empty one is listed too. No pathspec at all, so nothing in a name is read as a pattern or as pathspec magic,
 * and `-z`, so no name comes back quoted. Git runs in the repository's own folder, or the project's for the
 * repository that holds it, so it reads every name from the top of what it is asked about.
 * @param folder - that folder, as it really is on disk.
 * @param config - the person's own git settings: see `ownConfig`.
 * @returns paths relative to the folder; undefined when git fails.
 */
async function listingOf(folder: string, config: Record<string, string>): Promise<Listing | undefined> {
  const result = await gitWith(folder, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--directory'], { config, maxBuffer: MOST_LISTING })
  return result.code === 0 ? readListing(result.stdout) : undefined
}

/**
 * What git lists of these names in a folder it printed whole, each asked by its own name as a literal one
 * (`--literal-pathspecs`), so no name is read as a pattern or as pathspec magic: a name it does not ignore, and a
 * folder printed whole again. Nothing in a folder git ignores is listed, wherever git runs from.
 * @param folder - the folder, as it really is on disk.
 * @param names - names in it.
 * @param config - the person's own git settings: see `ownConfig`.
 * @returns names relative to the folder; undefined when git fails.
 */
async function askedOf(folder: string, names: readonly string[], config: Record<string, string>): Promise<Listing | undefined> {
  const listing: Listing = { names: new Map(), whole: new Map(), all: false }
  for (let at = 0; at < names.length;) {
    const batch: string[] = []
    for (let size = 0; at < names.length && (batch.length === 0 || size + names[at]!.length < MOST_ASKED); at++) {
      size += names[at]!.length + 1
      batch.push(names[at]!)
    }
    const result = await gitWith(folder, ['--literal-pathspecs', 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--directory', '--', ...batch], { config, maxBuffer: MOST_LISTING })
    if (result.code !== 0) return undefined
    readListing(result.stdout, listing)
  }
  return listing
}

/**
 * The repositories inside a folder on the way to one of its subfolders, the outermost first: each folder between
 * the two, the subfolder included, that has a `.git` entry.
 * @param root - the folder, as it really is on disk.
 * @param parent - the subfolder, relative to it; '.' for the folder itself.
 * @returns their folders relative to the folder, or undefined when one could not be looked at.
 */
function reposInside(root: string, parent: string): string[] | undefined {
  const found: string[] = []
  try {
    for (let here = parent; here !== '.' && here !== ''; here = posix.dirname(here)) {
      if (lstatSync(join(root, here, '.git'), { throwIfNoEntry: false }) !== undefined) found.unshift(here)
    }
  } catch { return undefined }
  return found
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
  if (result.code !== 0) {
    // GitHub may have opened the PR before the connection dropped.
    if (/pull request .*already exists/i.test(result.stderr)) {
      const opened = await view()
      if (opened?.state === 'OPEN') return opened
    }
    throw failure(result, 'GitHub did not open the pull request. Check that gh is signed in (gh auth status).')
  }
  return (await view()) ?? { number: 0, url: result.stdout.trim().split('\n').pop() ?? '', state: 'OPEN', title: title.trim() }
}

/** Per repository, the tail of the git steps that must not overlap (fetch, worktree add/remove). */
const queues = new Map<string, Promise<unknown>>()
const WORK_FOLDER_LOCK = 'PerkOS work folder'

function serialized<T>(repoPath: string, task: () => Promise<T>): Promise<T> {
  const result = (queues.get(repoPath) ?? Promise.resolve()).then(task, task)
  // Silent: only the queue's order is kept here; the caller of `result` gets the error.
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

/** The default placement shared by task worktrees and disposable agent workspaces: beside the data folder. */
export function agentWorkRoot(data: string): string {
  const parent = dirname(data)
  if (parent === data) throw new WorktreeRecoveryError('The app’s data folder must have a parent folder for task worktrees.')
  return join(parent, `${basename(data)}-worktrees`)
}

export function folderContains(parent: string, path: string): boolean {
  const child = relative(parent, path)
  return child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child)
}

function verifyWorktreePath(path: string): void {
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (entry && (!entry.isDirectory() || realpathSync(path) !== path)) {
    throw new WorktreeRecoveryError('The task’s app-owned worktree path is redirected or is not a directory.')
  }
}

/**
 * Given the work folder, agent workspaces go in the root of this computer's chosen work folder, where new task checkouts go.
 * Without it, or while that folder is unavailable or would be inside the data folder, they stay beside the data folder.
 */
export function prepareAgentWorkspace(dataDir: string, kind: 'workspace' | 'scratch' | 'access-checks', workFolder?: WorkFolder): string {
  mkdirSync(dataDir, { recursive: true })
  const data = realpathSync(dataDir)
  const selected = workFolder?.available() ? workFolder.worktreeRoots[0] : undefined
  const root = selected !== undefined && !folderContains(data, selected) ? selected : agentWorkRoot(data)
  const runtime = join(root, '.runtime')
  const folder = join(runtime, kind)
  // One level at a time, so the mount path of a disk unplugged meanwhile is never recreated.
  for (const path of [root, runtime, folder]) {
    verifyWorktreePath(path)
    try { mkdirSync(path, { mode: 0o700 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    verifyWorktreePath(path)
  }
  return folder
}

/**
 * The chat and engine workspaces, made once at start: beside the data folder on its disk, never under the chosen work folder,
 * so they do not keep a folder the person has since changed. If that root cannot be used, a private temporary folder
 * keeps the engine and the subscriptions working, with one journal line.
 */
export function agentWorkspaceBesideData(dataDir: string, kind: 'workspace' | 'scratch'): string {
  try { return prepareAgentWorkspace(dataDir, kind) }
  catch (error) {
    const folder = realpathSync(makeTempOrSystemSync(`perkos-${kind}-`))
    journalWarning('agent.workspace_fallback', {
      msg: `The agent ${kind} folder beside the data folder could not be used, so a temporary folder is used instead.`,
      data: { kind, folder, error: error instanceof Error ? error.message : String(error) },
    })
    return folder
  }
}

/** New task folders live in the chosen work folder, by default beside the data folder. Older roots are still scanned for existing work. */
export function projectWorktreeRoots(dataDir: string, projectId: string, workFolder?: WorkFolder): readonly [current: string, legacy: string, ...previous: string[]] {
  const data = realpathSync(dataDir)
  const project = safeId(projectId)
  const [current = agentWorkRoot(data), ...previous] = workFolder?.worktreeRoots ?? []
  return [join(current, project), join(data, 'worktrees', project), ...previous.map(root => join(root, project))]
}

/** The legacy path may have been saved using an alias for the data folder. */
function worktreePathsForFolder(dataDir: string, projectId: string, folder: string, workFolder?: WorkFolder): readonly [current: string, legacy: string, legacyAlias: string, ...previous: string[]] {
  const [current, legacy, ...previous] = projectWorktreeRoots(dataDir, projectId, workFolder)
  return [join(current, folder), join(legacy, folder), resolve(dataDir, 'worktrees', safeId(projectId), folder), ...previous.map(root => join(root, folder))]
}

const borrowedRunId = '[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}'
const borrowedBranch = new RegExp('^perkos/borrowed-(' + borrowedRunId + ')$')
const borrowedFolder = new RegExp('^(.+)--borrowed-(' + borrowedRunId + ')$')

export function borrowedWorktreeTask(folder: string): { taskId: string; branch: string } | undefined {
  const match = borrowedFolder.exec(folder)
  const taskId = match?.[1]
  if (taskId !== undefined && safeId(taskId) === taskId) return { taskId, branch: 'perkos/borrowed-' + match![2] }
}

function borrowedWorktreePaths(dataDir: string, projectId: string, taskId: string, branch: string, workFolder?: WorkFolder) {
  const run = borrowedBranch.exec(branch)?.[1]
  return run === undefined ? undefined : worktreePathsForFolder(dataDir, projectId, `${safeId(taskId)}--borrowed-${run}`, workFolder)
}

export function taskWorktreePaths(dataDir: string, projectId: string, taskId: string, workFolder?: WorkFolder,
  branch?: string): readonly [current: string, legacy: string, legacyAlias: string, ...previous: string[]] {
  const ordinary = worktreePathsForFolder(dataDir, projectId, safeId(taskId), workFolder)
  const attempt = branch === undefined ? undefined : borrowedWorktreePaths(dataDir, projectId, taskId, branch, workFolder)
  return attempt === undefined ? ordinary : [...ordinary, ...attempt]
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

async function pushedTaskCommit(repoPath: string, branch: string, signal: AbortSignal): Promise<string | undefined> {
  const head = `refs/heads/${branch}`
  const remote = await git(repoPath, ['ls-remote', 'origin', head], NETWORK_MS, signal)
  if (remote.code !== 0) throw failure(remote, 'Git could not check for a pushed task branch.')
  if (!remote.stdout.split('\n').some(line => line.split('\t')[1] === head)) return undefined

  const ref = `refs/remotes/origin/${branch}`
  const fetched = await git(repoPath, ['fetch', '--no-tags', 'origin', `+${head}:${ref}`], NETWORK_MS, signal)
  if (fetched.code !== 0) throw failure(fetched, 'Git could not fetch the pushed task branch.')
  const commit = await gitFresh(repoPath, ['rev-parse', '--verify', ref + '^{commit}'], undefined, signal)
  if (commit.code !== 0) throw failure(commit, 'Git could not read the pushed task branch.')
  return commit.stdout.trim()
}

/**
 * Give a task its own working copy of the repository on a new branch, cut from
 * the remote's default branch (or the current HEAD when there is no remote).
 * @param options.repoPath - the project's repository.
 * @param options.dataDir - the app's data folder, used to locate the current and legacy worktree roots.
 * A retained checkout must match the app-owned path, project repository and task branch.
 * The branch's local config records both its base ref and its immutable starting commit.
 * @param options.name - the task's name; the branch is `perkos/<slug of name>-<shortId>`.
 * @param options.branch - the task's existing branch, when it has one.
 * @param options.savedPath - the worktree path already recorded on the task.
 * @param options.savedStart - the immutable starting commit already recorded on the task.
 * @param options.startAt - a base commit already fetched and checked before dispatch.
 * @param options.recover - verify a transferred task's starting point against origin.
 * @param options.restart - move a clean legacy checkout when the builder restarts.
 * @param options.borrowedCheckout - allocate a new lending run a checkout identified by its branch's attempt ID.
 * @returns the worktree's folder, its branch, and the ref it started from.
 */
export async function worktreeAdd(options: {
  repoPath: string; dataDir: string; projectId: string; taskId: string; shortId: string; name?: string; branch?: string
  savedPath?: string; savedStart?: string; startAt?: { ref: string; commit: string }; recover?: AbortSignal; restart?: AbortSignal
  workFolder?: WorkFolder; borrowedCheckout?: true
}): Promise<{ worktreePath: string; branch: string; baseRef: string; startCommit: string; retained: boolean; moved?: true }> {
  const { repoPath, workFolder, savedPath } = options
  ensureFolder(repoPath)
  const branch = options.branch ?? `perkos/${slugify(options.name ?? options.taskId)}-${safeId(options.shortId)}`
  const branchRef = `refs/heads/${branch}`
  const projectTop = topOf(repoPath)
  const projectGit = gitLayout(projectTop)
  if (!projectGit) throw new WorktreeRecoveryError('Could not verify the project repository.')
  return serialized(repoPath, () => withGitTiming(options, async () => {
    if (workFolder === undefined) await mkdir(options.dataDir, { recursive: true })
    workFolder?.assertAvailable()
    const ordinary = taskWorktreePaths(options.dataDir, options.projectId, options.taskId, workFolder)
    const attempt = borrowedWorktreePaths(options.dataDir, options.projectId, options.taskId, branch, workFolder)
    if (options.borrowedCheckout && attempt === undefined) throw new WorktreeRecoveryError('A lending checkout needs a valid attempt branch.')
    let paths = ordinary
    if (savedPath !== undefined && attempt?.includes(savedPath)) paths = attempt
    else if (savedPath === undefined && options.borrowedCheckout && attempt !== undefined) {
      // An interrupted run from an earlier version can already own the original task checkout.
      let legacyAttempt = false
      for (const path of ordinary) {
        if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory() !== true || realpathSync(path) !== path) continue
        const current = await gitFresh(path, ['symbolic-ref', '--quiet', 'HEAD'])
        if (current.code === 0 && current.stdout.trimEnd() === branchRef) { legacyAttempt = true; break }
      }
      if (!legacyAttempt) paths = attempt
    }
    const [current, legacy, legacyAlias, ...previous] = paths
    if (savedPath !== undefined && !paths.includes(savedPath)) {
      throw new WorktreeRecoveryError('The saved worktree path is outside this task’s app-owned folder.')
    }
    workFolder?.assertAvailable(savedPath)
    const savedPrevious = previous.find(path => path === savedPath)
    const useLegacy = savedPrevious === undefined && savedPath !== current && lstatSync(legacy, { throwIfNoEntry: false }) !== undefined
    const retainedPrevious = savedPrevious ?? (savedPath === undefined && !useLegacy && !existsSync(current)
      ? previous.find(path => workFolder?.available(path) && lstatSync(path, { throwIfNoEntry: false }) !== undefined)
      : undefined)
    const canonical = retainedPrevious ?? (useLegacy ? legacy : current)
    const worktreePath = useLegacy && savedPath === legacyAlias ? legacyAlias : canonical
    const parent = dirname(canonical)
    const prepareParent = async () => {
      if (workFolder) workFolder.prepareCheckout(parent)
      else await mkdir(parent, { recursive: true })
    }
    const lockArgs = (): string[] => statSync(parent).dev === statSync(options.dataDir).dev ? [] : ['--lock', '--reason', WORK_FOLDER_LOCK]
    if (projectTop === canonical) throw new WorktreeRecoveryError('The project repository is configured inside the task checkout.')
    for (const path of [dirname(parent), parent, canonical]) verifyWorktreePath(path)
    const retained = lstatSync(canonical, { throwIfNoEntry: false }) !== undefined
    if (retained) {
      const checkout = gitLayout(canonical)
      if (!checkout || checkout.common !== projectGit.common ||
          dirname(checkout.gitDir) !== join(projectGit.common, 'worktrees') || tieOf(canonical) !== 'own') {
        throw new WorktreeRecoveryError('The retained folder is not a linked worktree of the project repository.')
      }
    }
    if (branch.startsWith('-') || (await git(repoPath, ['check-ref-format', branchRef])).code !== 0 ||
        branch === await baseBranch(repoPath)) {
      throw new WorktreeRecoveryError('The task’s expected branch is invalid or is the project’s base branch.')
    }
    const pushed = options.recover && options.branch !== undefined ? await pushedTaskCommit(repoPath, branch, options.recover) : undefined
    const recoveryHead = options.recover && (pushed ?? options.startAt?.commit)
    options.recover?.throwIfAborted()
    const tip = await gitFresh(repoPath, ['rev-parse', '--verify', '--quiet', branchRef + '^{commit}'])
    if (tip.code !== 0 && tip.code !== 1) throw new WorktreeRecoveryError('Could not verify the task branch in the project repository.')
    const existing = tip.code === 0
    if (retained) {
      const [head, top] = await Promise.all([
        gitFresh(canonical, ['symbolic-ref', '--quiet', 'HEAD']),
        gitFresh(canonical, ['rev-parse', '--show-toplevel']),
      ])
      if (top.code !== 0 || top.stdout.trimEnd() !== canonical) {
        throw new WorktreeRecoveryError('Git does not recognize the retained folder as the task checkout root.')
      }
      if (!existing || head.code !== 0 || head.stdout.trimEnd() !== branchRef) {
        throw new WorktreeRecoveryError('The retained worktree is off its expected task branch.')
      }
    }
    if (existing && recoveryHead !== undefined) {
      if (tip.stdout.trimEnd() !== recoveryHead) {
        throw new WorktreeRecoveryError('An old local task branch differs from the recovery commit. Check its work before restarting.')
      }
      if (retained) {
        const status = await gitFresh(canonical, ['status', '--porcelain=v1', '--untracked-files=all'], undefined, options.recover)
        if (status.code !== 0 || status.stdout !== '') {
          throw new WorktreeRecoveryError('An old local task folder has work that needs checking before restarting.')
        }
      }
    }
    const baseKey = `branch.${branch}.perkos-base`
    const startKey = `branch.${branch}.perkos-start`
    if (existing) {
      const [base, start] = await Promise.all([
        git(repoPath, ['config', '--local', '--null', '--get-all', baseKey]),
        git(repoPath, ['config', '--local', '--null', '--get-all', startKey]),
      ])
      const baseRef = base.stdout.replace(/\0$/, '')
      const startCommit = start.stdout.replace(/\0$/, '')
      if (base.code !== 0 || start.code !== 0 ||
          baseRef.includes('\0') ||
          (baseRef !== 'HEAD' && (await git(repoPath, ['check-ref-format', 'refs/heads/' + baseRef])).code !== 0) ||
          !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(startCommit) ||
          (options.savedStart !== undefined && options.savedStart !== startCommit)) {
        throw new WorktreeRecoveryError('The task branch has missing or inconsistent base metadata.')
      }
      const commit = await gitFresh(repoPath, ['rev-parse', '--verify', startCommit + '^{commit}'])
      if (commit.code !== 0 || commit.stdout.trimEnd() !== startCommit ||
          (await git(repoPath, ['merge-base', '--is-ancestor', startCommit, tip.stdout.trimEnd()])).code !== 0) {
        throw new WorktreeRecoveryError('The task branch does not contain its recorded starting commit.')
      }
      workFolder?.assertAvailable(worktreePath)
      if (retained) {
        const movedTo = useLegacy && options.restart !== undefined && savedPath !== undefined
          ? await moveLegacyWorktree(repoPath, legacy, current, options.restart, workFolder)
          : undefined
        if (movedTo !== undefined) return { worktreePath: movedTo, branch, baseRef, startCommit, retained, moved: true as const }
        return { worktreePath, branch, baseRef, startCommit, retained }
      }
      await forgetMissingTaskCheckout(repoPath, projectGit.common, paths, branchRef, tip.stdout.trimEnd(), workFolder)
      await prepareParent()
      const added = await git(repoPath, ['worktree', 'add', ...lockArgs(), '--', worktreePath, branch], NETWORK_MS)
      if (added.code !== 0) throw new WorktreeRecoveryError(failure(added, 'Git could not recreate the worktree on its branch.').message)
      return { worktreePath, branch, baseRef, startCommit, retained }
    }
    if (options.savedPath !== undefined) {
      throw new WorktreeRecoveryError('The saved worktree’s task branch is missing from the project repository.')
    }
    let baseRef = options.startAt?.ref ?? 'HEAD'
    if (options.startAt === undefined) {
      const remotes = await git(repoPath, ['remote'])
      if (remotes.code === 0 && remotes.stdout.split('\n').some(each => each.trim() === 'origin')) {
        const fetched = await git(repoPath, ['fetch', '--prune', 'origin'], NETWORK_MS)
        if (fetched.code !== 0) throw failure(fetched, 'Git could not fetch from origin.')
        const name = await defaultBranch(repoPath)
        if (name === undefined) throw new Error('Could not tell which branch is origin\'s default.')
        baseRef = `origin/${name}`
      }
    }
    const start = await gitFresh(repoPath, ['rev-parse', '--verify', (options.startAt?.commit ?? baseRef) + '^{commit}'])
    if (start.code !== 0) throw new WorktreeRecoveryError('Could not verify the starting commit for the task branch.')
    let startCommit = start.stdout.trimEnd()
    if (pushed !== undefined) {
      const common = await git(repoPath, ['merge-base', startCommit, pushed], undefined, options.recover)
      if (common.code !== 0) throw new WorktreeRecoveryError('Could not find the base shared by main and the pushed task branch.')
      startCommit = common.stdout.trim()
    }
    // Save the immutable start before Git can leave a branch or checkout behind.
    for (const [key, value] of [[startKey, startCommit], [baseKey, baseRef]] as const) {
      const stored = await git(repoPath, ['config', '--local', '--replace-all', key, value])
      if (stored.code !== 0) throw new WorktreeRecoveryError('Could not save the task branch’s base metadata.')
    }
    await prepareParent()
    options.recover?.throwIfAborted()
    const added = await git(repoPath, ['worktree', 'add', ...lockArgs(), '-b', branch, '--', worktreePath, pushed ?? startCommit], NETWORK_MS)
    if (added.code !== 0) throw new WorktreeRecoveryError(failure(added, 'Git could not create the worktree.').message)
    return { worktreePath, branch, baseRef, startCommit, retained }
  }))
}

export class WorktreeRecoveryError extends Error {}

/** The device of a path, or of its nearest existing parent while the path is not made yet. */
function deviceOf(path: string): number | undefined {
  for (let each = path; ; each = dirname(each)) {
    const entry = statSync(each, { throwIfNoEntry: false })
    if (entry !== undefined) return entry.dev
    if (dirname(each) === each) return undefined
  }
}

/**
 * Where a legacy checkout can move. Git only renames a checkout, so a work folder on another disk is replaced by
 * the default root beside the data folder; if that is also on another disk, the checkout stays where it is.
 */
function legacyMoveTarget(legacy: string, target: string, workFolder?: WorkFolder): string | undefined {
  const device = deviceOf(legacy)
  if (device !== undefined && deviceOf(target) === device) return target
  const fallback = workFolder === undefined ? undefined : join(workFolder.defaultWorktreeRoot, basename(dirname(target)), basename(target))
  const data = dirname(dirname(dirname(legacy)))
  if (fallback !== undefined && fallback !== target && !folderContains(data, fallback) && device !== undefined && deviceOf(fallback) === device) return fallback
  const { projectId, taskId, taskCode } = gitFields.getStore() ?? {}
  journalWarning('task.checkout_not_moved', {
    projectId, taskId, taskCode,
    msg: 'The task folder stays in the data folder because the work folder is on another disk. It is used where it is.',
    data: { from: legacy, to: target },
  })
  return undefined
}

/** Move the existing checkout intact, on a builder restart, only if Git can verify it is clean. */
async function moveLegacyWorktree(repo: string, legacy: string, chosen: string, signal: AbortSignal, workFolder?: WorkFolder): Promise<string | undefined> {
  if (workFolder?.available(chosen) === false || existsSync(chosen) || await cleanupChanges(legacy) !== undefined) return
  const admin = gitLayout(legacy)?.gitDir
  if (admin === undefined || ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'index.lock']
    .some(file => lstatSync(join(admin, file), { throwIfNoEntry: false }))) return
  const target = legacyMoveTarget(legacy, chosen, workFolder)
  if (target === undefined || (target !== chosen && (workFolder?.available(target) === false || existsSync(target)))) return
  const parent = dirname(target)
  const root = dirname(parent)
  signal.throwIfAborted()
  try {
    for (const path of [root, parent, target]) verifyWorktreePath(path)
    if (workFolder) workFolder.prepareCheckout(parent)
    else await mkdir(parent, { recursive: true })
  } catch {
    // Silent: The legacy checkout can still be used when the destination is unavailable.
    return
  }
  signal.throwIfAborted()
  // Git moves the whole folder and updates its registration. Once started, allow the move to finish.
  const moved = await git(repo, ['worktree', 'move', '--', legacy, target], NETWORK_MS)
  return moved.code === 0 ? target : undefined
}

/** Read the registration backlinks even when the linked checkouts cannot be reached. */
export function registeredWorktrees(common: string): { admin: string; path: string }[] {
  const registry = join(common, 'worktrees')
  if (lstatSync(registry, { throwIfNoEntry: false }) === undefined) return []
  return readdirSync(registry, { withFileTypes: true }).flatMap(entry => {
    if (!entry.isDirectory()) return []
    const admin = join(registry, entry.name)
    const back = join(admin, 'gitdir')
    if (!lstatSync(back, { throwIfNoEntry: false })?.isFile()) return []
    const backlink = resolve(admin, readFileSync(back, 'utf8').replace(/\r?\n$/, ''))
    return basename(backlink) === '.git' ? [{ admin, path: dirname(backlink) }] : []
  })
}

/** Release the missing checkout's registration only if it has no staged work or open merge. */
async function forgetMissingTaskCheckout(repoPath: string, common: string, paths: readonly string[], branchRef: string, tip: string, workFolder?: WorkFolder): Promise<void> {
  const matching = registeredWorktrees(common).filter(({ path }) => paths.includes(path))
  const registration = matching[0]
  if (!registration) return
  const { admin, path } = registration
  workFolder?.assertAvailable(path)
  const head = join(admin, 'HEAD')
  if (matching.length !== 1 || !lstatSync(head, { throwIfNoEntry: false })?.isFile() ||
      readFileSync(head, 'utf8').trimEnd() !== `ref: ${branchRef}`) {
    throw new WorktreeRecoveryError('The missing checkout has inconsistent Git worktree metadata.')
  }
  if (lstatSync(join(admin, 'MERGE_HEAD'), { throwIfNoEntry: false })) {
    throw new WorktreeRecoveryError('The missing checkout still has an unfinished merge.')
  }
  const index = join(admin, 'index')
  const entry = lstatSync(index, { throwIfNoEntry: false })
  if (lstatSync(join(admin, 'index.lock'), { throwIfNoEntry: false })) {
    throw new WorktreeRecoveryError('The missing checkout’s index is locked.')
  }
  if (entry) {
    if (!entry.isFile()) throw new WorktreeRecoveryError('The missing checkout’s index could not be verified.')
    const staged = await gitWith(repoPath, ['diff', '--cached', '--quiet', '--ignore-submodules=none', tip, '--'], { config: { GIT_INDEX_FILE: index } })
    if (staged.code !== 0) throw new WorktreeRecoveryError('The missing checkout may still have staged work in its Git index. Recover it before recreating the folder.')
  }
  if (lstatSync(path, { throwIfNoEntry: false })) throw new WorktreeRecoveryError('The task folder reappeared during recovery.')
  workFolder?.assertAvailable(path)
  const removed = await removeTaskWorktree(repoPath, path, admin)
  if (removed.code !== 0) throw new WorktreeRecoveryError(failure(removed, 'Git could not release the missing task checkout.').message)
}

/** Whether the registration carries the lock the app puts on checkouts on another disk. */
export function lockedByApp(admin: string): boolean {
  const lock = join(admin, 'locked')
  return lstatSync(lock, { throwIfNoEntry: false })?.isFile() === true && readFileSync(lock, 'utf8').trimEnd() === WORK_FOLDER_LOCK
}

/** Lock a checkout on another disk so no prune drops its registration while that disk is unplugged. */
export async function lockTaskWorktree(repoPath: string, path: string, admin: string, current: () => boolean): Promise<boolean> {
  return serialized(repoPath, async () => {
    if (!current() || lstatSync(join(admin, 'locked'), { throwIfNoEntry: false }) !== undefined) return false
    return (await git(repoPath, ['worktree', 'lock', '--reason', WORK_FOLDER_LOCK, '--', path])).code === 0
  })
}

/**
 * Release the app-locked registration of a checkout whose folder was deleted while its disk is plugged in,
 * so its branch is no longer seen as in use. Detached checkouts, staged work and unfinished Git operations stay.
 */
export async function releaseDeletedTaskCheckout(repoPath: string, path: string, admin: string, rootAvailable: () => boolean, current: () => boolean): Promise<boolean> {
  return serialized(repoPath, async () => {
    const missing = (): boolean => current() && rootAvailable() && lstatSync(path, { throwIfNoEntry: false }) === undefined
    if (!missing() || !lockedByApp(admin)) return false
    if (['MERGE_HEAD', 'index.lock', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']
      .some(file => lstatSync(join(admin, file), { throwIfNoEntry: false }))) return false
    const head = join(admin, 'HEAD')
    if (!lstatSync(head, { throwIfNoEntry: false })?.isFile()) return false
    const pointer = readFileSync(head, 'utf8').trimEnd()
    if (!pointer.startsWith('ref: refs/heads/')) return false
    const tip = await gitFresh(repoPath, ['rev-parse', '--verify', '--quiet', pointer.slice(5) + '^{commit}'])
    if (tip.code !== 0) return false
    const index = join(admin, 'index')
    const entry = lstatSync(index, { throwIfNoEntry: false })
    if (entry) {
      if (!entry.isFile()) return false
      const staged = await gitWith(repoPath, ['diff', '--cached', '--quiet', '--ignore-submodules=none', tip.stdout.trim(), '--'], { config: { GIT_INDEX_FILE: index } })
      if (staged.code !== 0) return false
    }
    if (!missing()) return false
    return (await removeTaskWorktree(repoPath, path, admin)).code === 0
  })
}

async function removeTaskWorktree(repo: string, path: string, admin?: string): Promise<Run> {
  const lock = admin === undefined ? undefined : join(admin, 'locked')
  const appLock = admin !== undefined && lockedByApp(admin)
  if (appLock) {
    const unlocked = await git(repo, ['worktree', 'unlock', '--', path])
    if (unlocked.code !== 0) throw failure(unlocked, 'Git could not unlock the task worktree.')
  }
  let removed: Run | undefined
  try {
    removed = await git(repo, ['worktree', 'remove', '--', path])
    return removed
  } finally {
    if (appLock && lock !== undefined && removed?.code !== 0 && lstatSync(dirname(lock), { throwIfNoEntry: false })?.isDirectory()) {
      const relocked = await git(repo, ['worktree', 'lock', '--reason', WORK_FOLDER_LOCK, '--', path])
      if (relocked.code !== 0) throw failure(relocked, 'Git could not restore the lock on the task worktree.')
    }
  }
}

/**
 * Take a clean task worktree away. The branch stays unless asked: it may hold work not pushed yet.
 * @param options.deleteBranch - also delete `branch` (force, since it may be unmerged).
 */
export async function worktreeRemove(options: { repoPath: string; worktreePath: string; branch?: string; deleteBranch?: boolean; beforeRemove?: () => Promise<boolean> }): Promise<boolean> {
  const { repoPath, worktreePath, branch, deleteBranch = false, beforeRemove } = options
  ensureFolder(repoPath)
  return serialized(repoPath, async () => {
    if (beforeRemove && !await beforeRemove()) return false
    const path = existsSync(worktreePath) ? realpathSync(worktreePath) : undefined
    const checkout = gitLayout(path)
    const project = gitLayout(topOf(repoPath))
    const admin = path && checkout && project && checkout.common === project.common
      && dirname(checkout.gitDir) === join(project.common, 'worktrees') && tieOf(path) === 'own' ? checkout.gitDir : undefined
    const removed = await removeTaskWorktree(repoPath, worktreePath, admin)
    if (beforeRemove) {
      if (removed.code !== 0) throw failure(removed, 'Git could not remove the worktree.')
      return true
    }
    // Git removes the registration for this checkout even if its folder is already gone.
    if (removed.code !== 0 && statSync(worktreePath, { throwIfNoEntry: false }) !== undefined) throw failure(removed, 'Git could not remove the worktree.')
    if (deleteBranch && branch !== undefined && branch !== '') {
      const deleted = await git(repoPath, ['branch', '-D', '--', branch])
      if (deleted.code !== 0) throw failure(deleted, 'Git could not delete the branch.')
    }
    return true
  })
}

async function containsCleanupCommit(repoPath: string, head: string, ref: string): Promise<boolean> {
  return (await gitFresh(repoPath, ['merge-base', '--is-ancestor', head, ref])).code === 0
}

async function cleanupCommitInMain(repoPath: string, head: string, mergedHead?: string): Promise<boolean> {
  if (head === mergedHead || await containsCleanupCommit(repoPath, head, 'refs/heads/main')) return true
  const main = 'refs/remotes/origin/main'
  const fetched = await git(repoPath, ['fetch', '--no-tags', 'origin', `+refs/heads/main:${main}`], NETWORK_MS)
  return fetched.code === 0 && await containsCleanupCommit(repoPath, head, main)
}

async function cleanupChanges(worktreePath: string): Promise<string | undefined> {
  const [status, ignored, index] = await Promise.all([
    gitFresh(worktreePath, ['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none']),
    gitFresh(worktreePath, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']),
    gitFresh(worktreePath, ['ls-files', '-v', '-z']),
  ])
  if (status.code !== 0 || ignored.code !== 0 || index.code !== 0) return 'Git could not verify that the folder is clean.'
  if (status.stdout !== '') return 'The folder has unsaved changes.'
  // Skip-worktree and assume-unchanged can both hide edits from Git status.
  if (index.stdout.split('\0').some(path => /^[Sa-z] /.test(path))) return 'Git is set to skip checking some tracked files.'
  if (ignored.stdout.split('\0').some(path => path && path !== '.perkos/' && !/(^|\/)node_modules\/$/.test(path))) {
    return 'The folder has ignored files outside PerkOS data and installed dependencies.'
  }
}

/** Remove a clean task checkout once its commits are saved in main or on its push remote. */
export async function removePublishedWorktree(options: {
  repoPath: string
  worktreePath: string
  mergedHead?: string
  pushRepo?: string
  expectedBranch?: string
  current: () => boolean
  kept: (reason: string) => void
  /** Run every safety check, but leave the folder in place. */
  dryRun?: boolean
  measure?: boolean
}): Promise<{ bytes: number } | undefined> {
  const { repoPath, worktreePath, mergedHead, pushRepo, expectedBranch, current, kept, dryRun } = options
  const keep = (reason: string): undefined => {
    kept(reason)
    return undefined
  }
  if (!lstatSync(worktreePath, { throwIfNoEntry: false })?.isDirectory()) return keep('The task folder is missing or redirected.')
  const project = gitLayout(topOf(repoPath))
  const checkout = realpathSync(worktreePath)
  const belongsToProject = (): boolean => {
    const layout = gitLayout(checkout)
    return !!project && !!layout && layout.common === project.common
      && dirname(layout.gitDir) === join(project.common, 'worktrees') && tieOf(checkout) === 'own'
  }
  if (!belongsToProject()) return keep('The folder is not a registered worktree of the project repository.')
  const [branch, head, changes] = await Promise.all([
    gitFresh(worktreePath, ['symbolic-ref', '--quiet', 'HEAD']),
    gitFresh(worktreePath, ['rev-parse', '--verify', 'HEAD']),
    cleanupChanges(worktreePath),
  ])
  const ref = branch.stdout.trim()
  const oid = head.stdout.trim()
  if (!current()) return
  if (changes !== undefined) return keep(changes)
  if (branch.code !== 0 || !ref.startsWith('refs/heads/') || head.code !== 0 || !/^[a-f0-9]{40,64}$/.test(oid)
    || (expectedBranch !== undefined && ref !== `refs/heads/${expectedBranch}`)) {
    return keep('Git could not verify the task branch and its commit.')
  }
  const inMain = await cleanupCommitInMain(repoPath, oid, mergedHead)
  if (!inMain) {
    const remote = await fromOrigin(repoPath, ['ls-remote', 'origin', ref], LOCAL_MS, undefined, pushRepo === undefined ? undefined : { pushRepo })
    const [remoteHead, remoteRef] = remote.stdout.trim().split('\t')
    if (remote.code !== 0 || remoteRef !== ref || !remoteHead || !/^[a-f0-9]{40,64}$/.test(remoteHead)
      || (oid !== remoteHead && !await containsCleanupCommit(repoPath, oid, remoteHead))) {
      if (current()) kept('The local commits could not be verified in main or on the remote branch.')
      return
    }
  }
  if (dryRun) return current() ? { bytes: options.measure ? await folderBytes(worktreePath) : 0 } : undefined
  const bytes = await folderBytes(worktreePath)
  const removed = await worktreeRemove({
    repoPath, worktreePath,
    beforeRemove: async () => {
      if (!current() || !lstatSync(worktreePath, { throwIfNoEntry: false })?.isDirectory()
        || realpathSync(worktreePath) !== checkout || !belongsToProject()) return false
      const [latest, latestBranch, changes] = await Promise.all([
        gitFresh(worktreePath, ['rev-parse', '--verify', 'HEAD']),
        gitFresh(worktreePath, ['symbolic-ref', '--quiet', 'HEAD']),
        cleanupChanges(worktreePath),
      ])
      if (!current()) return false
      if (changes !== undefined) {
        kept(changes)
        return false
      }
      if (latest.code === 0 && latest.stdout.trim() === oid && latestBranch.code === 0 && latestBranch.stdout.trim() === ref) return true
      kept('The checkout changed during cleanup.')
      return false
    },
  })
  if (removed) return { bytes }
}

/** Delete only the verified tip of a merged task branch, provided no checkout is using it. */
export async function removeMergedTaskBranch(repoPath: string, branch: string, mergedHead: string | undefined, current: () => boolean, dryRun = false): Promise<'removed' | 'missing' | 'unmerged' | 'in use' | undefined> {
  const ref = `refs/heads/${branch}`
  if (branch === 'main' || branch === await baseBranch(repoPath) || (await git(repoPath, ['check-ref-format', ref])).code !== 0) return 'in use'
  return serialized(repoPath, async () => {
    if (!current()) return
    const tip = await gitFresh(repoPath, ['show-ref', '--hash', '--verify', ref])
    if (tip.code !== 0) return (await gitFresh(repoPath, ['show-ref', '--verify', '--quiet', ref])).code === 1 ? 'missing' : undefined
    const oid = tip.stdout.trim()
    if (!/^[a-f0-9]{40,64}$/.test(oid) || !await cleanupCommitInMain(repoPath, oid, mergedHead)) return 'unmerged'
    const checkouts = await gitFresh(repoPath, ['worktree', 'list', '--porcelain', '-z'])
    if (checkouts.code !== 0 || checkouts.stdout.split('\0').includes(`branch ${ref}`)) return 'in use'
    if (!current()) return
    if (dryRun) return 'removed'
    const removed = await git(repoPath, ['update-ref', '--no-deref', '-d', ref, oid])
    if (removed.code !== 0) throw failure(removed, 'Git could not delete the verified task branch.')
    // Branch setup stores the initial comparison points here. The task has saved them by now.
    await git(repoPath, ['config', '--local', '--remove-section', `branch.${branch}`])
    return 'removed'
  })
}

/** When a turn no computer can read gives way. Each merge attempt makes its own store, so the deadline is kept here. */
const unreadableTurns = new Map<string, MergeTurnLease>()

export class CheckedMainPushRefused extends Error {
  readonly output: string[]
  readonly explicitRejection: boolean

  constructor(result: Run, ref: string) {
    const sanitize = (line: string) => String(redact(line
      .replace(/(https?:\/\/)[^/\s]+@/gi, '$1[redacted]@')
      .replace(/(authorization\s*:\s*basic\s+)\S+/gi, '$1[redacted]')))
    const remote = result.stderr.match(/^remote: ([^\r\n]+\S)/m)?.[1]
    const rejected = result.stdout.match(/^!\t([^\r\n]*)\t\[(?:remote )?rejected\] \(([^\r\n]+)\)\r?$/m)
    const rejection = rejected?.[1]?.endsWith(':' + ref) ? rejected[2] : undefined
    super(sanitize(remote ?? (rejection ? `Git refused the push (${rejection}).` : failure(result, 'GitHub could not advance main to the checked merge.').message)))
    this.explicitRejection = rejection !== undefined
    this.output = [result.stdout, result.stderr].flatMap(stream =>
      stream.trimEnd().split('\n').filter(Boolean).slice(0, 12).map(sanitize))
  }
}

/**
 * Publish a checked merge commit, only if the default branch still has its first parent.
 * GitHub's branch rules still apply to the update.
 */
export async function gitAdvanceCheckedMain(folder: string, repo: string, branch: string, base: string, commit: string,
  signal?: AbortSignal): Promise<'advanced'> {
  const url = 'https://github.com/' + repo + '.git'
  const ref = 'refs/heads/' + branch
  if (githubRepo(url) !== repo || ![base, commit].every(oid => /^[a-f0-9]{40}$/.test(oid))
    || (await git(folder, ['check-ref-format', ref], undefined, signal)).code !== 0) throw new Error('Invalid merge train destination.')
  const parent = await gitFresh(folder, ['rev-parse', commit + '^1'], undefined, signal)
  if (parent.code !== 0 || parent.stdout.trim() !== base) throw new Error('The checked merge is no longer based on main.')
  const objects = await git(folder, ['rev-parse', '--git-path', 'objects'], undefined, signal)
  if (objects.code !== 0) throw failure(objects, 'Git could not find the checked commit.')
  const isolated = await hostTemp('perkos-train-push-')
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key]
  Object.assign(env, { LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OBJECT_DIRECTORY: resolve(folder, objects.stdout.trim()) })
  try {
    const initialized = await run(gitBinary(), ['-c', 'init.templateDir=', 'init', '--bare', isolated], isolated, LOCAL_MS, env, signal)
    if (initialized.code !== 0) throw failure(initialized, 'Git could not prepare the merge train update.')
    const helper = '!"' + ghBinary().replaceAll('"', '\\"') + '" auth git-credential'
    const result = await run(gitBinary(), [
      '-c', 'core.hooksPath=/dev/null', '-c', 'credential.helper=', '-c', 'credential.helper=' + helper,
      'push', '--porcelain', '--no-verify', '--force-with-lease=' + ref + ':' + base, url, commit + ':' + ref,
    ], isolated, NETWORK_MS, env, signal, undefined, true)
    // A push that went through is reported even when the stop came after it: main has advanced.
    if (result.code === 0) return 'advanced'
    signal?.throwIfAborted()
    throw new CheckedMainPushRefused(result, ref)
  } finally { await removeRunTemp(isolated) }
}

/** Atomic compare-and-swap on GitHub, using an isolated repository with no task code or config. */
export function gitMergeTurnStore(repo: string, projectId: string, taskCode?: string): MergeTurnStore {
  const url = 'https://github.com/' + repo + '.git'
  const ref = 'refs/tags/perkos-merge-turn/' + createHash('sha256').update(projectId).digest('hex')
  const stale = new Error('Another computer updated the project merge turn.')
  // Keep the v1 message readable by older computers and put the holder in the author field.
  const holderPrefix = 'PerkOS merge turn '
  let pending: { lease: MergeTurnLease; expired?: MergeTurnLease } | undefined
  type Command = (args: string[], remote?: boolean, author?: string) => Promise<string>
  async function isolated<T>(job: (command: Command, dir: string) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (githubRepo(url) !== repo) throw new Error('Invalid merge turn repository.')
    const dir = await hostTemp('perkos-merge-turn-')
    const env = { ...process.env }
    for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key]
    Object.assign(env, {
      LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'PerkOS', GIT_AUTHOR_EMAIL: 'merge-turn@perkos.invalid',
      GIT_COMMITTER_NAME: 'PerkOS', GIT_COMMITTER_EMAIL: 'merge-turn@perkos.invalid',
    })
    try {
      const helper = '!"' + ghBinary().replaceAll('"', '\\"') + '" auth git-credential'
      const binary = gitBinary()
      const command: Command = async (args, remote = false, author) => {
        const result = await runOnce(operation(binary, args), binary, [
          '-c', 'core.hooksPath=/dev/null', '-c', 'credential.helper=', '-c', 'credential.helper=' + helper, ...args,
        ], dir, LOCAL_MS, author ? { ...env, GIT_AUTHOR_NAME: author } : env, signal, 1024 * 1024, remote)
        if (result.code !== 0) {
          if (args[0] === 'push' && /^!\t[^\n]*\[rejected\] \(stale info\)$/m.test(result.stdout)) throw stale
          throw new Error('The project merge turn could not be read or updated.')
        }
        return result.stdout.trim()
      }
      await command(['-c', 'init.templateDir=', 'init', '--bare'])
      return await job(command, dir)
    } finally { await removeRunTemp(dir) }
  }
  const push = (expected: string, next: string) => ['push', '--porcelain', '--no-verify', '--force-with-lease=' + ref + ':' + expected, url, next + ':' + ref]
  const tryTurn = (expiresAt: number | undefined, signal: AbortSignal, heldBy?: Parameters<MergeTurnStore['take']>[2]) =>
    isolated(async (command, dir) => {
      const listing = await command(['ls-remote', '--refs', url, ref], true)
      let expired: MergeTurnLease | undefined
      if (listing) {
        const [version, name, ...rest] = listing.split(/\s+/)
        if (!version || !/^[a-f0-9]{40}$/.test(version) || name !== ref || rest.length) throw new Error('Unreadable merge turn ref.')
        if (expiresAt !== undefined && pending?.lease.version === version && pending.lease.expiresAt > Date.now()) {
          const acquired = pending
          pending = undefined
          return acquired
        }
        await command(['fetch', '--depth=1', '--no-tags', url, ref], true)
        if (await command(['rev-parse', 'FETCH_HEAD']) !== version) return undefined
        const kind = await command(['cat-file', '-t', version])
        const commit = kind === 'commit' ? await command(['show', '-s', '--format=%an%n%ct%n%B', version]) : ''
        const newline = commit.indexOf('\n')
        const author = newline < 0 ? '' : commit.slice(0, newline)
        const metadataEnd = commit.indexOf('\n', newline + 1)
        const started = Number(commit.slice(newline + 1, metadataEnd)) * 1_000
        const message = metadataEnd < 0 ? '' : commit.slice(metadataEnd + 1)
        // Some builds wrote the expiry with a fraction of a millisecond: read its whole part.
        const match = /^PerkOS merge turn v1 (\d{13})(?:\.\d+)? [a-f0-9-]{36}$/.exec(message)
        let until: number
        if (match) {
          until = Number(match[1])
        } else {
          const key = url + ' ' + ref
          let unreadable = unreadableTurns.get(key)
          if (unreadable?.version !== version) unreadableTurns.set(key, unreadable = { version, expiresAt: Date.now() + MERGE_TURN_LEASE_MS })
          until = unreadable.expiresAt
        }
        if (until > Date.now()) {
          const code = match && author.startsWith(holderPrefix) ? author.slice(holderPrefix.length) : undefined
          heldBy?.(code && started > 0 && started < until ? { code, startedAt: started } : code)
          return undefined
        }
        expired = { version, expiresAt: until }
      }
      if (expiresAt === undefined) return undefined
      const empty = join(dir, 'empty')
      await writeFile(empty, '')
      const tree = await command(['hash-object', '-w', '-t', 'tree', empty])
      const version = await command(['commit-tree', tree, '-m', 'PerkOS merge turn v1 ' + Math.ceil(expiresAt) + ' ' + randomUUID()], false, taskCode ? holderPrefix + taskCode : undefined)
      const acquired = { lease: { version, expiresAt }, expired }
      // Keep the candidate until the reply or a later ref listing confirms the write.
      pending = acquired
      try {
        await command(push(expired?.version ?? '', version), true)
      } catch (error) {
        if (error !== stale) throw error
        pending = undefined
        return undefined
      }
      pending = undefined
      return acquired
    }, signal)
  return {
    take: tryTurn,
    observe: async signal => {
      let holder: string | MergeTurnHolder | undefined
      await tryTurn(undefined, signal, current => { holder = current })
      return holder
    },
    release: (lease, signal) => isolated(async command => {
      if (!/^[a-f0-9]{40}$/.test(lease.version)) throw new Error('Invalid merge turn lease.')
      await command(push(lease.version, ''), true)
    }, signal),
  }
}

/** Host-only API call using this computer's GitHub login. Never exposed to agents. */
export async function hostGithub(args: string[], runner?: (command: string[]) => Promise<Run>): Promise<string> {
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
    : read && new RegExp('^' + repo + '/compare/[a-f0-9]{40}(?:[a-f0-9]{24})?\\.\\.\\.[a-f0-9]{40}(?:[a-f0-9]{24})?$').test(route ?? '') ? 'compare commits'
    : read && /^repos\/perkos-xyz\/perkos-runtime\/actions\/workflows\/main-full-checks\.yml\/runs\?branch=main&event=schedule&status=success&per_page=5&head_sha=(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(route ?? '') ? 'read full main checks'
    : merge && new RegExp('^' + repo + '/pulls/[1-9][0-9]*/merge$').test(route ?? '') ? 'merge pull request' : undefined
  if (!operation) throw new Error('Unsupported host GitHub operation.')
  const result = await (runner
    ? retryNetwork('gh.api', () => runner(args), gitFields.getStore()?.signal)
    : run(ghBinary(), [...args, '--include'], tempRootOrSystem(), NETWORK_MS))
  const header = /^HTTP\/\S+ [^\r\n]+\r?\n(?:[^\r\n]+\r?\n)*\r?\n/.exec(result.stdout)?.[0] ?? ''
  const stdout = result.stdout.slice(header.length)
  if (result.code !== 0) {
    const message = 'GitHub could not ' + operation + ': ' + failure({ ...result, stdout }, 'request failed').message
    const retryAt = githubRateLimitRetryAt(`${result.stderr}\n${stdout}`, header || `${result.stderr}\n${stdout}`)
    if (retryAt !== undefined) throw new GithubRateLimitError(message, retryAt)
    throw new Error(message)
  }
  return stdout
}

/** Keep immutable comparison commits before branch cleanup; no code is stored. */
export async function gitTaskComparisonPoints(task: Task, folder: string): Promise<{ diffStart?: string; diffBase?: string }> {
  const start = task.diffStart ?? (task.branch ? (await git(folder, ['config', '--get', `branch.${task.branch}.perkos-start`])).stdout.trim() : '')
  if (task.diffBase) return { diffStart: start || undefined, diffBase: task.diffBase }
  const stored = task.branch ? (await git(folder, ['config', '--get', `branch.${task.branch}.perkos-base`])).stdout.trim() : ''
  const head = task.approvedHead ?? task.branch
  // Main's first-parent history excludes the task merge. Find the latest
  // main commit already incorporated into the task before it was merged.
  if (stored && head) {
    const history = await git(folder, ['rev-list', '--first-parent', stored])
    if (history.code === 0) for (const commit of history.stdout.trim().split('\n').filter(Boolean)) {
      if ((await git(folder, ['merge-base', '--is-ancestor', head, commit])).code === 0) continue
      if ((await git(folder, ['merge-base', '--is-ancestor', commit, head])).code === 0) return { diffStart: start || undefined, diffBase: commit }
    }
  }
  return { diffStart: start || undefined, diffBase: start || undefined }
}

/** Read on demand on the owner computer; no code is saved to audit records. */
export async function gitTaskVersions(task: Task, projectFolder?: string, github: typeof hostGithub = hostGithub): Promise<{ current?: Awaited<ReturnType<typeof gitTaskDiff>>; versions: TaskDiffVersion[]; reviewedAndMerged?: 'same' | 'different' }> {
  const answer: { current?: Awaited<ReturnType<typeof gitTaskDiff>>; versions: TaskDiffVersion[]; reviewedAndMerged?: 'same' | 'different' } = { versions: [] }
  const folder = projectFolder && existsSync(projectFolder) ? projectFolder : task.worktree
  const trees = new Map<string, Run>()
  let savedHead: Run | undefined
  const readHead = async (folder: string): Promise<Run> => {
    const result = savedHead ?? await git(folder, ['rev-parse', 'HEAD'])
    if (result.code === 0) savedHead = result
    return result
  }
  const resolveTree = async (folder: string, ref: string): Promise<Run> => {
    const result = trees.get(ref) ?? await git(folder, ['rev-parse', '--verify', ref + '^{tree}'])
    if (result.code === 0) trees.set(ref, result)
    return result
  }
  let points: Awaited<ReturnType<typeof gitTaskComparisonPoints>> | undefined
  const read = async (name: string, ref?: string, comparison?: string): Promise<TaskDiffVersion> => {
    const version: TaskDiffVersion = { name, comparedWith: 'The task’s starting commit', files: [], omitted: [] }
    answer.versions.push(version)
    try {
      if (!folder || !existsSync(folder)) throw new Error('The repository folder is unavailable on this computer.')
      if (!ref) throw new Error('This version was not recorded.')
      const tree = await resolveTree(folder, ref)
      if (tree.code !== 0) throw new Error('The recorded commit or tree is no longer available in this repository.')
      version.tree = tree.stdout.trim()
      points ??= await gitTaskComparisonPoints(task, folder)
      const base = comparison ?? points.diffBase ?? points.diffStart
      if (!base || (await resolveTree(folder, base)).code !== 0) throw new Error('The comparison commit is no longer available in this repository.')
      version.comparedWith = comparison ? 'What the reviewer saw' : `Task base ${base.slice(0, 12)}`
      const result = await readTaskDiff(folder, MOST_DIFF, false, undefined, { base, head: ref }, () => readHead(folder))
      version.files = result.files
      version.omitted = result.omitted
      if (result.omitted.length) version.reason = 'The diff reached its size limit. Files left out: ' + result.omitted.join(', ')

    } catch (error) { version.reason = error instanceof Error ? error.message : String(error) }
    return version
  }
  const review = [...(task.reviews ?? [])].reverse().find(review => review.state === 'approved')
  const reviewed = await read('What the reviewer saw', review?.tree)
  await read('What was approved', task.approvedHead)
  let merged: TaskDiffVersion
  try {
    if (!task.pr) throw new Error('This task has no pull request yet.')
    const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9][0-9]*)$/.exec(task.pr)
    if (!match) throw new Error('The pull request address is unavailable.')
    let timer: ReturnType<typeof setTimeout> | undefined
    const payload = await Promise.race([
      github(['api', `repos/${match[1]}/pulls/${match[2]}`]),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('GitHub could not read the merged version: The request timed out.')), 1_500) }),
    ]).finally(() => clearTimeout(timer))
    const value = JSON.parse(payload) as { merged?: boolean; head?: { sha: string } }
    const pr = { state: value.merged ? 'MERGED' : 'OPEN', headRefOid: value.head?.sha }
    if (pr.state !== 'MERGED') throw new Error('The pull request has not been merged yet.')
    merged = await read('What was merged', pr.headRefOid)
  } catch (error) {
    merged = { name: 'What was merged', comparedWith: 'The task’s starting commit', files: [], omitted: [], reason: error instanceof Error ? error.message : String(error) }
    answer.versions.push(merged)
  }
  if (reviewed.tree && merged.tree) {
    answer.reviewedAndMerged = reviewed.tree === merged.tree ? 'same' : 'different'
    if (answer.reviewedAndMerged === 'different') await read('Compare reviewed with merged', merged.tree, reviewed.tree)
  }
  const current: TaskDiffVersion = { name: 'Now in the folder', comparedWith: 'The task’s starting commit', files: [], omitted: [] }
  answer.versions.push(current)
  if (!task.worktree) current.reason = task.branch || task.pr || task.approvedHead || task.reviews?.length ? 'The task’s folder no longer exists.' : 'This task has no folder yet.'
  else if (!existsSync(task.worktree)) current.reason = 'The task’s folder no longer exists.'
  else {
    try {
      const result = await gitTaskDiff(task.worktree)
      answer.current = result
      current.comparedWith = `Task base ${result.base}`
      current.files = result.files
      current.omitted = result.omitted
      if (result.omitted.length) current.reason = 'The diff reached its size limit. Files left out: ' + result.omitted.join(', ')

    } catch (error) { current.reason = error instanceof Error ? error.message : String(error) }
  }
  return answer
}

