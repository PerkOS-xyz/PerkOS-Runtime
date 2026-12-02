import { execFile } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { lstat, readdir, realpath, rm, rmdir, stat, statfs, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { legacyWorkTempRoots, removeTaskTemp, systemTempRoot, taskFolderInUse, workTempRoot } from './run-temp'
import { isTaskTempFolder, WORK_TMP, type WorkFolder } from './work-folder'
import { readJson, writeJson } from './store'
import { folderContains, git, lockTaskWorktree, lockedByApp, registeredWorktrees, releaseDeletedTaskCheckout, removeMergedTaskBranch } from './git'
import { knowledgeTrashFolders } from './knowledge'
import { pruneKnowledgeSyncObjects } from './knowledge-sync'
import type { NodeCleanup } from '../../shared/contract'

const DAY_MS = 24 * 60 * 60_000
const WEEK_MS = 7 * DAY_MS
const TRASH_RETENTION_MS = 30 * DAY_MS
const FIRST_MS = 2 * 60_000
const CHECK_MS = 10 * 60_000
const TEMPORARY = /^perkos-/
/** How long everything in the work folder's `.perkos-tmp` stays unchanged before it goes: a program between turns holds nothing open. */
const WORK_TEMPORARY_MS = 3 * DAY_MS

declare module '@deepseek-ai/cordis' {
  interface Context {
    housekeeping: Housekeeping
  }
}

/** What one sweep removed, or would remove when it only reports. */
export interface HousekeepingResult {
  dryRun: boolean
  tempFolders: number
  worktrees: number
  branches: number
  proofImages: number
  tasks: number
  trashDryRun: boolean
  trashFiles: number
  compactedChanges: number
  /** Compaction came after the other passes, so its first sweep on a computer only reports, also after an update. */
  compactReportOnly: boolean
  /** Sync pruning came after the other passes, so its first sweep on a computer only reports, also after an update. */
  syncObjectsDryRun: boolean
  /** Old note versions in the sync cache that no peer base or review still references; absent when the pass was skipped. */
  syncObjects?: number
}

export interface HousekeepingOptions {
  dataDir: string
  workFolder: WorkFolder
  /** True while a build, review, merge check, merge or chat turn runs on this computer. */
  busy: () => boolean
  /** Folders of the project repositories on this computer. */
  repos: () => string[]
  /**
   * True for a branch whose task is not finished: it may only look merged because nothing was committed yet.
   * Also true in the repository of a project whose own cleanup decides about its branches.
   */
  keepBranch: (branch: string, repo: string) => boolean
  /** Ids of proof images that only tasks Done for more than 30 days use. */
  expiredProofImages: (now: number) => string[]
  /** Checked again just before an image goes: true when a board started to use it meanwhile. */
  keepProofImage?: (id: string, now: number) => boolean
  /** The existing pass that removes folders of finished tasks. */
  tidy?: (now: number, dryRun?: boolean) => Promise<number>
  /** Move old acknowledged shared changes out of the live log. It checks for itself that the computer stays idle. */
  compact?: (now: number, dryRun: boolean) => Promise<number>
  /**
   * Give the database's free pages back to the disk, also when no compaction moved anything: at most weekly,
   * after the daily sweep's compaction. It stops between steps once `current` says the computer is busy.
   */
  reclaim?: (current: () => boolean) => Promise<ReclaimOutcome>
  /** Where knowledge keeps its notes; `<dataDir>/knowledge` when absent, undefined while unknown. */
  knowledgeDir?: () => string | undefined
  /** Where knowledge sync keeps its objects, bases and reviews; `<dataDir>/knowledge-sync` when absent, undefined while unknown. */
  knowledgeSyncDir?: () => string | undefined
  log: (event: 'housekeeping.reported' | 'housekeeping.swept' | 'housekeeping.failed' | 'housekeeping.prune_skipped' | 'housekeeping.sync_prune_skipped' | 'housekeeping.vacuumed', message: string, data: Record<string, unknown>) => void
  now?: () => number
  /** The system's temporary folder, where only the app's own `perkos-` folders are swept. */
  temporaryFolder?: string
  /**
   * The work folder's `.perkos-tmp`, or undefined while it cannot be used. Everything in it is the app's or a
   * program's it started; a folder by any other name is swept like the system's.
   */
  workTemporaryFolder?: () => string | undefined
  /** The generic `tmp` folders earlier versions made in work folders, where only the app's own `perkos-` folders are swept. */
  legacyTemporaryFolders?: () => readonly string[]
  /** Whether any process has the folder or file open. Unknown counts as open. */
  inUse?: (path: string) => Promise<boolean>
  diskChanged?: () => void
}

/** What giving the database's free pages back did: see `OpLog.reclaim`. */
export interface ReclaimOutcome {
  vacuumMs?: number
  /** How much smaller the database file and its write-ahead log are after the checkpoint that ends a finished pass. */
  freedBytes?: number
  skippedBytes?: number
  limitBytes?: number
  freeBytes?: number
  neededBytes?: number
  tempFolder?: string
  stopped?: true
}

interface SavedHousekeeping {
  lastAt?: unknown
  firstAt?: unknown
  compactFirstAt?: unknown
  lastVacuumAt?: unknown
  lastVacuumAttemptAt?: unknown
  last?: { trashFiles?: unknown; syncObjects?: unknown }
}

const when = (value: unknown): number | undefined => typeof value === 'number' ? value : undefined
const megabytes = (bytes: number): number => Math.round(bytes / 1024 / 1024)

/** Does `lsof` find a process with the file, or a file under the folder, open? Without `lsof` nothing is removed. */
async function openByProcess(path: string): Promise<boolean> {
  // Silent: a path that vanished is not open; lsof below says so too.
  const folder = (await lstat(path).catch(() => undefined))?.isDirectory() !== false
  return new Promise(resolve => {
    execFile('lsof', folder ? ['-t', '+D', path] : ['-t', '--', path], { timeout: 30_000 }, (error, out) => {
      // `lsof` exits with 1 when it finds nothing open; any other failure counts as open.
      const code: unknown = (error as { code?: unknown } | null)?.code
      resolve(error === null ? out.trim() !== '' : code !== 1 || out.trim() !== '')
    })
  })
}

/**
 * Did the entry, or anything under it, change at or after `cutoff`? Symbolic links are judged by themselves and
 * never followed. Whatever cannot be read counts as changed, so it is kept.
 */
async function changedSince(path: string, cutoff: number): Promise<boolean> {
  const pending = [path]
  while (pending.length > 0) {
    const at = pending.pop()!
    const entry = await lstat(at).catch(() => undefined) // Silent: an entry that vanished meanwhile changed.
    if (entry === undefined || entry.mtimeMs >= cutoff) return true
    if (!entry.isDirectory()) continue
    const names = await readdir(at).catch(() => undefined) // Silent: an unreadable folder is kept.
    if (names === undefined) return true
    for (const name of names) pending.push(join(at, name))
  }
  return false
}

/**
 * Clears leftovers once a day on an idle computer, and once a week gives the database's free pages back to the
 * disk. The first run on a computer only reports.
 */
export class Housekeeping {
  private running: Promise<HousekeepingResult | undefined> | undefined
  private cleanup: NodeCleanup | null = null
  private readonly now: () => number
  private readonly file: string

  constructor(private readonly options: HousekeepingOptions) {
    this.now = options.now ?? Date.now
    this.file = join(options.dataDir, 'housekeeping.json')
  }

  /** Check at start and every few minutes; a sweep runs when the last one is a day old. Returns how to stop. */
  start(): () => void {
    const check = (): void => {
      this.run().catch((error: unknown) => this.options.log('housekeeping.failed', 'Housekeeping failed', { reason: String(error) }))
    }
    const first = setTimeout(check, FIRST_MS)
    const timer = setInterval(check, CHECK_MS)
    first.unref()
    timer.unref()
    return () => { clearTimeout(first); clearInterval(timer) }
  }

  /** Sweep if a day has passed since the last sweep and the computer is idle. */
  run(): Promise<HousekeepingResult | undefined> {
    if (this.cleanup?.status === 'running') return this.running ?? Promise.resolve(undefined)
    return this.running ??= this.sweep().finally(() => { this.running = undefined })
  }

  cleanupStatus(): NodeCleanup | null { return this.cleanup }

  /** Start one manual sweep. The window can check its result across reconnects. */
  cleanUp(): NodeCleanup {
    if (this.cleanup?.status === 'running') return this.cleanup
    this.cleanup = { status: 'running' }
    void this.cleanUpWhenReady().then(result => { this.cleanup = result }, (error: unknown) => {
      this.cleanup = { status: 'failed' }
      this.options.log('housekeeping.failed', 'Housekeeping failed', { reason: String(error) })
    })
    return this.cleanup
  }

  private async cleanUpWhenReady(): Promise<NodeCleanup> {
    // Silent: The automatic pass already logs its own errors.
    await this.running?.catch(() => undefined)
    if (this.options.busy()) return { status: 'busy', freedBytes: 0 }
    const { dataDir, temporaryFolder = systemTempRoot(), workFolder } = this.options
    const workTemporary = (this.options.workTemporaryFolder ?? workTempRoot)()
    const roots = workFolder.worktreeRoots.filter(root => workFolder.worktreeRootAvailable(root))
    const paths = new Set([dataDir, temporaryFolder, ...(workTemporary === undefined ? [] : [workTemporary]), ...roots.map(path => dirname(path))])
    const freeSpace = async (): Promise<Map<number, number>> => {
      const volumes = new Map<number, number>()
      for (const path of paths) {
        // Silent: A disk can disappear, and cleanup still runs with its usual safety checks.
        const device = await stat(path).catch(() => undefined)
        if (device === undefined || volumes.has(device.dev)) continue
        const volume = await statfs(path).catch(() => undefined)
        if (volume !== undefined) volumes.set(device.dev, volume.bavail * (volume.frsize || volume.bsize))
      }
      return volumes
    }
    const before = await freeSpace()
    let result: HousekeepingResult | undefined
    try { result = await this.sweep(true) }
    finally { this.options.diskChanged?.() }
    const after = await freeSpace()
    const freedBytes = before.size === 0 || [...before.keys()].some(device => !after.has(device)) ? undefined
      : [...before].reduce((sum, [device, free]) => sum + Math.max(0, after.get(device)! - free), 0)
    return { status: result === undefined ? 'busy' : 'done', ...(freedBytes === undefined ? {} : { freedBytes }) }
  }

  private async sweep(manual = false): Promise<HousekeepingResult | undefined> {
    const now = this.now()
    const saved = readJson(this.file, {}) as SavedHousekeeping
    const lastAt = typeof saved.lastAt === 'number' ? saved.lastAt : undefined
    if (!manual && lastAt !== undefined && now - lastAt < DAY_MS) return
    if (this.options.busy()) return
    const dryRun = !manual && typeof saved.firstAt !== 'number'
    // An existing housekeeping schedule also previews the new trash pass once.
    const trashDryRun = dryRun || typeof saved.last?.trashFiles !== 'number'
    // The same for sync pruning: its first pass on a computer only reports, a manual one too.
    const syncObjectsDryRun = dryRun || typeof saved.last?.syncObjects !== 'number'
    // Its own first-run key: a computer that already swept before compaction existed still only reports once.
    // A manual run only reports too: compacting rewrites the database while the person waits.
    const compactReportOnly = manual || dryRun || typeof saved.compactFirstAt !== 'number'
    const result: HousekeepingResult = { dryRun, tempFolders: 0, worktrees: 0, branches: 0, proofImages: 0, tasks: 0, trashDryRun, trashFiles: 0, compactedChanges: 0, compactReportOnly, syncObjectsDryRun }
    const current = (): boolean => !this.options.busy()
    result.tempFolders = await this.temporaryFolders(now, dryRun, current)
    if (!current()) return
    for (const repo of new Set(this.options.repos())) {
      if (!current()) return
      result.worktrees += await this.worktrees(repo, dryRun, current)
      result.branches += await this.branches(repo, dryRun, current)
    }
    if (!current()) return
    result.trashFiles = await this.knowledgeTrash(now, trashDryRun, current)
    if (!current()) return
    // A skipped pass leaves syncObjects out of the record, so a first pass that failed still only reports next time.
    const syncObjects = this.syncObjects(syncObjectsDryRun)
    if (syncObjects !== undefined) result.syncObjects = syncObjects
    if (!current()) return
    result.proofImages = await this.proofImages(now, dryRun, current)
    if (this.options.tidy && current()) result.tasks = await this.options.tidy(now, dryRun)
    if (!current()) return
    result.compactedChanges = await this.options.compact?.(now, compactReportOnly) ?? 0
    // Never on a manual run, which the person waits for, nor on a first run, which only reports.
    const vacuum = manual || dryRun ? { lastVacuumAt: when(saved.lastVacuumAt), lastVacuumAttemptAt: when(saved.lastVacuumAttemptAt) }
      : await this.weeklyReclaim(now, saved, current)
    // A manual run leaves the daily pass's schedule and its first compaction report alone, so compaction keeps running.
    const compactFirstAt = typeof saved.compactFirstAt === 'number' ? saved.compactFirstAt : this.options.compact && !manual ? now : undefined
    const nextLastAt = manual ? lastAt : now
    writeJson(this.file, { firstAt: typeof saved.firstAt === 'number' ? saved.firstAt : now, ...(compactFirstAt === undefined ? {} : { compactFirstAt }),
      ...(vacuum.lastVacuumAt === undefined ? {} : { lastVacuumAt: vacuum.lastVacuumAt }),
      ...(vacuum.lastVacuumAttemptAt === undefined ? {} : { lastVacuumAttemptAt: vacuum.lastVacuumAttemptAt }),
      ...(nextLastAt === undefined ? {} : { lastAt: nextLastAt }), last: { at: now, ...result } })
    const removed = result.tempFolders + result.worktrees + result.branches + result.proofImages + result.tasks
    const total = removed + result.compactedChanges
    const compactNote = !dryRun && compactReportOnly && result.compactedChanges > 0
      ? manual ? `; the daily pass compacts ${result.compactedChanges} old shared changes`
        : `; it would compact ${result.compactedChanges} old shared changes and compacts them from the next day` : ''
    const leftovers = dryRun ? `Housekeeping would remove ${total} leftovers; it removes from the next day`
      : `Housekeeping removed ${compactReportOnly ? removed : total} leftovers${compactNote}`
    const trash = trashDryRun ? ` Would remove ${result.trashFiles} files from knowledge trash starting the next day.` : ` Removed ${result.trashFiles} files from knowledge trash.`
    const sync = result.syncObjects === undefined ? ' Skipped the sync cache this time.'
      : syncObjectsDryRun ? ` Would remove ${result.syncObjects} old note versions from the sync cache starting the next day.`
      : ` Removed ${result.syncObjects} old note versions from the sync cache.`
    this.options.log(dryRun ? 'housekeeping.reported' : 'housekeeping.swept', `${leftovers}.${trash}${sync}`, { ...result })
    return result
  }

  /**
   * Once a week, on an idle computer, give the database's free pages back to the disk. The attempt is saved before
   * it starts, so a failure, a full disk, a busy computer or a manual cleanup, even one that takes the app down,
   * waits a day.
   * @returns when it last finished and when it was last tried, to save with the sweep.
   */
  private async weeklyReclaim(now: number, saved: SavedHousekeeping, current: () => boolean): Promise<{ lastVacuumAt?: number; lastVacuumAttemptAt?: number }> {
    const { reclaim, log } = this.options
    const lastVacuumAt = when(saved.lastVacuumAt)
    const lastVacuumAttemptAt = when(saved.lastVacuumAttemptAt)
    const kept = { lastVacuumAt, lastVacuumAttemptAt }
    if (reclaim === undefined || !current()) return kept
    if (lastVacuumAt !== undefined && now - lastVacuumAt < WEEK_MS) return kept
    if (lastVacuumAttemptAt !== undefined && now - lastVacuumAttemptAt < DAY_MS) return kept
    writeJson(this.file, { ...saved, lastVacuumAttemptAt: now })
    const tried = { lastVacuumAt, lastVacuumAttemptAt: now }
    const started = performance.now()
    let outcome: ReclaimOutcome
    try {
      // A manual Clean up now waits for this pass, so its steps stop for it as they do for work.
      outcome = await reclaim(() => current() && this.cleanup?.status !== 'running')
    } catch (error) {
      log('housekeeping.failed', 'Weekly database upkeep failed; it tries again tomorrow', { reason: String(error) })
      return tried
    }
    // Busy before every free page went back: the rest waits a day.
    if (outcome.stopped) return tried
    const durationMs = Math.round(performance.now() - started)
    const data = { durationMs, ...outcome }
    if (outcome.skippedBytes !== undefined && outcome.limitBytes === undefined) {
      const where = outcome.tempFolder === undefined ? 'on its disk' : `in the temporary folder ${outcome.tempFolder}`
      log('housekeeping.vacuumed', `Weekly database upkeep kept the ${megabytes(outcome.skippedBytes)} MB database file as it is: rewriting it needs ${megabytes(outcome.neededBytes ?? 0)} MB free ${where}, and ${megabytes(outcome.freeBytes ?? 0)} MB is free; it tries again tomorrow`, data)
      return tried
    }
    log('housekeeping.vacuumed', outcome.skippedBytes !== undefined
      ? `Weekly database upkeep kept the ${megabytes(outcome.skippedBytes)} MB database file as it is: rewriting it would take too long; SQLite reuses its free space`
      : outcome.vacuumMs !== undefined ? `Weekly database upkeep rewrote the database file in ${outcome.vacuumMs} ms and gave ${megabytes(outcome.freedBytes ?? 0)} MB back to the disk`
        : `Weekly database upkeep gave ${megabytes(outcome.freedBytes ?? 0)} MB of free pages back to the disk in ${durationMs} ms`, data)
    if (outcome.skippedBytes === undefined) this.options.diskChanged?.()
    return { lastVacuumAt: now, lastVacuumAttemptAt: now }
  }

  /**
   * Sync copies of note versions that no peer base and no review still references. The prune stops at anything it
   * cannot read, so nothing goes; that skips only this pass, returns undefined, and the next day tries again.
   */
  private syncObjects(dryRun: boolean): number | undefined {
    const { knowledgeSyncDir = () => join(this.options.dataDir, 'knowledge-sync'), log } = this.options
    const dir = knowledgeSyncDir()
    if (dir === undefined) return
    try {
      return pruneKnowledgeSyncObjects(dir, dryRun)
    } catch (error) {
      log('housekeeping.sync_prune_skipped', 'Skipped pruning the knowledge sync cache', { reason: String(error) })
      return
    }
  }

  private async knowledgeTrash(now: number, dryRun: boolean, current: () => boolean): Promise<number> {
    const { knowledgeDir = () => join(this.options.dataDir, 'knowledge') } = this.options
    const dir = knowledgeDir()
    if (dir === undefined) return 0
    if (!(await lstat(dir).catch(() => undefined))?.isDirectory()) return 0 // Silent: no knowledge folder means no trash to sweep.
    const cutoff = now - TRASH_RETENTION_MS
    let count = 0
    const visit = async (folder: string): Promise<void> => {
      if (!current() || !(await lstat(folder).catch(() => undefined))?.isDirectory()) return // Silent: a trash folder that does not exist has nothing to sweep.
      for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) { // Silent: an unreadable trash folder is tried again tomorrow.
        if (!current()) return
        const path = join(folder, entry.name)
        if (entry.isDirectory()) await visit(path)
        if (!entry.isFile()) continue
        // A rename into trash updates ctime even when it preserves mtime.
        const file = await lstat(path).catch(() => undefined) // Silent: a trashed file that vanished needs no sweep.
        if (!file?.isFile() || Math.max(file.mtimeMs, file.ctimeMs) >= cutoff || !current()) continue
        if (dryRun || await unlink(path).then(() => true, () => false)) count += 1 // Silent: a file that cannot be removed is tried again tomorrow.
      }
      if (!dryRun && basename(folder) !== '.trash' && current()) {
        await rmdir(folder).catch(() => undefined) // Silent: a nonempty, vanished, or inaccessible folder needs no further cleanup now.
      }
    }
    for (const folder of knowledgeTrashFolders(dir)) await visit(folder)
    return count
  }

  /**
   * Old leftovers of the app's temporary folders: its own `perkos-` folders in the system's and in the `tmp` of
   * earlier versions, and in the work folder's `.perkos-tmp` every folder and file, since builders, checks and
   * tools write their temporary files there too. Nothing in each has changed for a day, three in `.perkos-tmp`,
   * and no process has it open.
   */
  private async temporaryFolders(now: number, dryRun: boolean, current: () => boolean): Promise<number> {
    const system = this.options.temporaryFolder ?? systemTempRoot()
    const work = (this.options.workTemporaryFolder ?? workTempRoot)()
    const legacy = (this.options.legacyTemporaryFolders ?? legacyWorkTempRoots)()
    // Only a folder named for the app is the app's alone: anywhere else other programs' files can sit beside its own.
    const roots = new Map<string, boolean>([[system, false], ...legacy.map(root => [root, false] as const)])
    if (work !== undefined) roots.set(work, basename(work) === WORK_TMP && work !== system)
    let count = 0
    for (const [root, everything] of roots) if (current()) count += await this.sweepTemporary(root, everything, now, dryRun, current)
    return count
  }

  private async sweepTemporary(root: string, everything: boolean, now: number, dryRun: boolean, current: () => boolean): Promise<number> {
    const inUse = this.options.inUse ?? openByProcess
    let count = 0
    for (const name of await readdir(root).catch(() => [] as string[])) { // Silent: an unreadable temporary folder has nothing to sweep.
      if (!current()) break
      if (!everything && !TEMPORARY.test(name)) continue
      const path = join(root, name)
      const entry = await lstat(path).catch(() => undefined) // Silent: a folder that vanished needs no sweep.
      if (!(entry?.isDirectory() || (everything && entry?.isFile()))) continue
      // The newest change anywhere inside counts: an old folder whose files changed recently is still in use.
      const cutoff = now - (everything ? WORK_TEMPORARY_MS : DAY_MS)
      // A task's folder that a step of this app uses is kept, however old its files.
      if (await changedSince(path, cutoff) || taskFolderInUse(path) || await inUse(path)) continue
      if (!dryRun) {
        if (!current()) break
        // A task's folder is renamed before it goes, so a step that starts for the task meanwhile makes a new one.
        const removed = everything && isTaskTempFolder(path) ? await removeTaskTemp(path)
          : await rm(path, { recursive: true, force: true }).then(() => true, () => false) // Silent: a folder that cannot be removed is tried again tomorrow.
        if (!removed) continue
      }
      count += 1
    }
    return count
  }

  /** Registered worktrees whose folder is gone. */
  private async worktrees(repo: string, dryRun: boolean, current: () => boolean): Promise<number> {
    const { workFolder, log } = this.options
    const directory = await git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
    const common = directory.stdout.replace(/\r?\n$/, '')
    if (directory.code !== 0 || !isAbsolute(common)) return 0
    const released = await this.guardWorkFolderCheckouts(repo, common, dryRun, current)
    const canPrune = (): boolean => {
      if (!current()) return false
      const registered = registeredWorktrees(common)
      // Git already skips locked records, even when their checkout disk is gone.
      const root = workFolder.worktreeRoots.find(root => registered.some(({ admin, path }) => folderContains(root, path) && !existsSync(join(admin, 'locked')))
        && !workFolder.worktreeRootAvailable(root))
      if (root === undefined) return true
      log('housekeeping.prune_skipped', `Skipped worktree pruning because the work folder is unavailable at ${root}`, { repo, root })
      return false
    }
    if (!canPrune()) return released
    const preview = await git(repo, ['worktree', 'prune', '--dry-run', '--verbose'])
    if (preview.code !== 0) return released
    const count = (preview.stdout + '\n' + preview.stderr).split('\n').filter(line => line.startsWith('Removing ')).length
    if (!dryRun && count > 0) {
      if (!canPrune()) return released
      await git(repo, ['worktree', 'prune'])
    }
    return released + count
  }

  /**
   * While a work-folder disk is plugged in: lock its checkouts that sit on another disk than the data folder,
   * so no prune (git's own included) drops them once it is unplugged, and release the app-locked records
   * whose folder was deleted by hand. Returns how many records were, or would be, released.
   */
  private async guardWorkFolderCheckouts(repo: string, common: string, dryRun: boolean, current: () => boolean): Promise<number> {
    const { workFolder, dataDir } = this.options
    const dataDisk = statSync(dataDir, { throwIfNoEntry: false })?.dev
    let released = 0
    for (const { admin, path } of registeredWorktrees(common)) {
      if (!current()) break
      const root = workFolder.worktreeRoots.find(root => folderContains(root, path))
      if (root === undefined) continue
      const rootAvailable = (): boolean => workFolder.worktreeRootAvailable(root)
      if (!rootAvailable()) continue
      const checkout = statSync(path, { throwIfNoEntry: false })
      if (checkout === undefined) {
        if (!lockedByApp(admin)) continue
        if (dryRun || await releaseDeletedTaskCheckout(repo, path, admin, rootAvailable, current)) released += 1
      } else if (dataDisk !== undefined && checkout.dev !== dataDisk) {
        await lockTaskWorktree(repo, path, admin, () => current() && rootAvailable())
      }
    }
    return released
  }

  /** Branches `perkos/*` already in main and checked out nowhere. */
  private async branches(repo: string, dryRun: boolean, current: () => boolean): Promise<number> {
    const listed = await git(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/perkos/'])
    if (listed.code !== 0) return 0
    let count = 0
    for (const branch of listed.stdout.split('\n').map(line => line.trim()).filter(Boolean)) {
      if (!current()) break
      const allowed = (): boolean => current() && !this.options.keepBranch(branch, repo)
      if (!allowed()) continue
      if (dryRun) {
        const merged = await git(repo, ['merge-base', '--is-ancestor', `refs/heads/${branch}`, 'refs/heads/main'])
        const checkouts = await git(repo, ['worktree', 'list', '--porcelain', '-z'])
        if (merged.code === 0 && checkouts.code === 0 && !checkouts.stdout.split('\0').includes(`branch refs/heads/${branch}`)) count += 1
      } else if (await removeMergedTaskBranch(repo, branch, undefined, allowed) === 'removed') count += 1
    }
    return count
  }

  private async proofImages(now: number, dryRun: boolean, current: () => boolean): Promise<number> {
    const keep = this.options.keepProofImage
    const ids = this.options.expiredProofImages(now)
    return (await tidyProofImages(this.options.dataDir, ids, id => current() && !keep?.(id, now), dryRun)).count
  }
}

/**
 * Measure or remove the app's own proof images. Only files directly in the data folder's `proof-images` count:
 * a redirected folder is left alone. `current` is asked again just before each image goes.
 */
export async function tidyProofImages(dataDir: string, ids: Iterable<string>, current: (id: string) => boolean, dryRun: boolean): Promise<{ count: number; bytes: number }> {
  const result = { count: 0, bytes: 0 }
  const root = await realpath(dataDir).catch(() => undefined) // Silent: a data folder that cannot be resolved has nothing to sweep.
  if (root === undefined) return result
  const folder = join(root, 'proof-images')
  const own = async (): Promise<boolean> => await realpath(folder).catch(() => undefined) === folder // Silent: a missing folder has nothing to sweep.
  if (!await own()) return result
  for (const id of ids) {
    if (!/^[a-f0-9]{64}$/.test(id)) continue
    const path = join(folder, `${id}.png`)
    const entry = await lstat(path).catch(() => undefined) // Silent: an image already gone needs no sweep.
    if (!entry?.isFile() || !await own() || !current(id)) continue
    if (!dryRun && !await rm(path, { force: true }).then(() => true, () => false)) continue // Silent: an image that cannot be removed is tried again later.
    result.count += 1
    result.bytes += entry.size
  }
  return result
}
