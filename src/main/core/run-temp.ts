import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, renameSync, rmdirSync, rmSync } from 'node:fs'
import { lstat, mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { NodeDiskUsage } from '../../shared/contract'
import type { LogFields } from '../../shared/logs'
import type { Log } from './log'
import { journalTempNotRemoved } from './perf'

const removal = { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }

interface RunTemporary {
  path: string
  taskId: string | undefined
  npmCache: string | undefined
  active: boolean
}

const runTemporary = new AsyncLocalStorage<RunTemporary>()
const activeRoots = new Map<string, number>()

export function currentRunTemp(): RunTemporary | undefined {
  const temporary = runTemporary.getStore()
  return temporary?.active ? temporary : undefined
}

export function runTempEnvironment(temporary: RunTemporary, sharedCache = true): Record<string, string> {
  const { path } = temporary
  const cache = sharedCache ? temporary.npmCache : join(path, 'npm-cache')
  return { TMPDIR: path, TMP: path, TEMP: path, ...(cache === undefined ? {} : { npm_config_cache: cache, NPM_CONFIG_CACHE: cache }) }
}

export async function withRunTemp<T>(options: { root: string; kind: string; taskId?: string; npmCache?: string }, run: (path: string) => Promise<T>): Promise<T> {
  const { root, kind, taskId, npmCache } = options
  const path = mkdtempSync(join(root, `perkos-${kind}-`))
  const temporary = { path, taskId, npmCache, active: true }
  activeRoots.set(root, (activeRoots.get(root) ?? 0) + 1)
  try {
    return await runTemporary.run(temporary, () => run(path))
  } finally {
    temporary.active = false
    // Empty steps need a single syscall. Remove any larger leftovers without blocking the app.
    try { rmdirSync(path) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') await removeRunTemp(path, taskId === undefined ? {} : { taskId })
    }
    const active = activeRoots.get(root)!
    if (active === 1) activeRoots.delete(root)
    else activeRoots.set(root, active - 1)
  }
}

export function runTempInUse(root: string): boolean {
  return activeRoots.has(root)
}

/** Detach the directory before asynchronous removal so a reopened task can start safely. */
export async function removeTaskTemp(path: string, fields: LogFields = {}): Promise<boolean> {
  if (runTempInUse(path)) return false
  const retired = join(dirname(path), `perkos-task-cleanup-${randomUUID()}`)
  try { renameSync(path, retired) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
    journalTempNotRemoved(path, error, fields)
    return false
  }
  return removeRunTemp(retired, fields)
}

/** Return whether cleanup succeeded, without changing the result of the run. */
export async function removeRunTemp(path: string, fields: LogFields = {}): Promise<boolean> {
  try {
    await rm(path, removal)
    return true
  } catch (error) {
    journalTempNotRemoved(path, error, fields)
    return false
  }
}

export function removeRunTempSync(path: string): void {
  try { rmSync(path, removal) }
  catch (error) { journalTempNotRemoved(path, error, {}) }
}

/** Apparent size in bytes, without following symlinks. */
export async function folderBytes(path: string): Promise<number> {
  const entry = await lstat(path)
  if (!entry.isDirectory()) return entry.size
  let bytes = 0
  for (const name of await readdir(path)) bytes += await folderBytes(join(path, name))
  return bytes
}

export async function removeMergeTemp(path: string, log?: Log, fields: LogFields = {}, unregister?: () => Promise<unknown>): Promise<boolean> {
  // Silent: Removal still runs if the initial stat fails.
  const exists = await lstat(path).catch(() => undefined)
  // Silent: Size is only for the removal log.
  const bytes = exists === undefined ? undefined : await folderBytes(path).catch(() => undefined)
  try { await unregister?.() }
  catch { /* Remove the files even if Git cannot unregister the copy. */ }
  const removed = await removeRunTemp(path, fields)
  if (removed && exists !== undefined) {
    log?.write('info', 'merge.temp_removed', { ...fields, data: { path, bytes: bytes ?? null } })
  }
  return removed
}

export function makeMergeTemp(prefix: string): Promise<string> {
  return mkdtemp(join(currentRunTemp()?.path ?? tmpdir(), prefix + process.pid + '-'))
}

function ownerIsAlive(pid: string): boolean {
  try {
    process.kill(Number(pid), 0)
    return true
  }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH' }
}

const mergeTempName = /^perkos-(?:merge-(?:(?:peer|base|group|turn)-)?|(?:base-recheck|approved-merge)-)(?:([1-9][0-9]{0,9})-)?[a-zA-Z0-9]{6}$/
const legacyMergeTempName = /^perkos-approved-merge-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

/** Allocated bytes for the app's data and runtime copies, counting hard links once and never following symlinks. */
export async function readDiskUsage(dataDir: string, root = tmpdir(), signal?: AbortSignal): Promise<NodeDiskUsage> {
  const missing = (error: NodeJS.ErrnoException): undefined => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  }
  const linked = new Set<string>()
  const size = async (path: string): Promise<number> => {
    signal?.throwIfAborted()
    const entry = await lstat(path).catch(missing)
    if (entry === undefined) return 0
    if (entry.isFile() && entry.nlink > 1) {
      const key = `${entry.dev}:${entry.ino}`
      if (linked.has(key)) return 0
      linked.add(key)
    }
    const bytes = entry.blocks === undefined ? entry.size : entry.blocks * 512
    return entry.isDirectory() ? bytes + await sum(path, await readdir(path).catch(missing) ?? []) : bytes
  }
  const sum = async (dir: string, names: string[]): Promise<number> => {
    let bytes = 0
    for (const name of names) bytes += await size(join(dir, name))
    return bytes
  }
  const data = await realpath(dataDir)
  // Match projectWorktreeRoots, including the sibling location for new task folders.
  const worktreesBytes = await size(join(dirname(data), `${basename(data)}-worktrees`)) + await size(join(data, 'worktrees'))
  const databaseBytes = await sum(data, ['perkos.db', 'perkos.db-wal', 'perkos.db-shm'])
  const backupsBytes = await size(join(data, 'backups'))
  const copies = (await readdir(root).catch(missing) ?? []).filter(name =>
    mergeTempName.test(name) || legacyMergeTempName.test(name) || /^perkos-(?:main-test|review-index|update)-[a-zA-Z0-9]{6}$/.test(name))
  const temporaryBytes = await size(join(data, 'host-git')) + await sum(root, copies)
  return { worktreesBytes, databaseBytes, backupsBytes, temporaryBytes }
}

/** Reclaim legacy copies and copies whose app process has exited. */
export async function sweepMergeTemps(log: Log | undefined, root = tmpdir()): Promise<void> {
  // Silent: The startup sweep can skip an unavailable temp directory.
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const name = mergeTempName.exec(entry.name)
    if ((!name && !legacyMergeTempName.test(entry.name)) || (name?.[1] && ownerIsAlive(name[1]))) continue
    await removeMergeTemp(join(root, entry.name), log)
  }
}
