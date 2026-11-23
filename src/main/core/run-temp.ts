import { rmSync } from 'node:fs'
import { lstat, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LogFields } from '../../shared/logs'
import type { Log } from './log'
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

/** Reclaim legacy copies and copies whose app process has exited. */
export async function sweepMergeTemps(log: Log, root = tmpdir()): Promise<void> {
  // Silent: The startup sweep can skip an unavailable temp directory.
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const name = /^perkos-(?:merge-(?:(?:peer|base|group|turn)-)?|(?:base-recheck|approved-merge)-)(?:([1-9][0-9]{0,9})-)?[a-zA-Z0-9]{6}$/.exec(entry.name)
    const legacy = /^perkos-approved-merge-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(entry.name)
    if ((!name && !legacy) || (name?.[1] && ownerIsAlive(name[1]))) continue
    await removeMergeTemp(join(root, entry.name), log)
  }
}
