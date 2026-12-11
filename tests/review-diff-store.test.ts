import { createHash } from 'node:crypto'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { REVIEW_DIFF_MAX_BYTES } from '../src/shared/review-criterion-evidence'
import {
  isSavedReviewDiffText, readSavedReviewDiff, saveReviewDiff, type ReviewDiffBinding,
} from '../src/main/core/review-diff-store'

const unavailable = 'This saved review diff is unavailable.'
const computer = 'owner-fixture'
const binding: ReviewDiffBinding = {
  projectId: 'project', taskId: 'task', runId: 'original',
  revision: 'original-review', path: 'notes.txt', sha256: 'a'.repeat(64),
}
const diff = (path = binding.path, oldPath = path, after = 'Original output') =>
  'diff --git a/' + oldPath + ' b/' + path + '\n--- a/' + oldPath + '\n+++ b/' + path + '\n@@ -1 +1 @@\n-Before\n+' + after
const hash = (value: string) => createHash('sha256').update(value).digest('hex')

let dataDir: string
const sqlite = () => join(dataDir, 'review-criterion-diffs', 'copies.sqlite')
const store = (selection = binding, text = diff(), oldPath?: string) =>
  saveReviewDiff(dataDir, selection, { path: selection.path, diff: text, oldPath }, computer)
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'perkos-saved-review-diff-')) })
afterEach(() => rmSync(dataDir, { recursive: true, force: true }))

describe('saved review diffs', () => {
  it('keeps only the verified file per scope across separate opens and a replacement', () => {
    const original = store()
    const next = { ...binding, runId: 'replacement', revision: 'replacement-review', sha256: 'b'.repeat(64) }
    const nextDiff = diff(binding.path, binding.path, 'Replacement output — corrected')
    const replacement = store(next, nextDiff)
    expect(original).toEqual({ computer, sha256: hash(diff()), size: Buffer.byteLength(diff()) })
    expect(replacement).toEqual({ computer, sha256: hash(nextDiff), size: Buffer.byteLength(nextDiff) })
    expect(readSavedReviewDiff(dataDir, binding, original)).toBe(diff())
    expect(readSavedReviewDiff(dataDir, next, replacement)).toBe(nextDiff)
    expect(() => readSavedReviewDiff(dataDir, binding, replacement)).toThrow(unavailable)
    expect(() => readSavedReviewDiff(dataDir, next, original)).toThrow(unavailable)
    expect(store()).toEqual(original)
    expect(() => store(binding, nextDiff)).toThrow(unavailable)
    expect(readSavedReviewDiff(dataDir, binding, original)).toBe(diff())
  })

  it('binds the stored bytes to the project, task, run, revision, path, aggregate and recording computer', () => {
    const saved = store()
    for (const fields of [
      { projectId: 'other' }, { taskId: 'other' }, { runId: 'other' }, { revision: 'other' },
      { path: 'other.txt' }, { sha256: 'b'.repeat(64) },
    ]) {
      expect(() => readSavedReviewDiff(dataDir, { ...binding, ...fields }, saved)).toThrow(unavailable)
    }
    expect(() => readSavedReviewDiff(dataDir, binding, { ...saved, computer: 'wrong-computer' })).toThrow(unavailable)
    expect(() => readSavedReviewDiff(dataDir, binding, { ...saved, size: saved.size + 1 })).toThrow(unavailable)
    expect(() => readSavedReviewDiff(dataDir, binding, { ...saved, sha256: 'f'.repeat(64) })).toThrow(unavailable)
  })

  it('rejects protected and unrelated paths, malformed text and more than one Git file', () => {
    for (const path of ['../notes.txt', '/notes.txt', 'Z:/notes.txt', '.env', 'credentials.json', 'nested/.git/config']) {
      expect(() => store({ ...binding, path }, diff(path))).toThrow(unavailable)
      expect(() => store(binding, diff(binding.path, path), path)).toThrow(unavailable)
    }
    expect(() => store(binding, diff('.env'))).toThrow(unavailable)
    expect(() => store(binding, diff() + '\n' + diff('another.txt'))).toThrow(unavailable)
    expect(() => store(binding, 'Not a Git diff\n' + diff())).toThrow(unavailable)
    expect(() => store(binding, diff(binding.path, binding.path, '\uD800'))).toThrow(unavailable)
    expect(() => saveReviewDiff(dataDir, binding, { path: 'another.txt', diff: diff() }, computer)).toThrow(unavailable)
  })

  it('keeps a safe rename, including Git quoting for non-ASCII or spaced paths', () => {
    const selection = { ...binding, path: 'reports/café final.md' }
    const previous = 'reports/initial rate.md'
    const header = String.raw`diff --git a/reports/initial rate.md "b/reports/caf\303\251 final.md"`
    const text = header + '\nrename from ' + previous + '\nrename to ' + selection.path
    const saved = store(selection, text, previous)
    expect(saved.oldPath).toBe(previous)
    expect(readSavedReviewDiff(dataDir, selection, saved)).toBe(text)
    expect(() => readSavedReviewDiff(dataDir, selection, { ...saved, oldPath: '.env' })).toThrow(unavailable)
    expect(() => readSavedReviewDiff(dataDir, selection, { ...saved, oldPath: 'reports/other.md' })).toThrow(unavailable)
  })

  it('counts UTF-8 bytes, and validates only complete content of the expected digest on a receiving node', () => {
    const preamble = diff(binding.path, binding.path, '')
    const room = REVIEW_DIFF_MAX_BYTES - Buffer.byteLength(preamble)
    const exact = preamble + 'é'.repeat(Math.floor(room / 2)) + 'x'.repeat(room % 2)
    const saved = store(binding, exact)
    expect(saved.size).toBe(REVIEW_DIFF_MAX_BYTES)
    expect(isSavedReviewDiffText(exact, saved)).toBe(true)
    expect(isSavedReviewDiffText(exact + 'é', saved)).toBe(false)
    expect(isSavedReviewDiffText(exact.slice(0, -1) + 'z', saved)).toBe(false)
    expect(isSavedReviewDiffText({ content: exact }, saved)).toBe(false)
    expect(() => store({ ...binding, runId: 'over-limit' }, exact + 'é')).toThrow(unavailable)
    expect(readSavedReviewDiff(dataDir, binding, saved)).toBe(exact)
  })

  it('checks the stored bytes even if malformed UTF-8 could decode to the same visible text', () => {
    const original = diff(binding.path, binding.path, '\uFFFD')
    const saved = store(binding, original)
    const corrupt = Buffer.concat([Buffer.from(original.slice(0, -1)), Buffer.from([0xf0, 0x90, 0x80])])
    expect(corrupt.toString('utf8')).toBe(original)
    expect(corrupt.length).toBe(saved.size)
    using database = new DatabaseSync(sqlite())
    database.prepare('UPDATE saved_diffs SET content = ?').run(corrupt)
    expect(() => readSavedReviewDiff(dataDir, binding, saved)).toThrow(unavailable)
    expect(() => store(binding, original)).toThrow(unavailable)
  })

  it.skipIf(process.platform === 'win32')('keeps owner-only storage and rejects a broader directory or a substituted SQLite file', () => {
    const saved = store()
    const parent = join(dataDir, 'review-criterion-diffs')
    expect(statSync(parent).mode & 0o777).toBe(0o700)
    expect(statSync(sqlite()).mode & 0o777).toBe(0o600)
    chmodSync(parent, 0o755)
    expect(() => readSavedReviewDiff(dataDir, binding, saved)).toThrow(unavailable)
    chmodSync(parent, 0o700)
    rmSync(sqlite())
    const innocent = join(dataDir, 'outside')
    mkdirSync(innocent)
    const target = join(innocent, 'unchanged')
    writeFileSync(target, 'nothing to read')
    symlinkSync(target, sqlite())
    expect(() => readSavedReviewDiff(dataDir, binding, saved)).toThrow(unavailable)
    expect(() => store()).toThrow(unavailable)
    expect(statSync(target).size).toBe('nothing to read'.length)
  })

  it('evicts the oldest binding across tasks at the storage bound without refreshing an idempotent save', { timeout: 25_000 }, () => {
    const prefix = diff(binding.path, binding.path, '')
    const large = prefix + 'a'.repeat(REVIEW_DIFF_MAX_BYTES - Buffer.byteLength(prefix))
    const sentinel = 'unique content of the oldest diff'
    const oldestDiff = prefix + sentinel + 'a'.repeat(REVIEW_DIFF_MAX_BYTES - Buffer.byteLength(prefix + sentinel))
    const oldest = store(binding, oldestDiff)
    expect(readFileSync(sqlite()).includes(sentinel)).toBe(true)
    const second = { ...binding, taskId: 'second-task' }
    const next = store(second, large)
    expect(store(binding, oldestDiff)).toEqual(oldest)
    using database = new DatabaseSync(sqlite(), { readOnly: true })
    const pageSize = Number(database.prepare('PRAGMA page_size').get()?.page_size)
    const countAtLimit = Math.floor(64 * 1024 * 1024 / (REVIEW_DIFF_MAX_BYTES + 2 * pageSize))
    for (let i = 2; i <= countAtLimit; i += 1) {
      const selection = { ...binding, taskId: 'another-task-' + i }
      const retained = store(selection, large)
      if (i === countAtLimit) expect(readSavedReviewDiff(dataDir, selection, retained)).toBe(large)
    }
    expect(() => readSavedReviewDiff(dataDir, binding, oldest)).toThrow(unavailable)
    expect(readFileSync(sqlite()).includes(sentinel)).toBe(false)
    expect(readSavedReviewDiff(dataDir, second, next)).toBe(large)
    expect(statSync(sqlite()).size).toBeLessThanOrEqual(64 * 1024 * 1024)
  })
})
