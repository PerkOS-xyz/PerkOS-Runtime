import { chmodSync, mkdirSync, readdirSync, renameSync, rmSync, statfsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { readJson } from './store'

export interface DatabaseBackup {
  file: string
  snapshot: string
  marker: string
}

export const restoreMarker = (dataDir: string): string => join(dataDir, 'update-restore.json')

/** The rolled-back copy a pending restore still has to read, if any. */
function readRestore(dataDir: string): string | undefined {
  const restore = readJson(restoreMarker(dataDir), null) as { discarded?: unknown } | null
  return typeof restore?.discarded === 'string' ? restore.discarded : undefined
}

export function backupDatabase(database: DatabaseSync, dataDir: string, commit: string): DatabaseBackup {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw new Error('Invalid commit for database backup.')
  const dir = join(dataDir, 'backups')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const disk = statfsSync(dir, { bigint: true })
  const pages = database.prepare('PRAGMA page_count').get() as { page_count: number }
  const size = database.prepare('PRAGMA page_size').get() as { page_size: number }
  const bytes = BigInt(pages.page_count) * BigInt(size.page_size)
  // Leave room for SQLite's working space and for staging the restore.
  if (disk.bavail * disk.bsize < bytes * 3n) throw new Error('Not enough free space to back up and restore perkos.db.')
  const snapshot = join(dir, commit + '.db')
  const staged = snapshot + '.tmp'
  rmSync(staged, { force: true })
  try {
    database.prepare('VACUUM INTO ?').run(staged)
    chmodSync(staged, 0o600)
    renameSync(staged, snapshot)
  } finally {
    rmSync(staged, { force: true })
  }
  // Keep this update's snapshot and the latest rolled-back copy, the one a rollback still reads.
  const byAge = (pattern: RegExp) => readdirSync(dir)
    .filter(name => name !== commit + '.db' && pattern.test(name))
    .map(name => ({ file: join(dir, name), at: statSync(join(dir, name)).mtimeMs }))
    .sort((a, b) => b.at - a.at)
  for (const backup of byAge(/^(?:[a-f0-9]{40}|[a-f0-9]{64})\.db$/)) rmSync(backup.file)
  const pending = readRestore(dataDir)
  for (const copy of byAge(/^rolled-back-[a-f0-9-]+\.db$/).slice(1)) {
    if (copy.file === pending) continue
    for (const suffix of ['', '-wal', '-shm']) rmSync(copy.file + suffix, { force: true })
  }
  return { file: join(dataDir, 'perkos.db'), snapshot, marker: restoreMarker(dataDir) }
}
