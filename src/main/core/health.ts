/**
 * The `health` service: Sparky notices when the same failure keeps coming
 * back on this computer, which no single task shows.
 *
 * It watches this computer's event log. When one cause crosses its limit in
 * its window (such as the same untouched test failing in checks of 3 tasks
 * within a day), Sparky reports the cause once in the project. In a project
 * whose repository is this app's own, it adds a board
 * task with the evidence, so the agents fix the app and every computer gets
 * the fix with its next update. Every report is also kept on this computer
 * under `health/reports.jsonl`, without secrets or file contents.
 *
 * It also keeps this computer's crashes, journaled as `crash.*`, under
 * `health/crashes.jsonl`, for the crash list of the Health view.
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { readdir, realpath, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import type { BoardPass } from './projects'
import { agentWorkRoot, folderContains } from './git'
import { setTimeout as delay } from 'node:timers/promises'
import { type Context, Service } from '@deepseek-ai/cordis'
import { watchdogEnabled, setWatchdogEnabled } from '../watchdog'
import { isJournalEvent } from '../../shared/journal-events'
import { ERROR_EVENT } from '../../shared/error-codes'
import type { ComputerVersion, CoordinationAction, DiskAlert, HealthComputer, HealthCrash, HealthDay, HealthError, HealthProblem, HealthReport, NodeDiskReading, NodeView, Project, Task } from '../../shared/contract'
import { buildNumber, formatBuildVersion, latestKnownBuild, updateWaitLine } from '../../shared/build-version'
import { proposeReviewer } from '../../shared/propose-reviewer'
import { reviewBusiness, supportsReview, waitingForReviewer } from '../../shared/review'
import { reviewExit } from '../../shared/review-exits'
import { AppMemoryWatch, computerProblems, cpuWindow, diskAlert } from '../../shared/computer-watch'
import { sparkyChatId } from '../../shared/chats'
import { electRouter, hasFreshRouterStatus, routerPredecessors, type RouterStatus } from '../../shared/routing'
import { BY_ITSELF } from '../../shared/initiator'
import type { NodeLoad, NodeLoadSample } from '../../shared/contract'
import { type RepairStep, repairStepOf, selfRepairTotals } from '../../shared/self-repair'
import type {} from '../plugins/node-load/sampler'
import type { IncomingComputer } from '../remote'
import { readRouterStatus } from '../plugins/router/look'
import { updateOutputTail } from './auto-update'
import { readHousekeepingReport } from './housekeeping-report'
import { projectScope, scopeProject, TASK } from './board'
import type { LogEntry } from './log'
import { mainThreadWarnings } from './main-thread'
import type {} from './coordinator'
import type {} from './nodes'
import type {} from './oplog'
import type {} from './projects'
import type {} from './roster'
import type {} from './work'
import type {} from './runtimes'
import { localRuntimeAccess, projectBuilders } from './runtime'
import { UPDATE_RESTORED } from './update-restore'
import { isMainTestResult, MAIN_TEST_CALL, type MainTestResult } from './main-test-call'
import { roomierWorkDisk } from './work-folder'

declare module '@deepseek-ai/cordis' {
  interface Events {
    'health/disk'(alerts: DiskAlert[]): void
  }
  interface Context {
    health: Health
  }
}

export interface HealthConfig {
  dataDir: string
  incomingComputers?: () => IncomingComputer[]
  /** The window failures are counted in, in milliseconds. */
  windowMs?: number
  /** How often to settle notices whose cause stopped, in milliseconds; 0 only when asked (tests). */
  everyMs?: number
}

const RECORD = 'health'
const COMPUTER_WARNINGS = new Set(['update-failed', 'update-off', 'update-overdue', 'low-disk', 'app-memory'])

function updateProblem(computer: ComputerVersion & { name: string }, latest: number, newer: boolean, now: number) {
  const installed = buildNumber(computer.version)
  if (computer.keepLatest === false && (newer || (installed !== undefined && installed < latest))) {
    return { rule: 'update-off', text: `${computer.name} is behind main because updates are turned off.` }
  }
  if (computer.updatingTo && computer.updatePendingSince !== undefined && now - computer.updatePendingSince > 86_400_000) {
    const reason = (computer.updateWaitReason === 'retry' ? computer.updateError?.split('\n', 1)[0] : undefined)
      ?? updateWaitLine({ ...computer, updatePendingSince: undefined, updatePlannedAt: undefined }, now) ?? 'Waiting to restart'
    return { rule: 'update-overdue', text: `${computer.name} has had an update waiting for more than a day. ${reason.replace(/\.$/, '')}.` }
  }
}
const ROUTER_OFFLINE = 'router-offline'
const ROUTER_TAKEOVER = 'router-takeover'
export const ROUTER_TAKEOVER_NOTICE_PREFIX = `${ROUTER_TAKEOVER}:`
const ROUTER_HANDBACK = 'router-handback'
const MERGER_TAKEOVER = 'merger-takeover'
const ROLE_CHANGES = new Set([ROUTER_TAKEOVER, ROUTER_HANDBACK, MERGER_TAKEOVER])
const ROUTER_OFFLINE_MS = 5 * 60_000
const REVIEWER_PROPOSED = 'reviewer_proposed'
const REVIEWER_CAUSE = 'no reviewer reachable'
const REVIEWER_PROPOSAL_MS = 10 * 60_000
/** How often a cause that keeps happening after it was told is noted again. */
const STILL_MS = 10 * 60_000
const DAY_MS = 24 * 60 * 60_000
/** This computer's crashes, one line each, under `health/`. */
const CRASHES = 'crashes.jsonl'
const CRASHES_KEPT = 2000
const CRASH_DAYS = 30
const CRASH_KINDS: ReadonlyArray<HealthCrash['kind']> = ['window_gone', 'child_gone', 'main_error', 'hung', 'ended', 'gave_up']
/** How much of the journal a saved report holds. */
const REPORT_DAYS = 7
const REPORT_LINES = 20_000

function reachableForRouting(projectId: string, id: string, linked: ReadonlyMap<string, NodeView>, statuses: Record<string, RouterStatus | undefined>, now: number): boolean {
  const status = statuses[id]
  return linked.get(id)?.state === 'online' && hasFreshRouterStatus(status, id, now) && Object.hasOwn(status.projects, projectId)
}

function cleanUpdateError<T extends ComputerVersion>(computer: T): T {
  if (computer.updateWaitReason === 'approval') return { ...computer, updateError: undefined }
  if (typeof computer.updateError !== 'string') return computer
  const [heading = '', ...lines] = computer.updateError.split(/\r?\n/)
  // Older computers can still send output that has not been cleaned.
  return { ...computer, updateError: [updateOutputTail(heading), updateOutputTail(lines.join('\n'))].filter(Boolean).join('\n') }
}

function updateSummary(computer: ComputerVersion & { lastUpdate?: unknown }): string {
  if (computer.updateError) return computer.updateError.split('\n', 1)[0]!
  const result = computer.lastUpdate
  if (typeof result === 'object' && result !== null && 'outcome' in result && result.outcome === 'succeeded'
    && 'target' in result && typeof result.target === 'string') return `Update to ${updateOutputTail(result.target).slice(0, 7)} succeeded`
  return 'No update result reported'
}

/** Read the active labels already exposed by the desktop's navigation and project tabs. */
async function openDesktopView(): Promise<string | undefined> {
  const { BrowserWindow } = await import('electron')
  const windows = BrowserWindow.getAllWindows()
  const window = BrowserWindow.getFocusedWindow() ?? windows.find(each => each.isVisible()) ?? windows[0]
  if (window === undefined || window.isDestroyed()) return undefined
  const contents = window.webContents
  if (contents.isLoadingMainFrame() || contents.isCrashed()) return undefined
  const view: unknown = await contents.executeJavaScriptInIsolatedWorld(1001, [{ code: `(() => {
    if (!document.querySelector('.app')) return undefined
    const selectors = [
      'main.project-settings:not([hidden]) h1',
      'main.board:not([inert]) .desk-chat-switch button[aria-pressed="true"]',
      'main.board:not([inert]) .desk-center-tabs [aria-selected="true"]',
      'main nav[aria-label="Activity sections"] [aria-current="page"]',
      'main.settings h1',
    ]
    for (const selector of selectors) {
      const label = document.querySelector(selector)?.textContent?.trim()
      if (label) return label
    }
    if (document.querySelector('main.board:not([inert])')) return 'Board'
    if (document.querySelector('main.remote-project-chat')) return 'Remote project chat'
    if (document.querySelector('main.node-chat')) return 'Chat on a linked computer'
    return document.querySelector('#app-sidebar .rail-tab[aria-current="page"] > span')?.textContent?.trim()
  })()` }])
  return typeof view === 'string' && view.length > 0 ? view.slice(0, 80) : undefined
}

interface CrashRecord { id: string; at: string; kind: HealthCrash['kind']; cause: string; text: string; version: string; commit: string }

/** One kind of repeated failure and when it is worth a word. */
interface Rule {
  id: string
  /** The causes in this entry, if any. */
  cause(entry: LogEntry): string | string[] | undefined
  windowMs?: number
  /** How many entries, or different tasks, in the window. */
  limit: number
  /** Count different tasks instead of entries. */
  perTask?: boolean
  /** What the person reads. */
  text(computer: string, cause: string, count: number): string
  /** The same without the count, for the Health view: what happened, and what to do about it. */
  line(computer: string, cause: string): string
  fix(cause: string): string
  /** Whether it is a problem in the app worth a task in its own project. */
  appTask: boolean
}

/** Causes that pass by themselves and that Sparky moves on its own. */
const PASSING = /timed out|cancelled|stopped|interrupted|before the deadline|No reachable reviewer|Available reviewers cannot guarantee/i

function reasonOf(entry: LogEntry): string {
  const data = entry.data as Record<string, unknown> | null
  const reason = typeof data?.['reason'] === 'string' ? data['reason'] : entry.msg ?? ''
  return reason.trim()
}

/** The same failure with different numbers, ids or names is one cause. */
export function causeOf(reason: string, unknownCause?: string): string {
  const exit = reviewExit(reason)
  if (exit.reason !== 'unknown' && exit.reason !== 'nothing') return exit.reason
  return unknownCause ?? reason.replace(/\b[0-9a-f]{7,40}\b/gi, '#').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 160)
}

interface Failure {
  at: number
  taskId?: string
  check?: LogEntry
}

const MANY_TESTS = 'many test files failed at once'
const MAIN_CHECK_UNAVAILABLE = 'The check on main could not run on another available computer.'
const FIX_FLAKY = "First decide whether the test failed by mistake: read the output of the Tests check of each of those tasks. If each failure was the test doing its job on that task's own change, say so in the result with the file and line of each case, change nothing and hand the task in. Otherwise find why the test depends on timing, on load or on other tests, and fix the test or the code."

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item !== '') : []
}

export const RULES: readonly Rule[] = [
  {
    id: 'no-reviewer',
    cause: () => undefined, // Retain the wording for records from older versions.
    limit: 20,
    text: (computer, _cause, count) => `${computer} found no reviewer it could reach ${count} times in the last hour, so its tasks wait in Review. Link it to a computer that has a reviewer agent, add a reviewer agent on it, or change what a reviewer there runs on to something that can review.`,
    line: computer => `${computer} kept finding no reviewer it could reach, so its tasks waited in Review.`,
    fix: () => 'Link it to a computer that has a reviewer agent, add a reviewer agent on it, or change what a reviewer there runs on to something that can review.',
    appTask: false,
  },
  {
    id: 'signed-out',
    cause: entry => {
      if (entry.event !== 'review.failed' && entry.event !== 'review.not_started') return undefined
      return /^Sign in to (.+?) to use your plan/.exec(reasonOf(entry))?.[1]
    },
    limit: 3,
    text: (computer, vendor, count) => `Reviews on ${computer} failed ${count} times in the last hour because ${vendor} read as signed out. Open Settings, Models, and press Test connection for ${vendor}; sign in again if it fails.`,
    line: (computer, vendor) => `Reviews on ${computer} kept failing because ${vendor} read as signed out.`,
    fix: vendor => `On that computer, open Settings, Models, and press Test connection for ${vendor}; sign in again if it fails.`,
    appTask: true,
  },
  {
    id: 'repeated',
    cause: entry => {
      if (entry.event !== 'review.failed' || entry.taskId === null || entry.taskId === undefined) return undefined
      const reason = reasonOf(entry)
      return reason === '' || PASSING.test(reason) || /^Sign in to /.test(reason) ? undefined : causeOf(reason)
    },
    limit: 3,
    perTask: true,
    text: (computer, cause, count) => `The same failure stopped reviews of ${count} different tasks on ${computer} in the last hour: ${cause}`,
    line: (computer, cause) => `The same failure stopped reviews of several tasks on ${computer}: ${cause.replace(/^Waiting for you:\s*/i, '')}`,
    fix: () => 'Read the notes on those tasks. When it is a fault of the app, updating that computer may already have fixed it.',
    appTask: true,
  },
  {
    id: 'looping',
    cause: entry => entry.event === 'review.failed' && entry.taskId && reasonOf(entry) !== '' ? causeOf(reasonOf(entry)) : undefined,
    limit: 20,
    text: (computer, cause, count) => `One task on ${computer} failed review ${count} times in the last hour: ${cause}`,
    line: (computer, cause) => `One task on ${computer} kept failing review: ${cause}`,
    fix: () => 'Read the task notes and fix the cause of the review loop.',
    appTask: true,
  },
  {
    id: 'flaky-test',
    cause: entry => {
      if (entry.event !== 'check.finished' || !entry.taskId) return undefined
      const data = entry.data as Record<string, unknown> | null
      if (data?.['status'] !== 'failed') return undefined
      const own = new Set(strings(data['ownFailedFiles']))
      const untouched = [...new Set(strings(data['untouchedFailedFiles']))].filter(file => !own.has(file))
      return untouched.length > 10 ? MANY_TESTS : untouched
    },
    limit: 3,
    perTask: true,
    windowMs: DAY_MS,
    text: (computer, cause, count) => `Checks on ${computer} failed in ${count} different tasks in the last 24 hours: ${cause}.`,
    line: (computer, cause) => `Checks on ${computer} kept failing on untouched tests: ${cause}.`,
    fix: cause => cause === MANY_TESTS ? 'Investigate why the check folder fails across many test files.' : FIX_FLAKY,
    appTask: true,
  },
]

export class Health extends Service {
  static readonly inject = ['projects', 'oplog', 'nodes']

  private readonly seen = new Map<string, Failure[]>()
  private readonly checkingMain = new Set<string>()
  /** Since when this computer has been watching: a quiet shorter than one window proves nothing. */
  private since = Date.now()
  private restored?: LogEntry
  private readonly answering = new Map<string, number>()
  private readonly routerAnswers = new Map<string, { since: number; lastAnsweredAt?: number }>()
  private readonly appMemory = new AppMemoryWatch()
  private readonly disks = new Map<string, DiskAlert>()
  private readingMemoryView = false
  private watching = false
  readonly ready: Promise<void>

  diskAlerts(): DiskAlert[] {
    return [...this.disks.values()]
  }

  observeDisk(node: { id: string; name: string }, disk: NodeDiskReading): void {
    if (disk.diskFreeBytes === undefined || !Number.isFinite(disk.diskFreeBytes) || disk.diskFreeBytes < 0) return
    const previous = this.disks.get(node.id)
    const alert = diskAlert(node, disk)
    if (alert?.text === previous?.text) return
    if (alert === undefined) this.disks.delete(node.id)
    else this.disks.set(node.id, alert)
    this.ctx.emit('health/disk', this.diskAlerts())
  }

  constructor(ctx: Context, private readonly config: HealthConfig) {
    super(ctx, 'health')
    ctx.on('nodes/changed', nodes => {
      for (const id of this.answering.keys()) if (!nodes.some(node => node.id === id && node.state === 'online')) this.answering.delete(id)
    })
    ctx.on('oplog/changed', (scope, touched) => {
      if (!touched?.some(change => ROLE_CHANGES.has(change.entity))) return
      const projectId = scopeProject(scope)
      if (projectId === undefined || ctx.projects.project(projectId) === undefined) return
      const ids = new Set(touched.filter(change => ROLE_CHANGES.has(change.entity)).map(change => `${change.entity}\n${change.entityId}`))
      for (const each of ids) {
        const [entity, id] = each.split('\n') as [string, string]
        this.postRouterTakeover(projectId, id, entity)
      }
    })
    for (const project of ctx.projects.list()) {
      const takeover = ctx.projects.routerTakeover(project.id)
      if (takeover !== undefined) this.postRouterTakeover(project.id, takeover.id)
      const handback = ctx.projects.routerHandback(project.id)
      if (handback !== undefined) this.postRouterTakeover(project.id, handback.id, ROUTER_HANDBACK)
      const merging = ctx.projects.mergerTakeover(project.id)
      if (merging !== undefined) this.postRouterTakeover(project.id, merging.id, MERGER_TAKEOVER)
    }
    const pending: LogEntry[] = []
    let replaying = true
    this.ready = this.remember().catch((error: unknown) => { ctx.get('log')?.error('io.step', 'health.ts remember', error) }).then(() => {
      replaying = false
      for (const entry of pending) {
        try { this.note(entry) } catch { /* Watching must never interrupt work. */ }
      }
    })
    ctx.on('log/entry', entry => {
      if (entry.event === 'node.load') {
        // Memory streaks start afresh with this app process.
        const load = entry.data as { main?: { rssMb?: number }; window?: { memoryMb?: number } | null } | null
        this.appMemory.observe(Date.parse(entry.ts), { main: load?.main?.rssMb, window: load?.window?.memoryMb })
        return
      }
      if (replaying) pending.push(entry)
      else {
        try { this.note(entry) } catch { /* Watching must never interrupt work. */ }
      }
    })
    const every = config.everyMs ?? 5 * 60_000
    if (every > 0) {
      const timer = setInterval(() => { try { this.settle() } catch { /* Watching must never interrupt work. */ } }, every)
      timer.unref?.()
      ctx.effect(() => () => clearInterval(timer))
    }
    if (config.everyMs !== 0) {
      const timer = setInterval(() => { void this.watchComputers().catch((error: unknown) => { ctx.get('log')?.error('io.step', 'health.ts watchComputers', error, { expected: true }) }) }, 60_000)
      timer.unref?.()
      ctx.effect(() => () => clearInterval(timer))
    }
    const disk = ctx.get('nodeLoad')?.diskReading
    if (disk !== undefined) this.observeDisk(ctx.nodes.self(), disk)
  }

  /** A silent computer cannot write its own failure, so check links as well as local samples. */
  async watchComputers(now = Date.now()): Promise<void> {
    if (this.watching) return
    this.watching = true
    try {
      await this.ready
      await this.ctx.projects.batchBoardChanges(() => this.checkComputers(now))
    } finally { this.watching = false }
  }

  private async checkComputers(now: number): Promise<void> {
    const snapshot = this.ctx.projects.boardSnapshot()
    const over = (rule: string, cause: string, nodeId?: string, answer?: string) => this.over(rule, cause, nodeId, answer, snapshot)
    this.watchReviewers(now, snapshot)
    const self = cleanUpdateError(this.ctx.nodes.self())
    const nodes = this.ctx.nodes.list().map(cleanUpdateError)
    const entries = [...snapshot.values()]
    const boards = entries.map(({ tasks }) => tasks)
    const newer = nodes.some(node => Date.parse(node.versionDate ?? '') > Date.parse(self.versionDate ?? ''))
    const samples: Record<string, NodeLoadSample[]> = { [self.id]: this.ctx.get('nodeLoad')?.read().series ?? [] }
    const memory = this.appMemory.read(now)
    const [, , view] = await Promise.all([
      this.watchRouters(snapshot, nodes, now),
      Promise.allSettled(nodes.filter(node => node.state === 'online').map(async node => {
        const load = await this.ctx.nodes.call(node.id, 'nodes.load', [], BY_ITSELF) as NodeLoad
        samples[node.id] = load.series
      })),
      memory.warnings.length === 0 ? undefined : this.readMemoryView(),
    ])
    const computers = [self, ...nodes]
    for (const problem of computerProblems(self, nodes, boards, samples, now, memory.warnings, view)) {
      if (problem.kind === 'behind' && problem.cause === 'off') continue
      let text = problem.text
      if (problem.kind === 'update-failed') {
        const output = computers.find(node => node.id === problem.nodeId)?.updateError?.split('\n').slice(1).join('\n')
        const versions = computers.map(node => `- ${node.name} · ${formatBuildVersion(node.version)} · ${updateSummary(node)}`).sort()
        text = [text, output && `Failure details\n${output}`, ['Computers and their last update results', ...versions].join('\n')].filter(Boolean).join('\n\n')
      }
      this.tellOnce(problem.kind, `${problem.nodeId}:${problem.cause}`, text, problem.action, problem.nodeId, undefined, snapshot)
    }
    for (const process of memory.recovered) {
      over('app-memory', `${self.id}:${process}`, self.id, `The ${process} process's memory use came down.`)
    }
    for (const node of nodes) {
      if (node.state !== 'online') { this.answering.delete(node.id); continue }
      if (!this.answering.has(node.id)) this.answering.set(node.id, now)
      if (now - this.answering.get(node.id)! >= 5 * 60_000) over('offline', `${node.id}:offline`, node.id)
    }
    over('behind', `${self.id}:failed`)
    for (const cause of ['off', 'overdue']) over('behind', `${self.id}:${cause}`)
    if (!newer || !self.updateBlocked) over('behind', `${self.id}:blocked`)
    const linked = new Set(this.ctx.nodes.list().map(node => node.id))
    let removedDisk = false
    for (const id of this.disks.keys()) {
      if (id !== self.id && !linked.has(id)) removedDisk = this.disks.delete(id) || removedDisk
    }
    if (removedDisk) this.ctx.emit('health/disk', this.diskAlerts())
    const latest = latestKnownBuild(computers)
    for (const node of [{ ...self, state: 'online' }, ...nodes]) {
      const pending = updateProblem(node, latest, node.id === self.id && newer, now)
      if (pending) this.tellOnce(pending.rule, node.id, pending.text,
        pending.rule === 'update-off' && node.id === self.id ? { kind: 'keep-latest', label: 'Keep it updated', nodeId: self.id } : undefined,
        node.id, undefined, snapshot)
      for (const rule of ['update-off', 'update-overdue']) {
        if (pending?.rule !== rule) over(rule, node.id, node.id)
      }
      if (!node.updateError && node.state === 'online') {
        over('update-failed', `${node.id}:update-failed`, node.id, 'The update failure cleared.')
      }
      const series = samples[node.id] ?? []
      const disk = series.at(-1)
      if (disk?.diskFreeBytes !== undefined) {
        if (node.id !== self.id && linked.has(node.id)) this.observeDisk(node, disk)
        over('low-disk', `${node.id}:low-disk`, node.id, 'Disk space is now monitored in Activity under Health.')
      }
      if (cpuWindow(series, now, 5, cpu => cpu < 50)) over('busy', `${node.id}:busy`, node.id)
    }
  }

  private async readMemoryView(): Promise<string | undefined> {
    if (!process.versions.electron || this.readingMemoryView) return undefined
    this.readingMemoryView = true
    // Silent: If the view lookup fails, the memory warning can still report the process and its usage.
    const request = openDesktopView().catch(() => undefined).finally(() => { this.readingMemoryView = false })
    // A busy renderer can take a long time to answer. Keep one outstanding read at most.
    const timer = new AbortController()
    try { return await Promise.race([request, delay(1_000, undefined, { signal: timer.signal, ref: false })]) }
    finally { timer.abort() }
  }

  private async watchRouters(snapshot: BoardPass, nodes: ReturnType<Context['nodes']['list']>, now: number): Promise<void> {
    const self = this.ctx.nodes.self()
    const projects = [...snapshot.values()].map(({ project }) => project)
    const activeTakeovers = new Map(projects.map(project => [project.id,
      project.router?.nodeId === self.id ? this.ctx.projects.routerTakeover(project.id) : undefined]))
    const watchedIds = new Set(projects.flatMap(project => {
      const routerId = project.router?.nodeId
      const ahead = routerId === undefined ? [] : routerPredecessors(project.routingOrder, routerId, self.id) ?? [routerId]
      const former = activeTakeovers.get(project.id)
      return [...ahead, ...this.mergeWatch(project, self.id), ...(former === undefined ? [] : [former.formerNodeId])]
    }))
    const incoming = this.config.incomingComputers?.() ?? []
    const watched = new Set([...nodes, ...incoming].filter(node => watchedIds.has(node.id)).map(node => node.id))
    for (const id of this.routerAnswers.keys()) if (!watched.has(id)) this.routerAnswers.delete(id)
    for (const id of watched) if (!this.routerAnswers.has(id)) this.routerAnswers.set(id, { since: now })

    const online = nodes.filter(node => node.state === 'online' && node.id !== self.id)
    const statuses: Record<string, RouterStatus | undefined> = Object.create(null)
    await Promise.all(online.filter(node => watchedIds.has(node.id)).map(async node => {
      const status = await readRouterStatus(this.ctx, node.id)
      statuses[node.id] = status
      if (status !== undefined) this.routerAnswers.get(node.id)!.lastAnsweredAt = Math.max(now, Date.now())
    }))

    const localRouter = this.ctx.get('router')
    const incomingById = new Map(incoming.map(node => [node.id, node]))
    const linkedAtStart = new Map(nodes.map(node => [node.id, node]))
    // An incoming link proves the former router is back. Routing calls still require outgoing links.
    const answered = (projectId: string, id: string, linked: ReadonlyMap<string, NodeView>, incoming: ReadonlyMap<string, IncomingComputer>, at: number) =>
      incoming.get(id)?.online === true || reachableForRouting(projectId, id, linked, statuses, at)
    const returning = new Set(projects.filter(project => {
      const former = activeTakeovers.get(project.id)
      return former !== undefined && answered(project.id, former.formerNodeId, linkedAtStart, incomingById, Math.max(now, Date.now()))
    }).map(project => project.id))
    const needsStatuses = projects.some(project => {
      const id = project.router?.nodeId
      if (id === self.id) return returning.has(project.id) || this.pendingRouterNotice(project.id) !== undefined
      const ahead = id === undefined ? undefined : routerPredecessors(project.routingOrder, id, self.id)
      return ahead?.every(id => this.checkedRouterSilence(id, linkedAtStart.get(id), incomingById.get(id), statuses, now)) === true
    })
    if (localRouter !== undefined && this.ctx.get('brakes')?.stopped !== true && needsStatuses) {
      await Promise.all(online.filter(node => !Object.hasOwn(statuses, node.id)).map(async node => {
        statuses[node.id] = await readRouterStatus(this.ctx, node.id)
      }))
      statuses[self.id] = localRouter.status(snapshot)
    }

    // The routing choice and connections can change while status requests are in flight.
    const linked = this.ctx.nodes.list()
    const linkedById = new Map(linked.map(node => [node.id, node]))
    const currentIncoming = new Map((this.config.incomingComputers?.() ?? []).map(node => [node.id, node]))
    const checkedAt = Math.max(now, Date.now())
    for (const { project: before, tasks } of snapshot.values()) {
      const project = this.ctx.projects.project(before.id)
      if (!project) continue
      const routerId = project.router?.nodeId
      const incomingRouter = routerId === undefined ? undefined : currentIncoming.get(routerId)
      const canReach = (id: string) => reachableForRouting(project.id, id, linkedById, statuses, checkedAt)
      if (routerId !== undefined && routerId !== self.id) {
        const outgoingRouter = linkedById.get(routerId)
        const router = outgoingRouter ?? incomingRouter
        const silent = (id: string) => this.checkedRouterSilence(id, linkedById.get(id), currentIncoming.get(id), statuses, now)
        if (router !== undefined && before.router?.nodeId === routerId && silent(routerId)) {
          const ahead = routerPredecessors(project.routingOrder, routerId, self.id)
          const winner = electRouter(project.id, self.id, statuses[self.id], checkedAt, ahead, silent, this.ctx.projects.board(project.id), canReach)
          if (winner !== undefined && this.ctx.get('brakes')?.stopped !== true) this.ctx.projects.takeOverRouter(project.id, routerId, winner)
          else {
            const roles = project.merger?.nodeId === routerId ? 'routing and merging computer' : 'routing computer'
            this.tellOnce(ROUTER_OFFLINE, 'unanswered', `${router.name}, this project's ${roles}, hasn't replied to status checks for 5 minutes.`, undefined, routerId, project.id, snapshot)
          }
        }
      }

      if (this.ctx.projects.router(project.id)?.nodeId === self.id && statuses[self.id] !== undefined) {
        this.announceRouterTakeover(project.id, tasks, linked, currentIncoming, canReach, checkedAt)
        const former = activeTakeovers.get(project.id)
        if (returning.has(project.id) && former !== undefined && this.ctx.get('brakes')?.stopped !== true
          && answered(project.id, former.formerNodeId, linkedById, currentIncoming, checkedAt)) {
          const computers = [...project.routingOrder, ...project.mergingOrder, ...Object.keys(project.takeoverComputerNames),
            former.formerNodeId, project.merger?.nodeId, ...(project.team ?? []).map(seat => seat.nodeId),
            ...this.ctx.projects.board(project.id).map(task => task.ownerNode)]
          if (computers.some(id => id !== undefined && id !== self.id && !canReach(id))) {
            this.ctx.projects.handBackRouter(project.id, former.id)
          }
        }
      }
      const selected = this.ctx.projects.router(project.id)?.nodeId
      this.announceRouterHandback(project.id, checkedAt)
      for (const record of this.ctx.oplog.list(projectScope(project.id), RECORD)) {
        if (record.fields['rule'] !== ROUTER_OFFLINE) continue
        if (record.fields['node'] !== selected) this.settleNotice(project.id, record, 'The project changed its routing computer.')
        else if (routerId !== undefined && (statuses[routerId] !== undefined || incomingRouter?.online === true
          && this.routerSilentFor(routerId, incomingRouter, now) < ROUTER_OFFLINE_MS)) {
          this.settleNotice(project.id, record, 'The routing computer answered again.')
        }
      }
      this.watchMerger(project, linkedById, currentIncoming, statuses, now)
    }
  }

  /** The merging computer, then each computer after it and before this one in the merge order, wrapping around. */
  private mergeWatch(project: Project, selfId: string): string[] {
    const mergerId = this.ctx.projects.merger(project.id)?.nodeId
    const order = project.mergingOrder ?? []
    const from = mergerId === undefined ? -1 : order.indexOf(mergerId)
    const to = order.indexOf(selfId)
    if (from < 0 || to < 0 || from === to) return []
    const ahead: string[] = []
    for (let i = from; i !== to; i = (i + 1) % order.length) ahead.push(order[i]!)
    return ahead
  }

  /**
   * After five minutes of silence from the merging computer, the next computer in the merge order takes the role.
   * A later computer takes it only when it can check that every computer before it is silent as well.
   * The former merging computer does not take the role back on return: it is no longer the one being watched.
   */
  private watchMerger(project: Project, linked: ReadonlyMap<string, NodeView>, incoming: ReadonlyMap<string, IncomingComputer>, statuses: Record<string, RouterStatus | undefined>, now: number): void {
    const self = this.ctx.nodes.self()
    const ahead = this.mergeWatch(project, self.id)
    const merger = this.ctx.projects.merger(project.id)
    if (merger !== undefined && merger.nodeId === self.id) this.announceMergerTakeover(project.id, now)
    if (merger === undefined || ahead.length === 0 || this.ctx.get('brakes')?.stopped === true) return
    const silent = (id: string) => (linked.has(id) || incoming.has(id)) && statuses[id] === undefined
      && (linked.get(id)?.state !== 'online' || Object.hasOwn(statuses, id))
      && this.routerSilentFor(id, incoming.get(id), now) >= ROUTER_OFFLINE_MS
    if (!ahead.every(silent)) return
    const agent = this.mergingAgent(project)
    if (agent === undefined) return
    const formerName = linked.get(merger.nodeId)?.name ?? incoming.get(merger.nodeId)?.name ?? project.takeoverComputerNames?.[merger.nodeId] ?? merger.name
    this.ctx.projects.takeOverMerger(project.id, { nodeId: merger.nodeId, name: formerName }, { nodeId: self.id, agentId: agent.id, name: `${agent.name} on ${self.name}` })
    this.announceMergerTakeover(project.id, now)
  }

  /** The agent on this computer that merges: its seat in the project, else one that can review, before the assistant. */
  private mergingAgent(project: Project) {
    const selfId = this.ctx.nodes.self().id
    const all = this.ctx.get('bots')?.list() ?? []
    const bots = [...all.filter(bot => bot.role !== 'assistant'), ...all.filter(bot => bot.role === 'assistant')]
    const seat = project.team?.find(each => each.nodeId === selfId && bots.some(bot => bot.id === each.agentId))
    return bots.find(bot => bot.id === seat?.agentId) ?? bots.find(bot => supportsReview(bot.runtime)) ?? bots[0]
  }

  private announceMergerTakeover(projectId: string, now: number): void {
    const takeover = this.ctx.projects.mergerTakeover(projectId)
    const coordinator = this.ctx.get('coordinator')
    if (takeover === undefined || coordinator === undefined || this.ctx.oplog.has(projectScope(projectId), MERGER_TAKEOVER, takeover.id)) return
    const text = `${this.ctx.nodes.self().name} took over merging after ${takeover.formerName} stopped answering. It merges approved pull requests now.`
    const messageId = coordinator.notify(projectId, text, undefined, `${MERGER_TAKEOVER}:${takeover.id}`)
    this.ctx.oplog.write(projectScope(projectId), MERGER_TAKEOVER, takeover.id, { messageId, text, at: now })
  }

  private checkedRouterSilence(id: string, outgoing: NodeView | undefined, incoming: IncomingComputer | undefined, statuses: Record<string, RouterStatus | undefined>, now: number): boolean {
    return (outgoing !== undefined || incoming !== undefined) && incoming?.online !== true && statuses[id] === undefined
      && (outgoing?.state !== 'online' || Object.hasOwn(statuses, id))
      && this.routerSilentFor(id, incoming, now, outgoing?.lastSeenAt) >= ROUTER_OFFLINE_MS
  }

  private routerSilentFor(id: string, incoming: IncomingComputer | undefined, now: number, outgoingLastSeenAt?: number): number {
    const watch = this.routerAnswers.get(id)
    if (watch === undefined) return 0
    const last = Math.max(watch.lastAnsweredAt ?? -Infinity, incoming?.lastSeenAt ?? -Infinity, outgoingLastSeenAt ?? -Infinity)
    return now - (last === -Infinity ? watch.since : last)
  }

  private pendingRouterNotice(projectId: string) {
    const takeover = this.ctx.projects.routerTakeover(projectId)
    return takeover !== undefined && !this.ctx.oplog.has(projectScope(projectId), ROUTER_TAKEOVER, takeover.id) ? takeover : undefined
  }

  private announceRouterTakeover(projectId: string, board: readonly Task[], nodes: ReturnType<Context['nodes']['list']>, incoming: ReadonlyMap<string, IncomingComputer>, canReach: (id: string) => boolean, now: number): void {
    const takeover = this.pendingRouterNotice(projectId)
    const coordinator = this.ctx.get('coordinator')
    if (takeover === undefined || coordinator === undefined) return
    const self = this.ctx.nodes.self()
    const computers = new Map<string, string>([[takeover.formerNodeId, takeover.formerName]])
    for (const task of board) if (task.ownerNode !== undefined) computers.set(task.ownerNode, task.ownerName ?? task.ownerNode)
    for (const node of this.ctx.get('roster')?.list() ?? []) computers.set(node.nodeId, node.name)
    for (const node of [...incoming.values(), ...nodes]) computers.set(node.id, node.name)
    computers.delete(self.id)
    const reachable = [self.name]
    const unreachable: string[] = []
    for (const [id, name] of [...computers].sort((a, b) => a[1].localeCompare(b[1]))) {
      if (canReach(id)) reachable.push(name)
      else unreachable.push(name)
    }
    const limits = unreachable.length === 0 ? '' : ` It cannot reach ${unreachable.join(', ')} for routing.`
    const roles = takeover.formerMerger === true ? ` ${takeover.formerName} was also the merging computer.` : ''
    const text = `${self.name} took over routing after ${takeover.formerName} stopped answering.${roles} It can reach ${reachable.join(', ')} for routing.${limits}`
    const messageId = coordinator.notify(projectId, text, undefined, `${ROUTER_TAKEOVER_NOTICE_PREFIX}${takeover.id}`)
    this.ctx.oplog.write(projectScope(projectId), ROUTER_TAKEOVER, takeover.id, { messageId, text, at: now })
  }

  private announceRouterHandback(projectId: string, now: number): void {
    const handback = this.ctx.projects.routerHandback(projectId)
    const coordinator = this.ctx.get('coordinator')
    if (handback === undefined || coordinator === undefined || this.ctx.oplog.has(projectScope(projectId), ROUTER_HANDBACK, handback.id)) return
    // The computer that made the change also retries the notice after a restart.
    if (handback.formerNodeId !== this.ctx.nodes.self().id) return
    const router = this.ctx.projects.router(projectId)
    if (router === undefined) return
    const text = `${handback.formerName} handed routing back to ${router.name} after it answered again. ${handback.formerName} could not reach every project computer for routing.`
    const key = `${ROUTER_TAKEOVER_NOTICE_PREFIX}handback:${handback.id}`
    const messageId = coordinator.messages(projectId).find(message => message.key === key)?.id ?? coordinator.notify(projectId, text, undefined, key)
    this.ctx.oplog.write(projectScope(projectId), ROUTER_HANDBACK, handback.id, { messageId, text, at: now })
  }

  private postRouterTakeover(projectId: string, id: string, entity = ROUTER_TAKEOVER): void {
    const chats = this.ctx.get('chats')
    const record = this.ctx.oplog.get(projectScope(projectId), entity, id)
    if (chats === undefined || record === undefined) return
    // Older takeover records only kept the board message ID.
    const previous = record.text === undefined
      ? this.ctx.get('coordinator')?.messages(projectId).find(message => message.id === record.messageId) : undefined
    const text = record.text ?? previous?.text
    const at = record.at ?? previous?.ts
    if (typeof text !== 'string' || typeof at !== 'number') return
    try {
      chats.postOnce(sparkyChatId(projectId), {
        id: `${entity}-${id}`, role: 'assistant', source: 'PerkOS Runtime',
        content: text, at,
        card: { kind: 'news', items: [{ what: 'sparky', name: 'Sparky', line: text }] },
      })
    } catch (error) {
      this.ctx.get('log')?.error('io.step', 'health.ts postRouterTakeover', error, { projectId })
    }
  }

  /** One proposal at a time on the owner computer, even when several projects are waiting. */
  private watchReviewers(now: number, snapshot: BoardPass): number {
    const work = this.ctx.get('work')
    const bots = this.ctx.get('bots')
    const orgs = this.ctx.get('orgs')?.list()
    if (work === undefined || bots === undefined || orgs === undefined || this.ctx.get('coordinator') === undefined
      || this.ctx.get('brakes')?.stopped === true) return 0

    const self = this.ctx.nodes.self()
    const waiting: Array<{ project: Project; task: Task; since: number }> = []
    for (const { project, tasks: board } of snapshot.values()) {
      if (project.review !== 'reviewer') continue
      const tasks = board.filter(task => task.status === 'Review'
        && this.ctx.projects.owns(task) && waitingForReviewer(task.reviewNotice) && !work.hasReviewer(project, task))
      if (tasks.length === 0) continue
      const dates = this.ctx.oplog.changedAt(projectScope(project.id), TASK, 'reviewNotice')
      for (const task of tasks) waiting.push({ project, task, since: Date.parse(dates.get(task.id) ?? '') })
    }

    let settled = 0
    if (waiting.length === 0) settled += this.over('no-reviewer', REVIEWER_CAUSE, undefined, undefined, snapshot)
    const previous = [...snapshot.values()].map(({ project }) => project).find(project => this.reviewerProposal(project, self.id) !== undefined)
    if (previous !== undefined && !waiting.some(each => reviewBusiness(each.project, orgs) === reviewBusiness(previous, orgs))) {
      settled += this.over(REVIEWER_PROPOSED, REVIEWER_CAUSE, self.id, 'The wait for a reviewer ended.', snapshot)
    }
    const next = waiting.filter(each => now - each.since >= REVIEWER_PROPOSAL_MS).sort((a, b) => a.since - b.since)[0]
    if (next === undefined || (previous !== undefined && this.reviewerProposal(previous, self.id) !== undefined)) return settled

    settled += this.over('no-reviewer', REVIEWER_CAUSE, undefined, undefined, snapshot)
    const runtimes = (this.ctx.get('runtimes')?.known() ?? []).filter(runtime =>
      localRuntimeAccess(this.ctx, runtime.id).includes(next.project.access ?? 'ask'))
    const authorIds = new Set(waiting.flatMap(({ task }) => task.agentId === undefined ? [] : [task.agentId]))
    const authorRuntime = next.task.agentId === undefined ? undefined : bots.get(next.task.agentId)?.runtime
    const agent = proposeReviewer(bots.list(), runtimes, authorRuntime, next.project, orgs, authorIds)
    const count = waiting.length
    const prefix = `${self.name} has no reviewer it can reach, so ${count} ${count === 1 ? 'task waits' : 'tasks wait'} in Review.`
    const runtime = runtimes.find(each => each.id === agent?.runtime)?.label ?? agent?.runtime
    const signIn = runtimes.find(each => each.subscription && supportsReview(each.id))?.label ?? 'Claude Code'
    const text = agent === undefined
      ? `${prefix} Sign in to ${signIn} on that computer in Settings under Models.`
      : `${prefix} ${agent.id === undefined ? 'Add a reviewer there that runs on' : `Switch ${agent.name} there to`} ${runtime}?`
    this.tellOnce(REVIEWER_PROPOSED, REVIEWER_CAUSE, text, agent === undefined ? undefined : {
      kind: 'add-reviewer', label: 'Add this reviewer', nodeId: self.id, agent,
    }, self.id, next.project.id, snapshot)
    return settled
  }

  private reviewerProposal(project: Project, nodeId: string) {
    return this.ctx.oplog.list(projectScope(project.id), RECORD).find(record =>
      record.fields['rule'] === REVIEWER_PROPOSED && record.fields['node'] === nodeId && record.fields['quiet'] !== true)
  }

  hasOpenReviewerProposal(nodeId: string): boolean {
    const coordinator = this.ctx.get('coordinator')
    return coordinator !== undefined && this.ctx.projects.list().some(project => {
      const record = this.reviewerProposal(project, nodeId)
      return record !== undefined && coordinator.messages(project.id).some(message => message.id === record.fields['messageId'] && message.ok !== true)
    })
  }

  private window(rule?: { windowMs?: number }): number {
    return rule?.windowMs ?? this.config.windowMs ?? 60 * 60_000
  }

  /**
   * Settle the notices this computer sent whose cause has not come back for a
   * whole window, so the person is not left with news that stopped being true.
   * A cause that returns later is told again.
   * @returns how many it settled.
   */
  settle(now = Date.now()): number {
    for (const [key, entries] of this.seen) {
      const rule = RULES.find(each => key.startsWith(each.id + '\0'))
      if (entries.every(each => now - each.at >= this.window(rule))) this.seen.delete(key)
    }
    const coordinator = this.ctx.get('coordinator')
    if (coordinator === undefined || this.ctx.get('brakes')?.stopped === true) return 0
    const self = this.ctx.nodes.self().id
    const active = (key?: string): boolean => [...this.seen.entries()].some(([name, entries]) => {
      if (key !== undefined && name !== key && !name.startsWith(key + '\0')) return false
      const rule = RULES.find(each => name.startsWith(each.id + '\0'))
      return entries.some(each => now - each.at < this.window(rule))
    })
    const snapshot = this.ctx.projects.boardSnapshot()
    let settled = this.watchReviewers(now, snapshot)
    for (const { project } of snapshot.values()) {
      const scope = projectScope(project.id)
      const records = this.ctx.oplog.list(scope, RECORD)
      for (const message of coordinator.messages(project.id)) {
        if (message.kind !== 'question' || message.to !== 'person' || message.ok === true || message.taskId !== undefined || message.from !== self) continue
        // A notice from before notices were linked to their cause waits for every cause to be quiet.
        const record = records.find(each => each.fields['messageId'] === message.id)
        const rule = RULES.find(each => each.id === record?.fields['rule'])
        if (record !== undefined && rule === undefined) continue
        const window = this.window(rule)
        if (now - this.since < window || now - message.ts < window) continue
        const suffix = rule?.id === 'flaky-test' ? `\0${project.id}` : ''
        if (active(record === undefined ? undefined : `${rule?.id}\0${String(record.fields['cause'])}${suffix}`)) continue
        coordinator.close(project.id, message.id, 'It has not happened again.')
        if (record !== undefined) this.ctx.oplog.write(scope, RECORD, record.id, { quiet: true })
        settled += 1
      }
    }
    if (settled > 0) this.ctx.get('log')?.write('info', 'health.settled', { msg: `${settled} notice${settled === 1 ? '' : 's'} settled: the cause has not come back`, data: { settled } })
    return settled
  }

  /**
   * Take up the watch where the last run of the app left it: what this
   * computer's event log holds of the last window counts as seen, and as
   * watched. Without it every restart, such as an update, started the hour
   * again, and a notice about a cause long gone never settled.
   */
  private async remember(now = Date.now()): Promise<void> {
    const log = this.ctx.get('log')
    if (log === undefined) return
    const window = Math.max(...RULES.map(rule => this.window(rule)))
    let oldest = now
    // Silent: the window read below fails the same way and its caller journals it; this only loses the restore notice.
    const restored = log.query({ eventPrefix: UPDATE_RESTORED, level: 'warn', limit: 1 }).catch(() => undefined)
    for (const entry of (await this.readWindow(now, window)).reverse()) {
      const at = Date.parse(entry.ts)
      if (!Number.isFinite(at) || at > now || now - at >= window) continue
      oldest = Math.min(oldest, at)
      // A line folded by the journal stands for the repeats it counted: they count as often as they happened.
      if (entry.event.endsWith('.repeated')) {
        const times = Math.min(200, Number((entry.data as { count?: unknown } | null)?.count) || 0)
        for (let n = 0; n < times; n++) this.note({ ...entry, event: entry.event.slice(0, -'.repeated'.length), data: null }, false)
        continue
      }
      this.note(entry, false)
    }
    this.since = oldest
    this.restored = (await restored)?.entries[0]
  }

  /**
   * Activity, Health: every computer of the person with its version, whether
   * it is reachable and who reviews on it, and what kept failing on them in
   * the projects this computer has, the latest first.
   */
  async report(now = Date.now()): Promise<HealthReport> {
    await this.ready
    const self = this.ctx.nodes.self()
    const nodes = this.ctx.nodes.list()
    const roster = this.ctx.get('roster')?.list() ?? []
    const crew = (nodeId: string): Pick<HealthComputer, 'agents' | 'reviewers'> => {
      const agents = roster.find(node => node.nodeId === nodeId)?.agents ?? []
      return { agents: agents.length, reviewers: agents.filter(agent => agent.role.trim().toLowerCase() === 'reviewer').map(agent => agent.name) }
    }
    const version = (computer: ComputerVersion): Pick<HealthComputer, 'version' | 'versionCommit' | 'updatingTo' | 'updateError' | 'updateBlocked'> => {
      const { version, versionCommit, updatingTo, updateError, updateBlocked } = cleanUpdateError(computer)
      return {
        ...(version === undefined ? {} : { version }), ...(versionCommit === undefined ? {} : { versionCommit }),
        ...(updatingTo === undefined ? {} : { updatingTo }), ...(updateError === undefined ? {} : { updateError }),
        ...(updateBlocked === undefined ? {} : { updateBlocked }),
      }
    }
    const computers: HealthComputer[] = [
      { nodeId: self.id, name: self.name, local: true, online: true, ...version(self), ...crew(self.id) },
      ...nodes.map(node => ({ nodeId: node.id, name: node.name, local: false, online: node.state === 'online', ...version(node), ...(node.problem === undefined ? {} : { problem: node.problem }), ...crew(node.id) })),
    ]
    const problems = new Map<string, HealthProblem>()
    const told = new Set<string>()
    for (const project of this.ctx.projects.list()) {
      for (const record of this.ctx.oplog.list(projectScope(project.id), RECORD)) {
        const fields = record.fields
        const rule = RULES.find(each => each.id === fields['rule']) ?? (typeof fields['text'] === 'string' ? { id: String(fields['rule']), windowMs: undefined, line: () => String(fields['text']), fix: () => '' } : undefined)
        if (rule === undefined || typeof fields['cause'] !== 'string' || typeof fields['at'] !== 'number') continue
        // Records from before they named their computer by id are matched by its name.
        const found = computers.find(each => each.nodeId === fields['node']) ?? computers.find(each => each.name === fields['computer'])
        const computer = found?.name ?? (typeof fields['computer'] === 'string' ? fields['computer'] : 'A computer')
        const at = Math.max(fields['at'], typeof fields['seenAt'] === 'number' ? fields['seenAt'] : 0)
        // Over once its notice settled, or when it was not seen again for two windows.
        const computerNotice = rule.id === 'offline' || rule.id === ROUTER_OFFLINE || rule.id === 'behind' || rule.id === 'busy' || rule.id === 'pressure' || rule.id === REVIEWER_PROPOSED || COMPUTER_WARNINGS.has(rule.id)
        const over = fields['quiet'] === true || (!computerNotice && now - at >= 2 * this.window(rule))
        const version = typeof fields['version'] === 'string' ? fields['version'] : 'unknown'
        // One line per cause on a computer, including records saved by older versions.
        const key = `${found?.nodeId ?? computer}\0${rule.id}\0${fields['cause']}`
        const before = problems.get(key)
        if (before === undefined) {
          told.add(`${key}\0${version}`)
          problems.set(key, { id: record.id, nodeId: found?.nodeId ?? (typeof fields['node'] === 'string' ? fields['node'] : ''), computer, text: rule.line(computer, fields['cause']), fix: rule.fix(fields['cause']), version, at, times: 1, over, projects: [project.name] })
          continue
        }
        if (!before.projects.includes(project.name)) before.projects.push(project.name)
        if (!told.has(`${key}\0${version}`)) before.times += 1
        if (at > before.at) { before.at = at; before.version = version; before.id = record.id }
        before.over = before.over && over
        told.add(`${key}\0${version}`)
      }
    }
    const latest = latestKnownBuild([self, ...nodes])
    for (const node of [self, ...nodes]) {
      const newer = node.id === self.id && nodes.some(peer => Date.parse(peer.versionDate ?? '') > Date.parse(self.versionDate ?? ''))
      const pending = updateProblem(cleanUpdateError(node), latest, newer, now)
      if (pending === undefined) continue
      const key = `${node.id}\0${pending.rule}\0${node.id}`
      if (!problems.has(key)) problems.set(key, {
        id: `${pending.rule}:${node.id}`, nodeId: node.id, computer: node.name, text: pending.text, fix: '',
        at: node.updatePendingSince ?? now, times: 1, over: false, projects: [], version: node.version ?? 'unknown',
      })
    }
    const storage = await this.ctx.get('work')?.workFolder?.status()
    if (storage) {
      const roomier = storage.available ? roomierWorkDisk(storage.disks, storage.path) : undefined
      const diskProblem = (id: string, text: string, fix: string): void => {
        problems.set(id, { id, nodeId: self.id, computer: self.name, text, fix, version: self.version ?? 'unknown',
          at: now, times: 1, over: false, projects: [] })
      }
      if (!storage.available) {
        diskProblem('work-folder-unavailable', 'This computer’s work folder is unavailable. New builds, reviews and merge checks are waiting.',
          'Reconnect its disk or choose an available work folder in Computer settings.')
      } else if (roomier) {
        diskProblem('roomier-work-disk', `The internal disk is low on space. ${roomier.name} has ${(roomier.freeBytes / 1e9).toFixed(0)} GB free.`,
          `Choose a work folder on ${roomier.name} in Computer settings.`)
      }
    }
    const housekeeping = readHousekeepingReport(this.config.dataDir)
    for (const computer of computers) {
      const disk = this.disks.get(computer.nodeId)
      if (disk !== undefined) computer.disk = disk
    }
    // What still happens first, then the latest: the view shows what needs the person at the top.
    return {
      computers,
      problems: [...problems.values()].sort((a, b) => Number(a.over) - Number(b.over) || b.at - a.at).slice(0, 30),
      taskFolders: await this.taskFolders(),
      day: await this.day(now),
      crashes: this.crashes(now),
      errors: await this.errors(now),
      mainThreadWarnings: await mainThreadWarnings(this.ctx.get('log'), now),
      watchdogEnabled: watchdogEnabled(this.config.dataDir),
      ...(housekeeping === undefined ? {} : { housekeeping }),
      ...(this.restored?.msg ? { updateRollback: { text: this.restored.msg, at: Date.parse(this.restored.ts) } } : {}),
    }
  }

  private async taskFolders(): Promise<NonNullable<HealthReport['taskFolders']>> {
    const configured = resolve(this.config.dataDir)
    // Silent: Health can still show the configured location when its real path is unavailable.
    const data = await realpath(configured).catch(() => configured)
    const legacyRoot = join(data, 'worktrees')
    const local = new Set<string>()
    // Silent: The legacy root is optional, and cleanup can remove project folders during the scan.
    const subfolders = async (folder: string) => (await readdir(folder, { withFileTypes: true }).catch(() => []))
      .filter(entry => entry.isDirectory()).map(entry => join(folder, entry.name))
    for (const project of await subfolders(legacyRoot)) {
      for (const folder of await subfolders(project)) local.add(folder)
    }
    for (const { tasks } of this.ctx.projects.boardSnapshot().values()) {
      for (const { worktree } of tasks) {
        if (!worktree || !(folderContains(configured, worktree) || folderContains(data, worktree))) continue
        // Silent: A saved path can outlive its checkout after cleanup or migration.
        const path = await realpath(worktree).catch(() => undefined)
        // Silent: A checkout removed between realpath and stat no longer needs a warning.
        if (path !== undefined && (await stat(path).catch(() => undefined))?.isDirectory()) local.add(path)
      }
    }
    return { root: this.ctx.get('work')?.workFolder?.worktreeRoots[0] ?? agentWorkRoot(data), data, insideData: local.size }
  }

  /**
   * This computer's last day, counted from its event log: the register of what
   * worked and what stopped, which otherwise somebody has to put together by hand.
   */
  private async day(now: number): Promise<HealthDay> {
    const day = { finished: 0, approved: 0, sentBack: 0, reviewsFailed: 0, reviewsNotStarted: 0, reviewsCancelled: 0, mergesStopped: 0, moved: 0, asked: 0 } satisfies Omit<HealthDay, 'causes'>
    const causes = new Map<string, { count: number; tasks: Set<string> }>()
    // A failure counts once per task and reason: the same one written again and again is still one failure.
    const counted = new Set<string>()
    /** @returns whether this line is a new failure, counted now. */
    const stopped = (entry: LogEntry): boolean => {
      const data = entry.data as Record<string, unknown> | null
      const raw = [data?.['reason'], data?.['message'], entry.msg].find((each): each is string => typeof each === 'string' && each.trim() !== '') ?? 'No reason recorded'
      const text = causeOf(raw.replace(/^Waiting for you:\s*/i, ''))
      if (entry.taskId) {
        const key = `${entry.event}\0${entry.taskId}\0${text}`
        if (counted.has(key)) return false
        counted.add(key)
      }
      const cause = causes.get(text) ?? { count: 0, tasks: new Set<string>() }
      cause.count += 1
      if (entry.taskId) cause.tasks.add(entry.taskId)
      causes.set(text, cause)
      return true
    }
    // Moved and asked are counted as the self-repair score on Home counts them, so both views agree.
    const repairs: RepairStep[] = []
    for (const entry of await this.readWindow(now, DAY_MS)) {
      const at = Date.parse(entry.ts)
      if (!Number.isFinite(at) || at > now || now - at >= DAY_MS) continue
      const repair = repairStepOf(entry as unknown as Record<string, unknown>)
      if (repair !== undefined) repairs.push(repair)
      if (entry.event === 'task.finished') day.finished += 1
      else if (entry.event === 'task.approved') day.approved += 1
      else if (entry.event === 'task.sent_back') day.sentBack += 1
      else if (entry.event === 'review.failed') { if (stopped(entry)) day.reviewsFailed += 1 }
      else if (entry.event === 'review.not_started') day.reviewsNotStarted += 1
      else if (entry.event === 'review.cancelled') day.reviewsCancelled += 1
      else if (entry.event === 'merge.blocked') { if (stopped(entry)) day.mergesStopped += 1 }
    }
    const reviewers = new Set(this.ctx.projects.list().filter(project => project.review === 'reviewer').map(project => project.id))
    const totals = selfRepairTotals(repairs, reviewers)
    day.moved = totals.repaired
    day.asked = totals.handed
    return { ...day, causes: [...causes.entries()].map(([text, each]) => ({ text, count: each.count, tasks: each.tasks.size })).sort((a, b) => b.count - a.count).slice(0, 6) }
  }

  private async readWindow(now: number, window: number, cap = Infinity, filter: { eventPrefix?: string } = {}): Promise<LogEntry[]> {
    const log = this.ctx.get('log')
    if (!log) return []
    const entries: LogEntry[] = []
    let cursor: string | null = null
    do {
      try {
        const page = await log.query({ from: new Date(now - window).toISOString(), to: new Date(now).toISOString(), limit: Math.min(2000, cap - entries.length), cursor, ...filter })
        entries.push(...page.entries)
        cursor = page.cursor
      } catch { break }
    } while (cursor && entries.length < cap)
    return entries
  }

  /**
   * The errors this computer survived in the last 24 hours (`error.caught` lines), one row per code and place.
   * A line folded into a `.repeated` line counts as often as it repeated.
   */
  async errors(now = Date.now()): Promise<HealthError[]> {
    const rows = new Map<string, HealthError & { tasksSeen: Set<string> }>()
    // Oldest first, so the last message of a row is the latest.
    for (const entry of (await this.readWindow(now, DAY_MS, Infinity, { eventPrefix: ERROR_EVENT })).reverse()) {
      const repeated = entry.event === `${ERROR_EVENT}.repeated`
      if (entry.event !== ERROR_EVENT && !repeated) continue
      const data = (entry.data ?? {}) as Record<string, unknown>
      const at = Date.parse(entry.ts)
      if (!Number.isFinite(at) || at > now || now - at >= DAY_MS || typeof data['code'] !== 'string' || typeof data['where'] !== 'string') continue
      const key = `${data['code']}\0${data['where']}`
      const row = rows.get(key) ?? { code: data['code'], where: data['where'], count: 0, tasks: [], firstAt: at, lastAt: at, message: '', tasksSeen: new Set<string>() }
      const first = repeated && typeof data['firstAt'] === 'string' ? Date.parse(data['firstAt']) : at
      const last = repeated && typeof data['lastAt'] === 'string' ? Date.parse(data['lastAt']) : at
      row.count += repeated ? (typeof data['count'] === 'number' ? data['count'] : 0) : 1
      row.firstAt = Math.min(row.firstAt, Number.isFinite(first) ? first : at)
      if (!repeated && at >= row.lastAt) row.message = typeof data['message'] === 'string' ? data['message'] : ''
      row.lastAt = Math.max(row.lastAt, Number.isFinite(last) ? last : at)
      const task = entry.taskCode ?? entry.taskId
      if (task) row.tasksSeen.add(task)
      rows.set(key, row)
    }
    return [...rows.values()].map(({ tasksSeen, ...row }) => ({ ...row, tasks: [...tasksSeen].slice(0, 20) })).sort((a, b) => b.lastAt - a.lastAt).slice(0, 50)
  }

  /**
   * This computer's crashes from `health/crashes.jsonl`, one line per cause: the same crash in another version,
   * such as after an update, is the same cause, shown with the latest time, version and commit.
   */
  crashes(now = Date.now()): HealthCrash[] {
    let lines: string[]
    try { lines = readFileSync(join(this.config.dataDir, 'health', CRASHES), 'utf8').split('\n').slice(-CRASHES_KEPT) } catch { return [] }
    const found = new Map<string, HealthCrash & { seen: Set<string> }>()
    for (const line of lines) {
      let record: CrashRecord
      try { record = JSON.parse(line) as CrashRecord } catch { continue }
      const at = Date.parse(record.at)
      if (!Number.isFinite(at) || now - at >= CRASH_DAYS * DAY_MS || typeof record.cause !== 'string' || !CRASH_KINDS.includes(record.kind)) continue
      const before = found.get(record.cause)
      if (before === undefined) {
        found.set(record.cause, { id: record.id, kind: record.kind, text: record.text, at, version: record.version, commit: record.commit, times: 1, versions: 1, seen: new Set([record.version]) })
        continue
      }
      before.times += 1
      before.seen.add(record.version)
      before.versions = before.seen.size
      if (at >= before.at) Object.assign(before, { id: record.id, text: record.text, at, version: record.version, commit: record.commit })
    }
    return [...found.values()].map(({ seen: _seen, ...crash }) => crash).sort((a, b) => b.at - a.at).slice(0, 30)
  }

  /**
   * The one file the person saves to share by hand: this computer's journal (redacted when it was written), its
   * crash list and its versions. Crash dumps are left out, since they can hold memory contents.
   * @param versions - what the app runs on, such as Electron's and Node's versions.
   */
  async crashFile(versions: Record<string, string>, now = Date.now()): Promise<string> {
    const self = this.ctx.nodes.self()
    const journal = (await this.readWindow(now, REPORT_DAYS * DAY_MS, REPORT_LINES))
      .reverse().sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
    return JSON.stringify({
      savedAt: new Date(now).toISOString(),
      computer: self.name,
      versions: { app: self.version ?? 'unknown', commit: self.versionCommit ?? 'unknown', ...(self.versionDate === undefined ? {} : { date: self.versionDate }), ...versions },
      crashes: this.crashes(now),
      journal,
    }, null, 2)
  }

  /** Keep a crash the journal just told of. Only as it happens: a restart does not count it again. */
  private keepCrash(entry: LogEntry): void {
    const data = (entry.data ?? {}) as Record<string, unknown>
    const watchdog = entry.event === 'watchdog.restarted' || entry.event === 'watchdog.gave_up'
    const kind = (watchdog ? data['kind'] : entry.event.slice('crash.'.length)) as HealthCrash['kind']
    if (!CRASH_KINDS.includes(kind)) return
    const said = (name: string): string | undefined => typeof data[name] === 'string' && data[name] !== '' ? data[name] : undefined
    const text = watchdog ? entry.msg ?? kind : kind === 'main_error'
      ? `The app hit an error it did not expect: ${said('message') ?? 'no message'}`
      : kind === 'window_gone'
        ? `The window stopped (${said('reason') ?? 'unknown'})${data['action'] === 'reload_page' ? ' and showed the Reload page' : ' and was reloaded'}.`
        : `A helper process (${said('process') ?? 'unknown'}${said('name') === undefined ? '' : `, ${said('name')}`}) stopped (${said('reason') ?? 'unknown'}).`
    // Without the version, the commit or what the window did next: the same crash in a newer build is one cause.
    const cause = causeOf(kind === 'main_error' ? `${kind} ${said('message') ?? ''}` : `${kind} ${said('process') ?? ''} ${said('name') ?? ''} ${said('reason') ?? ''}`)
    const record: CrashRecord = {
      id: createHash('sha256').update(`${entry.ts}\0${cause}`).digest('hex').slice(0, 16),
      at: entry.ts, kind, cause, text: text.slice(0, 300), version: said('version') ?? this.ctx.nodes.self().version ?? 'unknown', commit: said('commit') ?? 'unknown',
    }
    try {
      const dir = join(this.config.dataDir, 'health')
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      appendFileSync(join(dir, CRASHES), JSON.stringify(record) + '\n', { mode: 0o600 })
    } catch { /* The crash is still in the journal. */ }
  }

  private note(entry: LogEntry, tell = true): void {
    if (entry.event.startsWith('health.')) return
    if (tell && (entry.event.startsWith('crash.') || entry.event === 'watchdog.restarted' || entry.event === 'watchdog.gave_up')) this.keepCrash(entry)
    const now = Date.parse(entry.ts)
    for (const rule of RULES) {
      const causes = rule.cause(entry)
      if (causes === undefined || causes.length === 0) continue
      const flaky = rule.id === 'flaky-test'
      const projectId = flaky ? entry.projectId ?? this.ctx.projects.task(entry.taskId ?? '')?.projectId : undefined
      if (flaky && !projectId) continue
      const suffix = flaky ? `\0${projectId}` : rule.id === 'looping' ? `\0${entry.taskId}` : ''
      for (const cause of typeof causes === 'string' ? [causes] : causes) {
        const key = `${rule.id}\0${cause}${suffix}`
        const recent = [...(this.seen.get(key) ?? []), { at: now, ...(entry.taskId ? { taskId: entry.taskId } : {}), ...(flaky ? { check: entry } : {}) }]
          .filter(each => now - each.at < this.window(rule))
        const counted = flaky ? recent : recent.slice(-200)
        this.seen.set(key, counted)
        const count = rule.perTask ? new Set(counted.map(each => each.taskId).filter(Boolean)).size : counted.length
        if (tell && count >= rule.limit) this.raise(rule, cause, count, counted, { projectId })
      }
    }
  }

  private checkEvidence(recent: readonly Failure[]): string {
    const checks = recent.flatMap(({ check }) => {
      if (!check) return []
      const data = check.data as Record<string, unknown>
      const code = check.taskCode ?? this.ctx.projects.task(check.taskId ?? '')?.code ?? check.taskId
      const names = strings(data['failingNames']).join(', ') || 'none recorded'
      const load = Array.isArray(data['loadavg']) ? data['loadavg'].join(', ') : 'unknown'
      const processors = typeof data['processors'] === 'number' ? data['processors'] : 'unknown'
      return [`- ${code} on ${check.computer} at ${check.ts}, load average ${load}, processors ${processors}, failing tests: ${names}`]
    })
    return `\n${checks.length} failed checks in the window.\n${checks.join('\n')}`
  }

  private async checkMain(projectId: string, file: string, peers: ReturnType<Context['nodes']['list']>): Promise<{ run: MainTestResult; computer: string } | null> {
    for (const peer of peers) {
      try {
        const run = await this.ctx.nodes.call(peer.id, MAIN_TEST_CALL, [projectId, file], BY_ITSELF)
        if (isMainTestResult(run)) return { run, computer: peer.name }
      } catch { /* An older, unavailable or unshared computer cannot take this check. */ }
    }
    return null
  }

  private raise(rule: Rule, cause: string, count: number, recent: readonly Failure[], options: {
    action?: CoordinationAction; projectId?: string; nodeId?: string; snapshot?: BoardPass; main?: Awaited<ReturnType<Health['checkMain']>>
  } = {}): void {
    const { action, projectId, nodeId, main, snapshot } = options
    const self: { id: string; name: string; version?: string } = (nodeId === undefined ? undefined
      : this.ctx.nodes.list().find(node => node.id === nodeId)
        ?? (rule.id === ROUTER_OFFLINE ? this.config.incomingComputers?.().find(node => node.id === nodeId) : undefined)) ?? this.ctx.nodes.self()
    const version = self.version ?? 'unknown'
    const stableSignature = createHash('sha256').update(JSON.stringify([rule.id, cause, self.id])).digest('hex').slice(0, 16)
    const flaky = rule.id === 'flaky-test'
    const originalEvidence = flaky ? this.checkEvidence(recent) : ''
    const text = rule.text(self.name, cause, count) + (rule.id === 'looping' ? ` Task: ${this.ctx.projects.task(recent[0]?.taskId ?? '')?.code ?? recent[0]?.taskId}.` : '') + originalEvidence
    const computerWarning = COMPUTER_WARNINGS.has(rule.id)
    const projects = snapshot ? [...snapshot.values()].map(({ project }) => project) : this.ctx.projects.list()
    const relevant = projects.filter(project => projectId === undefined
      ? computerWarning || this.worksOn(project, self.id, snapshot?.get(project.id)?.tasks) : project.id === projectId)
    let reported: string | undefined
    for (const project of relevant) {
      const scope = projectScope(project.id)
      // Once per cause, and again when it came back after its notice was settled as over.
      // Reuse an older version's record too, so an update does not repeat a standing notice.
      const legacy = flaky ? undefined : this.ctx.oplog.list(scope, RECORD).find(each => each.fields['rule'] === rule.id && typeof each.fields['cause'] === 'string' && causeOf(each.fields['cause']) === cause && (each.fields['node'] === self.id || (each.fields['node'] === undefined && each.fields['computer'] === self.name)))
      const signature = this.ctx.oplog.get(scope, RECORD, stableSignature) !== undefined ? stableSignature : legacy?.id ?? stableSignature
      const before = this.ctx.oplog.get(scope, RECORD, signature)
      const previousVersions = Array.isArray(before?.['versions']) ? before['versions'] as string[] : []
      const newVersion = !previousVersions.includes(version)
      const versions = newVersion ? [...new Set([...previousVersions, ...(typeof before?.['version'] === 'string' ? [before['version']] : []), version])] : previousVersions
      const tasks = snapshot?.get(project.id)?.tasks
      const appTask = rule.appTask && this.isApp(project, tasks)
      const board = appTask ? tasks ?? this.ctx.projects.board(project.id) : []
      const covered = board.find(task => task.status !== 'Done' && (task.healthCause === cause || (!flaky && (task.name.includes(cause) || task.prompt.includes(cause)))))
      if (covered !== undefined && (!flaky || covered.ownerNode !== self.id)) {
        const noteId = `health:${cause}:${self.id}:${new Date().toISOString().slice(0, 10)}`
        if (!covered.notes?.some(note => note.id === noteId)) this.ctx.oplog.write(scope, TASK, covered.id, { notes: [...(covered.notes ?? []), { id: noteId, text: `Seen again on ${self.name} in ${new Set(recent.map(each => each.taskId).filter(Boolean)).size} tasks.${originalEvidence}`, author: 'Sparky', at: Date.now(), state: 'queued' }] })
      }
      const last = Math.max(typeof before?.['at'] === 'number' ? before['at'] : 0, typeof before?.['seenAt'] === 'number' ? before['seenAt'] : 0)
      const lastClosed = covered === undefined ? board.filter(task => task.status === 'Done' && task.healthCause === cause)
        .sort((a, b) => (b.statusAt ?? 0) - (a.statusAt ?? 0) || a.id.localeCompare(b.id))[0] : undefined
      const seenAt = recent.at(-1)?.at
      const followUpId = lastClosed === undefined ? undefined
        : createHash('sha256').update(JSON.stringify(['health-follow-up', project.id, lastClosed.id])).digest('hex').slice(0, 32)
      const followUp = followUpId !== undefined && lastClosed?.statusAt !== undefined && seenAt !== undefined
        && seenAt > lastClosed.statusAt && !this.ctx.oplog.has(scope, TASK, followUpId)
      const freshFlakyFix = flaky && appTask && covered === undefined && Date.now() - last >= this.window(rule)
      if (before !== undefined && before['quiet'] !== true && !freshFlakyFix && !followUp) {
        // Already told: only note, now and then, that it still happens, so the Health view does not call it over.
        const now = Date.now()
        const stillHappening = now - last >= STILL_MS
        const metadataChanged = newVersion || before['cause'] !== cause || before['node'] !== self.id
        const textChanged = (computerWarning || rule.id === ROUTER_OFFLINE) && before['text'] !== text
        if (metadataChanged || stillHappening || textChanged) {
          const messageId = textChanged ? this.ctx.get('coordinator')?.notify(project.id, text, action, signature) : undefined
          this.ctx.oplog.write(scope, RECORD, signature, {
            ...(metadataChanged ? { versions, version, cause, node: self.id } : {}),
            ...(stillHappening ? { seenAt: now } : {}),
            ...(textChanged ? { text } : {}),
            ...(messageId !== undefined && messageId !== before['messageId'] ? { messageId } : {}),
          })
        }
        continue
      }
      if (lastClosed !== undefined && !followUp) continue
      const verify = flaky && cause !== MANY_TESTS && appTask && covered === undefined
      if (verify && main === undefined) {
        const key = `${project.id}\0${signature}`
        if (this.checkingMain.has(key)) continue
        const linked = this.ctx.nodes.list().filter(peer => peer.id !== self.id)
        const peers = linked.filter(peer => peer.state === 'online' && !peer.updatingTo)
        if (peers.length > 0) {
          this.checkingMain.add(key)
          void this.checkMain(project.id, cause, peers).then(result => {
            if (result !== null) this.raise(rule, cause, count, recent, { ...options, projectId: project.id, main: result })
          }).catch((error: unknown) => this.ctx.get('log')?.error('io.step', 'health.ts checkMain', error))
            .finally(() => this.checkingMain.delete(key))
          continue
        }
        if (linked.length > 0) continue
      }
      const peerEvidence = !verify ? '' : main ? `\n${cause} ${main.run.status} on main (${main.run.commit}) on ${main.computer} at ${new Date(main.run.at).toISOString()}, load average ${main.run.load.join(', ')}.`
        : `\n${MAIN_CHECK_UNAVAILABLE}`
      const evidence = originalEvidence + peerEvidence + (verify && main?.run.output ? `\n${main.run.output}` : '')
      const passed = verify && main?.run.status === 'passed'
      const load = (recent.at(-1)?.check?.data as Record<string, unknown> | undefined)?.['loadavg']
      const overload = `${self.name} looks overloaded (load average ${Array.isArray(load) ? load.join(', ') : 'unknown'}).`
      const report = passed ? `${overload}${peerEvidence}${originalEvidence}` : text + peerEvidence
      this.ctx.oplog.write(scope, RECORD, signature, { rule: rule.id, cause, computer: self.name, node: self.id, version, versions, text: report, at: Date.now(), quiet: false })
      reported = passed ? overload + peerEvidence : verify ? rule.text(self.name, cause, count) + peerEvidence : report
      if (passed) {
        const messageId = this.ctx.get('coordinator')?.notify(project.id, report, undefined, signature)
        if (messageId !== undefined) this.ctx.oplog.write(scope, RECORD, signature, { messageId })
        continue
      }
      if (appTask) {
        // One open task per cause: a new version must not file the same fix again.
        if (covered !== undefined) continue
        const followUpName = followUp ? `The fix did not hold: ${cause.slice(0, 70)}`.trim() : undefined
        const recurrence = followUp && lastClosed !== undefined && seenAt !== undefined
          ? `After ${lastClosed.code ?? lastClosed.id} was done, the failure was seen again at ${new Date(seenAt).toISOString()}. Find why the earlier fix did not hold.\n\n` : ''
        if (flaky) {
          // Computers that reach the limit before syncing publish the same task.
          const id = followUpId ?? createHash('sha256').update(JSON.stringify([rule.id, project.id, cause, null])).digest('hex').slice(0, 32)
          const task = this.ctx.projects.createTask({
            projectId: project.id,
            ownerNode: self.id,
            priority: 'High',
            healthCause: cause,
            name: followUpName ?? (cause === MANY_TESTS ? 'Investigate why many test files failed at once' : `Fix a test that fails in tasks that did not change it: ${cause}`),
            prompt: `${recurrence}${rule.text(self.name, cause, count)}\n\n${rule.fix(cause)}\n${evidence}`,
            acceptance: cause === MANY_TESTS ? 'The check folder runs successfully while other checks run.' : 'The result names why the test failed in each of those tasks, with file and line. If the test failed by mistake, the change fixes it and the Tests check passes. If the test did its job each time, the task ends with no change.',
          }, undefined, id)
          this.noteFixWaiting(task, project)
          continue
        }
        const tasks = [...new Set(recent.map(each => each.taskId).filter((id): id is string => id !== undefined))].map(id => this.ctx.projects.task(id)?.code ?? id).slice(0, 10)
        const task = this.ctx.projects.createTask({
          projectId: project.id,
          ownerNode: self.id,
          priority: 'High',
          healthCause: cause,
          name: followUpName ?? `Fix a repeated failure: ${cause.slice(0, 70)}`.trim(),
          prompt: `${recurrence}Sparky found this on ${self.name} (version ${version}): ${text}\nTasks: ${tasks.join(', ') || 'none recorded'}.\nFind why it happens in the app, fix it, and add a test that fails before the fix. Look in the event log for ${(rule.id === 'repeated' || rule.id === 'looping') ? 'review.failed' : rule.id === 'signed-out' ? 'review.not_started or review.failed with a sign-in reason' : 'reviewer.none_reachable'} entries.`,
          acceptance: 'A test reproduces the failure and passes with the fix; `npm run typecheck` and `npm test` pass.',
        }, undefined, followUpId)
        this.noteFixWaiting(task, project)
      } else {
        const coordinator = this.ctx.get('coordinator')
        const messageId = coordinator?.notify(project.id, text, action, computerWarning || rule.id === ROUTER_OFFLINE ? signature : undefined)
        if (messageId !== undefined) this.ctx.oplog.write(scope, RECORD, signature, { messageId })
      }
    }
    if (reported === undefined) return
    const event = `health.${rule.id}`
    if (isJournalEvent(event)) this.ctx.get('log')?.write('warn', event, { msg: reported, data: { cause, count, version } })
    try {
      const dir = join(this.config.dataDir, 'health')
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      appendFileSync(join(dir, 'reports.jsonl'), JSON.stringify({ at: new Date().toISOString(), rule: rule.id, cause, count, computer: self.name, version }) + '\n', { mode: 0o600 })
    } catch { /* The report is also in the project. */ }
  }

  tellOnce(rule: string, cause: string, text: string, action?: CoordinationAction, nodeId?: string, projectId?: string, snapshot?: BoardPass): void {
    this.raise({ id: rule, cause: () => undefined, limit: 1, text: () => text, line: () => text, fix: () => '', appTask: false }, cause, 1, [], { action, nodeId, projectId, snapshot })
  }

  over(rule: string, cause: string, nodeId = this.ctx.nodes.self().id, answer = 'It has not happened again.', snapshot?: BoardPass): number {
    let settled = 0
    const ids = snapshot?.keys() ?? this.ctx.projects.list().map(project => project.id)
    for (const projectId of ids) {
      const scope = projectScope(projectId)
      for (const record of this.ctx.oplog.list(scope, RECORD)) {
        if (record.fields['rule'] !== rule || record.fields['cause'] !== cause || record.fields['node'] !== nodeId) continue
        if (this.settleNotice(projectId, record, answer)) settled += 1
      }
    }
    return settled
  }

  private settleNotice(projectId: string, record: ReturnType<Context['oplog']['list']>[number], answer: string): boolean {
    if (record.fields['quiet'] === true) return false
    const coordinator = this.ctx.get('coordinator')
    const id = record.fields['messageId']
    const open = coordinator !== undefined && typeof id === 'string' && coordinator.messages(projectId).some(message => message.id === id && message.ok !== true)
    if (open) coordinator.close(projectId, id, answer)
    this.ctx.oplog.write(projectScope(projectId), RECORD, record.id, { quiet: true })
    return open
  }

  setWatchdog(enabled: boolean): void {
    setWatchdogEnabled(this.config.dataDir, enabled)
  }

  /** A project this computer does work for. */
  worksOn(project: Project, self: string, tasks = this.ctx.projects.board(project.id)): boolean {
    return tasks.some(task => task.ownerNode === self && task.status !== 'Done')
  }

  /** A project whose repository is this app's own, where its agents can fix the app. */
  private isApp(project: Project, tasks?: readonly Task[]): boolean {
    const origin = this.ctx.nodes.updateOrigin.toLowerCase().replace(/\.git$/, '')
    if (origin === '') return false
    return (tasks ?? this.ctx.projects.board(project.id)).some(task => task.pushRepo !== undefined && (origin.endsWith(`/${task.pushRepo.toLowerCase()}`) || origin.endsWith(`:${task.pushRepo.toLowerCase()}`)))
  }

  private noteFixWaiting(task: Task, project: Project): void {
    if (task.status !== 'Backlog' || task.agentId !== undefined) return
    const { waitNotice } = projectBuilders(this.ctx, project)
    if (waitNotice !== undefined && task.waitNotice !== waitNotice) this.ctx.projects.record(task.id, { waitNotice })
  }
}
