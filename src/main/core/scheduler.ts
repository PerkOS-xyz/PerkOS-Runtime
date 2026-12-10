import { buildAccessNotice, cannotRunCommands, COMMAND_REFUSAL_MS } from '../../shared/command-status'
import type { Log } from './log'
/**
 * The `scheduler` service: on a board that runs on its own, this computer
 * starts the tasks it does as soon as they are ready, without a model. A task
 * is ready when it waits in Backlog, every task it waits for is Done (merged,
 * for work in a repository), and its agent is free; the highest priority goes
 * first, then the oldest. A task whose computer was chosen without an agent
 * gets one picked here first (see `Work.pickAgent`).
 *
 * It leaves alone what the person stopped (`held`) and what failed twice in a
 * row (`failed`); those start again when the person starts them. Tasks with no
 * computer yet are for the person, or the leader, to give one.
 */
import { reviewHold, reviewHoldLine } from '../../shared/review-limit'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { Bot, NodeLoad, RuntimeStatus, Org, Project, Task, TaskPriority, WorkState } from '../../shared/contract'
import { BY_ITSELF } from '../../shared/initiator'
import { buildPreference, NO_ACCESS_BUILDER, NO_BUILDER, sparkyOf, supportsRemoteAccess } from '../../shared/setup'
import type {} from '../plugins/node-load/sampler'
import type {} from './project-chat'
import { builderModel, localBuilderModel, localRuntimeAccess, projectBuilders } from './runtime'
import { buildAgentExclusion, buildNodeExclusion, BUILD_NODE_EXCLUDED, neverStarted, OWNER_SILENCE_MS } from '../../shared/routing'
import { waitingFor, waitingForTask } from '../../shared/tasks'

export { waitingFor }
import type {} from './nodes'
import { fit, projectScope, scopeProject, TASK } from './board'
import { isFolderWait, type PassWrite } from './projects'
import type {} from './work'
import { listenBoard } from './board-queue'
import type { Vector } from './oplog'
import { coversVector } from './oplog-sync'
import { isBorrowedSeat } from '../plugins/lending/borrower'

declare module '@deepseek-ai/cordis' {
  interface Context {
    scheduler: Scheduler
  }
}

/** How long a burst of board changes settles before a look. */
const SETTLE_MS = 300
/** A look every so often, besides the changes that start one. */
const EVERY_MS = 60_000
const PREREQUISITE_RETRY_MS = 5_000
const RANK: Record<TaskPriority, number> = { High: 0, Medium: 1, Low: 2 }
/** How long a shared project may wait to catch up once a link is back before its starts go on without it. */
export const SHARED_CATCH_UP_MS = 10 * 60_000
/** The Backlog line while a shared project waits to catch up after this computer lost every link. */
export const SHARED_HOLD_NOTICE = 'Waits: new starts wait for this project to catch up with a linked computer'

export class Scheduler extends Service {
  static readonly inject = ['projects', 'work', 'nodes', 'bots', 'orgs', 'oplog']

  private timer: NodeJS.Timeout | undefined
  private scheduledWake: { at: number; timer: NodeJS.Timeout } | undefined
  private looking: Promise<string[]> | undefined
  private again = false
  private reachable = new Set<string>()
  private offlineSince: number | undefined
  private recovery?: {
    since: number
    refreshed: Set<string>
    reading: Set<string>
    incoming: Map<string, Map<string, Vector>>
    /** The projects whose hold is journaled, once per hold. */
    journaled: Set<string>
    /** When a link came back during this hold. */
    backAt?: number
  }
  private readonly prerequisiteRetries = new Map<string, number>()
  /** What agents are on, so streamed text does not start a look. */
  private runs = ''

  constructor(ctx: Context) {
    super(ctx, 'scheduler')
    listenBoard(ctx, 'scheduler', { tasks: true, 'merge-requests': true }, 1_000, async () => { await this.look() })
    ctx.on('projects/changed', () => this.soon())
    ctx.on('bots/changed', () => this.soon())
    ctx.on('runtimes/changed', () => this.soon())
    ctx.on('nodes/version', () => this.soon())
    ctx.on('nodes/changed', () => { this.watchLinks(); this.soon() })
    ctx.on('nodes/event', (peer, event) => {
      if (event.type !== 'activity/link') return
      this.watchLinks()
      if (!event.online) this.recovery?.incoming.delete(peer)
      this.soon()
    })
    this.watchLinks()
    ctx.on('work/changed', work => {
      const runs = work.map(run => `${run.taskId}:${run.state}`).sort().join(',')
      if (runs === this.runs) return
      this.runs = runs
      this.soon()
    })
    ctx.effect(() => {
      const timer = setInterval(() => this.soon(), EVERY_MS)
      timer.unref()
      this.soon()
      return () => {
        clearInterval(timer)
        if (this.timer !== undefined) clearTimeout(this.timer)
        this.timer = undefined
        this.disposed = true
        clearTimeout(this.scheduledWake?.timer)
        this.scheduledWake = undefined
        for (const projectId of this.holding.keys()) this.release(projectId, [])
      }
    })
  }

  private watchLinks(): void {
    this.updateRecovery()
    this.reachable = this.ctx.nodes.reachable()
    this.offlineSince = this.reachable.size > 0 ? undefined : this.offlineSince ?? Date.now()
    if (this.recovery !== undefined) this.recovery.backAt = this.offlineSince === undefined ? this.recovery.backAt ?? Date.now() : undefined
  }

  private updateRecovery(): void {
    if (this.offlineSince !== undefined && Date.now() - this.offlineSince >= OWNER_SILENCE_MS
      && this.recovery?.since !== this.offlineSince) {
      this.recovery = { since: this.offlineSince, refreshed: new Set(), reading: new Set(), incoming: new Map(), journaled: new Set() }
    }
  }

  sharedStartsHeld(project: Project): boolean {
    this.updateRecovery()
    if (this.recovery === undefined || this.recovery.refreshed.has(project.id) || !this.isShared(project)) return false
    return !this.catchUpTimedOut(project.id)
  }

  /** Release a hold that still waits for its project to catch up long after a link came back. */
  private catchUpTimedOut(projectId: string): boolean {
    const recovery = this.recovery
    if (recovery?.backAt === undefined || recovery.refreshed.has(projectId) || Date.now() - recovery.backAt < SHARED_CATCH_UP_MS) return false
    this.releaseShared(recovery, projectId, 'catch-up timed out')
    return true
  }

  private releaseShared(recovery: NonNullable<Scheduler['recovery']>, projectId: string, reason: string): void {
    if (recovery.refreshed.has(projectId)) return
    recovery.refreshed.add(projectId)
    this.ctx.get('log')?.write('info', 'scheduler.shared_released', {
      projectId, msg: `Automatic starts go on: ${reason}`, data: { reason, heldMs: Math.max(0, Date.now() - recovery.since - OWNER_SILENCE_MS) },
    })
    this.soon()
  }

  private isShared(project: Project): boolean {
    if (this.ctx.projects.isLocalOnly(project.id)) return false
    const self = this.ctx.nodes.self().id
    return [project.router?.nodeId, project.merger?.nodeId, ...(project.routingOrder ?? []), ...(project.mergingOrder ?? [])]
      .some(node => node !== undefined && node !== self)
      || Object.keys(this.ctx.oplog.vector(projectScope(project.id))).some(node => node !== self)
  }

  private refreshSharedProject(projectId: string): void {
    const recovery = this.recovery
    const sync = this.ctx.get('oplogSync')
    if (recovery === undefined || sync === undefined || this.offlineSince !== undefined || recovery.reading.has(projectId)) return
    recovery.reading.add(projectId)
    void sync.refreshProject(projectId).then(peer => {
      this.watchLinks()
      if (this.recovery !== recovery) return
      if (peer === false) this.releaseShared(recovery, projectId, 'no link shares this project')
      else if (peer !== undefined && this.reachable.has(peer)) this.releaseShared(recovery, projectId, 'caught up')
    }).finally(() => recovery.reading.delete(projectId))
  }

  /** A peer on an incoming link supplies its cursor before pushing the changes we lack. */
  incomingSharedRead(scope: string, peer: string, cursor?: Vector): void {
    this.updateRecovery()
    const recovery = this.recovery
    const projectId = scopeProject(scope)
    if (recovery === undefined || projectId === undefined || recovery.refreshed.has(projectId) || !this.reachable.has(peer)) return
    let pending = recovery.incoming.get(peer)
    if (cursor !== undefined && (cursor[peer] ?? 0) > 0) {
      pending ??= new Map<string, Vector>()
      pending.set(projectId, cursor)
      recovery.incoming.set(peer, pending)
    }
    const target = pending?.get(projectId)
    if (target === undefined || !coversVector(this.ctx.oplog.vector(scope), target)) return
    pending?.delete(projectId)
    this.releaseShared(recovery, projectId, 'caught up')
  }

  private soon(): void {
    if (this.disposed || this.timer !== undefined) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.look().catch((error: unknown) => { this.ctx.get('log')?.error('scheduler.look', 'scheduler.ts look', error) })
    }, SETTLE_MS)
    this.timer.unref()
  }

  /**
   * Look at every board that runs on its own and start what is ready here.
   * One look at a time; one asked for during another runs right after it.
   * @returns the tasks started.
   */
  async look(): Promise<string[]> {
    if (this.looking !== undefined) {
      this.again = true
      return this.looking
    }
    this.looking = this.startReady().finally(() => {
      this.looking = undefined
      if (this.again) {
        this.again = false
        this.soon()
      }
    })
    return this.looking
  }

  /** The projects whose new tasks wait for the review or merge queue to shrink, to log each hold once. */
  private readonly holding = new Map<string, { at: number; log?: Log }>()
  private disposed = false

  private release(projectId: string, startedNow: string[], hold?: ReturnType<typeof reviewHold>): void {
    const entry = this.holding.get(projectId)
    if (entry === undefined) return
    this.holding.delete(projectId)
    const log = this.ctx.get('log') ?? entry.log
    log?.write('info', 'scheduler.released', {
      projectId, msg: hold && reviewHoldLine(hold), data: { ...hold, heldMs: Math.max(0, Date.now() - entry.at), startedNow },
    })
    if (this.disposed) log?.flush()
  }

  private wakeAt(at: number): void {
    if (this.scheduledWake !== undefined && this.scheduledWake.at <= at) return
    clearTimeout(this.scheduledWake?.timer)
    const timer = setTimeout(() => {
      this.scheduledWake = undefined
      void this.look().catch((error: unknown) => this.ctx.get('log')?.error('scheduler.look', 'scheduler.ts look', error))
    }, at - Date.now())
    timer.unref()
    this.scheduledWake = { at, timer }
  }

  /** Use the ready-task move for a build that could not run its commands here. */
  moveWithoutCommands(task: Task, project: Project, signal: AbortSignal): Promise<boolean> {
    return this.rebalance(task, project, new Map(), signal)
  }

  private async rebalance(task: Task, project: Project, reserved: Map<string, Set<string>>, commandRetrySignal?: AbortSignal): Promise<boolean> {
    if (isBorrowedSeat(task.agentId)) return false
    const commandRetry = commandRetrySignal !== undefined
    if (project.rebalanceWaiting === false || this.sharedStartsHeld(project) || !this.ctx.work.canRebalance(task, commandRetry)) return false
    const self = this.ctx.nodes.self()
    if (buildAgentExclusion(project, self.id, task.agentId) !== undefined) return false
    const assigned = this.ctx.bots.get(task.agentId ?? '')
    const runtime = assigned?.runtime
    const agentName = assigned?.name ?? task.agentName ?? 'Assigned agent'
    const business = this.ctx.orgs.list().find(org => org.id === project.orgId)?.name
    const computers = [...(commandRetry ? [] : [self]), ...(!commandRetry && project.router?.moves === true ? [] : this.ctx.nodes.list().filter(node => node.state === 'online'))]
    const skipped: Array<{ nodeId: string; name: string; agentId?: string; reason: string }> = computers
      .filter(computer => buildNodeExclusion(project, computer.id) !== undefined)
      .map(computer => ({ nodeId: computer.id, name: computer.name, reason: BUILD_NODE_EXCLUDED }))
    const destinations = computers.filter(computer => buildNodeExclusion(project, computer.id) === undefined)
    const roster = this.ctx.get('roster')?.list() ?? []
    const access = project.access ?? 'ask'
    const results = await Promise.allSettled(destinations.map(async computer => {
      if (!await this.ctx.projects.computerFolderReady(project.id, computer.id)) return []
      const local = computer.id === self.id
      const call = (method: string) => this.ctx.nodes.call(computer.id, method, [], BY_ITSELF)
      const [bots, states, capacity, orgs, load, runtimes] = await Promise.all([
        local ? this.ctx.bots.list() : call('bots.list') as Promise<Bot[]>,
        local ? this.ctx.work.states() : call('tasks.work') as Promise<WorkState[]>,
        local ? this.ctx.work.builderStatus() : call('nodes.builderStatus') as Promise<{ cores: number; limit: number; running: number }>,
        local ? this.ctx.orgs.list() : (call('orgs.list') as Promise<{ orgs: Org[] }>).then(result => result.orgs),
        // Silent: an older computer without `nodes.load` is placed by its slots alone.
        local ? this.ctx.get('nodeLoad')?.read() : call('nodes.load').catch(() => undefined) as Promise<NodeLoad | undefined>,
        local ? this.ctx.get('runtimes')?.known() : call('runtimes.list').catch(() => undefined) as Promise<RuntimeStatus[] | undefined>,
      ])
      const reservations = reserved.get(computer.id) ?? new Set<string>()
      if (capacity.running + reservations.size >= capacity.limit) return []
      const sample = load?.latest
      const use = sample && Date.now() - sample.at < 60_000 ? sample.cpuBusy : 100 * capacity.running / Math.max(1, capacity.cores)
      const sparky = sparkyOf(bots)
      const remote = roster.find(node => node.nodeId === computer.id)
      return bots.filter(bot => !cannotRunCommands(bot, project.id) && (!commandRetry || bot.commandOutcome === 'ran')
        && bot.id !== sparky?.id && bot.role.trim().toLowerCase() !== 'reviewer'
        && (local ? localRuntimeAccess(this.ctx, bot.runtime).includes(access)
          : supportsRemoteAccess(project, remote, bot.runtime, remote?.agents.find(agent => agent.id === bot.id && agent.runtime === bot.runtime)?.accessLevels))
        && !(local && this.ctx.work.busy(bot.id))
        && !(local ? localBuilderModel(this.ctx, bot) : builderModel(runtimes?.find(status => status.id === bot.runtime), bot.model)).modelUnavailable
        && (bot.orgId === undefined || orgs.find(org => org.id === bot.orgId)?.name === business)
        && !states.some(state => state.agentId === bot.id && !(state.state === 'queued' && isFolderWait(state.text)))
        && !reservations.has(bot.id))
        .flatMap(bot => {
          const reason = buildAgentExclusion(project, computer.id, bot.id)
          if (reason === undefined) return [{ computer, bot, use }]
          skipped.push({ nodeId: computer.id, name: bot.name, agentId: bot.id, reason })
          return []
        })
    }))
    let candidates = results.flatMap(result => result.status === 'fulfilled' ? result.value : [])
    // Keep the merger's CPU available whenever another computer can take the task.
    if (candidates.some(candidate => candidate.computer.id !== project.merger?.nodeId)) {
      candidates = candidates.filter(candidate => candidate.computer.id !== project.merger?.nodeId)
    }
    candidates.sort((a, b) => buildPreference(a.bot) - buildPreference(b.bot) || Number(b.bot.runtime === runtime) - Number(a.bot.runtime === runtime) || a.use - b.use || a.bot.id.localeCompare(b.bot.id))
    const chosen = candidates[0]
    const current = this.ctx.projects.task(task.id)
    const currentProject = this.ctx.projects.project(project.id)
    if (currentProject === undefined || commandRetrySignal?.aborted || this.ctx.get('brakes')?.stopped || this.ctx.nodes.updater?.holdingStarts || this.sharedStartsHeld(currentProject)
      || (currentProject.access ?? 'ask') !== access || (!commandRetry && currentProject.autoRun !== true)) return false
    if (!chosen || !current || current.ownerNode !== self.id || current.agentId !== task.agentId
      || !this.ctx.work.canRebalance(current, commandRetry)
      || (commandRetry
        ? current.status !== task.status || current.dispatchState !== task.dispatchState || current.attempt?.runId !== task.attempt?.runId
        : current.dispatchState !== undefined)
      || waitingForTask(current, id => this.ctx.projects.task(id, project.id)).length > 0
      || (chosen.computer.id !== self.id && ((!commandRetry && currentProject.router?.moves === true)
        || !this.ctx.nodes.list().some(node => node.id === chosen.computer.id && node.state === 'online')))
      || buildNodeExclusion(currentProject, chosen.computer.id) !== undefined
      || buildAgentExclusion(currentProject, chosen.computer.id, chosen.bot.id) !== undefined
      || buildAgentExclusion(currentProject, self.id, current.agentId) !== undefined
      || currentProject.rebalanceWaiting === false
      || (!commandRetry && buildNodeExclusion(currentProject, self.id) === undefined
        && this.ctx.work.diskHold === undefined && !this.ctx.work.busy(task.agentId ?? '')
        && (assigned === undefined || !localBuilderModel(this.ctx, assigned).modelUnavailable))) return false
    const from = { agentId: task.agentId, agentName, ownerNode: self.id, ownerName: self.name }
    const to = { agentId: chosen.bot.id, agentName: chosen.bot.name, ownerNode: chosen.computer.id, ownerName: chosen.computer.name }
    const localWait = assigned !== undefined && localBuilderModel(this.ctx, assigned).modelUnavailable
      ? `${agentName} did not have a ready model` : `${agentName} was busy`
    const why = commandRetry ? `${agentName} cannot run commands`
      : buildNodeExclusion(currentProject, self.id) ?? this.ctx.work.diskHold ?? localWait
    this.ctx.projects.reassign(task.id, { ...to, rebalanceNotice: `Moved from ${agentName} on ${self.name}: ${why}`, ...(commandRetry && (current.status !== 'Backlog' || current.dispatchState !== undefined) ? { commandRetry: true } : {}) })
    this.ctx.get('log')?.write('info', 'task.rebalanced', { projectId: project.id, taskId: task.id, taskCode: task.code, msg: why, data: { from, to, why, ...(skipped.length === 0 ? {} : { skipped }) } })
    this.ctx.get('projectChat')?.note(project.id, `${task.code ?? task.name} moved from ${agentName} on ${self.name} to ${to.agentName} on ${to.ownerName}: ${why}.`)
    const reservations = reserved.get(to.ownerNode) ?? new Set<string>()
    reservations.add(to.agentId)
    reserved.set(to.ownerNode, reservations)
    return true
  }

  private async startReady(): Promise<string[]> {
    this.watchLinks()
    // The emergency stop: nothing starts on its own until Resume.
    if (this.ctx.get('brakes')?.stopped === true || this.ctx.get('nodeLoad')?.pressure === true) return []
    // Silent: Work journals its error, and reconciliation must not block starting builders.
    await this.ctx.work.reviewBeforeDispatch().catch(() => undefined)
    const updating = await this.ctx.nodes.updater?.beforeWork()
    if (this.disposed) return []
    if (!updating) {
      const now = Date.now()
      this.ctx.work.expireCommandReplacementAttempts(now)
      for (const bot of this.ctx.bots.list()) {
        for (const refusedAt of Object.values(bot.commandDeniedUntil ?? {})) {
          const expires = refusedAt + COMMAND_REFUSAL_MS
          if (expires > now) this.wakeAt(expires)
        }
      }
    }
    return this.ctx.projects.batchBoardChanges(() => this.dispatchReady(updating))
  }

  private async dispatchReady(updating: boolean | undefined): Promise<string[]> {
    const recovery = this.recovery
    const refreshed = new Set(recovery?.refreshed)
    const boards = this.ctx.projects.boardSnapshot()
    if (!updating) {
      const retryAt = this.ctx.work.retryFailedAccessChecks(Date.now(), boards)
      if (retryAt !== undefined) this.wakeAt(retryAt)
    }
    const notices = new Map<string, { task: Task; waitNotice: string | null }>()
    const writes: PassWrite[] = []
    const taskKey = (task: Task): string => `${task.projectId}/${task.id}`
    const notice = (task: Task) => {
      const queued = notices.get(taskKey(task))
      return queued?.task === task ? queued.waitNotice ?? undefined : task.waitNotice
    }
    const wait = (task: Task, waitNotice: string | null) => notices.set(taskKey(task), { task, waitNotice })
    const self = this.ctx.nodes.self().id
    const started: string[] = []
    const borrowedRuns = new Set(this.ctx.work.states().filter(run => isBorrowedSeat(run.agentId)).map(run => run.taskId))
    const capacity = this.ctx.work.builderStatus()
    let free = capacity.limit - capacity.running - capacity.queued
    const slotAvailable = (task: Task, bound = false): boolean => {
      if (bound ? !this.ctx.projects.owns(task)
        : task.ownerNode !== self || (task.pin !== undefined && task.pin.nodeId !== self)) return false
      const disk = this.ctx.work.diskHold
      if (free > 0 && disk === undefined) return true
      const occupied = capacity.limit - free
      const waitNotice = disk ?? `Waits: every builder slot is taken (${occupied} of ${capacity.limit} working)`
      const previous = notice(task)
      if (previous !== waitNotice && (previous === undefined || bound || disk !== undefined || previous.startsWith('Waiting for a builder. '))) {
        wait(task, waitNotice)
        this.ctx.get('log')?.write('info', 'scheduler.slot_wait', { projectId: task.projectId, taskId: task.id, taskCode: task.code, data: { limit: capacity.limit, running: capacity.running, queued: occupied - capacity.running } })
      }
      return false
    }
    const reserved = new Map<string, Set<string>>()
    const waitingForPrerequisites = new Set<string>()
    for (const id of this.holding.keys()) if (!boards.get(id)?.project.autoRun) this.release(id, [])
    for (const { project, tasks, byId } of boards.values()) {
      if (this.disposed) break
      let shared: boolean | undefined
      // A refresh completed during this pass needs the next board snapshot.
      const held = () => {
        this.updateRecovery()
        if (this.recovery === undefined || !(shared ??= this.isShared(project))) return false
        if (this.catchUpTimedOut(project.id) && recovery === this.recovery) refreshed.add(project.id)
        return recovery !== this.recovery || !refreshed.has(project.id)
      }
      const bound = this.ctx.projects.boardColumns(project.id) !== undefined
      const waitsToStart = (task: Task) => (bound ? this.ctx.projects.owns(task) : task.ownerNode === self)
        && task.status === 'Backlog' && task.dispatchState === undefined
      if (held()) {
        const current = this.recovery
        // Otherwise the hold ended during this pass, and the next pass reads the newer board.
        if (current === undefined || current.refreshed.has(project.id)) continue
        if (!current.journaled.has(project.id)) {
          current.journaled.add(project.id)
          const reason = `no link up for ${OWNER_SILENCE_MS / 60_000} minutes`
          this.ctx.get('log')?.write('info', 'scheduler.shared_hold', { projectId: project.id, msg: `Automatic starts wait: ${reason}`, data: { reason } })
        }
        if (current.backAt !== undefined) this.wakeAt(current.backAt + SHARED_CATCH_UP_MS)
        this.refreshSharedProject(project.id)
        // One Backlog line while the hold lasts, through the same wait notices as the other holds.
        for (const task of tasks) {
          const wanted = project.autoRun === true && waitsToStart(task)
          if (wanted && notice(task) !== SHARED_HOLD_NOTICE) wait(task, SHARED_HOLD_NOTICE)
          else if (!wanted && task.waitNotice === SHARED_HOLD_NOTICE) wait(task, null)
        }
        continue
      }
      for (const task of tasks) if (task.waitNotice === SHARED_HOLD_NOTICE) wait(task, null)
      const returned = new Set<string>()
      if (!updating && !bound) for (const task of tasks) {
        if (task.ownerNode !== self || task.pin === undefined || task.pin.nodeId === self
          || !['Backlog', 'In progress'].includes(task.status) || this.ctx.work.states().some(run => run.taskId === task.id)) continue
        const node = this.ctx.get('roster')?.list().find(each => each.nodeId === task.pin!.nodeId)
        const agent = node?.agents.find(each => each.id === task.pin!.agentId)
        if (agent !== undefined && !supportsRemoteAccess(project, node, agent.runtime, agent.accessLevels)) continue
        if (!await this.ctx.projects.computerFolderReady(project.id, task.pin.nodeId)
          || held()
          || this.ctx.work.states().some(run => run.taskId === task.id)
          || this.ctx.projects.currentBoardTask(project.id, task.id) !== task) continue
        const from = { ownerNode: task.ownerNode, agentId: task.agentId }
        const to = { ownerNode: task.pin.nodeId, ownerName: node?.name ?? task.ownerName ?? null,
          ...(task.pin.agentId === undefined ? {} : { agentId: task.pin.agentId, agentName: node?.agents.find(each => each.id === task.pin!.agentId)?.name ?? task.agentName ?? null }) }
        this.ctx.projects.returnToPin(task.id, to)
        returned.add(task.id)
        this.ctx.get('log')?.write('info', 'task.returned_to_pin', { projectId: project.id, taskId: task.id, data: { task: task.id, from, to } })
      }
      if (held()) continue
      if (this.ctx.work.githubAccessBlocked(project.id)) continue
      const board = returned.size === 0 ? tasks : tasks.filter(task => !returned.has(task.id))
      const local = (task: Task) => bound ? this.ctx.projects.owns(task) : task.ownerNode === self
      const waitingHere = board.filter(task => local(task) && (task.status === 'Backlog'
        || task.dispatchState === 'queued' || task.dispatchState === 'after_update'))
      if (waitingHere.length > 0 && this.ctx.projects.readyFolder(project.id) === undefined) {
        const waitNotice = this.ctx.projects.folderWait(project.id)
        for (const task of waitingHere) {
          if (task.waitNotice !== waitNotice) wait(task, waitNotice)
        }
        continue
      }
      for (const task of waitingHere) {
        if (isFolderWait(task.waitNotice)) wait(task, null)
      }
      const waiting = waitingFor(tasks)
      for (const task of board) {
        if (task.status !== 'Backlog' || task.dispatchState !== 'prerequisite_wait' || !this.ctx.projects.owns(task)) continue
        waitingForPrerequisites.add(task.id)
        if (updating || waiting.get(task.id)?.length) continue
        const retryAt = this.prerequisiteRetries.get(task.id) ?? 0
        if (retryAt > Date.now()) {
          this.wakeAt(retryAt)
          continue
        }
        const nextRetry = Date.now() + PREREQUISITE_RETRY_MS
        this.wakeAt(nextRetry)
        const agentId = bound ? this.ctx.projects.taskStage(task).seat?.agentId : task.agentId
        if (free <= 0 || agentId === undefined || this.ctx.work.busy(agentId)
          || this.ctx.work.states().some(run => run.taskId === task.id)) continue
        this.prerequisiteRetries.set(task.id, nextRetry)
        try {
          this.ctx.work.start(task.id, { kind: 'sparky' })
          free -= 1
          started.push(task.id)
        } catch {
          // Silent: A seat or assignment may have changed. Keep the wait for the next look.
        }
      }
      if (!updating && !bound) for (const task of board) {
        if (held()) break
        const retry = task.dispatchState === 'command_retry'
        if (task.ownerNode !== self || task.status !== 'Backlog' || (!retry && task.dispatchState !== undefined)
          || (waiting.get(task.id)?.length ?? 0) > 0 || (retry && this.ctx.work.states().some(run => run.taskId === task.id))) continue
        if (buildAgentExclusion(project, self, task.agentId) !== undefined) continue
        const agent = this.ctx.bots.get(task.agentId ?? '')
        if (agent !== undefined && cannotRunCommands(agent, project.id)) {
          if (project.autoRun !== true || !this.ctx.work.commandReplacementTried(task, agent)) {
            await this.ctx.work.retryWithoutCommands(task, agent, project)
          }
          continue
        }
        if (!retry || !slotAvailable(task)) continue
        try {
          this.ctx.work.start(task.id, { kind: 'sparky' })
          started.push(task.id)
          free -= 1
        } catch {
          // Silent: Work.start journals refusals and the retry stays queued.
        }
      }
      if (project.autoRun !== true) continue
      // Hold automatic starts when the review, merge, or person queue reaches its limit.
      const hold = reviewHold(project, board)
      const eligible = board.filter(task => local(task) && task.status === 'Backlog' && (task.dispatchState === undefined
        || (task.dispatchState === 'failed' && task.error?.startsWith('Grok Ask first is unavailable:')
          && this.ctx.work.assignedAccessNotice(task) !== undefined)))
      const ready = eligible.filter(task => !borrowedRuns.has(task.id) && (waiting.get(task.id)?.length ?? 0) === 0)
        .sort((a, b) => RANK[a.priority] - RANK[b.priority] || a.createdAt - b.createdAt)
      const findParent = (id: string) => byId.get(id)
      for (const task of eligible) {
        const heldBy = (waiting.get(task.id)?.length ?? 0) > 0 ? 'parents' : hold.held ? 'review-limit' : updating ? 'updating' : undefined
        this.ctx.work.noteReady(task, heldBy, findParent)
      }
      if (hold.held && !this.holding.has(project.id)) {
        this.holding.set(project.id, { at: Date.now(), log: this.ctx.get('log') })
        this.ctx.get('log')?.write('info', 'scheduler.held', {
          projectId: project.id, msg: reviewHoldLine(hold), data: { ...hold, readyHeld: ready.map(task => task.code ?? task.id) },
        })
      }
      if (!updating && free > 0) {
        for (const task of board) {
          if (local(task) && task.status === 'Backlog' && task.dispatchState !== 'prerequisite_wait' && notice(task) !== undefined
            && this.ctx.work.assignedAccessNotice(task, project) === undefined
            && (hold.held || task.dispatchState !== undefined || (waiting.get(task.id)?.length ?? 0) > 0)) {
            wait(task, null)
          }
        }
      }
      if (hold.held) continue
      const before = started.length
      if (updating) {
        this.release(project.id, [], hold)
        continue
      }
      const taken = new Set<string>()
      const team = !bound && ready.length > 0 ? projectBuilders(this.ctx, project) : undefined
      for (const task of ready) {
        if (this.disposed || this.ctx.nodes.updater?.holdingStarts || held()) break
        if (bound) {
          const stage = this.ctx.work.startReadyStage(task.id, () => slotAvailable(task, true), task, wait)
          if (stage === 'build') free -= 1
          if (stage !== undefined) started.push(task.id)
          continue
        }
        try {
          const current = task
          if (current.placement !== undefined && Date.now() < current.placement.at + 45_000) {
            this.wakeAt(current.placement.at + 45_000)
            continue
          }
          const currentProject = project
          const accessNotice = this.ctx.work.assignedAccessNotice(current, project)
          if (accessNotice === undefined && buildAgentExclusion(currentProject, self, current.agentId) !== undefined) continue
          const exclusion = buildNodeExclusion(currentProject, self)
          if (accessNotice === undefined && exclusion !== undefined && neverStarted(current)) {
            const moved = await this.rebalance(current, currentProject, reserved)
            const waiting = this.ctx.projects.currentBoardTask(project.id, current.id)
            const latest = this.ctx.projects.project(project.id)
            if (!moved && waiting?.ownerNode === self && waiting.status === 'Backlog' && waiting.dispatchState === undefined
              && waiting.waitNotice !== exclusion && latest && buildNodeExclusion(latest, self) !== undefined) {
              wait(waiting, exclusion)
            }
            continue
          }
          const hasSlot = slotAvailable(task)
          if (this.ctx.work.diskHold !== undefined) {
            if (currentProject.router?.moves !== true) await this.rebalance(current, currentProject, reserved)
            continue
          }
          const assigned = this.ctx.work.assignedAgent(current, project)
          // Only an unassigned task waits on the whole team; an assigned one waits on its own builder.
          const accessWait = assigned === undefined && hasSlot && team?.accessWait !== undefined
            && !team.candidates.some(bot => !taken.has(bot.id) && !this.ctx.work.busy(bot.id)) ? team.accessWait : undefined
          const assignedBot = this.ctx.bots.get(assigned ?? '')
          if (assignedBot !== undefined && localBuilderModel(this.ctx, assignedBot).modelUnavailable) {
            const reason = `Waiting for a builder. ${assignedBot.name} does not have a ready model.`
            if (notice(task) !== reason) wait(task, reason)
            if (currentProject.router?.moves !== true) await this.rebalance(current, currentProject, reserved)
            continue
          }
          const blocked = buildAccessNotice(assignedBot, project.id)
          if (assignedBot !== undefined && blocked !== undefined) {
            if (hasSlot) {
              const reason = `Waiting for a builder. ${assignedBot.name}: ${blocked}`
              if (notice(task) !== reason) wait(task, reason)
            }
            continue
          }
          if (accessWait !== undefined) {
            if (notice(task) !== accessWait) wait(task, accessWait)
            continue
          }
          if (!hasSlot) this.ctx.work.noteReady(task, 'no-free-agent', findParent)
          if (!hasSlot && assigned === undefined && (this.ctx.get('router') !== undefined || team?.accessWait !== undefined)) continue
          const picked = assigned === undefined ? await this.ctx.work.pickAgent(task.id, true, undefined, { task, project }) : current
          const agentId = assigned ?? picked.agentId
          if (this.disposed || this.ctx.nodes.updater?.holdingStarts || held()) break
          if (accessNotice !== undefined && picked.agentId === current.agentId) continue
          // One task at a time per agent: the next one starts when it is free.
          const agent = this.ctx.bots.get(agentId ?? '')
          if (cannotRunCommands(agent, project.id)) continue
          if (agentId === undefined || taken.has(agentId) || this.ctx.work.busy(agentId)) {
            if (hasSlot && notice(picked) !== undefined && notice(picked) !== NO_BUILDER
              && notice(picked) !== NO_ACCESS_BUILDER) wait(picked, null)
            this.ctx.work.noteReady(task, 'no-free-agent', findParent)
            if (agentId === undefined) continue
            if (await this.rebalance(task, project, reserved)) {
              const moved = this.ctx.projects.currentBoardTask(project.id, task.id)!
              if (!held() && moved.ownerNode === self && slotAvailable(moved)) {
                free -= 1
                taken.add(moved.agentId!)
                this.ctx.work.start(task.id, { kind: 'sparky' })
                started.push(task.id)
              }
            }
            continue
          }
          if (!slotAvailable(picked)) continue
          const latest = this.ctx.projects.project(project.id)
          if (latest?.autoRun !== true || buildAgentExclusion(latest, self, agentId) !== undefined || (neverStarted(current) && buildNodeExclusion(latest, self) !== undefined)
            || this.ctx.projects.currentBoardTask(project.id, task.id) !== picked) continue
          free -= 1
          taken.add(agentId)
          // The board that runs on its own: nobody pressed Start.
          this.ctx.work.start(task.id, { kind: 'sparky' })
          started.push(task.id)
        } catch (error) {
          // A task that cannot start here waits for the person instead of being tried on every look.
          const current = this.ctx.projects.currentBoardTask(project.id, task.id)
          if (current?.ownerNode === self && !this.ctx.work.githubAccessBlocked(project.id)) {
            const reason = error instanceof Error ? error.message : String(error)
            if (isFolderWait(reason) || reason === this.ctx.work.diskHold) wait(current, reason)
            else writes.push({ scope: projectScope(project.id), entity: TASK, id: current.id,
              fields: { dispatchState: 'failed', error: fit(reason) },
              current: () => this.ctx.projects.currentBoardTask(project.id, current.id) === current })
          }
        }
      }
      this.release(project.id, started.slice(before).map(id => byId.get(id)?.code ?? id), hold)
    }
    const unchanged = new Set<string>()
    for (const [id, { revision }] of boards) {
      if (this.ctx.projects.boardRevision(id) === revision) unchanged.add(id)
    }
    for (const { task, waitNotice } of notices.values()) writes.push({
      scope: projectScope(task.projectId), entity: TASK, id: task.id, fields: { waitNotice },
      current: unchanged.has(task.projectId) ? undefined : () => this.ctx.projects.currentBoardTask(task.projectId, task.id) === task,
    })
    this.ctx.projects.writePass(writes)
    for (const id of this.prerequisiteRetries.keys()) if (!waitingForPrerequisites.has(id)) this.prerequisiteRetries.delete(id)
    return started
  }
}
