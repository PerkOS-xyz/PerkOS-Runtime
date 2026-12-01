import { execFile } from 'node:child_process'
import { constants, mkdtempSync, rmSync, statSync } from 'node:fs'
import { access, lstat, mkdtemp, readdir, realpath, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { NodeDiskUsage } from '../../shared/contract'
import type { LogFields } from '../../shared/logs'
import type { Log } from './log'
import { journalTempNotRemoved } from './perf'
import { WORK_TMP, WorkFolder } from './work-folder'

/*
 * Where the app's temporary folders go. This module is the one place that reads the system's temporary folder:
 * everything else asks here, so a large copy lands on the work disk the person chose and not on the internal one.
 */

let workFolder: WorkFolder | undefined

/** Put the app's temporary folders in this work folder's `.perkos-tmp` from now on. */
export function useWorkFolderTemp(folder: WorkFolder): void { workFolder = folder }

/** Stop using this work folder, if it is still the one in use. */
export function releaseWorkFolderTemp(folder: WorkFolder): void { if (workFolder === folder) workFolder = undefined }

/**
 * Where work makes a temporary folder: the work folder's `.perkos-tmp`. Before the work service starts, and in tests
 * without one, the system's temporary folder.
 * @throws WorkFolderUnavailable while the work folder's disk is missing: the work that asked waits for it, and
 * no folder is made where the disk was mounted.
 */
export function tempRoot(): string {
  return workFolder?.workTmp() ?? tmpdir()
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

/** The system's temporary folder: only to sweep what earlier versions of the app left there. */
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
 * What TMPDIR, TMP and TEMP say to a program the app starts: the work folder's `.perkos-tmp` when the work
 * folder is on another disk than the system's temporary folder, or nothing to keep the inherited ones.
 */
export function tempEnvironment(): Record<string, string> {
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

function isInside(path: string, root: string): boolean {
  const fromRoot = relative(root, path)
  return fromRoot === '' || (!isAbsolute(fromRoot) && fromRoot !== '..' && !fromRoot.startsWith('..' + sep))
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
  /**
   * The npm to ask, and the PATH to give it: only absolute PATH folders outside `cwd`, so a project's own `npm`,
   * `node` or `npm.cmd` is never run. On Windows npm's script is run by the `node.exe` beside it, without cmd.exe.
   * The search never blocks the app: a PATH folder on a dead network disk only delays this answer.
   */
  async find(cwd: string, env: NodeJS.ProcessEnv): Promise<NpmProgram | undefined> {
    const windows = process.platform === 'win32'
    const pathName = Object.keys(env).find(name => name.toUpperCase() === 'PATH') ?? 'PATH'
    const folders = (env[pathName] ?? '').split(delimiter).filter(folder => isAbsolute(folder) && !isInside(resolve(folder), resolve(cwd)))
    const safe: NodeJS.ProcessEnv = { ...env, [pathName]: folders.join(delimiter), ...(windows ? { NoDefaultCurrentDirectoryInExePath: '1' } : {}) }
    for (const folder of folders) {
      if (windows) {
        const node = join(folder, 'node.exe'), cli = join(folder, 'node_modules', 'npm', 'bin', 'npm-cli.js')
        if (await runnable(node, true) && await runnable(cli, true)) return { file: node, args: [cli], env: safe }
      } else if (await runnable(join(folder, 'npm'), false)) return { file: join(folder, 'npm'), args: [], env: safe }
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
        child = execFile(program.file, [...program.args, 'config', 'get', 'cache'], { cwd, env: program.env, windowsHide: true }, (error, stdout) => {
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

export function makeMergeTemp(prefix: string): Promise<string> {
  return makeTemp(prefix + process.pid + '-')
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
export async function readDiskUsage(dataDir: string, roots: string | readonly string[] = tempRoots(), signal?: AbortSignal, workFolder?: WorkFolder): Promise<NodeDiskUsage> {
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
