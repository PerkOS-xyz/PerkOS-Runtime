import { mkdtempSync, rmSync } from 'node:fs'
import { lstat, mkdtemp, readdir, realpath, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { NodeDiskUsage } from '../../shared/contract'
import type { LogFields } from '../../shared/logs'
import type { Log } from './log'
import { journalTempNotRemoved } from './perf'
import type { WorkFolder } from './work-folder'

/*
 * Where the app's temporary folders go. This module is the one place that reads the system's temporary folder:
 * everything else asks here, so a large copy lands on the work disk the person chose and not on the internal one.
 */

let workFolder: WorkFolder | undefined

/** Put the app's temporary folders in this work folder's `.perkos-tmp` from now on. */
export function useWorkFolderTemp(folder: WorkFolder): void { workFolder = folder }

/** Stop using this work folder, if it is still the one in use. */
export function releaseWorkFolderTemp(folder: WorkFolder): void { if (workFolder === folder) workFolder = undefined }

/**
 * Where work makes a temporary folder: the work folder's `.perkos-tmp`. Before the work service starts, and in tests
 * without one, the system's temporary folder.
 * @throws WorkFolderUnavailable while the work folder's disk is missing: the work that asked waits for it, and
 * no folder is made where the disk was mounted.
 */
export function tempRoot(): string {
  return workFolder?.workTmp() ?? tmpdir()
}

/** The work folder's `.perkos-tmp` while it can be used; undefined before the work service starts or while its disk is missing. */
export function workTempRoot(): string | undefined {
  try { return workFolder?.workTmp() }
  catch { /* Silent: An unavailable work folder leaves the inherited temporary folder in place. */ return undefined }
}

/** `tempRoot()`, or the system's temporary folder while the work folder cannot be used: for the app's own chores, which never wait on the work disk. */
export function tempRootOrSystem(): string {
  return workTempRoot() ?? tmpdir()
}

/** The system's temporary folder: only to sweep what earlier versions of the app left there. */
export function systemTempRoot(): string {
  return tmpdir()
}

/**
 * The `tmp` folders earlier versions made in the work folders. They can be the person's or another program's,
 * so only the app's own `perkos-` leftovers are swept there.
 */
export function legacyWorkTempRoots(): string[] {
  return workFolder?.legacyTmpFolders ?? []
}

/** Every folder the app's temporary folders can be in: the system's, for leftovers of earlier versions, and the work folder's. */
export function tempRoots(): string[] {
  const work = workTempRoot()
  return [...new Set([systemTempRoot(), ...(work === undefined ? [] : [work])])]
}

/** A new temporary folder for work. Throws WorkFolderUnavailable while the work folder's disk is missing. */
export async function makeTemp(prefix: string): Promise<string> {
  return mkdtemp(join(tempRoot(), prefix))
}

/** A new temporary folder for one of the app's chores: in the work folder, or the system's when that cannot be used. */
export async function makeTempOrSystem(prefix: string): Promise<string> {
  const work = workTempRoot()
  if (work !== undefined) {
    try { return await mkdtemp(join(work, prefix)) }
    catch { /* Silent: The disk can go between the check and the folder; the system's temporary folder is used. */ }
  }
  return mkdtemp(join(tmpdir(), prefix))
}

/** `makeTempOrSystem`, made at once. */
export function makeTempOrSystemSync(prefix: string): string {
  const work = workTempRoot()
  if (work !== undefined) {
    try { return mkdtempSync(join(work, prefix)) }
    catch { /* Silent: The disk can go between the check and the folder; the system's temporary folder is used. */ }
  }
  return mkdtempSync(join(tmpdir(), prefix))
}

/**
 * A temporary folder for work that ends by renaming into `path`, such as an update moving its build into place:
 * the work folder's when it is on the same disk as `path`, otherwise the system's as before, since a rename
 * cannot cross disks.
 */
export async function makeTempOnDiskOf(path: string, prefix: string): Promise<string> {
  const work = workTempRoot()
  if (work !== undefined) {
    try { if ((await stat(work)).dev === (await stat(path)).dev) return await mkdtemp(join(work, prefix)) }
    catch { /* Silent: The disk can go between the check and the folder; the system's temporary folder is used. */ }
  }
  return mkdtemp(join(tmpdir(), prefix))
}

/** What TMPDIR, TMP and TEMP say to a program the app starts: the work folder's `.perkos-tmp`, or nothing to keep its own. */
export function tempEnvironment(): Record<string, string> {
  const work = workTempRoot()
  return work === undefined ? {} : { TMPDIR: work, TMP: work, TEMP: work }
}

/** npm's own default cache, which npm also puts in `npm_config_cache` for every script it runs. */
function npmDefaultCache(): string {
  return process.platform === 'win32' ? join(process.env['LOCALAPPDATA'] ?? homedir(), 'npm-cache') : join(homedir(), '.npm')
}

/**
 * The npm cache for installs the app runs: in the work folder, or nothing to keep npm's own while that cannot be
 * used. A cache the person set in the environment is kept; npm's default, which npm sets for any app it starts,
 * is not a choice of the person's.
 * @param source - the environment the install inherits.
 */
export function npmCacheEnvironment(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const own = Object.entries(source).find(([name, value]) => name.toLowerCase() === 'npm_config_cache' && value)?.[1]
  if (own !== undefined && own !== npmDefaultCache()) return {}
  try {
    const cache = workFolder?.workCache('npm')
    return cache === undefined ? {} : { npm_config_cache: cache }
  } catch { /* Silent: npm keeps its own cache while the work folder is unavailable. */ return {} }
}

const removal = { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }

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
  return makeTemp(prefix + process.pid + '-')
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
export async function readDiskUsage(dataDir: string, roots: string | readonly string[] = tempRoots(), signal?: AbortSignal): Promise<NodeDiskUsage> {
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
  let temporaryBytes = await size(join(data, 'host-git'))
  for (const root of new Set(typeof roots === 'string' ? [roots] : roots)) {
    const copies = (await readdir(root).catch(missing) ?? []).filter(name =>
      mergeTempName.test(name) || legacyMergeTempName.test(name) || /^perkos-(?:main-test|review-index|update)-[a-zA-Z0-9]{6}$/.test(name))
    temporaryBytes += await sum(root, copies)
  }
  return { worktreesBytes, databaseBytes, backupsBytes, temporaryBytes }
}

/** Reclaim legacy copies and copies whose app process has exited. */
export async function sweepMergeTemps(log: Log | undefined, roots: string | readonly string[] = tempRoots()): Promise<void> {
  for (const root of new Set(typeof roots === 'string' ? [roots] : roots)) {
    // Silent: The startup sweep can skip an unavailable temp directory.
    const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const name = mergeTempName.exec(entry.name)
      if ((!name && !legacyMergeTempName.test(entry.name)) || (name?.[1] && ownerIsAlive(name[1]))) continue
      await removeMergeTemp(join(root, entry.name), log)
    }
  }
}
