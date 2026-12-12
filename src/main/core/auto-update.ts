import { type JournalEvent } from '../../shared/journal-events'
import type { Context } from '@deepseek-ai/cordis'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { access, rm, symlink, rename, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { promisify, stripVTControlCharacters } from 'node:util'
import { agentEnvironment } from './agent-env'
import { projectEnvironment } from './project-env'
import { githubRepo, trackGitMutation } from './git'
import { projectScope } from './board'
import { redact } from './log'
import { makeTempOnDiskOf, npmCacheEnvironment } from './run-temp'
import { readJson, writeJson } from './store'
import type { DatabaseBackup } from './update-backup'
import { parseBuildNumber } from '../../shared/build-version'
import type { ComputerVersion, IdleUpdateAnswer, Project, UpdateAnswer, UpdateRelease } from '../../shared/contract'
import { instanceLockPath } from '../instance-lock'
import { matchesUpdateRelease, readUpdateRelease, updateCommitPattern as fullOid } from '../../shared/update-release'

type UpdateDecision = Exclude<UpdateAnswer, 'unsupported' | 'no-answer'>
type UpdateRequest =
  | { idleOnly?: false; answer: (decision: UpdateDecision) => void; release?: UpdateRelease }
  | { idleOnly: true; answer: (decision: IdleUpdateAnswer) => void }

export const VERIFIED_MAIN_MERGE = 'verified-main-merge'
const approvalNotice = 'This main commit needs your approval.'

/** Read the selected merger's own evidence for this repository and commit. */
export function verifiedMergeTree(ctx: Pick<Context, 'projects' | 'oplog' | 'nodes'>, origin: string, commit: string, ownPeer: (id: string) => boolean): string | undefined {
  const repository = githubRepo(origin)?.toLowerCase()
  if (!repository || !fullOid.test(commit)) return
  const folderOrigin = createHash('sha256').update('github.com/' + repository).digest('hex')
  const self = ctx.nodes.self().id
  for (const project of ctx.projects.list()) {
    const merger = project.merger?.nodeId
    if (!merger || ctx.projects.folderOrigin(project.id) !== folderOrigin || (merger !== self && !ownPeer(merger))) continue
    const { evidence } = ctx.oplog.authored(projectScope(project.id), VERIFIED_MAIN_MERGE, commit, merger)
    const record = evidence as { repository?: unknown; commit?: unknown; tree?: unknown } | null | undefined
    if (record?.repository === repository && record.commit === commit && typeof record.tree === 'string' && fullOid.test(record.tree)) return record.tree
  }
}

export function updateEnabled(saved: boolean | undefined, nodeId: string, projects: readonly Pick<Project, 'merger'>[]): boolean {
  return saved ?? projects.some(project => project.merger?.nodeId === nodeId)
}

/**
 * What an update's commands start with. Not the build mode of the app that runs them: an install that takes it
 * for a production one leaves out Electron and the build tools the next step needs.
 */
export const updateEnvironment = (): NodeJS.ProcessEnv => Object.fromEntries(
  Object.entries(projectEnvironment()).filter(([key]) => !/^npm_/i.test(key) && key !== 'ELECTRON_RUN_AS_NODE'),
)
export const assertInstallScripts = (output: string): void => {
  if (/npm warn install-scripts|(?:scripts?.*(?:skipped|blocked|not allowed))|(?:skipped.*scripts?)/i.test(output)) {
    throw new Error(`Install scripts were skipped: ${output}`)
  }
}

const secretName = /(?:auth|credential|password|passwd|secret|token|api[_-]?key|private[_-]?key)/i

/** Redact before taking the tail so cutting a long command cannot expose part of a secret. */
export function updateOutputTail(output: string): string {
  let clean = stripVTControlCharacters(output).replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[redacted]')
    .replace(/(\b[a-z][\w+.-]*:\/\/)[^/\s]+@/gi, '$1[redacted]@')
  const secrets = Object.entries(process.env).flatMap(([key, value]) => secretName.test(key) && value && value.length >= 4 ? [value] : [])
  for (const secret of secrets.sort((a, b) => b.length - a.length)) clean = clean.replaceAll(secret, '[redacted]')
  return clean.trim().split('\n').slice(-12).map(line => {
    if (/\bnpm_[a-z0-9]{20,}\b|\bbasic\s+[a-z0-9+/=]{8,}|(?:auth(?:orization)?|credential|password|passwd|secret|token|api[_-]?key)\s*["']?\s*[:=]\s*\S+/i.test(line)) return '[redacted]'
    return String(redact(line))
  }).join('\n').slice(-960).trimStart()
}

const execute = promisify(execFile)
/** The npm cache for an update's install, asked of npm without the app's secrets. */
async function npmCacheFor(cwd: string, base: NodeJS.ProcessEnv): Promise<Record<string, string>> {
  const isolated = agentEnvironment(base)
  try { return await npmCacheEnvironment(cwd, isolated.env) }
  finally { isolated.dispose() }
}
export const runUpdateCommand = async (cwd: string, command: string, args: string[]): Promise<string> => {
  try {
    // npm keeps its downloads in the work folder's cache, so an update's install does not fill the internal disk.
    const base = updateEnvironment()
    const env = command === 'git' ? { ...base, GIT_NO_REPLACE_OBJECTS: '1' }
      : command === 'npm' ? { ...base, ...await npmCacheFor(cwd, base) } : base
    const run = () => execute(command, args, { cwd, timeout: 15 * 60_000, maxBuffer: 2 * 1024 * 1024, env })
    const result = command === 'git' ? await trackGitMutation(cwd, args, run) : await run()
    if (command === 'npm' && (args[0] === 'install' || args[0] === 'ci')) assertInstallScripts(result.stdout + '\n' + result.stderr)
    return result.stdout.trim()
  } catch (error) {
    const failure = error as Error & { stdout?: string; stderr?: string }
    const output = [failure.stdout?.trim(), failure.stderr?.trim()].filter(Boolean).join('\n')
    throw new Error(updateOutputTail(output || failure.message))
  }
}

/** Verify the exact source release against locally provisioned public keys. */
export async function verifyUpdateTag(root: string, target: string, signers: string): Promise<void> {
  if (!fullOid.test(target)) throw new Error('The update has no valid full commit ID.')
  try { await access(signers) }
  catch { throw new Error('Install the trusted update signers file before applying a release.') }
  const name = 'runtime-release-' + target
  const ref = 'refs/tags/' + name
  const git = (...args: string[]): Promise<string> => runUpdateCommand(root, 'git', args)
  try {
    await git('fetch', '--no-tags', 'origin', `${ref}:${ref}`)
    const tag = await git('rev-parse', '--verify', ref + '^{tag}')
    const contents = await git('cat-file', 'tag', tag)
    if (!contents.startsWith(`object ${target}\ntype commit\ntag ${name}\n`)) {
      throw new Error('Wrong release commit.')
    }
    await git('-c', 'gpg.openpgp.program=false', '-c', 'gpg.x509.program=false',
      '-c', 'gpg.ssh.program=ssh-keygen', '-c', `gpg.ssh.allowedSignersFile=${signers}`,
      '-c', 'gpg.minTrustLevel=fully', 'verify-tag', tag)
  } catch {
    throw new Error(`Release ${target.slice(0, 12)} needs a valid tag signed by a trusted update signer.`)
  }
}

export const settleMs = 10 * 60_000
const sparkyWaitLimitMs = 3 * 60_000
const settleResetLimitMs = 15 * 60_000
export const maxDelayMs = 45 * 60_000
export const drainMs = 15 * 60_000
export const retryMs = 30 * 60_000
export const defaultUpdateBatchMinutes = 60
const batchDrainMs = 5 * 60_000

export interface UpdateRelaunch {
  target: string
  waitedMs: number
  heldStarts: number
  heldReviews: number
  beganStarts: number
}

type UpdateResult = { outcome: 'succeeded'; target: string } | { outcome: 'failed'; target: string; error: string }

const UPDATE_RESULT_FILE = 'update-result.json'
const UPDATE_RECOVERY_FILE = 'update-recovery.json'
const UPDATE_LAUNCH_MARKER = 'launch-attempt'
const UPDATE_READY_MARKER = 'startup-confirmed.json'
const UPDATE_QUIT_MARKER = 'quit-confirmed.json'
type PreparedUpdate = { before: string; target: string; temporary: string; folders: string[] }
export type PendingUpdateWait = { before: string; target: string; since: number }

function updateRecoveryDirectory(dataDir: string, root: string, commit: string): string | undefined {
  const recovery = readJson(join(dataDir, UPDATE_RECOVERY_FILE), undefined) as { root?: unknown; target?: unknown; temporary?: unknown } | undefined
  if (recovery?.root === root && recovery.target === commit && typeof recovery.temporary === 'string' && isAbsolute(recovery.temporary)) return recovery.temporary
}

export function recordUpdateLaunch(dataDir: string, root: string, commit: string): void {
  const temporary = updateRecoveryDirectory(dataDir, root, commit)
  if (temporary === undefined) return
  try {
    // Existing watchdogs also wait for this empty file when an update is installed on Quit.
    writeFileSync(join(temporary, UPDATE_LAUNCH_MARKER), '', { flag: 'wx', mode: 0o600 })
  } catch (error) {
    // The backup may already have been removed, or an earlier launch marked it.
    if (!['ENOENT', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
  }
}

/** Confirm the updated desktop after core and the built renderer have started under this profile's lock. */
export function recordUpdateReady(dataDir: string, root: string, commit: string): (() => void) | undefined {
  const temporary = updateRecoveryDirectory(dataDir, root, commit)
  if (temporary === undefined) return
  const pid = process.pid
  const file = join(temporary, UPDATE_READY_MARKER)
  const quit = join(temporary, UPDATE_QUIT_MARKER)
  const lock = instanceLockPath(dataDir)
  const confirmation = JSON.stringify({ dataDir, root, target: commit, temporary, pid })
  const ownsProfile = () => readFileSync(lock, 'utf8') === String(pid)
  const write = (marker: string) => {
    // Write in the original backup folder. A stale descriptor must not recreate a removed backup.
    const staged = marker + '.' + pid + '.tmp'
    writeFileSync(staged, confirmation, { mode: 0o600, flush: true })
    renameSync(staged, marker)
  }
  try {
    if (!ownsProfile()) return
    // A later launch must preserve a confirmed Quit until the watchdog can read it.
    if (hasConfirmedUpdateQuit(file, quit, { dataDir, root, target: commit, temporary })) return
    write(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return
  }
  return () => {
    try {
      if (ownsProfile() && readFileSync(file, 'utf8') === confirmation) write(quit)
    } catch (error) {
      // The watchdog can retire the backup while the app is closing.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}

function hasConfirmedUpdateQuit(readyFile: string, quitFile: string, scope: { dataDir: string; root: string; target: string; temporary: string }): boolean {
  try {
    const text = readFileSync(readyFile, 'utf8')
    if (readFileSync(quitFile, 'utf8') !== text) return false
    const proof = JSON.parse(text) as Partial<typeof scope & { pid: number }> | null
    return proof?.dataDir === scope.dataDir && proof.root === scope.root && proof.target === scope.target && proof.temporary === scope.temporary
      && typeof proof.pid === 'number' && Number.isSafeInteger(proof.pid) && proof.pid > 0
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/** Source updates wait for their batch before reserving the computer for activation. */
export class AutoUpdate {
  readonly status: ComputerVersion & { lastUpdate?: UpdateResult }
  private readonly resultFile: string
  private readonly started = Date.now()
  private running = false
  private installing = false
  private readonly batchMs: number

  get draining(): boolean { return this.takingGap }
  get takingGap(): boolean { return this.gapAt !== undefined }
  get applying(): boolean { return this.installing }
  constructor(private readonly options: {
    batchMinutes?: number
    settleMs?: number
    maxDelayMs?: number
    drainMs?: number
    retryMs?: number
    updateWhenIdle?: boolean
    port: number
    recoveryLog: string
    root: string
    version: string
    enabled: boolean
    relaunched?: boolean
    freeBuilders?: () => number
    busy: () => boolean
    checkingMerges?: () => boolean
    canTakeGap?: () => boolean
    sparkyInUse?: () => boolean
    confirmSparkyRestart?: () => Promise<boolean>
    confirmCommit?: (commit: string) => Promise<boolean>
    verifyRelease: (commit: string) => Promise<void>
    verifiedTree?: (commit: string) => string | undefined
    releaseRepository?: string
    verifiedExternal?: (before: string, release: UpdateRelease) => Promise<boolean>
    blockingRuns?: () => string[]
    waitingSince?: Record<string, number>
    saveWaitingSince?: (waits: Record<string, number>) => void
    pendingWait?: PendingUpdateWait
    savePendingWait?: (pending: PendingUpdateWait | undefined) => void
    changed: () => void
    relaunch: (report: UpdateRelaunch) => void | Promise<void>
    backupDatabase?: (commit: string) => DatabaseBackup
    log?: (event: JournalEvent, data?: unknown) => void
    run?: typeof runUpdateCommand
  }) {
    const minutes = options.batchMinutes ?? defaultUpdateBatchMinutes
    this.batchMs = Number.isFinite(minutes) && minutes >= 0 && Number.isSafeInteger(minutes * 60_000)
      ? minutes * 60_000 : defaultUpdateBatchMinutes * 60_000
    for (const [target, since] of Object.entries(options.waitingSince ?? {})) if (Number.isFinite(since)) this.waitSince.set(target, since)
    this.pendingWait = options.pendingWait
    this.status = { version: options.version, updatesSupported: true, keepLatest: options.enabled, updateWhenIdle: options.updateWhenIdle === true }
    this.resultFile = join(dirname(options.recoveryLog), UPDATE_RESULT_FILE)
    try {
      const saved = readJson(this.resultFile, undefined) as Partial<UpdateResult> | undefined
      if (typeof saved?.target === 'string') {
        if (saved.outcome === 'succeeded') this.setResult({ outcome: 'succeeded', target: saved.target })
        else if (saved.outcome === 'failed' && typeof saved.error === 'string') {
          this.setResult({ outcome: 'failed', target: saved.target, error: saved.error })
          if (saved.target) this.status.updateTarget = saved.target.slice(0, 7)
        }
      }
    } catch (error) { options.log?.('update.step_failed', { step: 'read last update result', reason: updateOutputTail(String(error)) }) }
  }

  private setResult(result: UpdateResult): void {
    this.status.lastUpdate = result
    if (result.outcome === 'failed') {
      this.status.updateError = result.error
      if (fullOid.test(result.target)) this.status.updateFailedCommit = result.target
      else delete this.status.updateFailedCommit
    } else {
      delete this.status.updateError
      delete this.status.updateFailedCommit
    }
  }

  private saveResult(result: UpdateResult): void {
    this.setResult(result)
    try { writeJson(this.resultFile, result) }
    catch (error) { this.options.log?.('update.step_failed', { step: 'save last update result', reason: updateOutputTail(String(error)) }) }
  }

  private recordFailure(target: string, stage: string, error: unknown): void {
    this.failed = { target, at: Date.now() }
    this.manual = false
    const output = updateOutputTail(error instanceof Error ? error.message : String(error))
    const heading = `Update to ${target.slice(0, 7) || 'latest main'} failed at ${stage}`
    this.saveResult({ outcome: 'failed', target, error: output ? `${heading}\n${output}` : heading })
  }
  /**
   * True while an update waits for the computer to be free or is being put in
   * place. Looking for one does not count: it takes seconds and every board
   * change asks for it, so it must not turn the person's own actions away.
   */
  get updating(): boolean {
    return this.installing || (this.wantsUpdate && this.drainingAt !== undefined)
  }
  get holdingStarts(): boolean { return this.applying || this.takingGap }

  private target = ''
  private pendingSince = 0
  private pendingWait?: PendingUpdateWait
  private gapAt?: number
  private readonly heldMergeChecks = new Set<string>()
  private firstSeen = 0
  private lastSeen = 0
  private drainingAt?: number
  private retryAt = 0
  private manual = false
  private oneShot = false
  private approvedCommit?: string
  private selectedRelease?: UpdateRelease
  private awaitingApproval = false
  private sparkyRestartAccepted = false
  private sparkyWaitUntil?: number
  private preparing?: Promise<PreparedUpdate | undefined>
  private prepared?: PreparedUpdate
  private quitting = false

  private get wantsRestart(): boolean {
    return this.manual || this.oneShot || (this.status.keepLatest === true && this.status.updateWhenIdle === true)
  }

  private busy(): boolean {
    return this.options.busy() || this.options.checkingMerges?.() === true
  }

  private get wantsUpdate(): boolean {
    return this.status.keepLatest === true || this.oneShot
  }

  private startsAllowedLogged = false
  private readonly pendingLogged = new Set<string>()
  private readonly blockedLogged = new Set<string>()
  private drainLogged = false
  private readonly waitSince = new Map<string, number>()
  private readonly held = { starts: new Set<string>(), reviews: new Set<string>() }

  private waitForSparky(): boolean {
    if (this.options.sparkyInUse?.() !== true) return false
    if (this.selectedRelease !== undefined) return true
    if (this.sparkyRestartAccepted) return false
    const now = Date.now()
    // Keep the first deadline while following newer builds of the same pending update.
    this.sparkyWaitUntil ??= now + sparkyWaitLimitMs
    return now < this.sparkyWaitUntil
  }

  private settled(now: number): boolean {
    if (this.batchMs > 0) return now >= this.pendingSince + this.batchMs
    return now - this.lastSeen >= (this.options.settleMs ?? settleMs)
      || now - this.firstSeen >= (this.options.maxDelayMs ?? maxDelayMs)
  }

  private syncWaitStatus(): boolean {
    const previous = this.status.updateWaitReason
    delete this.status.updatePlannedAt
    if (!this.status.updatingTo) {
      delete this.status.updatePendingSince
      delete this.status.updateWaitReason
    } else {
      const now = Date.now()
      if (this.target) this.status.updatePendingSince = this.pendingWait?.since
      if (this.wantsRestart && !this.awaitingApproval && this.batchMs > 0 && !this.installing && !this.manual && this.drainingAt === undefined) {
        this.status.updatePlannedAt = Math.max(this.pendingSince + this.batchMs, this.retryAt)
      }
      const due = this.installing || this.drainingAt !== undefined || this.manual || this.retryAt > 0 || this.settled(now)
      if (this.installing) this.status.updateWaitReason = 'installing'
      else if (this.awaitingApproval) this.status.updateWaitReason = 'approval'
      else if (!this.wantsRestart) this.status.updateWaitReason = this.prepared ? 'ready' : this.failed?.target === this.target ? 'retry' : 'preparing'
      else if (due && this.waitForSparky()) this.status.updateWaitReason = 'sparky'
      else if (this.drainingAt === undefined && now < this.retryAt && this.busy()) this.status.updateWaitReason = 'retry'
      else if (this.drainingAt === undefined && !this.manual && !this.settled(now)) this.status.updateWaitReason = 'settling'
      else if (this.takingGap && this.options.checkingMerges?.()) this.status.updateWaitReason = 'merge gap'
      else if (this.options.checkingMerges?.()) this.status.updateWaitReason = 'merge check'
      else this.status.updateWaitReason = 'current work'
    }
    return previous !== this.status.updateWaitReason
  }

  private publishStatus(): void {
    this.syncWaitStatus()
    this.options.changed()
  }

  noteHeld(kind: keyof AutoUpdate['held'], taskId: string): void {
    if (kind === 'starts' ? this.holdingStarts : this.updating) this.held[kind].add(taskId)
  }

  /** Reserve the next boundary in the durable merge and review queues. */
  holdForGap(): boolean {
    if (this.takingGap) return true
    const now = Date.now()
    if (this.quitting || !this.wantsRestart || this.applying || !this.wantsUpdate || !this.status.updatingTo || this.status.updateBlocked || this.awaitingApproval
      || (this.failed?.target === this.target && now - this.failed.at < retryMs)
      || now < this.retryAt || !(this.manual || this.settled(now))
      || (!(this.batchMs > 0 && !this.manual) && !this.options.canTakeGap?.())
      || this.waitForSparky()) return false
    this.gapAt = now
    this.heldMergeChecks.clear()
    this.held.reviews.clear()
    this.drainingAt ??= now
    this.status.updateDraining = true
    delete this.status.updatePending
    this.publishStatus()
    return true
  }

  holdMergeCheck(taskId: string): void {
    if (!this.draining) return
    this.heldMergeChecks.add(taskId)
    if (this.status.mergeUpdateWaitSince === undefined) {
      this.status.mergeUpdateWaitSince = Date.now()
      this.publishStatus()
    }
  }

  private releaseDrain(): void {
    this.gapAt = undefined
    delete this.status.updateDraining
    delete this.status.mergeUpdateWaitSince
    this.heldMergeChecks.clear()
    this.drainingAt = undefined
    this.drainLogged = false
    this.held.starts.clear()
  }

  setEnabled(enabled: boolean): void {
    this.status.keepLatest = enabled
    if (!enabled && !this.oneShot) this.manual = false
    if (!enabled && !this.applying && !this.oneShot) {
      this.clearApprovalNotice()
      this.clearTarget()
      void this.discardPrepared()
      this.releaseDrain()
      this.retryAt = 0
      this.manual = false
      this.sparkyRestartAccepted = false
      delete this.status.updatingTo
      delete this.status.updatePending
    }
    this.publishStatus()
  }

  setUpdateWhenIdle(enabled: boolean): void {
    this.status.updateWhenIdle = enabled
    if (!this.wantsRestart && !this.applying) this.releaseDrain()
    this.publishStatus()
  }

  beginQuit(): void { this.quitting = true }

  async applyOnQuit(): Promise<void> {
    this.beginQuit()
    if (this.applying) await this.checking
    await this.preparing
    const prepared = this.prepared
    if (prepared && prepared.target === this.fetchedTarget && this.status.keepLatest && !this.awaitingApproval && await this.activate(prepared, true)) return
    await this.discardPrepared()
  }

  async updateNow(): Promise<void> {
    if (!this.status.keepLatest) return
    if (!this.sparkyRestartAccepted && this.options.sparkyInUse?.() === true) {
      if (!await this.options.confirmSparkyRestart?.() || !this.status.keepLatest) return
      this.sparkyRestartAccepted = true
    }
    if (this.applying) return
    await this.checking
    await this.check(true, true, true, undefined, this.options.confirmCommit)
  }

  /** Acknowledge the decision before building or restarting closes the link. */
  async requestUpdate(release?: UpdateRelease): Promise<UpdateDecision> {
    while (this.checking && !this.applying) await this.checking
    if (release !== undefined && !matchesUpdateRelease(this.status.updateRelease, release)) return 'unavailable'
    if (this.applying) return 'updating'
    return new Promise(resolve => {
      void this.check(true, true, true, { answer: resolve, ...(release === undefined ? {} : { release }) })
        .then(() => resolve('unavailable'), () => resolve('unavailable'))
    })
  }

  private idleUpdateBlocker(): string | undefined {
    const checkingMerges = this.options.checkingMerges?.()
    if (this.busy()) {
      const runs = [...new Set(this.options.blockingRuns?.() ?? [])]
      return runs.length ? `Waiting for ${runs.join(', ')}.`
        : checkingMerges ? 'Waiting for a merge check.' : 'Waiting for current work to finish.'
    }
    if (this.options.sparkyInUse?.()) return 'Waiting for Sparky’s chat.'
    return undefined
  }

  async requestIdleUpdate(): Promise<IdleUpdateAnswer> {
    for (;;) {
      if (this.applying) return { answer: 'updating' }
      const reason = this.idleUpdateBlocker()
      if (reason !== undefined) return { answer: 'busy', reason }
      if (this.checking === undefined) break
      await this.checking
    }
    return new Promise(resolve => {
      const unavailable = () => resolve({ answer: 'unavailable' })
      void this.check(true, true, true, { idleOnly: true, answer: resolve }).then(unavailable, unavailable)
    })
  }

  private deferUpdate(): void {
    if (this.drainingAt === undefined || this.installing) return
    this.options.log?.('update.deferred', { target: this.target, drainedMs: Date.now() - this.drainingAt })
    this.releaseDrain()
    this.manual = false
    this.sparkyRestartAccepted = false
    this.retryAt = Date.now() + (this.options.retryMs ?? (this.batchMs || retryMs))
    this.status.updatePending = true
    this.publishStatus()
  }

  /** Recheck after any in-flight look has finished reading the current work state. */
  async workFinished(mayCheck = () => true): Promise<void> {
    const waiting = () => this.wantsRestart && this.wantsUpdate && this.status.updatingTo !== undefined
    if (this.quitting || !waiting() || this.applying) return
    await this.checking
    if (waiting() && !this.applying && mayCheck() && !this.busy()) await this.check(true)
  }

  private clearTarget(): void {
    this.target = ''
    if (this.pendingWait) this.savePendingWait(undefined)
    this.sparkyWaitUntil = undefined
    this.startsAllowedLogged = false
    this.held.starts.clear()
    this.held.reviews.clear()
  }

  private savePendingWait(wait: PendingUpdateWait | undefined): void {
    this.pendingWait = wait
    try { this.options.savePendingWait?.(wait) }
    catch (error) { this.options.log?.('update.step_failed', { step: 'save pending update timing', reason: updateOutputTail(String(error)) }) }
  }

  private clearApprovalNotice(): void {
    this.awaitingApproval = false
    if (this.status.updateError !== approvalNotice) return
    const last = this.status.lastUpdate
    if (last?.outcome === 'failed') this.status.updateError = last.error
    else delete this.status.updateError
  }

  private checking?: Promise<void>
  private lastFetch = -Infinity
  private fetchedTarget = ''
  private fetchedMain?: string
  private failed?: { target: string; at: number }
  private lastStartedTarget?: string
  private lastCheckResult?: string

  private logCheck(result: { target?: string; reason?: string }): void {
    const key = JSON.stringify(result)
    if (key === this.lastCheckResult) return
    this.lastCheckResult = key
    this.options.log?.('update.check', result)
  }

  /** Hold builders for a reserved merge gap or installation. */
  async beforeWork(): Promise<boolean> {
    if (this.applying) return true
    if (!this.status.keepLatest) return false
    await this.check(true)
    return this.holdingStarts
  }

  async check(dispatch = false, forceFetch = false, requested = false, request?: UpdateRequest, confirmCommit?: (commit: string) => Promise<boolean>): Promise<void> {
    if (this.quitting) return
    if (!requested && !this.updating && this.options.relaunched && Date.now() - this.started < 3 * 60_000) return
    if (this.checking) return this.checking
    this.checking = Promise.resolve().then(() => this.performCheck(dispatch, forceFetch, requested, request, confirmCommit)).finally(() => {
      this.checking = undefined
      if (this.syncWaitStatus()) this.options.changed()
    })
    return this.checking
  }

  private async fetchOriginMain(git: (...args: string[]) => Promise<string>): Promise<string> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await git('fetch', 'origin')
      const remote = await git('ls-remote', '--symref', 'origin', 'HEAD')
      const branch = /^ref: refs\/heads\/(\S+)\s+HEAD/m.exec(remote)?.[1]
      const advertised = /^(\S+)\s+HEAD$/m.exec(remote)?.[1]
      if (branch === 'main' && advertised !== undefined) {
        const fetched = await git('rev-parse', 'refs/remotes/origin/main')
        if (fetched === advertised) return fetched
      }
      this.fetchedTarget = ''
      this.fetchedMain = undefined
      await this.discardPrepared()
      if (branch !== 'main') throw new Error('The origin default branch must be main')
      if (advertised === undefined) break
      // Main may advance between these two Git requests. Recheck the complete pair.
    }
    throw new Error('Origin main changed during fetch or was not fetched.')
  }

  private async performCheck(dispatch: boolean, forceFetch: boolean, requested: boolean, request?: UpdateRequest, confirmCommit?: (commit: string) => Promise<boolean>): Promise<void> {
    if (this.quitting || this.running || (!dispatch && Date.now() - this.started < 120_000)) return
    const answer = request?.idleOnly === true ? undefined : request?.answer
    const idleAnswer = request?.idleOnly === true ? request.answer : undefined
    const release = request?.idleOnly === true ? undefined : request?.release
    const wantsUpdate = () => idleAnswer !== undefined || this.wantsUpdate
    const now = Date.now()
    const batchedDrain = this.batchMs > 0 && !this.manual
    const drainLimit = this.options.drainMs ?? (batchedDrain ? batchDrainMs : drainMs)
    if (request === undefined && (batchedDrain || !this.takingGap) && this.drainingAt !== undefined && now - this.drainingAt >= drainLimit && this.busy()) {
      this.deferUpdate()
      return
    }
    if (idleAnswer === undefined) this.holdForGap()
    // A scheduled drain keeps its reserved target. A window approval or idle-only request checks upstream again.
    const fetchDue = idleAnswer !== undefined || release !== undefined || confirmCommit !== undefined
      || (!(batchedDrain && this.drainingAt !== undefined) && (forceFetch || Date.now() - this.lastFetch >= 60_000))
    if (!fetchDue && this.awaitingApproval) return
    if (!fetchDue && this.failed?.target === this.fetchedTarget && now - this.failed.at < 30 * 60_000) return
    if (!fetchDue && (!this.status.updatingTo || (!requested && !this.wantsRestart && (this.prepared || this.preparing)))) return
    if (!fetchDue && this.target) {
      if (!requested && this.drainingAt !== undefined && this.busy() && this.drainLogged) return
      if (this.drainingAt === undefined && !this.manual && !this.settled(now) && this.retryAt === 0) return
      if (this.drainingAt === undefined && now < this.retryAt && this.busy() && !this.manual) return
    }
    this.running = true
    const run = this.options.run ?? runUpdateCommand
    const git = (...args: string[]): Promise<string> => run(this.options.root, 'git', args)
    let stage = 'fetch'
    let target = ''
    let ready = false
    let waiting = false
    if (answer !== undefined && release === undefined) this.oneShot = true
    try {
      const blocked = !wantsUpdate() && release === undefined ? undefined : await git('branch', '--show-current') !== 'main' ? 'not on main' : await git('status', '--porcelain') !== '' ? 'uncommitted changes' : undefined
      if (blocked) {
        this.status.updateBlocked = blocked
        if (!this.blockedLogged.has(blocked)) {
          this.blockedLogged.add(blocked)
          this.options.log?.('update.blocked', { reason: blocked })
        }
        return
      }
      delete this.status.updateBlocked
      if (fetchDue) {
        this.lastFetch = Date.now()
        const fetched = await this.fetchOriginMain(git)
        this.fetchedTarget = fetched
        this.fetchedMain = fetched
        this.status.latestBuild = await git('rev-parse', '--is-shallow-repository') === 'false'
          ? parseBuildNumber(await git('rev-list', '--first-parent', '--count', fetched)) : undefined
      }
      if (!wantsUpdate() && !fetchDue) return
      target = this.fetchedTarget
      const before = await git('rev-parse', 'HEAD')
      if (target === before) {
        delete this.status.updateTarget
        delete this.status.updateRelease
      } else {
        this.status.updateTarget = target.slice(0, 7)
        const repository = this.options.releaseRepository
        if (repository !== undefined && fetchDue) {
          const currentOrigin = await git('remote', 'get-url', 'origin')
          const currentRepo = githubRepo(currentOrigin)?.toLowerCase()
          const candidate = readUpdateRelease({ repository, commit: target })
          if (currentRepo === repository && candidate !== undefined) this.status.updateRelease = candidate
          else delete this.status.updateRelease
        }
      }
      // Cancel a selection if main or its repository moves. Approval never follows a branch name.
      if (this.selectedRelease !== undefined && !matchesUpdateRelease(this.status.updateRelease, this.selectedRelease)) {
        if (this.approvedCommit === this.selectedRelease.commit) this.approvedCommit = undefined
        this.selectedRelease = undefined
        this.oneShot = false
        this.manual = false
        this.releaseDrain()
      }
      if (release !== undefined && !matchesUpdateRelease(this.status.updateRelease, release)) {
        waiting = true
        return
      }
      if (idleAnswer !== undefined) {
        const reason = this.idleUpdateBlocker()
        if (reason !== undefined) { idleAnswer({ answer: 'busy', reason }); return }
      }
      if ((!wantsUpdate() && release === undefined) || this.quitting) return
      if (idleAnswer === undefined && this.target !== target) this.manual = false
      if (this.prepared && this.prepared.target !== target) await this.discardPrepared()
      if (!requested && this.failed?.target === target && Date.now() - this.failed.at < retryMs) {
        waiting = true
        return
      }
      if (target === before) {
        this.logCheck({})
        this.clearApprovalNotice()
        this.clearTarget()
        this.retryAt = 0
        this.manual = false
        answer?.('up-to-date')
        idleAnswer?.({ answer: 'up-to-date' })
        delete this.status.updatingTo
        delete this.status.updatePending
        this.releaseDrain()
        return
      }
      if (target !== this.fetchedMain) throw new Error('Origin main changed during fetch or was not fetched.')
      stage = 'fast-forward pull'
      await git('merge-base', '--is-ancestor', before, target)
      if (release !== undefined) {
        this.selectedRelease = release
        this.oneShot = true
        this.options.log?.('update.approved', { target, repository: release.repository })
      }
      if (!wantsUpdate()) return
      if (idleAnswer === undefined && this.target !== target) {
        const keepDeadline = this.drainingAt !== undefined || (this.target !== '' && this.settled(now))
        if (!this.target) {
          this.pendingSince = now
          const commits = await git('log', '--first-parent', '--reverse', '--format=%ct', `${before}..${target}`)
          if (!this.wantsUpdate) return
          const oldest = Number(commits.split('\n')[0]) * 1000
          this.firstSeen = oldest > 0 ? Math.min(oldest, now) : now
        }
        const saved = this.pendingWait
        if (saved?.before !== before || saved.target !== target || !Number.isFinite(saved.since) || saved.since > now) {
          this.savePendingWait({ before, target, since: now })
        }
        this.target = target
        // Keep following main after the reset window closes without moving the settle deadline.
        if (!keepDeadline && now - this.pendingSince < settleResetLimitMs) this.lastSeen = now
        if (!this.pendingLogged.has(target)) {
          this.pendingLogged.add(target)
          this.options.log?.('update.pending', { target, waitedMs: now - this.firstSeen, restarted: this.pendingLogged.size === 1 && this.firstSeen < this.started })
        }
      }
      stage = 'verify main commit'
      const tree = this.approvedCommit === target ? undefined : this.options.verifiedTree?.(target)
      if (this.approvedCommit !== target && (tree === undefined || tree !== await git('rev-parse', target + '^{tree}'))) {
        const candidate = this.status.updateRelease
        const checkedExternally = release === undefined && candidate !== undefined
          && await this.options.verifiedExternal?.(before, candidate) === true
        const confirmed = release !== undefined || checkedExternally || (confirmCommit && fullOid.test(target) && await confirmCommit(target))
        if (!wantsUpdate()) return
        if (confirmed) this.approvedCommit = target
        else {
          this.releaseDrain()
          this.retryAt = 0
          this.manual = false
          this.oneShot = false
          this.sparkyRestartAccepted = false
          this.awaitingApproval = true
          this.status.updatingTo = this.status.updateTarget
          this.status.updateError = approvalNotice
          this.status.updatePending = true
          this.logCheck({ target, reason: 'waiting for commit approval' })
          waiting = true
          return
        }
      }
      this.clearApprovalNotice()
      this.logCheck({ target })
      if (this.lastStartedTarget !== target) {
        this.lastStartedTarget = target
        this.options.log?.('update.start', { target })
      }
      if (idleAnswer !== undefined) {
        const reason = this.idleUpdateBlocker()
        if (reason !== undefined) { idleAnswer({ answer: 'busy', reason }); return }
        this.status.updatingTo = target.slice(0, 7)
        delete this.status.updatePending
      } else {
        this.status.updatingTo = target.slice(0, 7)
        if (requested || (this.oneShot && this.retryAt === 0)) this.manual = true
        this.holdForGap()
        const due = this.drainingAt !== undefined || this.manual || this.retryAt > 0 || this.settled(now)
        waiting = true
        if (this.wantsRestart && due && this.waitForSparky()) {
          this.status.updatePending = true
          answer?.('after-runs')
          if (!dispatch && !this.manual && !this.oneShot) void this.prepare(before, target)
          return
        }
        const busy = this.busy()
        const mayDrainWhileBusy = this.status.updateWhenIdle === true || this.oneShot
        if (this.wantsRestart && this.drainingAt === undefined && due
          && (!busy || (mayDrainWhileBusy && (this.manual || (this.batchMs === 0 && now >= this.retryAt))))) {
          this.drainingAt = now
          delete this.status.updatePending
          this.publishStatus()
        }
        if (this.drainingAt !== undefined && !this.drainLogged) {
          this.drainLogged = true
          this.options.log?.('update.draining', { target, waitedMs: now - this.firstSeen })
        }
        this.status.updatePending = this.drainingAt === undefined ? true : undefined
        if (busy && !this.holdingStarts && !this.startsAllowedLogged) {
          this.startsAllowedLogged = true
          this.options.log?.('update.starts_allowed', { target, freeBuilders: this.options.freeBuilders?.() ?? 0 })
        }
        if (busy && !this.waitSince.has(target)) {
          this.waitSince.set(target, now)
          this.options.log?.('update.waiting', { target, blockingRuns: [...new Set(this.options.blockingRuns?.() ?? [])], since: now })
          try { this.options.saveWaitingSince?.(Object.fromEntries(this.waitSince)) }
          catch (error) { this.options.log?.('update.step_failed', { step: 'save wait timing', reason: String(error) }) }
        }
        if (this.drainingAt === undefined || busy) {
          answer?.('after-runs')
          if (!this.oneShot && (!dispatch || this.status.updateWhenIdle !== true)) void this.prepare(before, target)
          return
        }
      }
      waiting = false
      this.installing = true
      this.publishStatus()
      answer?.('updating')
      idleAnswer?.({ answer: 'updating' })
      const prepared = await this.prepare(before, target)
      if (prepared && !this.quitting && (idleAnswer !== undefined ? this.idleUpdateBlocker() === undefined : this.wantsRestart && !this.busy() && !this.waitForSparky())) {
        ready = await this.activate(prepared, false, idleAnswer !== undefined)
      } else if (prepared && !this.wantsUpdate) await this.discardPrepared()
    } catch (error) {
      const reason = updateOutputTail(String(error))
      if (stage === 'fetch') this.logCheck({ reason: reason.replace(/\s+/g, ' ').trim().slice(0, 240) })
      else this.options.log?.('update.step_failed', { step: stage, reason })
      if (stage !== 'fetch' || wantsUpdate()) this.recordFailure(target, stage, error)
    } finally {
      if (!ready && !waiting && (idleAnswer === undefined || this.installing)) {
        this.oneShot = false
        this.sparkyRestartAccepted = false
        if (this.prepared) this.status.updatePending = true
        else if (!this.failed?.target) {
          delete this.status.updatingTo
          delete this.status.updatePending
        }
        this.releaseDrain()
      }
      this.installing = this.running = ready
      this.publishStatus()
    }
  }

  private async discardPrepared(): Promise<void> {
    const prepared = this.prepared
    this.prepared = undefined
    // Silent: any leftover files are unreachable for activation once the preparation is cleared.
    if (prepared) await rm(prepared.temporary, { recursive: true, force: true }).catch(() => undefined)
  }

  private prepare(before: string, target: string): Promise<PreparedUpdate | undefined> {
    if (this.preparing) return this.preparing.then(result => {
      if (result?.target === target && result.before === before) return result
      if (!this.quitting && this.fetchedTarget === target && this.failed?.target !== target) return this.prepare(before, target)
    })
    if (this.prepared?.target === target && this.prepared.before === before) return Promise.resolve(this.prepared)
    this.preparing = this.buildUpdate(before, target).finally(() => {
      this.preparing = undefined
      this.publishStatus()
    })
    return this.preparing
  }

  private async buildUpdate(before: string, target: string): Promise<PreparedUpdate | undefined> {
    const run = this.options.run ?? runUpdateCommand
    const git = (...args: string[]): Promise<string> => run(this.options.root, 'git', args)
    let stage = 'prepare build'
    let temporary: string | undefined
    let prepared: PreparedUpdate | undefined
    try {
      await this.discardPrepared()
      stage = 'verify release signature'
      await this.options.verifyRelease(target)
      stage = 'prepare build'
      temporary = await makeTempOnDiskOf(this.options.root, 'perkos-update-')
      const checkout = join(temporary, 'checkout')
      await git('worktree', 'add', '--detach', checkout, before)
      stage = 'fast-forward pull'
      await run(checkout, 'git', ['pull', '--ff-only', this.options.root, target])
      if (await run(checkout, 'git', ['rev-parse', 'HEAD']) !== target) throw new Error('The update checkout does not contain the selected commit.')
      const changedLock = await git('diff', before, target, '--', 'package-lock.json') !== ''
      stage = 'npm install'
      if (changedLock) {
        try {
          assertInstallScripts(await run(checkout, 'npm', ['install']))
        } catch (error) {
          this.options.log?.('update.step_failed', { step: stage, reason: updateOutputTail(String(error)) })
          // npm install can rewrite the lockfile. Retry against the lockfile from the target checkout.
          stage = 'restore lockfile for npm ci'
          await run(checkout, 'git', ['restore', '--source=HEAD', '--', 'package-lock.json'])
          stage = 'npm ci'
          assertInstallScripts(await run(checkout, 'npm', ['ci']))
        }
        // Electron's package has no install script: a fresh install has no binary until its own installer fetches it.
        stage = 'install Electron'
        await run(checkout, 'node', ['node_modules/electron/install.js'])
      } else await symlink(join(this.options.root, 'node_modules'), join(checkout, 'node_modules'), 'dir')
      stage = 'npm run build'
      await run(checkout, 'npm', ['run', 'build'])
      stage = 'verify dependencies'
      await run(checkout, 'node', ['-e', `const fs = require('node:fs'); const path = require('node:path'); const binary = fs.readFileSync('node_modules/electron/path.txt', 'utf8').trim(); const executable = path.join('node_modules/electron/dist', binary); if (!binary || !fs.statSync(executable).isFile()) throw Error('Electron binary missing'); fs.accessSync(executable, fs.constants.X_OK); require('node-pty'); require('koffi');`])
      const folders = changedLock ? ['node_modules', 'out'] : ['out']
      for (const folder of folders) await rename(join(checkout, folder), join(temporary, 'prepared-' + folder))
      prepared = { before, target, temporary, folders }
    } catch (error) {
      this.options.log?.('update.step_failed', { step: stage, reason: updateOutputTail(String(error)) })
      if (this.fetchedTarget === target) this.recordFailure(target, stage, error)
      return
    } finally {
      if (temporary) {
        // Silent: the checkout may never have been created, and any verified artifacts have already been moved out of it.
        await git('worktree', 'remove', '--force', join(temporary, 'checkout')).catch(() => undefined)
        // Silent: cleanup of a failed build must preserve the preparation failure handled above.
        if (!prepared) await rm(temporary, { recursive: true, force: true }).catch(() => undefined)
      }
    }
    if ((!this.wantsUpdate && !this.installing) || this.fetchedTarget !== target) {
      // Silent: a canceled or superseded build is discarded here even if its temporary files remain.
      await rm(prepared.temporary, { recursive: true, force: true }).catch(() => undefined)
      return
    }
    this.failed = undefined
    return this.prepared = prepared
  }

  private async activate(prepared: PreparedUpdate, onQuit: boolean, idleOnly = false): Promise<boolean> {
    const { before, target, temporary, folders } = prepared
    const run = this.options.run ?? runUpdateCommand
    const git = (...args: string[]): Promise<string> => run(this.options.root, 'git', args)
    const canRestart = () => !this.quitting && (idleOnly ? this.idleUpdateBlocker() === undefined : this.wantsRestart && !this.busy() && !this.waitForSparky())
    let stage = 'activate checkout'
    let rollback: (() => Promise<void>) | undefined
    try {
      if (await git('branch', '--show-current') !== 'main' || await git('status', '--porcelain') !== '' || await git('rev-parse', 'HEAD') !== before
        || (!onQuit && !canRestart())) return false
      stage = 'back up database'
      const database = this.options.backupDatabase?.(before)
      stage = 'activate checkout'
      await git('merge', '--ff-only', target)
      stage = 'activate build'
      const swapped: string[] = []
      try {
        for (const folder of folders) {
          await rename(join(this.options.root, folder), join(temporary, folder))
          swapped.push(folder)
          await rename(join(temporary, 'prepared-' + folder), join(this.options.root, folder))
        }
      } catch (error) {
        for (const folder of swapped.reverse()) {
          await rm(join(this.options.root, folder), { recursive: true, force: true })
          await rename(join(temporary, folder), join(this.options.root, folder))
        }
        await git('reset', '--hard', before)
        throw error
      }
      rollback = async () => {
        for (const folder of [...swapped].reverse()) {
          await rm(join(this.options.root, folder), { recursive: true, force: true })
          await rename(join(temporary, folder), join(this.options.root, folder))
        }
        await git('reset', '--hard', before)
      }
      stage = 'start recovery watchdog'
      const watchdog = join(temporary, 'watchdog.cjs')
      await writeFile(watchdog, recoveryScript({ root: this.options.root, temporary, before, target, port: this.options.port, parent: process.pid, folders: swapped, logFile: this.options.recoveryLog, database, waitForLaunch: onQuit }))
      writeJson(join(dirname(this.options.recoveryLog), UPDATE_RECOVERY_FILE), { root: this.options.root, target, temporary })
      await run(this.options.root, 'node', ['-e', `const child = require('node:child_process').spawn(process.execPath, [${JSON.stringify(watchdog)}], { detached: true, stdio: 'ignore', env: process.env }); child.once('error', e => { throw e }); child.once('spawn', () => child.unref());`])
      stage = 'relaunch'
      // Work can start during the filesystem operations. Check again before restarting.
      while (!onQuit && !idleOnly && !this.quitting && this.wantsRestart && !canRestart()) {
        if (this.syncWaitStatus()) this.options.changed()
        await new Promise<void>(resolve => setTimeout(resolve, 1_000))
      }
      if (!onQuit && !canRestart()) {
        if (!this.quitting) { await rollback(); await this.discardPrepared(); return false }
        // A person already chose Quit. Wait for their next launch before starting the recovery timer.
        await writeFile(join(temporary, 'wait-for-launch'), '')
      }
      if (this.gapAt !== undefined) this.options.log?.('update.took_gap', {
        target, heldMergeChecks: this.heldMergeChecks.size, heldReviews: this.held.reviews.size,
        heldMs: Date.now() - this.gapAt,
      })
      this.saveResult({ outcome: 'succeeded', target })
      if (!onQuit && !this.quitting) await this.options.relaunch({
        target, waitedMs: Math.max(0, Date.now() - (this.waitSince.get(target) ?? Date.now())),
        heldStarts: this.held.starts.size, heldReviews: this.held.reviews.size, beganStarts: 0,
      })
      this.prepared = undefined
      return true
    } catch (error) {
      await rollback?.().catch(rollbackError => this.options.log?.('update.step_failed', { step: 'rollback', reason: updateOutputTail(String(rollbackError)) }))
      await this.discardPrepared()
      this.options.log?.('update.step_failed', { step: stage, reason: updateOutputTail(String(error)) })
      this.recordFailure(target, stage, error)
      return false
    }
  }
}

/** Runs outside Electron so quitting or a broken new binary cannot stop recovery. */
export function recoveryScript(config: { root: string; temporary: string; before: string; target?: string; port: number; parent: number; folders: string[]; logFile: string; database?: DatabaseBackup; waitForLaunch?: boolean }): string {
  return `
const { root, temporary, before, target, parent, folders, logFile, database, waitForLaunch } = ${JSON.stringify(config)};
const fs = require('node:fs/promises');
const { dirname, join } = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
  // Never mistake the old app's listening port for a successful restart.
  while (true) {
    try { await fs.access(temporary); } catch { return; }
    try { process.kill(parent, 0); } catch { break; }
    await sleep(250);
  }
  const dataDir = dirname(logFile);
  const lockFile = join(dataDir, 'runtime.pid');
  if (waitForLaunch || await fs.stat(join(temporary, 'wait-for-launch')).then(() => true, () => false)) {
    const marker = join(temporary, ${JSON.stringify(UPDATE_LAUNCH_MARKER)});
    while (true) {
      try { await fs.access(temporary); } catch { return; }
      if (await fs.access(marker).then(() => true, () => false)) break;
      await sleep(1000);
    }
  }
  const readyFile = join(temporary, ${JSON.stringify(UPDATE_READY_MARKER)});
  const quitFile = join(temporary, ${JSON.stringify(UPDATE_QUIT_MARKER)});
  const confirmed = async () => {
    try {
      const text = await fs.readFile(readyFile, 'utf8');
      const ready = JSON.parse(text);
      if (!target || ready?.dataDir !== dataDir || ready.root !== root || ready.target !== target || ready.temporary !== temporary
        || !Number.isSafeInteger(ready.pid) || ready.pid <= 0 || ready.pid === parent) return false;
      // Silent: A missing or unreadable Quit marker leaves the live profile lock as the startup check.
      if (await fs.readFile(quitFile, 'utf8').catch(() => undefined) === text) return true;
      if (await fs.readFile(lockFile, 'utf8') !== String(ready.pid)) return false;
      process.kill(ready.pid, 0);
      return await fs.readFile(lockFile, 'utf8') === String(ready.pid);
    } catch { return false; }
  };
  const retire = () => fs.rm(temporary, { recursive: true, force: true });
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    try { await fs.access(temporary); } catch { return; }
    if (await confirmed()) { await retire(); return; }
    await sleep(1000);
  }
  if (await confirmed()) { await retire(); return; }
  // Hold the same lock as the app while changing its checkout and database.
  try {
    const pid = Number(await fs.readFile(lockFile, 'utf8'));
    if (!Number.isSafeInteger(pid) || pid <= 0) return;
    try { process.kill(pid, 0); return; } catch (error) { if (error.code !== 'ESRCH') return; }
    await fs.unlink(lockFile);
  } catch (error) { if (error.code !== 'ENOENT') return; }
  try {
    await fs.writeFile(lockFile, String(process.pid), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code === 'EEXIST') return;
    throw error;
  }
  try {
    try { await fs.access(temporary); } catch { return; }
    // Quit can finish between the last probe and acquiring the now-free lock.
    if (await confirmed()) { await retire(); return; }
    if (target) {
      const resultFile = join(dataDir, ${JSON.stringify(UPDATE_RESULT_FILE)});
      const error = 'Update to ' + target.slice(0, 7) + ' failed at relaunch\\nApp did not confirm desktop startup within 90 seconds';
      try {
        await fs.writeFile(resultFile + '.tmp', JSON.stringify({ outcome: 'failed', target, error }), { mode: 0o600 });
        await fs.rename(resultFile + '.tmp', resultFile);
      } catch { /* Silent: a failed result write must not stop rollback, which logs its own result below. */ }
    }
    await fs.appendFile(logFile, JSON.stringify({ event: 'update.step_failed', step: 'relaunch', reason: 'App did not confirm desktop startup within 90 seconds' }) + '\\n');
    if (database) {
      const { file, snapshot, marker } = database;
      const discarded = join(dirname(snapshot), 'rolled-back-' + require('node:crypto').randomUUID() + '.db');
      const staged = file + '.restore';
      await fs.copyFile(snapshot, staged, require('node:fs').constants.COPYFILE_FICLONE);
      await fs.chmod(staged, 0o600);
      // Keep the failed database with its WAL for reading its last committed sequence numbers.
      await fs.link(file, discarded);
      for (const suffix of ['-wal', '-shm']) {
        try { await fs.rename(file + suffix, discarded + suffix); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      await fs.writeFile(marker + '.tmp', JSON.stringify({ discarded, before }), { mode: 0o600 });
      await fs.rename(marker + '.tmp', marker);
      await fs.rename(staged, file);
    }
    for (const folder of folders) {
      await fs.rm(join(root, folder), { recursive: true, force: true });
      await fs.rename(join(temporary, folder), join(root, folder));
    }
    execFileSync('git', ['reset', '--hard', before], { cwd: root });
    const restartFile = join(dataDir, 'update-window.json');
    // Silent: the restart note only spares a second relaunch; without it the app starts as after any restart.
    const restart = await fs.readFile(restartFile, 'utf8').then(JSON.parse).catch(() => ({}));
    await fs.writeFile(restartFile, JSON.stringify({ ...restart, relaunched: true })).catch(() => {});
  } finally {
    await fs.unlink(lockFile);
  }
  const child = spawn('npm', ['run', 'start'], { cwd: root, detached: true, stdio: 'ignore', env: { ...process.env, PERKOS_DATA_DIR: dataDir, ELECTRON_RUN_AS_NODE: undefined, ELECTRON_RENDERER_URL: undefined } });
  child.unref();
  await fs.rm(temporary, { recursive: true, force: true });
})().catch(async error => {
  process.exitCode = 1;
  await fs.appendFile(logFile, JSON.stringify({ event: 'update.step_failed', step: 'rollback', reason: String(error) }) + '\\n');
});
`
}
