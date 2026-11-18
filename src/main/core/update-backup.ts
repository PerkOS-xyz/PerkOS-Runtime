import { chmodSync, mkdirSync, readdirSync, renameSync, rmSync, statfsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

export interface DatabaseBackup {
  file: string
  snapshot: string
  marker: string
}

export const restoreMarker = (dataDir: string): string => join(dataDir, 'update-restore.json')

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
  const older = readdirSync(dir)
    .filter(name => name !== commit + '.db' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})\.db$/.test(name))
    .map(name => ({ file: join(dir, name), at: statSync(join(dir, name)).mtimeMs }))
    .sort((a, b) => b.at - a.at)
  for (const backup of older.slice(2)) rmSync(backup.file)
  return { file: join(dataDir, 'perkos.db'), snapshot, marker: restoreMarker(dataDir) }
}
