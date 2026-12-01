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
  pruneUpdateBackups(dataDir, snapshot, readRestore(dataDir))
  return { file: join(dataDir, 'perkos.db'), snapshot, marker: restoreMarker(dataDir) }
}

/** Keep the current snapshot (or newest available) and one other copy, preferring a rollback. */
export function pruneUpdateBackups(dataDir: string, snapshot: string, pending?: string): void {
  const dir = join(dataDir, 'backups')
  const names = readdirSync(dir)
  const byAge = (pattern: RegExp) => names
    .filter(name => pattern.test(name))
    .map(name => join(dir, name))
    .map(file => ({ file, at: statSync(file).mtimeMs }))
    .sort((a, b) => b.at - a.at)
  const snapshots = byAge(/^(?:[a-f0-9]{40}|[a-f0-9]{64})\.db$/)
  const current = snapshots.find(copy => copy.file === snapshot) ?? snapshots[0]
  const rolledBack = byAge(/^rolled-back-[a-f0-9-]+\.db$/)
  const other = rolledBack.find(copy => copy.file === pending) ?? rolledBack[0] ?? snapshots.find(copy => copy !== current)
  for (const copy of [...snapshots, ...rolledBack]) {
    if (copy === current || copy === other) continue
    for (const suffix of ['', '-wal', '-shm']) rmSync(copy.file + suffix, { force: true })
  }
}
