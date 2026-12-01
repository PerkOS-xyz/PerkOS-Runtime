import { execFile } from 'node:child_process'
import { lstat, readdir, rm, stat, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readJson, writeJson } from './store'
import { git, removeMergedTaskBranch } from './git'
import { knowledgeTrashFolders } from './knowledge'

const DAY_MS = 24 * 60 * 60_000
const TRASH_RETENTION_MS = 30 * DAY_MS
const FIRST_MS = 2 * 60_000
const CHECK_MS = 10 * 60_000
const TEMPORARY = /^perkos-/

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
}

export interface HousekeepingOptions {
  dataDir: string
  /** True while a build, review, merge check or merge runs on this computer. */
  busy: () => boolean
  /** Folders of the project repositories on this computer. */
  repos: () => string[]
  /** True for a branch whose task is not finished: it may only look merged because nothing was committed yet. */
  keepBranch: (branch: string) => boolean
  /** Ids of proof images that only tasks Done for more than 30 days use. */
  expiredProofImages: (now: number) => string[]
  /** The existing pass that removes folders of finished tasks. */
  tidy?: (now: number, dryRun?: boolean) => Promise<number>
  log: (event: 'housekeeping.reported' | 'housekeeping.swept' | 'housekeeping.failed', message: string, data: Record<string, unknown>) => void
  now?: () => number
  temporaryFolder?: string
  /** Whether any process has the folder open. Unknown counts as open. */
  inUse?: (folder: string) => Promise<boolean>
}

/** Does `lsof` find a process with a file open under the folder? Without `lsof` nothing is removed. */
function openByProcess(folder: string): Promise<boolean> {
  return new Promise(resolve => {
    execFile('lsof', ['-t', '+D', folder], { timeout: 30_000 }, (error, out) => {
      // `lsof` exits with 1 when it finds nothing open; any other failure counts as open.
      const code: unknown = (error as { code?: unknown } | null)?.code
      resolve(error === null ? out.trim() !== '' : code !== 1 || out.trim() !== '')
    })
  })
}

/** Clears leftovers once a day on an idle computer. The first run on a computer only reports. */
export class Housekeeping {
  private running: Promise<HousekeepingResult | undefined> | undefined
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
    return this.running ??= this.sweep().finally(() => { this.running = undefined })
  }

  private async sweep(): Promise<HousekeepingResult | undefined> {
    const now = this.now()
    const saved = readJson(this.file, {}) as { lastAt?: unknown; firstAt?: unknown; last?: { trashFiles?: unknown } }
    const lastAt = typeof saved.lastAt === 'number' ? saved.lastAt : undefined
    if (lastAt !== undefined && now - lastAt < DAY_MS) return
    if (this.options.busy()) return
    const dryRun = typeof saved.firstAt !== 'number'
    // An existing housekeeping schedule also previews the new trash pass once.
    const trashDryRun = dryRun || typeof saved.last?.trashFiles !== 'number'
    const result: HousekeepingResult = { dryRun, tempFolders: 0, worktrees: 0, branches: 0, proofImages: 0, tasks: 0, trashDryRun, trashFiles: 0 }
    const current = (): boolean => !this.options.busy()
    result.tempFolders = await this.temporaryFolders(now, dryRun, current)
    if (!current()) return
    for (const repo of new Set(this.options.repos())) {
      if (!current()) return
      result.worktrees += await this.worktrees(repo, dryRun)
      result.branches += await this.branches(repo, dryRun, current)
    }
    if (!current()) return
    result.trashFiles = await this.knowledgeTrash(now, trashDryRun, current)
    if (!current()) return
    result.proofImages = await this.proofImages(now, dryRun)
    if (this.options.tidy && current()) result.tasks = await this.options.tidy(now, dryRun)
    writeJson(this.file, { firstAt: typeof saved.firstAt === 'number' ? saved.firstAt : now, lastAt: now, last: { at: now, ...result } })
    const total = result.tempFolders + result.worktrees + result.branches + result.proofImages + result.tasks
    const leftovers = dryRun ? `Housekeeping would remove ${total} leftovers.` : `Housekeeping removed ${total} leftovers.`
    const trash = trashDryRun ? ` Would remove ${result.trashFiles} files from knowledge trash starting the next day.` : ` Removed ${result.trashFiles} files from knowledge trash.`
    this.options.log(dryRun ? 'housekeeping.reported' : 'housekeeping.swept', leftovers + trash, { ...result })
    return result
  }

  private async knowledgeTrash(now: number, dryRun: boolean, current: () => boolean): Promise<number> {
    const dir = join(this.options.dataDir, 'knowledge')
    if (!(await lstat(dir).catch(() => undefined))?.isDirectory()) return 0
    const cutoff = now - TRASH_RETENTION_MS
    let count = 0
    const visit = async (folder: string): Promise<void> => {
      if (!current() || !(await lstat(folder).catch(() => undefined))?.isDirectory()) return
      for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
        if (!current()) return
        const path = join(folder, entry.name)
        if (entry.isDirectory()) await visit(path)
        if (!entry.isFile()) continue
        // A rename into trash updates ctime even when it preserves mtime.
        const file = await lstat(path).catch(() => undefined)
        if (!file?.isFile() || Math.max(file.mtimeMs, file.ctimeMs) >= cutoff || !current()) continue
        if (dryRun || await unlink(path).then(() => true, () => false)) count += 1
      }
    }
    for (const folder of knowledgeTrashFolders(dir)) await visit(folder)
    return count
  }

  private async temporaryFolders(now: number, dryRun: boolean, current: () => boolean): Promise<number> {
    const root = this.options.temporaryFolder ?? tmpdir()
    const inUse = this.options.inUse ?? openByProcess
    let count = 0
    for (const name of await readdir(root).catch(() => [] as string[])) { // Silent: an unreadable temporary folder has nothing to sweep.
      if (!TEMPORARY.test(name) || !current()) continue
      const path = join(root, name)
      const entry = await lstat(path).catch(() => undefined) // Silent: a folder that vanished needs no sweep.
      if (!entry?.isDirectory() || now - entry.mtimeMs < DAY_MS || await inUse(path)) continue
      if (!dryRun) {
        if (!current()) continue
        const removed = await rm(path, { recursive: true, force: true }).then(() => true, () => false) // Silent: a folder that cannot be removed is tried again tomorrow.
        if (!removed) continue
      }
      count += 1
    }
    return count
  }

  /** Registered worktrees whose folder is gone. */
  private async worktrees(repo: string, dryRun: boolean): Promise<number> {
    const preview = await git(repo, ['worktree', 'prune', '--dry-run', '--verbose'])
    if (preview.code !== 0) return 0
    const count = (preview.stdout + '\n' + preview.stderr).split('\n').filter(line => line.startsWith('Removing ')).length
    if (!dryRun && count > 0) await git(repo, ['worktree', 'prune'])
    return count
  }

  /** Branches `perkos/*` already in main and checked out nowhere. */
  private async branches(repo: string, dryRun: boolean, current: () => boolean): Promise<number> {
    const listed = await git(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/perkos/'])
    if (listed.code !== 0) return 0
    let count = 0
    for (const branch of listed.stdout.split('\n').map(line => line.trim()).filter(Boolean)) {
      if (!current()) break
      if (this.options.keepBranch(branch)) continue
      if (dryRun) {
        const merged = await git(repo, ['merge-base', '--is-ancestor', `refs/heads/${branch}`, 'refs/heads/main'])
        const checkouts = await git(repo, ['worktree', 'list', '--porcelain', '-z'])
        if (merged.code === 0 && checkouts.code === 0 && !checkouts.stdout.split('\0').includes(`branch refs/heads/${branch}`)) count += 1
      } else if (await removeMergedTaskBranch(repo, branch, undefined, current) === 'removed') count += 1
    }
    return count
  }

  private async proofImages(now: number, dryRun: boolean): Promise<number> {
    const folder = join(this.options.dataDir, 'proof-images')
    let count = 0
    for (const id of this.options.expiredProofImages(now)) {
      if (!/^[a-f0-9]{64}$/.test(id)) continue
      const path = join(folder, `${id}.png`)
      if (!(await stat(path).catch(() => undefined))?.isFile()) continue // Silent: an image already gone needs no sweep.
      if (!dryRun) await rm(path, { force: true })
      count += 1
    }
    return count
  }
}
