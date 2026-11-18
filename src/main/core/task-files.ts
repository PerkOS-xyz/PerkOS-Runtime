import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep, win32 } from 'node:path'
import type { TaskFileRead, TaskFolderEntry } from '../../shared/contract'
import { gitListed, gitTaskDiff } from './git'

export const TASK_FILE_LIMIT = 200_000
const protectedPath = (path: string): boolean => path.split(/[\\/]/).some(name =>
  /^(?:\.git|\.perkos|\.env.*|\.npmrc|\.pypirc|\.netrc|secrets\..*|credentials.*|id_.*)$/i.test(name)
  || /\.(pem|key|p12|pfx|p8|der|crt|cer)$/i.test(name))

/** Which folder a read is kept inside, as its refusals name it. */
type Where = 'task' | 'project'
const outside = (where: Where): string => `Path must stay inside the ${where} folder.`
/** The most entries one project folder lists: a project's folder may hold far more than a task's changes. */
export const PROJECT_FOLDER_LIMIT = 1_000

async function locate(folder: string, value: unknown, where: Where = 'task'): Promise<{ path: string; target: string; rel: string; blocked: boolean }> {
  if (typeof value !== 'string' || value.includes('\0') || isAbsolute(value) || win32.isAbsolute(value)
    || value.split(/[\\/]/).includes('..')) throw new Error(outside(where))
  const root = await realpath(folder)
  const path = value.replaceAll('\\', '/')
  const target = await realpath(resolve(root, path))
  const rel = relative(root, target)
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw new Error(outside(where))
  return { path, target, rel: rel.split(sep).join('/'), blocked: protectedPath(path) || protectedPath(rel) }
}

/**
 * Whether the viewer keeps this path of a project's folder closed: inside a repository, whatever git itself does
 * not list. A task's folder holds only what its work tracks, but a project's own folder also holds what git
 * ignores, such as local secrets: the viewer labels those Protected and does not open them. This is a label for the
 * person, not what keeps a secret on the computer: only the computer's own window may read a project's folder at
 * all (see `WINDOW_ONLY` in `api.ts`).
 */
const hiddenInProject = async (folder: string, rel: string, where: Where): Promise<boolean> =>
  where === 'project' && rel !== '' && !(await gitListed(folder, [rel])).has(rel)

async function readFolder(folder: string, value: unknown, where: Where = 'task'): Promise<TaskFolderEntry[]> {
  const location = await locate(folder, value, where)
  if (location.blocked || await hiddenInProject(folder, location.rel, where)) throw new Error('This folder is protected.')
  // A task's folder says what its work changed; a project's folder is read as it is, git or not.
  const changes = where === 'task' ? await gitTaskDiff(folder, undefined, true) : { files: [] }
  const entries: TaskFolderEntry[] = []
  /** Each entry by its own name inside the folder, as git names it: a link is not followed, a `\` is part of a name. */
  const own: string[] = []
  /** Where each entry really is inside the folder, when it may be read. */
  const real: Array<string | undefined> = []
  const names = (await readdir(location.target)).sort((a, b) => a.localeCompare(b))
  for (const name of where === 'project' ? names.slice(0, PROJECT_FOLDER_LIMIT) : names) {
    const path = location.path ? location.path + '/' + name : name
    own.push(location.rel ? location.rel + '/' + name : name)
    const info = await lstat(resolve(location.target, name))
    let reason: string | undefined
    let rel: string | undefined
    if (protectedPath(path)) reason = 'Protected'
    else {
      try {
        const entry = await locate(folder, path, where)
        if (entry.blocked) reason = 'Protected'
        else rel = entry.rel
      } catch { reason = `Outside ${where} folder or unavailable` }
    }
    if (info.isSymbolicLink()) reason ??= 'Symbolic link'
    if (!info.isFile() && !info.isDirectory() && !info.isSymbolicLink()) reason ??= 'Unsupported file'
    real.push(rel)
    entries.push({ name, path, kind: info.isDirectory() ? 'folder' : 'file', size: info.size,
      state: changes.files.find(file => file.path === path)?.state, ...(reason ? { reason } : {}) })
  }
  if (where === 'project') {
    const listed = await gitListed(folder, [...new Set([...own, ...real.filter((rel): rel is string => rel !== undefined)])])
    entries.forEach((entry, index) => {
      const rel = real[index]
      // An entry git does not list is protected by its own name, whatever it leads to: a file, a link, or nowhere.
      if (!listed.has(own[index]!) || (rel !== undefined && !listed.has(rel))) entry.reason = 'Protected'
    })
  }
  return entries.sort((a, b) => Number(b.kind === 'folder') - Number(a.kind === 'folder') || a.name.localeCompare(b.name))
}

async function readFile(folder: string, value: unknown, where: Where = 'task'): Promise<TaskFileRead> {
  const { path, target, rel, blocked } = await locate(folder, value, where)
  if (blocked || await hiddenInProject(folder, rel, where)) return { path, reason: 'protected' }
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  let text: string
  try {
    const info = await handle.stat()
    if (!info.isFile()) return { path, reason: 'unsupported' }
    if (info.size > TASK_FILE_LIMIT) return { path, reason: 'size-limit' }
    const buffer = Buffer.alloc(TASK_FILE_LIMIT + 1)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    if (bytesRead > TASK_FILE_LIMIT) return { path, reason: 'size-limit' }
    const bytes = buffer.subarray(0, bytesRead)
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
    catch { return { path, reason: 'binary' } }
    if (/[\x00-\x08\x0e-\x1f]/.test(text)) return { path, reason: 'binary' }
  } finally { await handle.close() }
  if (where === 'project') return { path, text }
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
  return { path, text, changedLines }
}

// Filesystem errors contain owner paths and must not cross the device boundary.
async function safeRead<T>(read: () => Promise<T>): Promise<T> {
  try { return await read() }
  catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (message === outside('task') || message === outside('project') || message === 'This folder is protected.') throw new Error(message)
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

/**
 * A project's own folder on this computer, read the same way: inside it only, no link out of it, nothing protected,
 * and in a repository only what git itself lists. The api answers these two to the computer's own window only:
 * that rule, not what is hidden here, is what keeps the folder on the computer.
 */
export const projectFolder = (folder: string, value: unknown): Promise<TaskFolderEntry[]> =>
  safeRead(() => readFolder(folder, value, 'project'))

export const projectFile = (folder: string, value: unknown): Promise<TaskFileRead> =>
  safeRead(() => readFile(folder, value, 'project'))
