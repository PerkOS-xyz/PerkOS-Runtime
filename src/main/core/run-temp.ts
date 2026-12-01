import { rmSync } from 'node:fs'
import { lstat, mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { NodeDiskUsage } from '../../shared/contract'
import type { LogFields } from '../../shared/logs'
import type { Log } from './log'
import type { WorkFolder } from './work-folder'
import { journalTempNotRemoved } from './perf'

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
  return mkdtemp(join(tmpdir(), prefix + process.pid + '-'))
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

export const isRuntimeTemporary = (name: string): boolean => name.startsWith('perkos-')

/** Allocated bytes for the app's data and runtime copies, counting hard links once and never following symlinks. */
export async function readDiskUsage(dataDir: string, root = tmpdir(), signal?: AbortSignal, workFolder?: WorkFolder): Promise<NodeDiskUsage> {
  const unavailable = (error: NodeJS.ErrnoException): undefined => {
    if (error.code !== 'ENOENT' && error.code !== 'EACCES' && error.code !== 'EPERM') throw error
    return undefined
  }
  const uid = process.getuid?.()
  const linked = new Set<string>()
  let worktrees = 0
  const size = async (path: string, taskDepth = -1, temporaryCopy = false): Promise<number> => {
    signal?.throwIfAborted()
    const entry = await lstat(path).catch(unavailable)
    if (entry === undefined) return 0
    if (temporaryCopy && (!entry.isDirectory() || (uid !== undefined && entry.uid !== uid))) return 0
    if (entry.isFile() && entry.nlink > 1) {
      const key = `${entry.dev}:${entry.ino}`
      if (linked.has(key)) return 0
      linked.add(key)
    }
    const bytes = entry.blocks === undefined ? entry.size : entry.blocks * 512
    if (!entry.isDirectory()) return bytes
    if (taskDepth === 0) worktrees += 1
    return bytes + await sum(path, await readdir(path).catch(unavailable) ?? [], taskDepth - 1)
  }
  const sum = async (dir: string, names: string[], taskDepth = -1): Promise<number> => {
    let bytes = 0
    for (const name of names) bytes += await size(join(dir, name), taskDepth)
    return bytes
  }
  const data = await realpath(dataDir)
  const roots = workFolder?.availableWorktreeRoots ?? [join(dirname(data), `${basename(data)}-worktrees`)]
  let worktreesBytes = 0
  for (const path of new Set([...roots, join(data, 'worktrees')])) worktreesBytes += await size(path, 2)
  const databaseBytes = await sum(data, ['perkos.db', 'perkos.db-wal', 'perkos.db-shm'])
  const backupsBytes = await size(join(data, 'backups'))
  let temporaryBytes = await size(join(data, 'host-git'))
  for (const entry of await readdir(root, { withFileTypes: true }).catch(unavailable) ?? []) {
    if (entry.isDirectory() && isRuntimeTemporary(entry.name)) temporaryBytes += await size(join(root, entry.name), -1, true)
  }
  return { worktrees, worktreesBytes, databaseBytes, backupsBytes, temporaryBytes }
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
