import { createHash } from 'node:crypto'
import { closeSync, constants, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isDeliveryPath } from '../../shared/folder-delivery'
import { readSavedReviewDiffMetadata, REVIEW_DIFF_MAX_BYTES, type SavedReviewDiff } from '../../shared/review-criterion-evidence'
import { protectedPath } from './task-files'

export interface ReviewDiffBinding {
  projectId: string
  taskId: string
  runId: string
  revision: string
  path: string
  sha256: string
}

const MAX_STORE_BYTES = 64 * 1024 * 1024
const MAX_STORE_ENTRIES = 4096
const sha256 = /^[a-f0-9]{64}$/
const unavailable = () => new Error('This saved review diff is unavailable.')
const hash = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex')
const bounded = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= limit
const safePath = (value: unknown): value is string => isDeliveryPath(value) && !protectedPath(value)

function scopeKey(binding: ReviewDiffBinding): string {
  const { projectId, taskId, runId, revision, path, sha256: patch } = binding
  if (!bounded(projectId, 256) || !bounded(taskId, 256) || !bounded(runId, 100) || !bounded(revision, 4096)
    || !safePath(path) || typeof patch !== 'string' || !sha256.test(patch)) throw unavailable()
  return hash(JSON.stringify([projectId, taskId, runId, revision, path, patch]))
}

function diffBytes(value: unknown): Buffer | undefined {
  if (!bounded(value, REVIEW_DIFF_MAX_BYTES) || !value.startsWith('diff --git ')
    || value.indexOf('\ndiff --git ') !== -1) return undefined
  const bytes = Buffer.from(value, 'utf8')
  return bytes.length <= REVIEW_DIFF_MAX_BYTES && bytes.toString('utf8') === value ? bytes : undefined
}

export function isSavedReviewDiffText(value: unknown, saved: Pick<SavedReviewDiff, 'sha256' | 'size'>): value is string {
  if (!saved || !Number.isSafeInteger(saved.size) || saved.size <= 0 || saved.size > REVIEW_DIFF_MAX_BYTES
    || typeof saved.sha256 !== 'string' || !sha256.test(saved.sha256)) return false
  const bytes = diffBytes(value)
  return bytes !== undefined && bytes.length === saved.size && hash(bytes) === saved.sha256
}

/** Git may quote spaces, non-ASCII paths and quotes. Compare against the known paths without interpreting them. */
function gitPathSpellings(path: string): string[] {
  const escapedQuote = path.replaceAll('"', '\\"')
  let escapedBytes = ''
  for (const byte of Buffer.from(path, 'utf8')) {
    if (byte === 34) escapedBytes += '\\"'
    else escapedBytes += byte > 126 ? '\\' + byte.toString(8).padStart(3, '0') : String.fromCharCode(byte)
  }
  return [path, '"' + escapedQuote + '"', '"' + escapedBytes + '"']
}

function matchesFile(diff: string, path: string, oldPath = path): boolean {
  const newline = diff.indexOf('\n')
  const header = newline === -1 ? diff : diff.slice(0, newline)
  // The ordinary Git prefixes and the no-prefix view have the same two retained paths.
  return [['a/', 'b/'], ['', '']].some(([left, right]) =>
    gitPathSpellings(left! + oldPath).some(from => gitPathSpellings(right! + path)
      .some(to => header === 'diff --git ' + from + ' ' + to)))
}

function databasePath(dataDir: string, create: boolean): string {
  const directory = join(realpathSync(dataDir), 'review-criterion-diffs')
  if (create) {
    try { mkdirSync(directory, { mode: 0o700 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
  const directoryStat = lstatSync(directory)
  const uid = process.getuid?.()
  if (!directoryStat.isDirectory() || (uid !== undefined && (directoryStat.uid !== uid || (directoryStat.mode & 0o077) !== 0))) {
    throw unavailable()
  }
  const path = join(directory, 'copies.sqlite')
  if (create) {
    try { closeSync(openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_STORE_BYTES
    || (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o077) !== 0))) throw unavailable()
  return path
}

function readDiff(database: DatabaseSync, key: string, path: string, saved: SavedReviewDiff): string {
  const row = database.prepare(`
    SELECT content FROM saved_diffs
    WHERE scope_key = ? AND computer = ? AND sha256 = ? AND size = ?
      AND old_path IS ? AND length(content) = size
  `).get(key, saved.computer, saved.sha256, saved.size, saved.oldPath ?? null)
  const content = row?.content
  if (!(content instanceof Uint8Array) || hash(content) !== saved.sha256) throw unavailable()
  const text = Buffer.from(content).toString('utf8')
  if (diffBytes(text) === undefined || !matchesFile(text, path, saved.oldPath)) throw unavailable()
  return text
}

export function saveReviewDiff(dataDir: string, binding: ReviewDiffBinding,
  file: { path: string; oldPath?: string; diff: string }, computer: string): SavedReviewDiff {
  const key = scopeKey(binding)
  const { path, oldPath, diff } = file
  if (path !== binding.path || (oldPath !== undefined && !safePath(oldPath))) throw unavailable()
  const bytes = diffBytes(diff)
  if (bytes === undefined || !matchesFile(diff, path, oldPath)) throw unavailable()
  const saved = readSavedReviewDiffMetadata({ computer, sha256: hash(bytes), size: bytes.length, oldPath })
  if (saved === undefined) throw unavailable()

  try {
    using database = new DatabaseSync(databasePath(dataDir, true), { timeout: 1000 })
    const pageSize = Number(database.prepare('PRAGMA page_size').get()?.page_size)
    database.exec(`
      PRAGMA max_page_count = ${Math.floor(MAX_STORE_BYTES / pageSize)};
      PRAGMA temp_store = MEMORY;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS saved_diffs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope_key TEXT NOT NULL UNIQUE,
        computer TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size INTEGER NOT NULL CHECK (size > 0 AND size <= ${REVIEW_DIFF_MAX_BYTES}),
        old_path TEXT,
        content BLOB NOT NULL CHECK (length(content) = size)
      ) STRICT;
      BEGIN IMMEDIATE;
    `)
    if (database.prepare('SELECT id FROM saved_diffs WHERE scope_key = ?').get(key) !== undefined) {
      readDiff(database, key, path, saved)
    } else {
      // Reserve SQLite page and index overhead per entry. The database page cap is a second bound.
      const overhead = 2 * pageSize
      database.prepare(`
        DELETE FROM saved_diffs WHERE id IN (
          SELECT id FROM (
            SELECT id, sum(size + ?) OVER (ORDER BY id DESC) AS used,
              row_number() OVER (ORDER BY id DESC) AS retained
            FROM saved_diffs
          ) WHERE used > ? OR retained >= ?
        )
      `).run(overhead, MAX_STORE_BYTES - saved.size - overhead, MAX_STORE_ENTRIES)
      database.prepare(`
        INSERT INTO saved_diffs (scope_key, computer, sha256, size, old_path, content) VALUES (?, ?, ?, ?, ?, ?)
      `).run(key, saved.computer, saved.sha256, saved.size, saved.oldPath ?? null, bytes)
    }
    database.exec('COMMIT')
    return saved
  } catch { throw unavailable() }
}

export function readSavedReviewDiff(dataDir: string, binding: ReviewDiffBinding, saved: SavedReviewDiff): string {
  const key = scopeKey(binding)
  const retained = readSavedReviewDiffMetadata(saved)
  if (retained === undefined || (retained.oldPath !== undefined && !safePath(retained.oldPath))) throw unavailable()
  try {
    using database = new DatabaseSync(databasePath(dataDir, false), { readOnly: true, timeout: 1000 })
    return readDiff(database, key, binding.path, retained)
  } catch { throw unavailable() }
}
