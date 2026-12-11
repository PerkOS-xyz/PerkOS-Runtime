import type { Context } from '@deepseek-ai/cordis'
import type { Project, Task } from '../../../shared/contract'
import { BY_ITSELF } from '../../../shared/initiator'
import type { JournalEvent } from '../../../shared/journal-events'
import { LINK_LAG_ALLOWANCE_MS, linkedTimeout } from '../../../shared/linked-timeout'
import type { LogFields } from '../../../shared/logs'
import { reviewHold, reviewHoldLine } from '../../../shared/review-limit'
import { buildNodeExclusion, EXPIRED_TASK_LEASE_RULE, hasFreshRouterStatus, isQueuedForRouting, neverStarted, placeNew, readyToRoute, routeMoves, routingDecisionText, isRouterWait, silentOwner, silentOwnerNotice, skippedBuilders, taskLeaseExpired, whyNot, ROUTER_STATUS_MAX_AGE_MS, ROUTING_VERSION, type RouteInput, type RouterOverview, type RouterStatus } from '../../../shared/routing'
import { projectScope, TASK } from '../../core/board'
import { listenBoard } from '../../core/board-queue'
import type { BoardPass, PassWrite } from '../../core/projects'
import type {} from '../../core/roster'
import { HandoverQueries, handoverOperationId, validHandoverCounter, type HandoverOperation, type HandoverQuery } from './handover-receipt'

const SETTLE_MS = 300
const EVERY_MS = 15_000
const STATUS_MS = 3_000 + LINK_LAG_ALLOWANCE_MS
const HANDOVER_MS = 3_000 + LINK_LAG_ALLOWANCE_MS
const MOVES_PER_LOOK = 3
const PROMISE_MS = 60_000
const REFUSAL_MS = 300_000
const BETWEEN_MS = 3_000
const SLOW_MS = 5_000 + LINK_LAG_ALLOWANCE_MS
const HOUR_MS = 3_600_000
/** A routing stand-in. It is not a computer, so it never appears in a stored status. */
const NO_COMPUTER = 'router:no-computer'
const NO_COMPUTER_TEXT = 'The task had no computer.'

export async function readRouterStatus(ctx: Context, id: string): Promise<RouterStatus | undefined> {
  let timer: NodeJS.Timeout | undefined
  try {
    const timeout = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), STATUS_MS) })
    const status = await Promise.race([ctx.nodes.call(id, 'router.status', [], BY_ITSELF), timeout]) as RouterStatus | undefined
    return status?.nodeId === id ? status : undefined
  } catch {
    // Silent: A peer that could not answer has no fresh status.
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Ready tasks saved before a project had a routing computer have no owner.
 * The routing rule keeps those as "owner not answering" because there is
 * nobody to ask. A stopped stand-in lets the same eligibility and move limits
 * choose a builder. The look then assigns the task on this computer.
 */
function withOwner(board: Task[], statuses: Record<string, RouterStatus>, selfId: string): { board: Task[]; statuses: Record<string, RouterStatus> } {
  const local = statuses[selfId]
  if (local === undefined || board.every(task => task.ownerNode !== undefined)) return { board, statuses }
  return {
    board: board.map(task => task.ownerNode === undefined ? { ...task, ownerNode: NO_COMPUTER } : task),
    statuses: {
      ...statuses,
      [NO_COMPUTER]: {
        ...local, nodeId: NO_COMPUTER, name: 'No computer', stopped: true, updating: false, takes: false,
        working: 0, queued: 0, builders: [], projects: {},
      },
    },
  }
}

interface LookSnapshot extends NonNullable<RouterOverview['lastLook']> {
  statuses: Record<string, RouterStatus>
  waiting: Map<string, Map<string, string>>
}

function readySince(task: Task, byId: ReadonlyMap<string, Task>): number {
  return (task.parents ?? []).reduce((since, id) => {
    const parent = byId.get(id)
    return Math.max(since, parent?.statusAt ?? parent?.createdAt ?? since)
  }, task.createdAt)
}

export class RouterLook {
  private timer: NodeJS.Timeout | undefined
  private running = false
  private pending = false
  private boardLookDone?: () => void
  private disposed = false
  private lastStart = -Infinity
  private runs = ''
  private lastLook: LookSnapshot | undefined
  private readonly lastStatuses = new Map<string, RouterStatus>()
  private ownerAnswers: NonNullable<RouteInput['ownerAnswers']> = new Map()
  private readonly missed = new Map<string, number>()
  private holding = new Set<string>()
  private ready = new Map<string, number>()
  private readonly moved = new Map<string, Set<string>>()
  private readonly kept = new Map<string, Set<string>>()
  private decisions: number[] = []
  private promises: Array<{ nodeId: string; agentId: string; until: number }> = []
  private readonly refused = new Map<string, { until: number; reason: string }>()
  private readonly placed = new Map<string, number | string>()
  private readonly pendingPlacementProofs = new Set<string>()
  private readonly handoverQueries: HandoverQueries

  constructor(private readonly ctx: Context, private readonly localStatus: (snapshot?: BoardPass) => RouterStatus, dataDir: string) {
    this.handoverQueries = new HandoverQueries(dataDir)
    listenBoard(ctx, 'router-look', { tasks: true, 'merge-requests': true, computers: true }, BETWEEN_MS, () => {
      if (this.disposed) return
      return new Promise<void>(resolve => {
        this.boardLookDone = resolve
        this.soon()
      })
    })
    ctx.on('projects/changed', () => this.soon())
    ctx.on('nodes/changed', () => this.soon())
    ctx.on('work/changed', work => {
      const runs = JSON.stringify(work.map(run => [run.taskId, run.agentId, run.state].join(':')).sort())
      if (runs === this.runs) return
      this.runs = runs
      this.soon()
    })
    ctx.effect(() => {
      // Periodic looks also run when continuous changes keep resetting the settle timer.
      const timer = setInterval(() => this.schedule(0), EVERY_MS)
      timer.unref()
      this.soon()
      return () => {
        this.disposed = true
        clearInterval(timer)
        clearTimeout(this.timer)
        this.boardLookDone?.()
        this.boardLookDone = undefined
      }
    })
  }

  overview(): RouterOverview {
    const { id, name } = this.ctx.nodes.self()
    const now = Date.now()
    const boards = this.ctx.projects.boardSnapshot()
    const projects = [...boards.values()].filter(({ project }) => project.router?.nodeId === id)
    const snapshot = projects.length === 0 ? undefined : this.lastLook
    const ids = [id, ...this.ctx.nodes.list().filter(node => node.id !== id).map(node => node.id)]
    const statuses = Object.fromEntries(ids.flatMap(nodeId => {
      const status = nodeId === id ? this.localStatus(boards) : snapshot?.statuses[nodeId]
      return status === undefined ? [] : [[nodeId, status]]
    }))
    const lastStatuses = Object.fromEntries(ids.flatMap(nodeId => {
      const status = statuses[nodeId] ?? (snapshot === undefined ? undefined : this.lastStatuses.get(nodeId))
      return status === undefined ? [] : [[nodeId, status]]
    }))
    const promised = this.promisedAt(now)
    return {
      computer: { id, name },
      projects: projects.map(({ project, tasks }) => {
        const input = { project, board: tasks, statuses, agents: {}, now,
          settings: project.router?.settings, promised: project.router?.moves === true ? promised : {}, refused: new Set<string>() }
        const lastWaiting = snapshot !== undefined && now - snapshot.at <= ROUTER_STATUS_MAX_AGE_MS
          ? snapshot.waiting.get(project.id) : undefined
        const waiting = lastWaiting?.size ? readyToRoute(input.board).flatMap(task => {
          const reason = lastWaiting.get(task.id)
          return reason === undefined ? [] : [{ taskId: task.id, reason }]
        }) : []
        const reviewHold: RouterOverview['projects'][number]['reviewHold'] = { held: [], open: [] }
        for (const [nodeId, status] of Object.entries(statuses)) {
          const held = status.projects[project.id]?.held
          if (held !== undefined && status.version === ROUTING_VERSION && now - status.at <= ROUTER_STATUS_MAX_AGE_MS) {
            reviewHold[held ? 'held' : 'open'].push(nodeId)
          }
        }
        return {
          id: project.id, name: project.name, moves: project.router?.moves === true,
          whyNot: Object.fromEntries(ids.map(nodeId => [nodeId, whyNot(nodeId, input) ?? null])),
          ...(waiting.length === 0 ? {} : { waiting }),
          skippedBuilders: Object.fromEntries(ids.flatMap(nodeId => {
            const skipped = skippedBuilders(project, statuses[nodeId]).map(builder => builder.name)
            return skipped.length === 0 ? [] : [[nodeId, skipped]]
          })),
          reviewHold,
        }
      }),
      ...(snapshot === undefined ? {} : {
        lastLook: { at: snapshot.at, durationMs: snapshot.durationMs, ready: snapshot.ready, unanswered: snapshot.unanswered },
      }),
      statuses: lastStatuses,
      decisionsLastHour: this.decisions.filter(at => at > now - HOUR_MS).length,
    }
  }

  private promisedAt(now: number): Record<string, { slots: number; agents: string[] }> {
    const promised: Record<string, { slots: number; agents: string[] }> = Object.create(null)
    for (const { nodeId, agentId, until } of this.promises) {
      if (until <= now) continue
      const destination = promised[nodeId] ??= { slots: 0, agents: [] }
      destination.slots++
      destination.agents.push(agentId)
    }
    return promised
  }

  private soon(): void {
    this.schedule(SETTLE_MS)
  }

  private schedule(delay: number): void {
    if (this.disposed) return
    this.pending = true
    if (this.running) return
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.pending = false
      this.running = true
      const boardLookDone = this.boardLookDone
      this.boardLookDone = undefined
      void this.ctx.projects.batchBoardChanges(() => this.look()).catch((error: unknown) => {
        if (!this.disposed && !this.ctx.brakes.stopped) this.ctx.get('log')?.error('router.look', 'look.ts look', error)
      }).finally(() => {
        this.running = false
        boardLookDone?.()
        if (this.pending) this.soon()
      })
    }, Math.max(delay, this.lastStart + BETWEEN_MS - Date.now()))
    this.timer.unref()
  }

  private write(event: JournalEvent, fields: LogFields, level: 'info' | 'warn' = 'info'): void {
    this.ctx.get('log')?.write(level, event, fields)
  }

  private remember(table: Map<string, Set<string>>, taskId: string, value: string): boolean {
    const seen = table.get(taskId) ?? new Set<string>()
    if (seen.has(value)) return false
    seen.add(value)
    table.set(taskId, seen)
    return true
  }

  private async look(): Promise<void> {
    const at = Date.now()
    const self = this.ctx.nodes.self().id
    const snapshot = this.ctx.projects.boardSnapshot()
    const boards = [...snapshot.values()].filter(({ project }) => project.router?.nodeId === self
      && (project.autoRun === true || project.router.moves === true)).map(({ project, tasks: board, byId }) => ({ project, board, byId }))
    if (boards.length === 0) {
      this.lastLook = undefined
      this.lastStatuses.clear()
      this.ownerAnswers = new Map()
    }
    const recoverable: HandoverQuery[] = []
    const discarded = new Set<string>()
    const pendingPlacements = new Set<string>()
    for (const query of this.handoverQueries.read()) {
      const state = this.handoverQueryState(query, self, at)
      if (state === 'ready') recoverable.push(query)
      if (state === 'discard') discarded.add(query.operation.id)
      else if (query.operation.placementGeneration !== undefined) pendingPlacements.add(query.taskId)
    }
    this.handoverQueries.remove(discarded)
    if (this.ctx.brakes.stopped || boards.length === 0) return
    this.lastStart = at

    const placing = boards.filter(({ project, board }) => project.router?.moves === true && board.some(task => task.placement !== undefined))
    const pending = new Set(placing.flatMap(({ board }) => board.filter(task => task.placement !== undefined).map(task => task.id)))
    for (const id of this.placed.keys()) if (!pending.has(id)) this.placed.delete(id)
    for (const id of this.pendingPlacementProofs) if (!pending.has(id)) this.pendingPlacementProofs.delete(id)
    const eligible = boards.filter(({ project }) => project.autoRun === true && project.rebalanceWaiting !== false)
      .map(({ project, board }) => ({ project, board, hold: reviewHold(project, board) }))
    const active = eligible.filter(({ hold }) => !hold.held)
    const needsStatus = eligible.length > 0 || placing.length > 0 || recoverable.length > 0
    const ids = needsStatus ? this.ctx.nodes.list().filter(node => node.state === 'online' && node.id !== self).map(node => node.id) : []
    const statuses: Record<string, RouterStatus> = Object.create(null)
    const unanswered: string[] = []
    const answeredAt = new Map<string, number>()
    if (needsStatus) {
      const remote = ids.map(async id => {
        const status = await readRouterStatus(this.ctx, id)
        if (status !== undefined) answeredAt.set(id, Date.now())
        return status
      })
      statuses[self] = this.localStatus(snapshot)
      const results = await Promise.all(remote)
      for (const [index, id] of ids.entries()) {
        const status = results[index]
        if (status === undefined) unanswered.push(id)
        else statuses[id] = status
      }
    }
    if (this.disposed || this.ctx.brakes.stopped) return

    const now = Date.now()
    const linked = this.ctx.nodes.list().filter(node => node.id !== self)
    this.ownerAnswers = new Map(linked.map(node => {
      const seen = node.lastSeenAt === undefined ? undefined : Math.min(now, node.lastSeenAt)
      const since = this.ownerAnswers.get(node.id)?.at ?? (node.state === 'offline' ? seen ?? at : at)
      return [node.id, { name: node.name, at: Math.max(since, seen ?? -Infinity, answeredAt.get(node.id) ?? -Infinity) }]
    }))
    const ownerStatus = { ownerAnswers: this.ownerAnswers, statuses, now }
    const agents = Object.fromEntries((this.ctx.get('roster')?.list() ?? []).map(node => [node.nodeId, node.agents]))
    this.promises = this.promises.filter(promise => promise.until > now)
    const promised = this.promisedAt(now)
    for (const [taskId, { until }] of this.refused) {
      if (until <= now) this.refused.delete(taskId)
    }
    const pendingHandover = new Set(recoverable.map(query => query.taskId))
    const refused = new Set([...this.refused.keys(), ...pendingHandover])
    const usedDestinations = new Set<string>()
    const plans = active.map(({ project, board }) => {
      const moving = project.router?.moves === true
      const claimed = withOwner(board, statuses, self)
      const expiredLeases = new Set(board.filter(task => task.status === 'In progress' && task.ownerNode !== self
        && taskLeaseExpired(task, this.ctx.projects.taskLease(task), now)).map(task => task.id))
      const plan = routeMoves({
        ...ownerStatus, project, board: claimed.board, statuses: claimed.statuses, agents, settings: project.router?.settings, expiredLeases,
        ...(moving ? { promised, refused, usedDestinations, moveLimit: MOVES_PER_LOOK - usedDestinations.size }
          : { promised: {}, refused: new Set<string>() }),
      })
      const moves = plan.moves.map(move => move.from === NO_COMPUTER ? { ...move, from: self, text: NO_COMPUTER_TEXT } : move)
      if (moving) for (const move of moves) usedDestinations.add(move.to.nodeId)
      return { project, board, ...plan, moves }
    })
    const durationMs = Date.now() - at
    if (durationMs > SLOW_MS) {
      this.write('router.slow', { data: { durationMs } }, 'warn')
      return
    }

    const readyCount = plans.reduce((count, plan) => count + plan.moves.length + plan.kept.length, 0)
      + eligible.reduce((count, { board, hold }) => count + (hold.held ? readyToRoute(board).length : 0), 0)
    const waiting = new Map(plans.map(({ project, kept }) => [project.id, new Map(kept.map(({ taskId, reason, notice }) =>
      [taskId, (reason === 'refused lately' ? this.refused.get(taskId)?.reason
        ?? (pendingHandover.has(taskId) ? 'Waiting for confirmation from the previous owner.' : undefined) : notice) ?? reason]))]))
    this.lastLook = { at, durationMs, ready: readyCount, statuses, unanswered, waiting }
    for (const id of this.lastStatuses.keys()) if (!this.ownerAnswers.has(id)) this.lastStatuses.delete(id)
    for (const id of ids) {
      const status = statuses[id]
      if (status !== undefined) this.lastStatuses.set(id, status)
    }
    const holding = new Set<string>()
    for (const { project, hold } of eligible) {
      if (!hold.held) continue
      holding.add(project.id)
      if (!this.holding.has(project.id)) this.write('router.held', { projectId: project.id, msg: reviewHoldLine(hold), data: hold })
    }
    this.holding = holding
    for (const id of ids) {
      if (statuses[id] !== undefined) {
        this.missed.delete(id)
        continue
      }
      const misses = this.missed.get(id) ?? 0
      if (misses === 1) this.write('router.unreachable', { data: { nodeId: id } }, 'warn')
      this.missed.set(id, Math.min(misses + 1, 2))
    }

    this.decisions = this.decisions.filter(time => time > now - HOUR_MS)
    const ready = new Map<string, number>()
    for (const plan of plans) this.journalPlan(plan.project, plan.board, plan, ready, now)
    this.ready = ready

    for (const { project, board, byId } of placing) {
      for (const placement of placeNew({ project, board, statuses, agents, now, promised, refused, settings: project.router?.settings })) {
        if (this.disposed || this.ctx.brakes.stopped) return
        const currentProject = this.ctx.projects.project(project.id)
        const router = currentProject?.router
        if (currentProject === undefined || router?.nodeId !== self || router.moves !== true
          || JSON.stringify(router.settings) !== JSON.stringify(project.router?.settings)
          || JSON.stringify(currentProject.excludedBuildAgents) !== JSON.stringify(project.excludedBuildAgents)) break
        if (buildNodeExclusion(currentProject, placement.to.nodeId) !== undefined) continue
        if (placement.to.nodeId === self && placement.from !== self && !this.ctx.router.takes) continue
        const task = this.ctx.projects.currentBoardTask(project.id, placement.taskId)
        const asked = task?.placement?.at
        if (task === undefined || asked === undefined || asked !== byId.get(task.id)?.placement?.at
          || task.ownerNode !== placement.from || pendingPlacements.has(task.id) || statuses[placement.from] === undefined) continue
        const validatesPlacement = placement.from !== self && statuses[placement.from]?.placementReceipts === true
        const request = validatesPlacement
          ? this.ctx.oplog.routerPlacementRequest(projectScope(project.id), task.id, placement.from, task.ownerCounter) : undefined
        if (validatesPlacement && request === undefined) {
          if (!this.pendingPlacementProofs.has(task.id)) {
            this.pendingPlacementProofs.add(task.id)
            this.write('router.placement_waiting', { projectId: project.id, taskId: task.id, taskCode: task.code,
              msg: 'Waiting to verify the owner’s placement request before assigning this task.' })
          }
          continue
        }
        this.pendingPlacementProofs.delete(task.id)
        if (this.placed.get(task.id) === (request?.generation ?? asked)) continue
        const reason = await this.handover(project.id, { ...placement, rule: 'placed', text: placement.reason },
          self, task, { at: asked, request }, request?.signed === true)
        if (reason !== undefined) continue
        this.placed.set(task.id, request?.generation ?? asked)
        this.write('router.placed', { projectId: project.id, taskId: task.id, taskCode: task.code,
          data: { task: task.id, computer: placement.to.nodeId, reason: placement.reason } })
      }
    }

    const writes: PassWrite[] = []
    for (const { project, board, moves, kept } of plans) {
      const waits = new Map<string, string>()
      for (const { taskId, notice } of kept) if (notice !== undefined) waits.set(taskId, notice)
      for (const task of board) {
        if (waits.has(task.id) || task.ownerNode === undefined) continue
        const owner = silentOwner(ownerStatus, task.ownerNode)
        if (owner === undefined) continue
        if (task.status === 'In progress' || (task.status === 'Backlog' && !neverStarted(task))) {
          waits.set(task.id, silentOwnerNotice(owner.name, 'This task already started.'))
        } else if (task.status === 'Backlog' && task.pin !== undefined) {
          waits.set(task.id, silentOwnerNotice(owner.name, 'This task is pinned.'))
        }
      }
      const byId = new Map(board.map(task => [task.id, task]))
      for (const move of project.router?.moves === true ? moves : []) {
        if (this.disposed || this.ctx.brakes.stopped) return
        const currentProject = this.ctx.projects.project(project.id)
        if (currentProject?.router?.nodeId !== self || currentProject.router.moves !== true
          || currentProject.autoRun !== true || currentProject.rebalanceWaiting === false
          || JSON.stringify(currentProject.router.settings) !== JSON.stringify(project.router?.settings)
          || JSON.stringify(currentProject.excludedBuildAgents) !== JSON.stringify(project.excludedBuildAgents)) break
        if (buildNodeExclusion(currentProject, move.to.nodeId) !== undefined) continue
        if (move.to.nodeId === self && !this.ctx.router.takes) continue
        const before = byId.get(move.taskId)!
        const task = this.ctx.projects.currentBoardTask(project.id, move.taskId)
        if (task === undefined || task.ownerNode !== before.ownerNode || task.agentId !== before.agentId || task.ownerCounter !== before.ownerCounter
          || task.status !== before.status || task.pin?.nodeId !== before.pin?.nodeId
          || task.pin?.agentId !== before.pin?.agentId || task.dispatchState !== before.dispatchState) continue

        const reason = await this.handover(project.id, move, self, before, undefined, statuses[move.from]?.handoverReceipts === true)
        if (reason === 'task lease is no longer expired') continue
        const fields = { projectId: project.id, taskId: task.id, taskCode: task.code }
        // The winner also appears in candidates. Keep both in the journal.
        const ownerless = before.ownerNode === undefined
        const data = { ...move, ...(ownerless ? { from: 'no computer' } : {}), to: { ...move.to } }
        this.decisions.push(Date.now())
        if (reason !== undefined) {
          if (move.silentOwner !== undefined && reason !== 'owner has not been silent for five minutes') {
            const detail = reason === 'no folder' ? 'No other computer confirmed a folder for this task.' : `The move failed: ${reason}.`
            waits.set(task.id, silentOwnerNotice(move.silentOwner.name, detail))
          }
          const detail = 'Move to ' + move.to.name + ' failed: ' + reason
          this.refused.set(task.id, { until: Date.now() + REFUSAL_MS, reason: detail })
          waiting.get(project.id)?.set(task.id, detail)
          this.write('router.move_refused', { ...fields, msg: reason, data: { ...data, reason } })
          continue
        }
        this.promises.push({ nodeId: move.to.nodeId, agentId: move.to.agentId, until: Date.now() + PROMISE_MS })
        this.write('router.moved', { ...fields, msg: routingDecisionText(move.rule, move.text), data })
        const from = ownerless ? 'no computer' : (move.silentOwner?.name ?? statuses[move.from]?.name ?? task.ownerName ?? move.from)
        this.ctx.get('projectChat')?.note(project.id,
          `${task.code ?? task.name} moved from ${from} to ${move.to.agentName} on ${move.to.name}: ${move.text}`)
      }
      this.showOwnerWaits(project, board, waits, writes)
    }
    this.ctx.projects.writePass(writes)
    if (!this.disposed && !this.ctx.brakes.stopped) await this.recoverHandovers(recoverable, statuses, self)
  }

  private showOwnerWaits(project: Project, board: Task[], waits: ReadonlyMap<string, string>, writes: PassWrite[]): void {
    const router = this.ctx.projects.router(project.id)
    if (this.disposed || this.ctx.brakes.stopped || router?.nodeId !== this.ctx.nodes.self().id) return
    for (const before of board) {
      const wait = router.moves === true ? waits.get(before.id) : undefined
      if (wait === undefined && !isRouterWait(before.rebalanceNotice?.split('\n').at(-1) ?? '')) continue
      const task = this.ctx.projects.currentBoardTask(project.id, before.id)
      if (task === undefined || task.ownerNode !== before.ownerNode || task.status !== before.status) continue
      // Keep an earlier move explanation on the card when adding or clearing the wait.
      const lines = (task.rebalanceNotice ?? '').split('\n')
      if (isRouterWait(lines.at(-1) ?? '')) lines.pop()
      if (wait !== undefined) lines.push(wait)
      const notice = lines.filter(Boolean).join('\n') || undefined
      if (notice !== task.rebalanceNotice) {
        writes.push({ scope: projectScope(project.id), entity: TASK, id: task.id, fields: { rebalanceNotice: notice ?? null },
          current: () => this.ctx.projects.currentBoardTask(project.id, task.id) === task })
      }
    }
  }

  private handoverQueryState(query: HandoverQuery, self: string, now: number): 'ready' | 'wait' | 'discard' {
    const { operation, taskId, from, to, deadline } = query
    const { projectId, counter } = operation
    if (deadline + REFUSAL_MS <= now
      || operation.id !== handoverOperationId(projectId, taskId, from, counter, self, to, operation.placementGeneration)) return 'discard'
    const router = this.ctx.projects.router(projectId)
    if (router !== undefined && (router.nodeId !== self || router.moves !== true)) return 'discard'
    const task = this.ctx.projects.currentBoardTask(projectId, taskId)
    // A shared board can still be missing this task while its local projection catches up.
    if (router === undefined || task?.ownerCounter === undefined || task.ownerCounter < counter) return 'wait'
    if (task.ownerCounter === counter && task.ownerNode !== from) return 'discard'
    return 'ready'
  }

  private async recoverHandovers(queries: HandoverQuery[], statuses: Record<string, RouterStatus>, self: string): Promise<void> {
    const eligible = queries.filter(query => {
      const status = statuses[query.from]
      return hasFreshRouterStatus(status, query.from, Date.now())
        && (query.operation.placementGeneration === undefined ? status.handoverReceipts === true : status.placementReceipts === true)
        && this.handoverQueryState(query, self, Date.now()) === 'ready'
    })
    // Use the same per-look budget as ordinary moves.
    await Promise.all(eligible.slice(0, MOVES_PER_LOOK).map(async query => {
      const result = await this.readHandoverReceipt(query)
      if (this.disposed || this.handoverQueryState(query, self, Date.now()) !== 'ready') return
      if (result?.moved !== true && result?.moved !== false) return
      const generation = query.operation.placementGeneration
      if (result.moved && generation !== undefined && result.placementReceipt !== query.operation.id) return
      const revoked = !result.moved && (result.reason === 'router handover is no longer authorized'
        || result.reason === 'only the project router may ask by itself')
      // An unobserved receipt may still arrive. Older peers can also refuse the deliberately expired read.
      const absent = !result.moved && result.reason === 'handover receipt unavailable' && statuses[query.from]!.at >= query.deadline
      if (!result.moved && !revoked && !absent) return
      this.handoverQueries.remove(new Set([query.operation.id]))
      if (result.moved) {
        this.refused.set(query.taskId, { until: query.deadline + REFUSAL_MS, reason: 'Waiting for the confirmed handover to sync.' })
        if (generation !== undefined) this.placed.set(query.taskId, generation)
        this.write('router.handover_confirmed', {
          projectId: query.operation.projectId, taskId: query.taskId,
          msg: generation === undefined ? 'The owner confirmed the handover.' : 'The owner confirmed the first placement.',
          data: { from: query.from, to: query.to.ownerNode, counter: query.operation.counter },
        })
      }
    }))
  }

  private async callHandover(from: string, taskId: string, to: HandoverQuery['to'] & { ownerName: string }, why: object) {
    let timer: NodeJS.Timeout | undefined
    try {
      return await Promise.race([
        this.ctx.nodes.call(from, 'router.handover', [taskId, to, why], BY_ITSELF) as
          Promise<Awaited<ReturnType<Context['router']['handover']>>>,
        new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), HANDOVER_MS) }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  private readHandoverReceipt(query: HandoverQuery) {
    // A peer rolled back after its status report may ignore receiptOnly. Its deadline still forbids a move.
    return this.callHandover(query.from, query.taskId, { ...query.to, ownerName: '' }, {
      rule: 'handover receipt', text: '', deadline: 0, operation: { ...query.operation, receiptOnly: true },
    }).catch(error => {
      this.ctx.get('log')?.error('router.look', 'look.ts handover receipt', error, { expected: true })
      return undefined
    })
  }

  private async handover(projectId: string, move: {
    taskId: string; from: string; to: { nodeId: string; name: string; agentId?: string; agentName?: string }; rule: string; text: string
    silentOwner?: { name: string; at: number }
  }, self: string, task: Task, placement?: { at: number; request?: { generation: string; signed: boolean } },
  supportsReceipts = false): Promise<string | undefined> {
    const to = { ownerNode: move.to.nodeId, ownerName: move.to.name, agentId: move.to.agentId, agentName: move.to.agentName }
    const request = placement?.request
    const why = { rule: move.rule, text: move.text, expectedAgentId: placement === undefined ? task.agentId ?? null : null,
      ...(placement === undefined ? {} : { expectedPlacementAt: placement.at }),
      ...(request?.signed === false ? { expectedLegacyPlacementId: request.generation } : {}), deadline: Date.now() + HANDOVER_MS }
    const placementGeneration = request?.signed ? request.generation : undefined
    try {
      const expired = move.rule === EXPIRED_TASK_LEASE_RULE
      if ((move.from === self || move.silentOwner !== undefined || expired)
        && !await this.ctx.projects.computerFolderReady(projectId, to.ownerNode)) return 'no folder'
      if (this.disposed) return 'router stopped'
      if (expired) {
        if (task.ownerCounter === undefined) return 'owner changed'
        const result = this.ctx.router.reclaimStarted(move.taskId, to, why, { nodeId: move.from, counter: task.ownerCounter })
        return result.moved ? undefined : result.reason
      }
      if (move.silentOwner !== undefined) {
        const result = this.ctx.router.reclaim(move.taskId, to, why, { nodeId: move.from, ...move.silentOwner })
        return result.moved ? undefined : result.reason
      }
      if (move.from === self) {
        const result = await this.ctx.router.handover(move.taskId, to, why)
        return result.moved ? undefined : result.reason
      }
      const counter = task.ownerCounter
      const operation: HandoverOperation | undefined = supportsReceipts && task.ownerNode === move.from && validHandoverCounter(counter)
        ? { id: handoverOperationId(projectId, move.taskId, move.from, counter, self, to, placementGeneration), projectId, counter,
            ...(placementGeneration === undefined ? {} : { placementGeneration }) } : undefined
      const query = operation === undefined ? undefined : {
        taskId: move.taskId, from: move.from, to: { ownerNode: to.ownerNode, agentId: to.agentId }, operation, deadline: why.deadline,
      }
      if (query !== undefined) this.handoverQueries.save(query)
      let failure = linkedTimeout(this.ctx.nodes.list().find(node => node.id === move.from)?.name ?? move.from)
      let result
      try {
        result = await this.callHandover(move.from, move.taskId, to, operation === undefined ? why : { ...why, operation })
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error)
      }
      if (this.disposed) return 'router stopped'
      if (result?.moved === false || (result?.moved === true
        && (placementGeneration === undefined || result.placementReceipt === operation?.id))) {
        if (query !== undefined) this.handoverQueries.remove(new Set([query.operation.id]))
        return result.moved ? undefined : result.reason
      }
      if (query !== undefined && this.handoverQueryState(query, self, Date.now()) === 'ready') {
        const receipt = await this.readHandoverReceipt(query)
        if (receipt?.moved === true && (placementGeneration === undefined || receipt.placementReceipt === query.operation.id)
          && !this.disposed && this.handoverQueryState(query, self, Date.now()) === 'ready') {
          this.handoverQueries.remove(new Set([query.operation.id]))
          return undefined
        }
      }
      return failure
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }

  private journalPlan(project: Project, board: Task[], plan: ReturnType<typeof routeMoves>, ready: Map<string, number>, now: number): void {
    const byId = new Map(board.map(task => [task.id, task]))
    const fields = (taskId: string) => ({ projectId: project.id, taskId, taskCode: byId.get(taskId)?.code })
    for (const task of board) {
      const since = this.ready.get(task.id)
      if (since === undefined || task.status !== 'In progress' || task.statusAt === undefined || isQueuedForRouting(task)) continue
      this.write('router.started', { ...fields(task.id), data: { waitedMs: task.statusAt - since, wouldMove: this.moved.has(task.id) } })
    }
    const shadow = project.router?.moves !== true && this.ctx.projects.router(project.id)?.moves !== true
    for (const move of plan.moves) {
      ready.set(move.taskId, readySince(byId.get(move.taskId)!, byId))
      if (!shadow || !this.remember(this.moved, move.taskId, JSON.stringify([move.to.nodeId, move.to.agentId]))) continue
      // The winning destination is also a candidate. Give the journal separate
      // objects so its circular-reference guard retains both.
      const recorded = byId.get(move.taskId)?.ownerNode === undefined ? { ...move, from: 'no computer' } : move
      this.write('router.would_move', { ...fields(move.taskId), msg: routingDecisionText(recorded.rule, recorded.text),
        data: { ...recorded, to: { ...recorded.to } } })
      this.decisions.push(now)
    }
    for (const kept of plan.kept) {
      const since = readySince(byId.get(kept.taskId)!, byId)
      ready.set(kept.taskId, since)
      const reason = kept.notice ?? kept.reason
      if (now - since < 120_000 || !this.remember(this.kept, kept.taskId, reason)) continue
      this.write('router.kept', { ...fields(kept.taskId), msg: reason, data: kept })
      this.decisions.push(now)
    }
  }
}
