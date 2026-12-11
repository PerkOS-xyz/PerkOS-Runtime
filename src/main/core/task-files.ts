import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { link, lstat, open, readdir, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path'
import type { TaskFileRead, TaskFolderEntry } from '../../shared/contract'
import { FOLDER_DELIVERY_BYTES, FOLDER_DELIVERY_FILES, isDeliveryPath, type FolderDelivery, type FolderDeliveryFile } from '../../shared/folder-delivery'
import { changedLinesOf } from '../../shared/diff-lines'
import { gitListed, gitTaskDiff } from './git'

export const TASK_FILE_LIMIT = 200_000
export const protectedPath = (path: string): boolean => path.split(/[\\/]/).some(name =>
  /^(?:\.git|\.perkos|\.env.*|\.npmrc|\.pypirc|\.netrc|secrets\..*|credentials.*|id_.*)$/i.test(name)
  || /\.(pem|key|p12|pfx|p8|der|crt|cer)$/i.test(name))

/** Which folder a read is kept inside, as its refusals name it. */
type Where = 'task' | 'project'
const outside = (where: Where): string => `Path must stay inside the ${where} folder.`
/** The most entries one project folder lists: a project's folder may hold far more than a task's changes. */
export const PROJECT_FOLDER_LIMIT = 1_000

function taskPath(value: unknown, where: Where = 'task'): string {
  if (typeof value !== 'string' || value.includes('\0') || isAbsolute(value) || win32.isAbsolute(value)
    || value.split(/[\\/]/).includes('..')) throw new Error(outside(where))
  return value.replaceAll('\\', '/')
}

function inside(root: string, target: string, where: Where = 'task'): string {
  const rel = relative(root, target)
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw new Error(outside(where))
  return rel
}

async function locate(folder: string, value: unknown, where: Where = 'task'): Promise<{ path: string; target: string; rel: string; blocked: boolean }> {
  const path = taskPath(value, where)
  const root = await realpath(folder)
  const target = await realpath(resolve(root, path))
  const rel = inside(root, target, where)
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

const hashText = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')
const binaryText = /[\x00-\x08\x0e-\x1f]/

export function readText(target: string): { text: string; hash: string; mode: number } | { reason: 'unsupported' | 'size-limit' | 'binary' } {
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

async function readFile(folder: string, value: unknown, where: Where = 'task'): Promise<TaskFileRead> {
  const { path, target, rel, blocked } = await locate(folder, value, where)
  if (blocked || await hiddenInProject(folder, rel, where)) return { path, reason: 'protected' }
  const contents = readText(target)
  if ('reason' in contents) return { path, reason: contents.reason }
  const { text, hash } = contents
  // A project's file is only read: it carries no hash, so nothing can save it, and no byte order mark, as before.
  if (where === 'project') return { path, text: text.charCodeAt(0) === 0xfeff ? text.slice(1) : text }
  const entry = (await gitTaskDiff(folder, undefined, true)).files.find(file => file.path === path)
  // A rename can have a protected source even when its current name is ordinary.
  const diff = entry?.oldPath && protectedPath(entry.oldPath) ? ''
    : (await gitTaskDiff(folder, undefined, false, path)).files[0]?.diff ?? ''
  const changedLines = changedLinesOf(diff)
  return { path, text, hash, changedLines }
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

async function fingerprint(folder: string, path: string, signal: AbortSignal): Promise<{ file: FolderDeliveryFile; bytes: Buffer } | undefined> {
  const target = writableTarget(folder, path)
  const expected = lstatSync(target)
  if (!expected.isFile() || expected.nlink !== 1 || expected.size > FOLDER_DELIVERY_BYTES) return undefined
  const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== expected.dev || opened.ino !== expected.ino
      || opened.size > FOLDER_DELIVERY_BYTES || writableTarget(folder, path) !== target) return undefined
    const buffer = Buffer.alloc(opened.size + 1)
    let size = 0
    while (size < buffer.length) {
      signal.throwIfAborted()
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size)
      if (bytesRead === 0) break
      size += bytesRead
    }
    const after = lstatSync(writableTarget(folder, path))
    if (size > FOLDER_DELIVERY_BYTES || size !== opened.size || after.size !== size
      || after.dev !== opened.dev || after.ino !== opened.ino
      || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) return undefined
    const bytes = buffer.subarray(0, size)
    return { file: { path, size, sha256: hashText(bytes) }, bytes }
  } finally { await handle.close() }
}

type DeliveryCopyLocation = { dataDir: string; taskId: string; runId: string }
const copyUnavailable = 'The saved copy of this delivery file is unavailable.'
const copyParts = (taskId: string, runId: string): readonly string[] => ['folder-deliveries', hashText(taskId), hashText(runId)]

function copyDirectory(location: DeliveryCopyLocation, create = false): string {
  let parent = realpathSync(location.dataDir)
  for (const part of copyParts(location.taskId, location.runId)) {
    parent = join(parent, part)
    if (create) {
      try { mkdirSync(parent, { mode: 0o700 }) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    }
    if (!lstatSync(parent).isDirectory() || realpathSync(parent) !== parent) throw new Error(copyUnavailable)
  }
  return parent
}

async function copyBytes(location: DeliveryCopyLocation, file: FolderDeliveryFile): Promise<Buffer> {
  const folder = copyDirectory(location)
  const path = join(folder, file.sha256)
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== file.size || copyDirectory(location) !== folder) throw new Error(copyUnavailable)
    const bytes = Buffer.alloc(file.size + 1)
    let size = 0
    while (size < bytes.length) {
      const { bytesRead } = await handle.read(bytes, size, bytes.length - size, size)
      if (bytesRead === 0) break
      size += bytesRead
    }
    const contents = bytes.subarray(0, size)
    if (size !== file.size || hashText(contents) !== file.sha256) throw new Error(copyUnavailable)
    return contents
  } finally { await handle.close() }
}

async function storeDeliveryCopy(location: DeliveryCopyLocation, file: FolderDeliveryFile, bytes: Buffer): Promise<boolean> {
  try {
    const folder = copyDirectory(location, true)
    const temporary = join(folder, randomUUID())
    await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 })
    try {
      if (copyDirectory(location) !== folder) return false
      try { await link(temporary, join(folder, file.sha256)) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        await copyBytes(location, file)
      }
    } finally { await unlink(temporary) }
    return true
  } catch { return false }
}

/** Keep only the attempts that the authoritative board still lists, including any active capture. */
export async function pruneDeliveryCopies(dataDir: string, taskId: string, keep: () => string[]): Promise<void> {
  try {
    const base = realpathSync(dataDir)
    const [container, task] = copyParts(taskId, '')
    const folder = join(base, container!, task!)
    if (realpathSync(folder) !== folder) return
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name) && !keep().some(runId => hashText(runId) === entry.name)
        && realpathSync(folder) === folder) {
        await rm(join(folder, entry.name), { recursive: true, force: true })
      }
    }
  } catch { /* Missing or inaccessible storage can be retried on the next hand-in. */ }
}

export async function readDeliveryCopy(location: DeliveryCopyLocation, file: FolderDeliveryFile): Promise<string> {
  if (!file.stored || file.size < 0 || file.size > FOLDER_DELIVERY_BYTES || !/^[a-f0-9]{64}$/.test(file.sha256)) throw new Error(copyUnavailable)
  try { return (await copyBytes(location, file)).toString('base64') }
  catch { throw new Error(copyUnavailable) }
}

export function verifiedDeliveryCopy(value: unknown, file: FolderDeliveryFile): string {
  if (typeof value !== 'string' || value.length !== Math.ceil(file.size / 3) * 4) throw new Error(copyUnavailable)
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length !== file.size || hashText(bytes) !== file.sha256) throw new Error(copyUnavailable)
  return bytes.toString('base64')
}

/** Save the bytes read while checking each declared path, without walking the project folder. */
export async function captureDeliveryFiles(folder: string, paths: string[], signal: AbortSignal, location: DeliveryCopyLocation): Promise<Pick<FolderDelivery, 'files' | 'omitted'>> {
  const candidates = [...new Set(paths.map(path => path.replaceAll('\\', '/')))]
  const files: FolderDeliveryFile[] = []
  for (const path of candidates.filter(path => isDeliveryPath(path) && !protectedPath(path)).slice(0, FOLDER_DELIVERY_FILES)) {
    signal.throwIfAborted()
    try {
      const entry = await fingerprint(folder, path, signal)
      if (entry !== undefined) {
        const stored = await storeDeliveryCopy(location, entry.file, entry.bytes)
        files.push(stored ? { ...entry.file, stored: true } : entry.file)
      }
    } catch {
      signal.throwIfAborted()
      // A path can disappear or be unreadable. Report the omission without disclosing owner paths.
    }
  }
  return { files, omitted: candidates.length - files.length }
}

export function taskSavedFileMatches(folder: string, path: string, hash: string): boolean {
  try {
    const current = readText(writableTarget(folder, path))
    return 'hash' in current && current.hash === hash
  } catch { return false }
}

export function taskWriteFile(folder: string, value: unknown, expected: unknown, text: unknown, validateOnly = false): Required<Pick<TaskFileRead, 'path' | 'text' | 'hash'>> {
  const path = taskPath(value)
  if (typeof text !== 'string' || /[\uD800-\uDFFF]/u.test(text) || binaryText.test(text)) throw new Error('Only UTF-8 text can be saved.')
  if (Buffer.byteLength(text) > TASK_FILE_LIMIT) throw new Error('This file is too large to save.')
  try {
    const target = writableTarget(folder, path)
    const current = readText(target)
    if ('reason' in current) throw new SaveRefusal('Only existing UTF-8 text files up to 200 KB can be saved.')
    if (current.hash !== expected) throw new SaveRefusal(changed)

    const result = { path: inside(realpathSync(folder), target).split(sep).join('/'), text, hash: hashText(text) }
    if (validateOnly || current.hash === result.hash) return result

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
    return result
  } catch (error) {
    if (error instanceof SaveRefusal || (error instanceof Error && error.message === outside('task'))) throw error
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new Error('The file or task folder no longer exists.')
    throw new Error('Unable to save that file.')
  }
}
