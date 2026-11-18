import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep, win32 } from 'node:path'
import type { TaskFileRead, TaskFolderEntry } from '../../shared/contract'
import { gitTaskDiff } from './git'

export const TASK_FILE_LIMIT = 200_000
const protectedPath = (path: string): boolean => path.split(/[\\/]/).some(name =>
  /^(?:\.git|\.perkos|\.env.*|\.npmrc|\.pypirc|\.netrc|secrets\..*|credentials.*|id_.*)$/i.test(name)
  || /\.(pem|key|p12|pfx|p8|der|crt|cer)$/i.test(name))

function taskPath(value: unknown): string {
  if (typeof value !== 'string' || value.includes('\0') || isAbsolute(value) || win32.isAbsolute(value)
    || value.split(/[\\/]/).includes('..')) throw new Error('Path must stay inside the task folder.')
  return value.replaceAll('\\', '/')
}

function inside(root: string, target: string): string {
  const rel = relative(root, target)
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw new Error('Path must stay inside the task folder.')
  return rel
}

async function locate(folder: string, value: unknown): Promise<{ path: string; target: string; blocked: boolean }> {
  const path = taskPath(value)
  const root = await realpath(folder)
  const target = await realpath(resolve(root, path))
  const rel = inside(root, target)
  return { path, target, blocked: protectedPath(path) || protectedPath(rel) }
}

async function readFolder(folder: string, value: unknown): Promise<TaskFolderEntry[]> {
  const location = await locate(folder, value)
  if (location.blocked) throw new Error('This folder is protected.')
  const changes = await gitTaskDiff(folder, undefined, true)
  const entries: TaskFolderEntry[] = []
  for (const name of await readdir(location.target)) {
    const path = location.path ? location.path + '/' + name : name
    const info = await lstat(resolve(location.target, name))
    let reason: string | undefined
    if (protectedPath(path)) reason = 'Protected'
    else {
      try { if ((await locate(folder, path)).blocked) reason = 'Protected' }
      catch { reason = 'Outside task folder or unavailable' }
    }
    if (info.isSymbolicLink()) reason ??= 'Symbolic link'
    if (!info.isFile() && !info.isDirectory() && !info.isSymbolicLink()) reason ??= 'Unsupported file'
    entries.push({ name, path, kind: info.isDirectory() ? 'folder' : 'file', size: info.size,
      state: changes.files.find(file => file.path === path)?.state, ...(reason ? { reason } : {}) })
  }
  return entries.sort((a, b) => Number(b.kind === 'folder') - Number(a.kind === 'folder') || a.name.localeCompare(b.name))
}

const hashText = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')
const binaryText = /[\x00-\x08\x0e-\x1f]/

function readText(target: string): { text: string; hash: string; mode: number } | { reason: 'unsupported' | 'size-limit' | 'binary' } {
  const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    if (!info.isFile()) return { reason: 'unsupported' }
    if (info.size > TASK_FILE_LIMIT) return { reason: 'size-limit' }
    const buffer = Buffer.alloc(TASK_FILE_LIMIT + 1)
    let length = 0
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, length)
      if (count === 0) break
      length += count
    }
    if (length > TASK_FILE_LIMIT) return { reason: 'size-limit' }
    const bytes = buffer.subarray(0, length)
    let text: string
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) }
    catch { return { reason: 'binary' } }
    if (binaryText.test(text)) return { reason: 'binary' }
    return { text, hash: hashText(bytes), mode: info.mode & 0o777 }
  } finally { closeSync(fd) }
}

async function readFile(folder: string, value: unknown): Promise<TaskFileRead> {
  const { path, target, blocked } = await locate(folder, value)
  if (blocked) return { path, reason: 'protected' }
  const contents = readText(target)
  if ('reason' in contents) return { path, reason: contents.reason }
  const { text, hash } = contents
  const entry = (await gitTaskDiff(folder, undefined, true)).files.find(file => file.path === path)
  // A rename can have a protected source even when its current name is ordinary.
  const diff = entry?.oldPath && protectedPath(entry.oldPath) ? ''
    : (await gitTaskDiff(folder, undefined, false, path)).files[0]?.diff ?? ''
  const changedLines: number[] = []
  let line = 0
  for (const row of diff.split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(row)
    if (hunk) line = Number(hunk[1])
    else if (line && row.startsWith('+')) { changedLines.push(line); line++ }
    else if (line && row.startsWith(' ')) line++
  }
  return { path, text, hash, changedLines }
}

// Filesystem errors contain owner paths and must not cross the device boundary.
async function safeRead<T>(read: () => Promise<T>): Promise<T> {
  try { return await read() }
  catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (message === 'Path must stay inside the task folder.' || message === 'This folder is protected.') throw new Error(message)
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT') throw new Error('That path does not exist.')
    if (code === 'ENOTDIR') throw new Error('That is a file, not a folder.')
    if (code === 'EACCES' || code === 'EPERM') throw new Error('That path cannot be read.')
    throw new Error('Unable to read that path.')
  }
}

export const taskFolder = (folder: string, value: unknown): Promise<TaskFolderEntry[]> =>
  safeRead(() => readFolder(folder, value))

export const taskFile = (folder: string, value: unknown): Promise<TaskFileRead> =>
  safeRead(() => readFile(folder, value))

const changed = 'This file changed on disk. Reopen it before saving.'

class SaveRefusal extends Error {}

function writableTarget(folder: string, path: string): string {
  if (protectedPath(path)) throw new SaveRefusal('This file is protected.')
  const directory = lstatSync(folder)
  if (directory.isSymbolicLink()) throw new SaveRefusal('Symbolic links cannot be saved.')
  if (!directory.isDirectory()) throw new SaveRefusal('The task’s folder no longer exists.')
  const root = realpathSync(folder)
  const target = resolve(root, path)
  const rel = inside(root, target)
  if (!rel) throw new SaveRefusal('Choose a file inside the task folder.')
  let part = root
  for (const name of rel.split(sep)) {
    part = resolve(part, name)
    if (lstatSync(part).isSymbolicLink()) throw new SaveRefusal('Symbolic links cannot be saved.')
  }
  if (protectedPath(inside(root, realpathSync(target)))) throw new SaveRefusal('This file is protected.')
  return target
}

export function taskWriteFile(folder: string, value: unknown, expected: unknown, text: unknown): TaskFileRead {
  const path = taskPath(value)
  if (typeof text !== 'string' || /[\uD800-\uDFFF]/u.test(text) || binaryText.test(text)) throw new Error('Only UTF-8 text can be saved.')
  if (Buffer.byteLength(text) > TASK_FILE_LIMIT) throw new Error('This file is too large to save.')
  try {
    const target = writableTarget(folder, path)
    const current = readText(target)
    if ('reason' in current) throw new SaveRefusal('Only existing UTF-8 text files up to 200 KB can be saved.')
    if (current.hash !== expected) throw new SaveRefusal(changed)

    // Keep the check and replace in one turn on the owner, including when two windows save at once.
    const temporary = resolve(dirname(target), '.perkos-save-' + randomUUID())
    const fd = openSync(temporary, 'wx', 0o600)
    let replaced = false
    try {
      try {
        writeFileSync(fd, text)
        fchmodSync(fd, current.mode)
      } finally { closeSync(fd) }
      if (writableTarget(folder, path) !== target) throw new SaveRefusal(changed)
      const latest = readText(target)
      if ('reason' in latest || latest.hash !== expected || latest.mode !== current.mode) throw new SaveRefusal(changed)
      renameSync(temporary, target)
      replaced = true
    } finally {
      if (!replaced) unlinkSync(temporary)
    }
    return { path, text, hash: hashText(text) }
  } catch (error) {
    if (error instanceof SaveRefusal || (error instanceof Error && error.message === 'Path must stay inside the task folder.')) throw error
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new Error('The file or task folder no longer exists.')
    throw new Error('Unable to save that file.')
  }
}
