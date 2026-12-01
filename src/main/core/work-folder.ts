import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { accessSync, constants, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { statfs } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { diskLevel } from '../../shared/computer-watch'
import type { WorkDisk, WorkFolderStatus } from '../../shared/contract'
import { readJson, writeJson } from './store'

const exec = promisify(execFile)
const marker = '.perkos-work-folder'
const pollMs = 30_000
/**
 * The app's temporary and cache folders inside a work folder. They are named for PerkOS, so a work folder that
 * already holds a `tmp` or `cache` of the person's or of another program is never written to or swept.
 */
export const WORK_TMP = '.perkos-tmp'
export const WORK_CACHE = '.perkos-cache'
/** The generic name earlier versions created in a work folder: read only to sweep the app's own `perkos-` leftovers. */
const LEGACY_TMP = 'tmp'
/** The file that marks a folder in `.perkos-tmp` as one task's temporary folder. It holds the task's id. */
const TASK_TEMP_MARKER = '.perkos-task-temp'
/** A task's folder name: short, so a socket path under a step's TMPDIR still fits. */
const TASK_TEMP_NAME = /^[a-f0-9]{12}$/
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

/**
 * Is `path` a task's temporary folder: a real folder, not a link, with a task folder's name and its marker file,
 * which names `taskId` when one is given? Anything else is never treated as one, and so never removed as one.
 */
export function isTaskTempFolder(path: string, taskId?: string): boolean {
  if (!TASK_TEMP_NAME.test(basename(path))) return false
  try {
    if (!isDirectory(path)) return false
    const marker = join(path, TASK_TEMP_MARKER)
    const entry = lstatSync(marker, { throwIfNoEntry: false })
    return entry?.isFile() === true && entry.size <= 512 && (taskId === undefined || readFileSync(marker, 'utf8') === taskId)
  } catch { /* Silent: A folder that vanished or cannot be read is not treated as a task's. */ return false }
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

  /** A task's folder name. The data folder counts, so two copies of the app sharing a work folder never share one. */
  private taskTempName(taskId: string): string {
    return createHash('sha256').update(this.dataDir + '\0' + taskId).digest('hex').slice(0, 12)
  }

  /** The task checkout root in the default folder, beside the data folder. */
  get defaultWorktreeRoot(): string { return this.worktrees(this.defaultPath) }

  get worktreeRoots(): string[] {
    return [...new Set([this.path, this.defaultPath, ...this.settings.previous.map(each => each.path)])].map(path => this.worktrees(path))
  }

  /** Check one known root independently of the selected folder that gates new work. */
  worktreeRootAvailable(root: string): boolean {
    const path = dirname(root)
    const { selected, previous } = this.settings
    const location = selected?.path === path ? selected : previous.find(each => each.path === path)
    return root === this.worktrees(path) && (location !== undefined || path === this.defaultPath) && this.reachable(path, location)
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

  /** The app's temporary folder in the work folder, made when missing. */
  workTmp(): string {
    const path = this.child(this.workFolder(), WORK_TMP)
    this.assertAvailable()
    return path
  }

  /** One tool's cache, such as npm's, under the app's cache folder in the work folder. */
  workCache(name: string): string {
    const path = this.child(this.child(this.workFolder(), WORK_CACHE), name)
    this.assertAvailable()
    return path
  }

  /**
   * One task's temporary folder in `.perkos-tmp`, made when missing with a marker that names the task, so only
   * the app's own task folders are ever removed as such.
   * @throws WorkFolderUnavailable while the work folder's disk is missing.
   */
  taskTmp(taskId: string): string {
    const path = join(this.workTmp(), this.taskTempName(taskId))
    try { mkdirSync(path, { mode: 0o700 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    // A folder made just before the disk went, or by an interrupted run, is marked once it is known to be empty.
    if (isDirectory(path) && lstatSync(join(path, TASK_TEMP_MARKER), { throwIfNoEntry: false }) === undefined && readdirSync(path).length === 0) {
      writeFileSync(join(path, TASK_TEMP_MARKER), taskId, { flag: 'wx', mode: 0o600 })
    }
    if (!isTaskTempFolder(path, taskId)) throw new Error('The task’s temporary folder is redirected or belongs to another program.')
    this.assertAvailable()
    return path
  }

  /**
   * The task's temporary folders that exist in the work folders used on this computer, only on disks whose
   * identity still matches. Nothing is made.
   */
  existingTaskTemps(taskId: string): string[] {
    const locations = new Map<string, Location | undefined>([[this.defaultPath, undefined]])
    for (const location of this.settings.previous) locations.set(location.path, location)
    if (this.settings.selected?.id) locations.set(this.settings.selected.path, this.settings.selected)
    return [...locations].flatMap(([path, location]) => {
      const folder = join(path, WORK_TMP, this.taskTempName(taskId))
      return this.reachable(path, location) && isTaskTempFolder(folder, taskId) ? [folder] : []
    })
  }

  /**
   * The `tmp` folders earlier versions made in each work folder used on this computer. They may be the person's or
   * another program's, so only the app's own `perkos-` leftovers are ever swept there. Nothing is made.
   */
  get legacyTmpFolders(): string[] {
    return [...new Set([this.path, this.defaultPath, ...this.settings.previous.map(each => each.path)])].map(path => join(path, LEGACY_TMP))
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
    this.child(path, WORK_TMP)
    this.child(path, WORK_CACHE)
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
