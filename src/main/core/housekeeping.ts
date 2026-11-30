import { execFile } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { readdir, realpath, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { Project, Task } from '../../shared/contract'
import { leftover, wasMerged } from '../../shared/leftover'
import { proofImagesOf } from '../../shared/proof'
import { housekeepingBranches, housekeepingPrune, housekeepingRepository, removePublishedWorktree } from './git'
import type { Log } from './log'
import { removeRunTemp } from './run-temp'
import { githubPullRequests } from './ship'
import { readJson, writeJson } from './store'

const DAY_MS = 24 * 60 * 60_000
const TEMP = /^perkos-(?:update-|merge-|train-push-|base-recheck-|approved-merge-)/
const stateFile = (dataDir: string): string => join(dataDir, 'housekeeping.json')
const execute = promisify(execFile)

interface Preview {
  at: number
  text: string
}

function readState(dataDir: string): { preview?: Preview; last?: number } {
  const state = readJson(stateFile(dataDir), {}) as { preview?: Preview; last?: number } | null
  return state?.preview && Number.isFinite(state.preview.at) && typeof state.preview.text === 'string' ? state : {}
}

export function housekeepingPreview(dataDir: string): Preview | undefined {
  try { return readState(dataDir).preview }
  catch { return undefined } // The sweep journals state read failures.
}

interface HousekeepingOptions {
  dataDir: string
  applicationRepo?: string
  tempDir?: string
  projects: Pick<Context['projects'], 'task' | 'board'> & { list: () => readonly Pick<Project, 'id' | 'folder'>[] }
  log: Pick<Log, 'write' | 'error' | 'flush'>
  idle: () => boolean
  now?: () => number
  openTemps?: typeof openTemps
}

async function directories(path: string): Promise<string[]> {
  return (await readdir(path, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })).filter(entry => entry.isDirectory()).map(entry => entry.name)
}

/** One process snapshot for the whole temporary directory, including working directories and mapped files. */
async function openTemps(root: string): Promise<Set<string>> {
  const canonical = await realpath(root)
  const { stdout, stderr } = await execute(process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof', ['-nP', '-F0n'], {
    timeout: 20_000, maxBuffer: 64 * 1024 * 1024,
  })
  if (stderr || !stdout.startsWith('p')) throw new Error('Could not verify which temporary folders are open.')
  const open = new Set<string>()
  const prefixes = new Set([canonical + sep, resolve(root) + sep])
  for (const match of stdout.matchAll(/\0n(\/[^\0]+)\0/g)) {
    for (const prefix of prefixes) {
      if (match[1]!.startsWith(prefix)) open.add(match[1]!.slice(prefix.length).split(sep, 1)[0]!)
    }
  }
  return open
}

function oldTemp(path: string, now: number): boolean {
  const entry = lstatSync(path, { throwIfNoEntry: false })
  return entry?.isDirectory() === true && now - entry.mtimeMs >= DAY_MS
    && (process.getuid === undefined || process.getuid() === entry.uid)
}

function retiredImages(tasks: readonly Task[], now: number): Set<string> {
  const retired = new Set<string>()
  const kept = new Set<string>()
  for (const task of tasks) {
    const expired = task.status === 'Done' && now - (task.statusAt ?? task.updatedAt) > 30 * DAY_MS
    for (const { image } of proofImagesOf(task.proof)) {
      if (/^[a-f0-9]{64}$/.test(image.id)) (expired ? retired : kept).add(image.id)
    }
  }
  for (const id of kept) retired.delete(id)
  return retired
}

export class Housekeeping {
  private running?: Promise<void>
  private stopped = false

  constructor(private readonly options: HousekeepingOptions) {}

  start(): () => Promise<void> {
    void this.run()
    const timer = setInterval(() => { void this.run() }, 60_000)
    timer.unref()
    return async () => {
      this.stopped = true
      clearInterval(timer)
      await this.running
    }
  }

  run(): Promise<void> {
    return this.running ??= this.sweep().catch(error => this.failed('Run housekeeping', error))
      .finally(() => { this.running = undefined })
  }

  private readonly current = (): boolean => !this.stopped && this.options.idle()

  private failed(step: string, error: unknown): void {
    this.options.log.error('io.step', step, error, { expected: true })
  }

  private async sweep(): Promise<void> {
    const { dataDir, projects, log, applicationRepo } = this.options
    if (!this.current()) return
    const now = (this.options.now ?? Date.now)()
    const state = readState(dataDir)
    if (typeof state.last === 'number' && now - state.last < DAY_MS) return
    const dryRun = state.preview === undefined
    if (!dryRun && now - state.preview!.at < DAY_MS) return
    const counts = { taskFolders: 0, worktrees: 0, branches: 0, tempFolders: 0, proofImages: 0 }
    let interrupted = false
    const current = (): boolean => {
      if (!this.current()) interrupted = true
      return !interrupted
    }
    const repositories = new Set<string>()
    const boards = () => projects.list().flatMap(project => projects.board(project.id))
    for (const folder of [applicationRepo, ...projects.list().map(project => project.folder)]) {
      if (!folder) continue
      const repo = housekeepingRepository(folder)
      if (repo) repositories.add(repo)
    }

    const temporary = this.options.tempDir ?? tmpdir()
    const root = await realpath(dataDir)
    const taskRoot = join(root, 'worktrees')
    const imageRoot = join(root, 'proof-images')
    const planned = new Set<string>()
    try {
      const candidates = (await directories(temporary)).filter(name => TEMP.test(name) && oldTemp(join(temporary, name), now))
      if (candidates.length && current()) {
        const open = await (this.options.openTemps ?? openTemps)(temporary)
        for (const name of candidates) {
          if (!current()) return
          const path = join(temporary, name)
          if (!open.has(name) && oldTemp(path, now) && (dryRun || await removeRunTemp(path))) counts.tempFolders++
        }
      }
    } catch (error) { this.failed('Inspect temporary folders', error) }

    if (lstatSync(taskRoot, { throwIfNoEntry: false })?.isDirectory()) {
      for (const projectId of await directories(taskRoot)) {
        const parent = join(taskRoot, projectId)
        for (const taskId of await directories(parent)) {
          if (!current()) return
          const path = join(parent, taskId)
          try {
            const folder = lstatSync(path, { throwIfNoEntry: false })
            if (!folder?.isDirectory() || await realpath(path) !== path) continue
            const repo = housekeepingRepository(path, true)
            if (!repo) continue
            repositories.add(repo)
            const task = projects.task(taskId)
            const eligible = (): boolean => {
              if (!current()) return false
              const latest = projects.task(taskId)
              return latest?.updatedAt === task?.updatedAt && latest?.projectId === task?.projectId
                && (latest === undefined || latest.projectId === projectId)
                && leftover(latest, now, folder.mtimeMs) !== 'keep'
                && housekeepingRepository(path, true) === repo
            }
            if (!eligible()) continue
            // GitHub may have squash-merged a task whose checkout is not an ancestor of main.
            // Silent: If the lookup fails, cleanup still requires Git to verify the checkout is merged into main.
            const pr = task?.pr && wasMerged(task) ? await githubPullRequests.view(repo, task.pr).catch(() => undefined) : undefined
            const removed = await removePublishedWorktree({
              repoPath: repo, worktreePath: path, mainOnly: true, dryRun, current: eligible,
              mergedHead: pr?.state === 'MERGED' ? pr.headRefOid : undefined,
            })
            if (removed) {
              counts.taskFolders++
              if (dryRun) planned.add(path)
            }
          } catch (error) { this.failed('Inspect task folder', error) }
        }
      }
    }
    for (const repo of repositories) {
      if (!current()) return
      try {
        const pruned = await housekeepingPrune(repo, dryRun, current)
        counts.worktrees += pruned.length
        if (dryRun) for (const path of pruned) planned.add(path)
      }
      catch (error) { this.failed('Prune missing worktrees', error) }
      try {
        counts.branches += await housekeepingBranches(repo, dryRun, planned, branch =>
          current() && (branch === undefined || boards().every(task => task.branch !== branch || leftover(task, now) !== 'keep')))
      } catch (error) { this.failed('Remove merged task branches', error) }
    }
    if (current() && lstatSync(imageRoot, { throwIfNoEntry: false })?.isDirectory()) {
      // Proof images are content-addressed and may be shared by several tasks.
      for (const id of retiredImages(boards(), now)) {
        if (!current()) return
        const path = join(imageRoot, id + '.png')
        try {
          if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue
          if (!dryRun) await unlink(path)
          counts.proofImages++
        } catch (error) { this.failed('Remove expired proof image', error) }
      }
    }
    if (!current()) return
    const items = `${counts.taskFolders} task folders, ${counts.worktrees} missing worktrees, ${counts.branches} merged branches, ${counts.tempFolders} temporary folders, and ${counts.proofImages} proof images`
    const msg = dryRun ? `Housekeeping preview: would remove ${items}.`
      : `Housekeeping removed ${items}.`
    log.write('info', dryRun ? 'housekeeping.preview' : 'housekeeping.swept', { msg, data: counts })
    log.flush()
    writeJson(stateFile(dataDir), { preview: state.preview ?? { at: now, text: msg }, last: now })
  }
}
