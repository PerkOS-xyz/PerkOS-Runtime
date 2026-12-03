import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { basename, dirname, join } from 'node:path'
import { agentEnvironment } from './agent-env'
import { npmCacheEnvironment } from './run-temp'
import { runArgv, runShell, type ShellResult } from './shell'
import { loadavg } from 'node:os'
import type { CheckFinished } from './proof'
import { git, gitExclude } from './git'

const execFileAsync = promisify(execFile)

/**
 * The install commands a project in Ask first may run on its own: the same ones its
 * agents may run without asking, and nothing chained to them.
 */
const SAFE_SETUP = /^(npm (ci|install)|pnpm install|yarn( install)?|bun install)( --?[a-z][\w-]*(=[\w.@-]+)?)*$/

/**
 * @param command - a setup command from perkos.json.
 * @returns whether it is a plain dependency install, safe to run without the person's OK.
 */
export function isSafeSetup(command: string): boolean {
  return SAFE_SETUP.test(command.trim())
}

/**
 * @param folder - a repository's folder.
 * @returns the setup command its `perkos.json` asks for, if any. Nothing is run.
 */
export async function readSetup(folder: string): Promise<string | undefined> {
  let source: string
  try {
    source = await readFile(join(folder, 'perkos.json'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  return setupCommand(source)
}

function setupCommand(source: string): string | undefined {
  const config: unknown = JSON.parse(source)
  const command = typeof config === 'object' && config !== null && 'setup' in config ? config.setup : undefined
  return typeof command === 'string' && command.trim() !== '' ? command.trim() : undefined
}

/** Read and run repository setup in the guest. The host never opens its config or runs its command. */
export async function runLendingSetup(run: (argv: string[]) => Promise<string>): Promise<void> {
  await run(['/usr/local/bin/node', '-e', `
    const { readFileSync } = require('node:fs');
    const { spawnSync } = require('node:child_process');
    let source;
    try { source = readFileSync('perkos.json', 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') process.exit(0); throw error; }
    const command = (${setupCommand.toString()})(source);
    if (command !== undefined) {
      const result = spawnSync('/bin/sh', ['-c', command], { stdio: 'inherit' });
      if (result.error) throw result.error;
      process.exit(result.status ?? 1);
    }
  `])
}

const npmLockfiles = ['npm-shrinkwrap.json', 'package-lock.json'] as const
const LOCKFILES: Record<string, readonly string[]> = {
  npm: npmLockfiles,
  pnpm: ['pnpm-lock.yaml'],
  yarn: ['yarn.lock'],
  bun: ['bun.lock', 'bun.lockb'],
}
export const IMPLICIT_NPM_SETUP = 'npm ci --include=dev --ignore-scripts --no-audit --no-fund'
const REUSE_NOTE = 'Reused shared dependencies (same lockfile).'
const pendingInstalls = new Map<string, Promise<void>>()

async function readOptional(path: string): Promise<Buffer | undefined> {
  try { return await readFile(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function lockHash(folder: string, command: string): Promise<string | undefined> {
  for (const file of LOCKFILES[command.trim().split(/\s+/, 1)[0]!] ?? []) {
    const contents = await readOptional(join(folder, file))
    if (contents) {
      const hash = createHash('sha256').update(file + '\0').update(contents)
      // Invalidate installations made before git prepare ran.
      if (preparesGitDependencies(command)) hash.update('\0git-prepare-v1')
      return hash.digest('hex')
    }
  }
  return undefined
}

// Silent: Unavailable module metadata lets setup fall back to a local install.
const moduleInfo = (path: string) => lstat(path).catch(() => undefined)

async function cloneModules(source: string, destination: string): Promise<boolean> {
  const sourceInfo = await moduleInfo(source)
  if (!sourceInfo?.isDirectory() || await moduleInfo(destination)) return false
  // macOS cp falls back to copying bytes across volumes.
  if (sourceInfo.dev !== (await stat(dirname(destination))).dev) return false
  try {
    // Keep npm writes inside the task and preserve relative symlinks within the clone.
    await execFileAsync('/bin/cp', ['-cRP', source, destination])
    return true
  } catch { // Silent: After removing any partial clone, setup can install locally.
    await rm(destination, { recursive: true, force: true })
    return false
  }
}

function preparesGitDependencies(command: string): boolean {
  return isSafeSetup(command) && /^npm ci(?: |$)/.test(command.trim()) && /(?:^| )--ignore-scripts(?:=true)?(?: |$)/.test(command)
}

type SetupShell = (command: string, cwd: string) => Promise<ShellResult>

async function prepareGitDependency(directory: string, url: string, staging: string, shell: SetupShell, signal?: AbortSignal): Promise<void> {
  const source = join(staging, 'source')
  const installed = join(staging, 'installed')
  const packed = join(staging, 'packed')
  const ref = /^git\+(?<remote>(?:https?|ssh|git|file):\/\/[^#]+)#(?<commit>[a-f0-9]{40}|[a-f0-9]{64})(?:::path:(?<subdir>[^#]+))?$/i.exec(url)?.groups
  if (!ref) throw new Error('Expected a git URL pinned to a commit')
  const { remote, commit, subdir } = ref as { remote: string; commit: string; subdir?: string }
  const stop = signal ?? new AbortController().signal
  const tool = async (args: readonly [string, ...string[]], cwd: string) => {
    const result = await runArgv(args, { cwd, timeoutMs: 120_000, signal: stop })
    if (result.code !== 0) throw new Error(result.output.trim() || `${args[0]} exited with ${result.signal ?? result.code}`)
  }
  await mkdir(source)
  const repository = ['git', '--git-dir=' + join(source, '.git'), '--work-tree=' + source, '-c', 'core.hooksPath=/dev/null'] as const
  await tool([...repository, 'init', '--quiet', '--template=', ...(commit.length === 64 ? ['--object-format=sha256'] : [])], source)
  const fetch = (from: string) => runArgv([...repository, '-c', 'protocol.allow=never',
    '-c', `protocol.${new URL(from).protocol.slice(0, -1)}.allow=always`,
    '-c', 'credential.interactive=never', 'fetch', '--quiet', '--depth=1', '--no-tags', '--', from, commit],
  { cwd: source, timeoutMs: 120_000, signal: stop })
  // npm can record hosted GitHub packages as SSH URLs even when they are available over HTTPS.
  const https = remote.replace(/^ssh:\/\/git@github\.com\//i, 'https://github.com/')
  if (https === remote || (await fetch(https)).code !== 0) {
    const result = await fetch(remote)
    if (result.code !== 0) throw new Error(result.output.trim() || 'Could not fetch the locked git commit')
  }
  await tool([...repository, 'checkout', '--quiet', '--detach', '--no-recurse-submodules', commit], source)
  const packageDir = join(source, subdir ?? '')
  if ((subdir && !/^[\w@.-]+(?:\/[\w@.-]+)*$/.test(subdir)) ||
    subdir?.split('/').some(part => part === '.' || part === '..') ||
    await realpath(packageDir) !== join(await realpath(source), subdir ?? '')) throw new Error('Invalid git package directory')
  await mkdir(packed)

  // npm's first pack may have dropped the source and dev dependencies needed by prepare.
  // Build in the installed path and restore npm's dependency tree with the prepared package files.
  await rename(directory, installed)
  try {
    await rename(packageDir, directory)
    const npm = async (command: string) => {
      const result = await shell(command, directory)
      if (result.code !== 0) throw new Error(`${command} failed (${result.signal ?? `exit ${result.code}`})`)
      return result.output.trim()
    }
    const install = npmLockfiles.some(file => existsSync(join(directory, file)))
      ? IMPLICIT_NPM_SETUP
      : 'npm install --no-save --no-package-lock --include=dev --ignore-scripts --no-audit --no-fund'
    await npm(install)
    await npm('npm run --ignore-scripts prepare')
    const archive = await npm('npm pack --ignore-scripts --silent')
    if (!archive.endsWith('.tgz') || basename(archive) !== archive || /[\r\n]/.test(archive)) throw new Error('Expected a package archive')
    await tool(['tar', '-xf', join(directory, archive), '--strip-components=1', '-C', packed], staging)
    await rm(directory, { recursive: true, force: true })
    const nested = join(installed, 'node_modules')
    const preserveNested = await moduleInfo(nested)
    if (preserveNested) await rm(join(packed, 'node_modules'), { recursive: true, force: true })
    await rename(packed, directory)
    if (preserveNested) await rename(nested, join(directory, 'node_modules'))
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    await rename(installed, directory)
    throw error
  }
}

async function prepareGitDependencies(worktree: string, markers: string, shell: SetupShell, signal?: AbortSignal): Promise<void> {
  const lock = await readOptional(join(worktree, npmLockfiles[0])) ?? await readOptional(join(worktree, npmLockfiles[1]))
  if (!lock) return
  const { packages = {} } = JSON.parse(lock.toString()) as { packages?: Record<string, { resolved?: unknown; link?: boolean }> }
  const entries = Object.entries(packages).reverse()
  const root = await realpath(worktree)
  for (const [path, entry] of entries) {
    if (entry?.link || typeof entry?.resolved !== 'string' || !entry.resolved.startsWith('git+')) continue
    const name = /(?:^|\/)node_modules\/((?:@[\w.-]+\/)?[\w.-]+)$/.exec(path)?.[1]
    if (!name || !/^[\w@.-]+(?:\/[\w@.-]+)*$/.test(path) || path.split('/').some(part => part === '.' || part === '..')) continue
    const directory = join(root, path)
    try {
      signal?.throwIfAborted()
      const info = await lstat(join(directory, 'package.json')).catch(error => {
        // Silent: npm may omit an optional or platform-specific dependency.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        return undefined
      })
      if (!info?.isFile() || await realpath(directory) !== directory) continue
      const manifest = JSON.parse((await readFile(join(directory, 'package.json'))).toString()) as { scripts?: { prepare?: unknown } }
      if (typeof manifest.scripts?.prepare !== 'string' || !manifest.scripts.prepare.trim()) continue
      const staging = await mkdtemp(join(markers, 'git-prepare-'))
      try {
        await prepareGitDependency(directory, entry.resolved, staging, shell, signal)
      } finally {
        await rm(staging, { recursive: true, force: true })
      }
    } catch (error) {
      signal?.throwIfAborted()
      throw new Error(`Could not build git dependency ${name}`, { cause: error })
    }
  }
}

async function prepareSharedModules(worktreePath: string, key: string, signal: AbortSignal | undefined, install: () => Promise<boolean>): Promise<boolean> {
  const common = await git(worktreePath, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (common.code !== 0) {
    await install()
    return false
  }
  const cache = join(common.stdout.trim(), 'perkos-dependencies')
  const entry = join(cache, key)
  const sharedModules = join(entry, 'node_modules')
  const modules = join(worktreePath, 'node_modules')
  const previous = pendingInstalls.get(entry)
  let release!: () => void
  const current = new Promise<void>(resolve => { release = resolve })
  pendingInstalls.set(entry, current)
  try {
    await previous
    signal?.throwIfAborted()
    if (await cloneModules(sharedModules, modules)) return true
    const existing = await moduleInfo(modules)
    if (await install() && !existing && (await moduleInfo(modules))?.isDirectory() && !await moduleInfo(sharedModules)) {
      // Publish a complete snapshot atomically. Another host process may win the rename.
      let staging: string | undefined
      try {
        await mkdir(entry, { recursive: true })
        staging = await mkdtemp(join(cache, '.install-'))
        const snapshot = join(staging, 'node_modules')
        if (await cloneModules(modules, snapshot)) await rename(snapshot, sharedModules)
      } catch { // Silent: A cache failure leaves the successful worktree install available.
      } finally {
        if (staging) await rm(staging, { recursive: true, force: true })
      }
    }
    return false
  } finally {
    release()
    if (pendingInstalls.get(entry) === current) pendingInstalls.delete(entry)
  }
}

export async function readSetupCommand(worktreePath: string, projectRoot: string, source?: () => Promise<string | undefined>): Promise<string | undefined> {
  const read = async (path: string): Promise<string | undefined> => {
    try { return await readFile(join(path, 'perkos.json'), 'utf8') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }
  const configText = (await (source ? source() : read(worktreePath))) ?? await read(projectRoot)
  if (configText === undefined) return undefined
  const config: unknown = JSON.parse(configText)
  const command = typeof config === 'object' && config !== null && 'setup' in config ? config.setup : undefined
  return typeof command === 'string' && command.trim() !== '' ? command : undefined
}

/** The npm cache for an install in `folder`, asked with the environment a setup command gets. */
async function npmCacheFor(folder: string): Promise<Record<string, string>> {
  const isolated = agentEnvironment()
  try { return await npmCacheEnvironment(folder, isolated.env) }
  finally { isolated.dispose() }
}

/**
 * Prepare a worktree's dependencies. Rerun a lockfile-based setup when the lock changes.
 * The command comes from the repository, so `allow` decides whether it may run here.
 * @returns `done` when it ran (now or before), `none` when there is nothing to run, `skipped` when `allow` refused it.
 */
export async function runWorktreeSetup({ projectRoot, worktreePath, signal, allow, onFinished, implicitNpm, reportMode, dependencyProfile }: {
  projectRoot: string
  worktreePath: string
  signal?: AbortSignal
  allow?: (command: string) => boolean
  onFinished?: CheckFinished
  implicitNpm?: boolean
  reportMode?: boolean
  dependencyProfile?: string
}): Promise<'done' | 'none' | 'skipped'> {
  const started = performance.now()
  const startLoad = onFinished && loadavg()
  const noSetup = (mode: 'marker' | 'none', command = '') => {
    if (reportMode) onFinished?.({ label: 'Setup', command, status: 'passed', at: Date.now() }, Math.round(performance.now() - started), undefined, undefined, startLoad, undefined, { setupMode: mode })
    return mode === 'marker' ? 'done' : 'none'
  }
  const markers = join(worktreePath, '.perkos')
  const done = join(markers, 'setup-done')
  const lockMarker = join(markers, 'setup-lock')
  const completed = existsSync(done)
  const previousLock = await readOptional(lockMarker)
  if (completed && previousLock === undefined) return noSetup('marker')

  const configured = await readSetupCommand(worktreePath, projectRoot)
  const implicit = configured === undefined && implicitNpm && ['package.json', 'package-lock.json'].every(file => existsSync(join(worktreePath, file)))
  const command = configured ?? (implicit ? IMPLICIT_NPM_SETUP : undefined)
  if (command === undefined) return noSetup('none')
  const hash = isSafeSetup(command) ? await lockHash(worktreePath, command) : undefined
  const lockChanged = previousLock !== undefined && previousLock.toString() !== hash
  if (completed && !lockChanged) return noSetup('marker', command)

  let setupMode: 'clone' | 'install' | 'denied' | 'unknown' = 'unknown'
  const finish = (status: 'passed' | 'failed' | 'skipped', output = '', note?: string) => {
    const check = { label: 'Setup', command, status, at: Date.now(), ...(note ? { note } : {}) }
    const duration = Math.round(performance.now() - started)
    if (reportMode) onFinished?.(check, duration, output, undefined, startLoad, undefined, { setupMode })
    else onFinished?.(check, duration, output, undefined, startLoad)
  }
  await mkdir(markers, { recursive: true })
  await rm(join(markers, 'setup-failed'), { force: true })
  await writeFile(join(markers, 'setup-running'), command + '\n')
  let output = ''
  try {
    signal?.throwIfAborted()
    if (lockChanged) await rm(done, { force: true })
    let installedHash = hash
    const permitted = implicit || allow === undefined || allow(command)
    // npm keeps its downloads in the work folder's cache, so installs for task folders and merge checks stay on the work disk.
    // Asked only for a command that may run, with the same environment without secrets the command gets.
    const env = { ...permitted ? await npmCacheFor(worktreePath) : {}, PERKOS_PROJECT_ROOT: projectRoot, PERKOS_WORKTREE_PATH: worktreePath }
    const shell: SetupShell = async (command, cwd) => {
      const result = await runShell({ command, cwd, env, ...(signal === undefined ? {} : { signal }) })
      output = [output, result.output].filter(Boolean).join('\n').slice(-16_384)
      return result
    }
    const install = async () => {
      if (!permitted) return false
      setupMode = 'install'
      const result = await shell(command, worktreePath)
      if (result.code !== 0) {
        if (implicit) throw new Error('checks: dependency setup failed in the temporary copy')
        throw new Error(`Worktree setup failed (${result.signal ?? `exit ${result.code}`}).`)
      }
      if (preparesGitDependencies(command)) await prepareGitDependencies(worktreePath, markers, shell, signal)
      installedHash = hash === undefined ? undefined : await lockHash(worktreePath, command)
      return installedHash === hash
    }
    const share = process.platform === 'darwin' && !lockChanged && hash !== undefined && hash === await lockHash(projectRoot, command)
    let reused = false
    if (share) {
      await gitExclude(worktreePath, '/node_modules')
      const profile = dependencyProfile ?? createHash('sha256').update(command.trim()).digest('hex')
      reused = await prepareSharedModules(worktreePath, `${hash}-${profile}`, signal, install)
    } else {
      await install()
    }
    if (!reused && !permitted) {
      await writeFile(join(markers, 'setup-skipped'), `${command}\nNot run: only plain dependency installs run without the person's OK. Give the project Full access to run it.\n`)
      setupMode = 'denied'
      finish('skipped')
      return 'skipped'
    }
    signal?.throwIfAborted()
    if (installedHash) await writeFile(lockMarker, installedHash)
    else await rm(lockMarker, { force: true })
    if (reused) {
      setupMode = 'clone'
      output = REUSE_NOTE + '\n'
    }
    await writeFile(done, output)
    finish('passed', output, reused ? REUSE_NOTE : undefined)
    return 'done'
  } catch (error) {
    const note = error instanceof Error ? error.message : String(error)
    if (error instanceof Error && error.cause instanceof Error) output += `\n${error.cause.message.slice(-2_000)}`
    output += `\n${note}\n`
    await writeFile(join(markers, 'setup-failed'), output)
    finish('failed', output, note)
    throw error
  } finally {
    await rm(join(markers, 'setup-running'), { force: true })
  }
}
