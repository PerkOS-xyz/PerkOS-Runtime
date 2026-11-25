import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { dirname, join } from 'node:path'
import { runShell } from './shell'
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
  const config: unknown = JSON.parse(source)
  const command = typeof config === 'object' && config !== null && 'setup' in config ? config.setup : undefined
  return typeof command === 'string' && command.trim() !== '' ? command.trim() : undefined
}

const LOCKFILES: Record<string, readonly string[]> = {
  npm: ['npm-shrinkwrap.json', 'package-lock.json'],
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
    if (contents) return createHash('sha256').update(file + '\0').update(contents).digest('hex')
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
    const install = async () => {
      if (!permitted) return false
      setupMode = 'install'
      const result = await runShell({ command, cwd: worktreePath, env: { PERKOS_PROJECT_ROOT: projectRoot, PERKOS_WORKTREE_PATH: worktreePath }, ...(signal === undefined ? {} : { signal }) })
      output = result.output
      if (result.code !== 0) {
        if (implicit) throw new Error('checks: dependency setup failed in the temporary copy')
        throw new Error(`Worktree setup failed (${result.signal ?? `exit ${result.code}`}).`)
      }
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
    output += `\n${error instanceof Error ? error.message : String(error)}\n`
    await writeFile(join(markers, 'setup-failed'), output)
    finish('failed', output)
    throw error
  } finally {
    await rm(join(markers, 'setup-running'), { force: true })
  }
}
