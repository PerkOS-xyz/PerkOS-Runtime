import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { accessSync, constants, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { statfs } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { diskLevel } from '../../shared/computer-watch'
import type { WorkDisk, WorkFolderStatus } from '../../shared/contract'
import { readJson, writeJson } from './store'

const exec = promisify(execFile)
const marker = '.perkos-work-folder'
const taskTempMarker = '.perkos-task-temp'
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const pollMs = 30_000
export const WORK_FOLDER_WAIT = 'The work folder is unavailable. Reconnect its disk or choose a folder in Computer settings.'

interface Location { path: string; id: string }
interface Settings { selected?: Location; previous: Location[] }

function isLocation(value: unknown): value is Location {
  return value !== null && typeof value === 'object' && 'path' in value && typeof value.path === 'string'
    && isAbsolute(value.path) && 'id' in value && typeof value.id === 'string' && /^[a-f0-9-]{36}$/.test(value.id)
}

function isDirectory(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true && realpathSync(path) === path
}

function taskTempName(taskId: string): string {
  return uuid.test(taskId) ? taskId : 'task-' + createHash('sha256').update(taskId).digest('hex')
}

export function isTaskTempFolder(path: string): boolean {
  const name = basename(path)
  if (!uuid.test(name) && !/^task-[a-f0-9]{64}$/.test(name)) return false
  try { return isDirectory(path) && lstatSync(join(path, taskTempMarker), { throwIfNoEntry: false })?.isFile() === true }
  catch { /* Silent: A vanished or inaccessible directory cannot be verified for cleanup. */ return false }
}

function inside(path: string, root: string): boolean {
  const fromRoot = relative(root, path)
  return !isAbsolute(fromRoot) && fromRoot !== '..' && !fromRoot.startsWith('..' + sep)
}

export async function mountedWorkDisks(): Promise<WorkDisk[]> {
  if (process.platform === 'win32') {
    const internal = parse(process.env['SystemRoot'] ?? 'C:\\Windows').root.toUpperCase()
    const disks = await Promise.allSettled(Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', async letter => {
      const path = letter + ':\\'
      const fs = await statfs(path)
      return { path, name: path, internal: path === internal, freeBytes: fs.bavail * fs.bsize, totalBytes: fs.blocks * fs.bsize }
    }))
    return disks.flatMap(disk => disk.status === 'fulfilled' ? [disk.value] : [])
  }
  const { stdout } = await exec('df', ['-kP'], { timeout: 2_000 })
  const mac = process.platform === 'darwin'
  const dataMount = mac && stdout.includes(' /System/Volumes/Data\n') ? '/System/Volumes/Data' : '/'
  const disks: WorkDisk[] = []
  for (const line of stdout.split('\n').slice(1)) {
    const row = /^(.*?)\s+(\d+)\s+\d+\s+(-?\d+)\s+\d+%\s+(\/.*)$/.exec(line)
    const [, device, total, free, path] = row ?? []
    if (device === undefined || path === undefined) continue
    const internal = path === dataMount
    if (!internal && (mac ? !path.startsWith('/Volumes/') : !device.startsWith('/dev/') || /\/loop\d+$/.test(device))) continue
    disks.push({ path: internal && mac ? '/' : path, name: internal ? 'Internal disk' : basename(path),
      internal, totalBytes: Number(total) * 1024, freeBytes: Math.max(0, Number(free) * 1024) })
  }
  return disks.sort((a, b) => Number(b.internal) - Number(a.internal) || a.name.localeCompare(b.name))
}

export function roomierWorkDisk(disks: readonly WorkDisk[], folder: string): WorkDisk | undefined {
  const internal = disks.find(disk => disk.internal)
  if (!internal || diskLevel({ diskFreeBytes: internal.freeBytes, diskTotalBytes: internal.totalBytes }) === undefined) return
  const alternative = disks.filter(disk => !disk.internal).sort((a, b) => b.freeBytes - a.freeBytes)[0]
  if (alternative && alternative.freeBytes >= Math.max(internal.freeBytes * 2, internal.freeBytes + 20e9)
    && !disks.some(disk => !disk.internal && inside(folder, disk.path))) return alternative
}

export class WorkFolderUnavailable extends Error {
  constructor() { super(WORK_FOLDER_WAIT) }
}

/** The selection and the folders already used for tasks are local to this computer. */
export class WorkFolder {
  readonly defaultPath: string
  private readonly file: string
  private readonly dataDir: string
  private settings: Settings
  private diskRead?: Promise<WorkDisk[]>
  private readAt = -Infinity

  constructor(dataDir: string) {
    this.dataDir = realpathSync(dataDir)
    const parent = dirname(this.dataDir)
    this.defaultPath = statSync(parent).dev === statSync(this.dataDir).dev ? parent : this.dataDir
    this.file = join(this.dataDir, 'work-folder.json')
    try {
      const saved = readJson(this.file, {}) as Partial<Settings> | null
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)
        || (saved.selected !== undefined && !isLocation(saved.selected))) throw new Error('Invalid selection')
      this.settings = { previous: Array.isArray(saved.previous) ? saved.previous.filter(isLocation) : [],
        ...(saved.selected === undefined ? {} : { selected: saved.selected }) }
    } catch {
      // Silent: Keep the app available to repair the setting, with work held until a folder is chosen.
      this.settings = { previous: [], selected: { path: this.defaultPath, id: '' } }
    }
  }

  get path(): string { return this.settings.selected?.path ?? this.defaultPath }

  private worktrees(path: string): string { return join(path, basename(this.dataDir) + '-worktrees') }

  /** The task checkout root in the default folder, beside the data folder. */
  get defaultWorktreeRoot(): string { return this.worktrees(this.defaultPath) }

  get worktreeRoots(): string[] {
    return [...new Set([this.path, this.defaultPath, ...this.settings.previous.map(each => each.path)])].map(path => this.worktrees(path))
  }

  private reachable(path: string, location?: Location): boolean {
    try {
      if (!isDirectory(path)) return false
      const mount = process.platform === 'darwin' ? /^\/Volumes\/[^/]+/.exec(path)?.[0] : undefined
      if (mount && statSync(mount).dev === statSync('/Volumes').dev) return false
      accessSync(path, constants.W_OK | constants.X_OK)
      // An empty mount point, a replacement disk, or a redirected path must never become the work folder.
      if (location === undefined) return true
      const identity = join(path, marker)
      const entry = lstatSync(identity, { throwIfNoEntry: false })
      return entry?.isFile() === true && entry.size === 36 && readFileSync(identity, 'utf8') === location.id
    } catch { /* Silent: A disk can disappear between any two filesystem calls. */ return false }
  }

  available(checkout?: string): boolean {
    if (!this.reachable(this.path, this.settings.selected) || (this.path !== this.dataDir && !this.reachable(this.dataDir))) return false
    if (checkout === undefined) return true
    const location = this.settings.previous.find(each => inside(checkout, this.worktrees(each.path)))
    return location === undefined || this.reachable(location.path, location)
  }

  assertAvailable(checkout?: string): void {
    if (!this.available(checkout)) throw new WorkFolderUnavailable()
  }

  workFolder(): string {
    this.assertAvailable()
    return this.path
  }

  workTmp(): string {
    const path = this.child(this.workFolder(), 'tmp')
    this.assertAvailable()
    return path
  }

  taskTmp(taskId: string): string {
    const parent = this.workTmp()
    const path = join(parent, taskTempName(taskId))
    try {
      mkdirSync(path, { mode: 0o700 })
      writeFileSync(join(path, taskTempMarker), '', { flag: 'wx', mode: 0o600 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    if (!isTaskTempFolder(path)) throw new Error('The task’s temporary folder is redirected or belongs to another program.')
    this.assertAvailable()
    return path
  }

  npmCache(): string {
    const path = this.child(this.child(this.workFolder(), 'cache'), 'npm')
    this.assertAvailable()
    return path
  }

  /** Only return existing roots on disks whose identities still match. */
  taskTempRoots(): string[] {
    const locations = new Map<string, Location | undefined>([[this.defaultPath, undefined]])
    for (const location of this.settings.previous) locations.set(location.path, location)
    if (this.settings.selected) locations.set(this.path, this.settings.selected)
    return [...locations].flatMap(([path, location]) => {
      const root = join(path, 'tmp')
      try { return this.reachable(path, location) && isDirectory(root) ? [root] : [] }
      catch { /* Silent: The work disk may disappear during discovery. */ return [] }
    })
  }

  existingTaskTemps(taskId: string): string[] {
    return this.taskTempRoots().map(root => join(root, taskTempName(taskId))).filter(isTaskTempFolder)
  }

  /** Create one child at a time so an unplugged volume's mount path is never recreated. */
  prepareCheckout(parent: string): void {
    this.assertAvailable(parent)
    const root = dirname(parent)
    this.child(dirname(root), basename(root))
    this.child(root, basename(parent))
    this.assertAvailable(parent)
  }

  private child(parent: string, name: string): string {
    const path = join(parent, name)
    try { mkdirSync(path) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    if (!isDirectory(path)) throw new Error('The work folder contains a redirected or invalid directory.')
    return path
  }

  select(requested: string | null): void {
    if (requested !== null && !isAbsolute(requested)) throw new Error('Choose a full path to a folder on this computer.')
    const path = requested === null ? this.defaultPath : realpathSync(resolve(requested))
    if (!this.reachable(path)) throw new Error('Choose a writable work folder on an available disk.')
    if ([...this.worktreeRoots, join(this.dataDir, 'worktrees')].some(root => inside(path, root))) {
      throw new Error('Choose a work folder outside the task checkouts.')
    }
    const { previous, selected } = this.settings
    const locations = selected?.id ? [...previous, selected] : previous
    const known = locations.find(each => each.path === path)
    if (known && !this.reachable(path, known)) throw new WorkFolderUnavailable()
    this.child(path, 'tmp')
    this.child(path, 'cache')
    const next = path === this.defaultPath ? undefined : known ?? { path, id: randomUUID() }
    const identity = next && !known ? join(path, marker) : undefined
    if (identity && next) writeFileSync(identity, next.id, { flag: 'wx', mode: 0o600 })
    const earlier = locations.filter(each => each.path !== path)
    try { writeJson(this.file, { selected: next, previous: earlier }) }
    catch (error) {
      if (identity && this.reachable(path, next)) {
        try { unlinkSync(identity) } catch { /* Silent: The disk may have been removed before rollback. */ }
      }
      throw error
    }
    this.settings = { previous: earlier, ...(next === undefined ? {} : { selected: next }) }
  }

  disks(): Promise<WorkDisk[]> {
    if (this.diskRead === undefined || Date.now() - this.readAt >= pollMs) {
      this.readAt = Date.now()
      // Silent: A failed disk listing still lets Settings show the selected folder.
      this.diskRead = mountedWorkDisks().catch(() => [])
    }
    return this.diskRead
  }

  async status(): Promise<WorkFolderStatus> {
    const disks = await this.disks()
    return { path: this.path, defaultPath: this.defaultPath, available: this.available(), disks }
  }
}
