import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants, lstatSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { access, lstat, mkdtemp, readdir, realpath, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, posix, resolve, win32 } from 'node:path'
import type { NodeDiskUsage } from '../../shared/contract'
import type { LogFields } from '../../shared/logs'
import type { Log } from './log'
import { journalTempNotRemoved, journalWarning } from './perf'
import { isTaskTempFolder, WORK_TMP, WorkFolder } from './work-folder'

/*
 * Where the app's temporary folders go. This module is the one place that reads the system's temporary folder:
 * everything else asks here, so a large copy lands on the work disk the person chose and not on the internal one.
 */

let workFolder: WorkFolder | undefined

/** Put the app's temporary folders in this work folder's `.perkos-tmp` from now on. */
export function useWorkFolderTemp(folder: WorkFolder): void { workFolder = folder }

/** Stop using this work folder, if it is still the one in use. */
export function releaseWorkFolderTemp(folder: WorkFolder): void { if (workFolder === folder) workFolder = undefined }

/** What one step of a task is: a build, a review, a merge or build check, or an agent's answer in its workspace. */
export type TaskStepKind = 'build' | 'review' | 'merge' | 'check' | 'ask'

/** One step of a task and its temporary folder, made in the task's folder the first time something asks for it. */
export interface TaskStep {
  readonly taskId: string
  readonly kind: TaskStepKind
  /** The task's folder in `.perkos-tmp`, made when missing. Throws WorkFolderUnavailable while its disk is missing. */
  readonly taskFolder: () => string
  /** The step's folder once made, and the task folder it was made in. */
  path?: string
  parentFolder?: string
  /** False once the step ended: work it left running uses the shared folders again. */
  active: boolean
}

const steps = new AsyncLocalStorage<TaskStep>()
/** How many steps use each task folder now. A task folder in use is never removed. */
const taskFoldersInUse = new Map<string, number>()

/** A step's folder name in its task's folder. */
const STEP_NAME = /^[brmca]-[a-zA-Z0-9]{6}$/

/** The step of a task this code runs in, while that step lasts. */
export function currentTaskStep(): TaskStep | undefined {
  const step = steps.getStore()
  return step?.active ? step : undefined
}

/**
 * Run `start` outside any task step. Work that a step only sets going, and does not wait for, starts here: it is
 * not part of the step, so it must never use the step's folder, which goes when the step ends.
 */
export function outsideTaskStep<T>(start: () => T): T {
  return steps.exit(start)
}

/**
 * Step folders a task's folder holds while no step of this app uses it are what a run that ended without its
 * cleanup, such as a crash, left behind: merge checkouts among them. Only one copy of the app uses a data folder,
 * and the task's folder is named for it, so none of them can be another program's. Each is renamed and removed.
 */
function removeLeftoverSteps(parent: string, taskId: string): void {
  let names: string[]
  try { names = readdirSync(parent) }
  catch { /* Silent: A folder that cannot be read keeps its leftovers for the daily housekeeping. */ return }
  for (const name of names) {
    if (!STEP_NAME.test(name)) continue
    const path = join(parent, name)
    const retired = join(dirname(parent), `perkos-task-cleanup-${randomUUID()}`)
    try {
      if (!lstatSync(path).isDirectory()) continue
      renameSync(path, retired)
    } catch (error) {
      journalTempNotRemoved(path, error, { taskId })
      continue
    }
    void removeRunTemp(retired, { taskId })
  }
}

/**
 * The step's folder, made at the first use. While the work folder cannot be used, it throws WorkFolderUnavailable,
 * also once made: work waits for the disk rather than failing on a folder that went with it.
 */
function stepFolder(step: TaskStep): string {
  if (step.path !== undefined) {
    workFolder?.assertAvailable()
    return step.path
  }
  const parent = step.taskFolder()
  if (!taskFoldersInUse.has(parent)) removeLeftoverSteps(parent, step.taskId)
  const path = mkdtempSync(join(parent, step.kind[0] + '-'))
  step.path = path
  step.parentFolder = parent
  taskFoldersInUse.set(parent, (taskFoldersInUse.get(parent) ?? 0) + 1)
  return path
}

/**
 * Run one step of a task with its own temporary folder in the task's folder, removed when the step ends. The folder
 * is only made when the step asks for a temporary folder, so a step that never does needs no work disk. A step
 * inside another, of the same task too, gets a folder of its own: one never ends while another still uses it.
 * @param removed - called once the step's folder is gone, or right away when the step made none.
 */
export async function withTaskStep<T>(taskId: string, kind: TaskStepKind, taskFolder: () => string, run: () => Promise<T>, removed?: () => void): Promise<T> {
  const step: TaskStep = { taskId, kind, taskFolder, active: true }
  try {
    return await steps.run(step, run)
  } finally {
    step.active = false
    const { path, parentFolder } = step
    const notifyRemoved = (): void => {
      try { removed?.() }
      catch (error) {
        journalWarning('error.caught', {
          taskId,
          msg: 'Task temporary folder cleanup callback failed.',
          data: {
            code: 'work.step',
            where: 'run-temp.ts withTaskStep',
            message: error instanceof Error ? error.message : typeof error === 'string' ? error : undefined,
          },
        })
      }
    }
    if (path === undefined || parentFolder === undefined) notifyRemoved()
    else {
      // The step's result never waits on removing its files. Its task's folder counts as in use until they are gone.
      void removeRunTemp(path, { taskId }).then(() => {
        const using = taskFoldersInUse.get(parentFolder)!
        if (using === 1) taskFoldersInUse.delete(parentFolder)
        else taskFoldersInUse.set(parentFolder, using - 1)
        notifyRemoved()
      })
    }
  }
}

/** Does a step use this task folder now? */
export function taskFolderInUse(path: string): boolean {
  return taskFoldersInUse.has(path)
}

/**
 * Remove a task's folder, the one for `taskId` when given, when no step uses it. It is renamed first and then removed, so a step that starts for
 * the task meanwhile makes a new folder and never loses its files to this removal.
 * @returns whether the folder is gone.
 */
export async function removeTaskTemp(path: string, taskId?: string, fields: LogFields = {}): Promise<boolean> {
  if (taskFolderInUse(path) || !isTaskTempFolder(path, taskId)) return false
  const retired = join(dirname(path), `perkos-task-cleanup-${randomUUID()}`)
  try { renameSync(path, retired) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
    journalTempNotRemoved(path, error, fields)
    return false
  }
  return removeRunTemp(retired, fields)
}

/**
 * The longest TMPDIR a step gives its programs. A Unix socket path must fit in 104 bytes on macOS and 108 on Linux,
 * and programs make theirs under TMPDIR, such as tsx's `tsx-<uid>/<pid>.pipe`.
 */
export const STEP_TMPDIR_MAX = 70

/**
 * TMPDIR, TMP and TEMP for the programs a step runs: its own folder, while the work folder can be used and the
 * path is short enough for sockets; otherwise undefined, and the programs keep what they had without a step.
 */
export function stepTempEnvironment(step = currentTaskStep()): Record<string, string> | undefined {
  if (step === undefined) return undefined
  let path: string
  try { path = stepFolder(step) }
  catch { /* Silent: Without its disk or folder a step's programs keep the temporary folder they had without one. */ return undefined }
  return Buffer.byteLength(path) > STEP_TMPDIR_MAX ? undefined : { TMPDIR: path, TMP: path, TEMP: path }
}

/** The work folder's `.perkos-tmp`, or the system's temporary folder before the work service starts. */
function workRoot(): string {
  return workFolder?.workTmp() ?? tmpdir()
}

/**
 * Where work makes a temporary folder: the folder of the task step it runs in, otherwise the work folder's
 * `.perkos-tmp`. Before the work service starts, and in tests without one, the system's temporary folder.
 * @throws WorkFolderUnavailable while the work folder's disk is missing: the work that asked waits for it, and
 * no folder is made where the disk was mounted.
 */
export function tempRoot(): string {
  const step = currentTaskStep()
  return step === undefined ? workRoot() : stepFolder(step)
}

/** The work folder's `.perkos-tmp` while it can be used; undefined before the work service starts or while its disk is missing. */
export function workTempRoot(): string | undefined {
  try { return workFolder?.workTmp() }
  catch { /* Silent: An unavailable work folder leaves the inherited temporary folder in place. */ return undefined }
}

/** `tempRoot()`, or the system's temporary folder while the work folder cannot be used: for the app's own chores, which never wait on the work disk. */
export function tempRootOrSystem(): string {
  return workTempRoot() ?? tmpdir()
}

/** The system's temporary folder, for sweeping old leftovers and operations that need its local filesystem. */
export function systemTempRoot(): string {
  return tmpdir()
}

/**
 * The `tmp` folders earlier versions made in the work folders. They can be the person's or another program's,
 * so only the app's own `perkos-` leftovers are swept there.
 */
export function legacyWorkTempRoots(): string[] {
  return workFolder?.legacyTmpFolders ?? []
}

/** Every folder the app's temporary folders can be in: the system's, for leftovers of earlier versions, and the work folder's. */
export function tempRoots(): string[] {
  const work = workTempRoot()
  return [...new Set([systemTempRoot(), ...(work === undefined ? [] : [work])])]
}

/** A new temporary folder for work. Throws WorkFolderUnavailable while the work folder's disk is missing. */
export async function makeTemp(prefix: string): Promise<string> {
  return mkdtemp(join(tempRoot(), prefix))
}

/** A new temporary folder for one of the app's chores: in the work folder, or the system's when that cannot be used. */
export async function makeTempOrSystem(prefix: string): Promise<string> {
  const work = workTempRoot()
  if (work !== undefined) {
    try { return await mkdtemp(join(work, prefix)) }
    catch { /* Silent: The disk can go between the check and the folder; the system's temporary folder is used. */ }
  }
  return mkdtemp(join(tmpdir(), prefix))
}

/** `makeTempOrSystem`, made at once. */
export function makeTempOrSystemSync(prefix: string): string {
  const work = workTempRoot()
  if (work !== undefined) {
    try { return mkdtempSync(join(work, prefix)) }
    catch { /* Silent: The disk can go between the check and the folder; the system's temporary folder is used. */ }
  }
  return mkdtempSync(join(tmpdir(), prefix))
}

/**
 * A temporary folder for work that ends by renaming into `path`, such as an update moving its build into place:
 * the work folder's when it is on the same disk as `path`, otherwise the system's as before, since a rename
 * cannot cross disks.
 */
export async function makeTempOnDiskOf(path: string, prefix: string): Promise<string> {
  const work = workTempRoot()
  if (work !== undefined) {
    try { if ((await stat(work)).dev === (await stat(path)).dev) return await mkdtemp(join(work, prefix)) }
    catch { /* Silent: The disk can go between the check and the folder; the system's temporary folder is used. */ }
  }
  return mkdtemp(join(tmpdir(), prefix))
}

/** Where the app's programs and installs would put things without the work folder. A seam for tests that need two disks. */
export const disks = {
  /** The disk a path is on, read from its nearest existing folder; undefined when none can be read. */
  device(path: string): number | undefined {
    for (let at = resolve(path); ; at = dirname(at)) {
      try { return statSync(at).dev }
      catch { /* Silent: A missing folder is read from its parent. */ }
      if (dirname(at) === at) return undefined
    }
  },
}

/** Is `work` on another disk than `inherited`? Unknown counts as the same disk, so nothing is moved. */
function onOtherDisk(work: string, inherited: string): boolean {
  const workDisk = disks.device(work)
  const inheritedDisk = disks.device(inherited)
  return workDisk !== undefined && inheritedDisk !== undefined && workDisk !== inheritedDisk
}

/**
 * What TMPDIR, TMP and TEMP say to a program the app starts: in a task step, the step's folder (see
 * `stepTempEnvironment`); otherwise the work folder's `.perkos-tmp` when the work folder is on another disk than
 * the system's temporary folder, or nothing to keep the inherited ones.
 */
export function tempEnvironment(): Record<string, string> {
  const step = stepTempEnvironment()
  if (step !== undefined) return step
  const work = workTempRoot()
  return work === undefined || !onOtherDisk(work, tmpdir()) ? {} : { TMPDIR: work, TMP: work, TEMP: work }
}

/** npm's own default cache. */
function npmDefaultCache(env: NodeJS.ProcessEnv): string {
  return process.platform === 'win32' ? join(env['LOCALAPPDATA'] || homedir(), 'npm-cache') : join(homedir(), '.npm')
}

function samePath(a: string, b: string): boolean {
  const left = resolve(a), right = resolve(b)
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

const NPM_CACHE_READ_MS = 5_000
const NPM_CACHE_KEEP_MS = 10 * 60_000
const NPM_CACHE_ENTRIES = 200
const npmCaches = new Map<string, { at: number; cache: Promise<string | undefined> }>()

function isInside(path: string, root: string, paths: typeof posix): boolean {
  const fromRoot = paths.relative(root, path)
  return fromRoot === '' || (!paths.isAbsolute(fromRoot) && fromRoot !== '..' && !fromRoot.startsWith('..' + paths.sep))
}

async function runnable(path: string, windows: boolean): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false
    if (!windows) await access(path, constants.X_OK)
    return true
  } catch { /* Silent: A missing or unusable program is looked for in the next folder. */ return false }
}

/** How `npm config get cache` is run: a program, its arguments, and the environment it gets. */
interface NpmProgram { file: string; args: string[]; env: NodeJS.ProcessEnv }

/** Asks npm where its cache is. Seams for tests that must not wait on the real npm or the real PATH. */
export const npmProbe = {
  platform: (): NodeJS.Platform => process.platform,
  runnable,
  execFile,

  /**
   * The npm to ask, and the PATH to give it: only absolute PATH folders outside `cwd`, so a project's own `npm`,
   * `node` or `npm.cmd` is never run. On Windows npm's script is run by the `node.exe` beside it, without cmd.exe.
   * The search never blocks the app: a PATH folder on a dead network disk only delays this answer.
   */
  async find(cwd: string, env: NodeJS.ProcessEnv): Promise<NpmProgram | undefined> {
    const windows = npmProbe.platform() === 'win32'
    const paths = windows ? win32 : posix
    const pathName = Object.keys(env).find(name => name.toUpperCase() === 'PATH') ?? 'PATH'
    const folders = (env[pathName] ?? '').split(paths.delimiter)
      .map(folder => windows ? folder.replace(/^"([^"]*)"$/, '$1') : folder)
      .filter(folder => paths.isAbsolute(folder) && !isInside(paths.resolve(cwd, folder), cwd, paths))
    const safe: NodeJS.ProcessEnv = { ...env, [pathName]: folders.join(paths.delimiter), ...(windows ? { NoDefaultCurrentDirectoryInExePath: '1' } : {}) }
    for (const folder of folders) {
      if (windows) {
        const node = paths.join(folder, 'node.exe'), cli = paths.join(folder, 'node_modules', 'npm', 'bin', 'npm-cli.js')
        if (await npmProbe.runnable(node, true) && await npmProbe.runnable(cli, true)) return { file: node, args: [cli], env: safe }
      } else {
        const npm = paths.join(folder, 'npm')
        if (await npmProbe.runnable(npm, false)) return { file: npm, args: [], env: safe }
      }
    }
    return undefined
  },

  /**
   * `npm config get cache` in `cwd`, without a shell; undefined when npm cannot be found or does not answer in
   * time. The time limit covers finding npm too.
   * @param env - an environment already without the app's secrets.
   */
  read(cwd: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
    return new Promise(done => {
      let settled = false
      let child: ReturnType<typeof execFile> | undefined
      const finish = (path: string | undefined) => { if (!settled) { settled = true; clearTimeout(timer); done(path) } }
      // A slow PATH folder, a stuck npm, or a child holding its pipes open never holds the install up beyond this.
      const timer = setTimeout(() => { child?.kill('SIGKILL'); finish(undefined) }, NPM_CACHE_READ_MS)
      npmProbe.find(cwd, env).then(program => {
        if (settled || program === undefined) return finish(undefined)
        child = npmProbe.execFile(program.file, [...program.args, 'config', 'get', 'cache'], { cwd, env: program.env, windowsHide: true }, (error, stdout) => {
          // Silent: npm that cannot say where its cache is keeps its own; the install reports its own failures.
          const path = error === null ? String(stdout).trim() : ''
          finish(path === '' ? undefined : path)
        })
      }, () => finish(undefined)) // Silent: npm that cannot be found keeps its own cache.
    })
  },
}

/**
 * The cache npm itself would use in `cwd` with `env`, as `npm config get cache` resolves it from the environment
 * and the npmrc files. Read once per folder and setting for a few minutes.
 */
function npmResolvedCache(cwd: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const settings = Object.entries(env).filter(([name]) => /^npm_config_/i.test(name)).sort().map(([name, value]) => name + '=' + value)
  const key = [cwd, env['PATH'] ?? env['Path'] ?? '', ...settings].join('\0')
  const now = Date.now()
  const known = npmCaches.get(key)
  if (known !== undefined && now - known.at < NPM_CACHE_KEEP_MS) return known.cache
  for (const [old, entry] of npmCaches) if (now - entry.at >= NPM_CACHE_KEEP_MS) npmCaches.delete(old)
  while (npmCaches.size >= NPM_CACHE_ENTRIES) npmCaches.delete(npmCaches.keys().next().value!)
  const cache = npmProbe.read(cwd, env)
  npmCaches.set(key, { at: now, cache })
  return cache
}

/**
 * The npm cache for an install the app runs in `cwd`: the work folder's `.perkos-cache/npm` only when npm would
 * otherwise use its own default cache and the work folder is on another disk than that cache. A cache the person
 * set, in the environment or an npmrc file, is kept, and so is npm's own while the work folder cannot be used.
 * Call it only for an install that may run: it asks npm, in `cwd`.
 * @param cwd - the folder the install runs in, whose npmrc files count.
 * @param env - the environment the install runs with, already without the app's secrets (see `agentEnvironment`).
 */
export async function npmCacheEnvironment(cwd: string, env: NodeJS.ProcessEnv): Promise<Record<string, string>> {
  const folder = workFolder
  if (folder === undefined) return {}
  let root: string
  try { root = folder.workFolder() }
  catch { /* Silent: npm keeps its own cache while the work folder is unavailable. */ return {} }
  const fallback = npmDefaultCache(env)
  if (!onOtherDisk(root, fallback)) return {}
  const resolved = await npmResolvedCache(cwd, env)
  if (resolved === undefined || !samePath(resolved, fallback)) return {}
  try { return { npm_config_cache: folder.workCache('npm') } }
  catch { /* Silent: npm keeps its own cache while the work folder is unavailable. */ return {} }
}

const removal = { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }

/** Return whether cleanup succeeded, without changing the result of the run. */
export async function removeRunTemp(path: string, fields: LogFields = {}): Promise<boolean> {
  try {
    await rm(path, removal)
    return true
  } catch (error) {
    journalTempNotRemoved(path, error, fields)
    return false
  }
}

export function removeRunTempSync(path: string): void {
  try { rmSync(path, removal) }
  catch (error) { journalTempNotRemoved(path, error, {}) }
}

/** Apparent size in bytes, without following symlinks. */
export async function folderBytes(path: string): Promise<number> {
  const entry = await lstat(path)
  if (!entry.isDirectory()) return entry.size
  let bytes = 0
  for (const name of await readdir(path)) bytes += await folderBytes(join(path, name))
  return bytes
}

export async function removeMergeTemp(path: string, log?: Log, fields: LogFields = {}, unregister?: () => Promise<unknown>): Promise<boolean> {
  // Silent: Removal still runs if the initial stat fails.
  const exists = await lstat(path).catch(() => undefined)
  // Silent: Size is only for the removal log.
  const bytes = exists === undefined ? undefined : await folderBytes(path).catch(() => undefined)
  try { await unregister?.() }
  catch { /* Remove the files even if Git cannot unregister the copy. */ }
  const removed = await removeRunTemp(path, fields)
  if (removed && exists !== undefined) {
    log?.write('info', 'merge.temp_removed', { ...fields, data: { path, bytes: bytes ?? null } })
  }
  return removed
}

/**
 * A merge checkout. One the warm pool may keep for the next merge (`pool`) goes in `.perkos-tmp` itself, never in a
 * step's folder, which goes when the step ends; any other goes where `tempRoot()` says.
 */
export function makeMergeTemp(prefix: string, pool = false): Promise<string> {
  const name = prefix + process.pid + '-'
  return pool ? mkdtemp(join(workRoot(), name)) : makeTemp(name)
}

function ownerIsAlive(pid: string): boolean {
  try {
    process.kill(Number(pid), 0)
    return true
  }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH' }
}

const mergeTempName = /^perkos-(?:merge-(?:(?:peer|base|group|turn)-)?|(?:base-recheck|approved-merge)-)(?:([1-9][0-9]{0,9})-)?[a-zA-Z0-9]{6}$/
const legacyMergeTempName = /^perkos-approved-merge-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

export const isRuntimeTemporary = (name: string): boolean => name.startsWith('perkos-')

/** Allocated bytes for the app's data and runtime copies, counting hard links once and never following symlinks. */
export async function readDiskUsage(
  dataDir: string,
  roots: string | readonly string[] = [...tempRoots(), ...legacyWorkTempRoots()],
  signal?: AbortSignal,
  workFolder?: WorkFolder,
): Promise<NodeDiskUsage> {
  const unavailable = (error: NodeJS.ErrnoException): undefined => {
    if (error.code !== 'ENOENT' && error.code !== 'EACCES' && error.code !== 'EPERM') throw error
    return undefined
  }
  const uid = process.getuid?.()
  const linked = new Set<string>()
  let worktrees = 0
  /** `owned`: a temporary entry, counted only when it is this user's, and when `folder`, only as a folder. */
  const size = async (path: string, taskDepth = -1, owned?: 'folder' | 'entry'): Promise<number> => {
    signal?.throwIfAborted()
    const entry = await lstat(path).catch(unavailable)
    if (entry === undefined) return 0
    if (owned !== undefined && ((owned === 'folder' && !entry.isDirectory()) || (uid !== undefined && entry.uid !== uid))) return 0
    if (entry.isFile() && entry.nlink > 1) {
      const key = `${entry.dev}:${entry.ino}`
      if (linked.has(key)) return 0
      linked.add(key)
    }
    const bytes = entry.blocks === undefined ? entry.size : entry.blocks * 512
    if (!entry.isDirectory()) return bytes
    if (taskDepth === 0) worktrees += 1
    return bytes + await sum(path, await readdir(path).catch(unavailable) ?? [], taskDepth - 1)
  }
  const sum = async (dir: string, names: string[], taskDepth = -1): Promise<number> => {
    let bytes = 0
    for (const name of names) bytes += await size(join(dir, name), taskDepth)
    return bytes
  }
  const data = await realpath(dataDir)
  const folder = workFolder ?? new WorkFolder(data)
  const worktreeRoots = folder.worktreeRoots.filter(root => folder.worktreeRootAvailable(root))
  let worktreesBytes = 0
  for (const path of new Set([...worktreeRoots, join(data, 'worktrees')])) worktreesBytes += await size(path, 2)
  const databaseBytes = await sum(data, ['perkos.db', 'perkos.db-wal', 'perkos.db-shm'])
  const backupsBytes = await size(join(data, 'backups'))
  let temporaryBytes = await size(join(data, 'host-git'))
  const system = systemTempRoot()
  for (const root of new Set(typeof roots === 'string' ? [roots] : roots)) {
    // The work folder's `.perkos-tmp` is the app's alone; elsewhere only the app's own `perkos-` folders count.
    const everything = basename(root) === WORK_TMP && root !== system
    for (const entry of await readdir(root, { withFileTypes: true }).catch(unavailable) ?? []) {
      if (everything || (entry.isDirectory() && isRuntimeTemporary(entry.name))) {
        temporaryBytes += await size(join(root, entry.name), -1, everything ? 'entry' : 'folder')
      }
    }
  }
  return { worktrees, worktreesBytes, databaseBytes, backupsBytes, temporaryBytes }
}

/** Reclaim legacy copies and copies whose app process has exited. */
export async function sweepMergeTemps(log: Log | undefined, roots: string | readonly string[] = tempRoots()): Promise<void> {
  for (const root of new Set(typeof roots === 'string' ? [roots] : roots)) {
    // Silent: The startup sweep can skip an unavailable temp directory.
    const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const name = mergeTempName.exec(entry.name)
      if ((!name && !legacyMergeTempName.test(entry.name)) || (name?.[1] && ownerIsAlive(name[1]))) continue
      await removeMergeTemp(join(root, entry.name), log)
    }
  }
}
