import { join } from 'node:path'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { Bot, Project, Task } from '../../../shared/contract'
import { agentAccessBlock } from '../../../shared/agent-access'
import { buildAccessNotice } from '../../../shared/command-status'
import { reviewHold } from '../../../shared/review-limit'
import { buildAgentExclusion, buildNodeExclusion, EXPIRED_TASK_LEASE_RULE, isQueuedForRouting, neverStarted, OWNER_SILENCE_MS, pickBuilder, plainFolderReason, routingDecisionText, ROUTING_VERSION, taskLeaseExpired, type RouterStatus } from '../../../shared/routing'
import { waitingForTask } from '../../../shared/tasks'
import { readJson, writeJson } from '../../core/store'
import { buildCandidates, buildersFor, supportsRemoteAccess } from '../../../shared/setup'
import { builderTargetLimit } from '../../core/capacity'
import { isFolderWait, type BoardPass } from '../../core/projects'
import { localBuilderModel, localRuntimeAccess, projectBuilders } from '../../core/runtime'
import type { RouterLook } from './look'
import { isBorrowedSeat } from '../lending/borrower'
import { projectScope } from '../../core/board'
import type { HandoverOperation } from './handover-receipt'

declare module '@deepseek-ai/cordis' {
  interface Context {
    router: RouterHand
  }
}

interface HandoverTarget {
  ownerNode: string
  ownerName: string
  agentId?: string
  agentName?: string
}

const FOLDER_REFRESH_MS = 5_000
type FolderStatus = { ready: boolean; probe?: AbortController }

interface HandoverWhy {
  rule: string
  text: string
  expectedAgentId?: string | null
  expectedPlacementAt?: number | undefined
  expectedLegacyPlacementId?: string
  deadline?: number
  operation?: HandoverOperation & { allowed: () => boolean }
}

type HandoverResult = { moved: true; placementReceipt?: string } | { moved: false; reason: string }
type ReclaimOwner = { nodeId: string; name: string; at: number } | { nodeId: string; counter: number }

export function journalHandover(ctx: Context, taskId: string, task: Task | undefined, to: string | undefined, rule: string | undefined, reason: string, moved: boolean): void {
  ctx.get('log')?.write('info', moved ? 'router.handed_over' : 'router.handover_refused', {
    taskId, taskCode: task?.code, projectId: task?.projectId,
    ...(moved && rule !== undefined ? { msg: routingDecisionText(rule, reason) } : {}),
    data: { task: taskId, from: task?.ownerNode ?? ctx.nodes.self().id, to, rule, reason },
  })
}

export class RouterHand extends Service {
  private readonly lastEnded = new Map<string, number>()
  private readonly projectSettings = new Map<string, Project>()
  private readonly reviewHolds = new Map<string, { project: Project; tasks: Task[]; held: boolean }>()
  private readonly folders = new Map<string, FolderStatus>()

  private readonly look: RouterLook

  private readonly settingsFile: string
  private acceptingTasks: boolean

  constructor(ctx: Context, dataDir: string, startLook: (status: (snapshot?: BoardPass) => RouterStatus) => RouterLook) {
    super(ctx, 'router')
    this.settingsFile = join(dataDir, 'router-settings.json')
    const saved = readJson(this.settingsFile, {}) as { takes?: boolean } | null
    this.acceptingTasks = saved?.takes !== false
    for (const { project } of ctx.projects.boardSnapshot().values()) {
      this.projectSettings.set(project.id, project)
      this.folders.set(project.id, { ready: ctx.projects.readyFolder(project.id) !== undefined })
    }
    ctx.on('projects/changed', projects => {
      const ids = new Set(projects.map(project => project.id))
      for (const id of this.projectSettings.keys()) if (!ids.has(id)) {
        this.projectSettings.delete(id)
        this.reviewHolds.delete(id)
        this.folders.get(id)?.probe?.abort()
        this.folders.delete(id)
      }
      for (const project of projects) {
        const previous = this.projectSettings.get(project.id)
        this.projectSettings.set(project.id, project)
        if (!previous || previous.folder !== project.folder) {
          this.folders.get(project.id)?.probe?.abort()
          this.folders.set(project.id, { ready: false })
        }
      }
    }, { prepend: true })
    ctx.on('projects/folder', id => {
      this.folders.get(id)?.probe?.abort()
      if (!this.projectSettings.has(id)) return
      const folder = { ready: false }
      this.folders.set(id, folder)
      void this.refreshFolder(id, folder)
    })
    ctx.effect(() => {
      let refreshing = false
      const timer = setInterval(async () => {
        if (refreshing) return
        refreshing = true
        try {
          for (const [id, folder] of this.folders) await this.refreshFolder(id, folder)
        } finally { refreshing = false }
      }, FOLDER_REFRESH_MS).unref()
      return () => {
        clearInterval(timer)
        for (const folder of this.folders.values()) folder.probe?.abort()
        this.folders.clear()
      }
    })
    this.look = startLook(snapshot => this.status(snapshot))
    let working = new Map(ctx.work.states().filter(run => run.state === 'working').map(run => [run.taskId, run.agentId]))
    ctx.on('work/changed', work => {
      const current = new Map(work.filter(run => run.state === 'working').map(run => [run.taskId, run.agentId]))
      const at = Date.now()
      for (const [taskId, agentId] of working) {
        if (current.get(taskId) !== agentId) this.lastEnded.set(agentId, at)
      }
      working = current
    })
  }

  private isHeld(project: Project, tasks: Task[]): boolean {
    const cached = this.reviewHolds.get(project.id)
    if (cached?.tasks === tasks && cached.project.reviewLimit === project.reviewLimit) return cached.held
    const held = reviewHold(project, tasks).held
    this.reviewHolds.set(project.id, { project, tasks, held })
    return held
  }

  private async refreshFolder(id: string, folder: FolderStatus): Promise<void> {
    if (folder.probe !== undefined) return
    const probe = new AbortController()
    folder.probe = probe
    try {
      folder.ready = await this.ctx.projects.checkRoutingFolder(id, probe.signal)
    } catch (error) {
      folder.ready = false
      if (!probe.signal.aborted) this.ctx.get('log')?.error('router.look', 'hand.ts refreshFolder', error)
    } finally { folder.probe = undefined }
  }

  private builder(bot: Bot): RouterStatus['builders'][number] {
    const { id, name, runtime, role } = bot
    const notice = bot.accessCheck?.projectId === undefined ? agentAccessBlock(bot.accessCheck) : undefined
    const idleSince = this.lastEnded.get(id)
    const model = localBuilderModel(this.ctx, bot)
    return {
      id, name, runtime, role, ...model, accessLevels: localRuntimeAccess(this.ctx, runtime),
      free: notice === undefined && this.ctx.get('runtimes')?.connectionRestUntil(runtime) === undefined && !this.ctx.work.busy(id),
      ...(notice === undefined ? {} : { buildAccessNotice: notice }),
      ...(idleSince === undefined ? {} : { idleSince }),
    }
  }

  pick(task: Task, eligible?: (bot: Bot) => boolean) {
    const project = this.ctx.projects.project(task.projectId)
    if (project === undefined || task.ownerNode !== this.ctx.nodes.self().id || !this.ctx.projects.readyFolder(project.id)
      || this.ctx.work.githubAccessBlocked(project.id)) return undefined
    const { candidates } = projectBuilders(this.ctx, project)
    return pickBuilder((eligible === undefined ? candidates : candidates.filter(eligible)).map(bot => this.builder(bot)))
  }

  handover(taskId: string, to: HandoverTarget, why: HandoverWhy): HandoverResult | Promise<HandoverResult> {
    const task = this.ctx.projects.task(taskId)
    if (why.rule !== 'placed' && task?.ownerNode === this.ctx.nodes.self().id && isQueuedForRouting(task) && this.hasWorkAhead(task)) {
      return this.ctx.work.canRebalance(task, 'queued').then(clean => this.moveTask(taskId, to, why, undefined, clean ? task : undefined))
    }
    return this.moveTask(taskId, to, why)
  }

  checkHandoverReceipt(taskId: string, to: HandoverTarget, operation: NonNullable<HandoverWhy['operation']>): HandoverResult | undefined {
    if (!operation.allowed()) return { moved: false, reason: 'router handover is no longer authorized' }
    const scope = projectScope(operation.projectId)
    if (operation.placementGeneration !== undefined) {
      if (this.ctx.oplog.routerPlacementReceipt(scope, taskId, operation.id, operation.counter, to.ownerNode, operation.placementGeneration)) {
        return { moved: true, placementReceipt: operation.id }
      }
    } else if (this.ctx.oplog.routerHandoverReceipt(scope, taskId, operation.id, operation.counter, to.ownerNode)) return { moved: true }
    if (operation.receiptOnly) return { moved: false, reason: 'handover receipt unavailable' }
  }

  private hasWorkAhead(task: Task): boolean {
    return this.ctx.work.states().some(run => run.agentId === task.agentId && run.taskId !== task.id
      && (run.state === 'working' || !isFolderWait(run.text)))
  }

  /** The local project router can reclaim an unstarted task after a linked owner goes silent. */
  reclaim(taskId: string, to: HandoverTarget, why: HandoverWhy, owner: { nodeId: string; name: string; at: number }): HandoverResult {
    return this.moveTask(taskId, to, why, owner)
  }

  reclaimStarted(taskId: string, to: HandoverTarget, why: HandoverWhy, owner: { nodeId: string; counter: number }): HandoverResult {
    const result = this.moveTask(taskId, to, why, owner)
    if (result.moved && why.rule === EXPIRED_TASK_LEASE_RULE) {
      const task = this.ctx.projects.task(taskId)
      const receipt = task?.route?.last.at(-1)?.receipt
      if (task !== undefined && receipt !== undefined && !this.ctx.oplog.routerReclaimReceipt(projectScope(task.projectId), taskId, receipt)) {
        throw new Error('The result of the expired lease reclaim could not be confirmed.')
      }
    }
    return result
  }

  /** The lender can go quiet while the task's board owner is still online. */
  reclaimBorrowed(task: Task): boolean {
    const { projects, nodes, work, brakes } = this.ctx
    const project = projects.project(task.projectId)
    if (brakes.stopped || !project?.autoRun || project.rebalanceWaiting === false
      || project.router?.nodeId !== nodes.self().id || project.router.moves !== true
      || this.ctx.get('scheduler')?.sharedStartsHeld(project) || !isBorrowedSeat(task.agentId)
      || !taskLeaseExpired(task, projects.taskLease(task), Date.now())) return false
    const reason = 'The lending computer has been quiet for 30 minutes.'
    const moved = work.takeBackBorrowed(task, reason)
    if (moved) journalHandover(this.ctx, task.id, task, task.ownerNode, EXPIRED_TASK_LEASE_RULE, reason, true)
    return moved
  }

  private moveTask(taskId: string, to: HandoverTarget, why: HandoverWhy, reclaim?: ReclaimOwner, checkedQueue?: Task): HandoverResult {
    const { brakes, bots, nodes, projects, work } = this.ctx
    const self = nodes.self()
    const task = projects.task(taskId)
    const project = task === undefined ? undefined : projects.project(task.projectId)
    const refuse = (reason: string): HandoverResult => {
      journalHandover(this.ctx, taskId, task, to.ownerNode, why.rule, reason, false)
      return { moved: false, reason }
    }
    if (brakes.stopped) return refuse('emergency stop')
    if (task === undefined) return refuse('task missing')
    const operation = why.operation
    if (operation !== undefined) {
      const known = this.checkHandoverReceipt(taskId, to, operation)
      if (known !== undefined) return known.moved ? known : refuse(known.reason)
      if (task.ownerNode !== self.id || task.projectId !== operation.projectId || task.ownerCounter !== operation.counter
        || !this.ctx.oplog.signedHandoverOwner(projectScope(task.projectId), taskId, operation.counter)) return refuse('owner changed')
    }
    if (isBorrowedSeat(task.agentId) && reclaim === undefined) return refuse('task is assigned to a borrowed seat')
    if (project !== undefined && this.ctx.get('scheduler')?.sharedStartsHeld(project)) return refuse('waiting for shared project sync')
    const ownerless = task.ownerNode === undefined
    const expired = reclaim !== undefined && 'counter' in reclaim
    if (reclaim === undefined) {
      if (!ownerless && task.ownerNode !== self.id) return refuse('not the owner')
    } else {
      if (project?.router?.nodeId !== self.id || project.router.moves !== true) return refuse('router moves are off here')
      if (task.ownerNode !== reclaim.nodeId || reclaim.nodeId === self.id) return refuse('owner changed')
      if (why.rule === 'placed') return refuse('placement needs its owner')
      if (expired) {
        if (task.ownerCounter !== reclaim.counter) return refuse('owner changed')
        if (!taskLeaseExpired(task, projects.taskLease(task), Date.now())) return refuse('task lease is no longer expired')
      } else {
        const link = nodes.list().find(node => node.id === reclaim.nodeId)
        if (link === undefined || Date.now() - Math.max(reclaim.at, link.lastSeenAt ?? -Infinity) < OWNER_SILENCE_MS) {
          return refuse('owner has not been silent for five minutes')
        }
      }
    }
    if (why.deadline !== undefined && Date.now() >= why.deadline) return refuse('handover expired')
    if (why.expectedAgentId !== undefined && (task.agentId ?? null) !== why.expectedAgentId) return refuse('agent changed')
    const folderRestriction = plainFolderReason(project?.plainFolderHost, to.ownerNode)
    if (folderRestriction !== undefined) return refuse(folderRestriction)
    if (project !== undefined && to.ownerNode === self.id && work.githubAccessBlocked(project.id)) return refuse('GitHub access is blocked')
    const exclusion = project && buildNodeExclusion(project, to.ownerNode)
    if (exclusion !== undefined) return refuse(exclusion)
    const agentExclusion = project && ((expired ? undefined : buildAgentExclusion(project, task.ownerNode ?? self.id, task.agentId))
      ?? buildAgentExclusion(project, to.ownerNode, to.agentId))
    if (agentExclusion !== undefined) return refuse(agentExclusion)
    if (why.rule === 'placed') {
      if (project?.router?.moves !== true) return refuse('router moves are off')
      if (task.placement === undefined) return refuse('placement cleared')
      if (why.expectedPlacementAt !== undefined && task.placement.at !== why.expectedPlacementAt) return refuse('placement changed')
      if (operation !== undefined || why.expectedLegacyPlacementId !== undefined) {
        const placement = this.ctx.oplog.routerPlacementRequest(projectScope(task.projectId), taskId, self.id, task.ownerCounter)
        if (placement === undefined || placement.signed !== (operation !== undefined)
          || placement.generation !== (operation?.placementGeneration ?? why.expectedLegacyPlacementId)) return refuse('placement changed')
      }
      if (task.agentId !== undefined || to.agentId !== undefined) return refuse('placement must have no agent')
      if (task.status !== 'Backlog' || task.dispatchState !== undefined) return refuse('not waiting in Backlog')
      if (!work.canRebalance(task)) return refuse('task cannot be placed')
      const assigned = projects.reassign(taskId, { ownerNode: to.ownerNode, ownerName: to.ownerName,
        placement: operation === undefined ? null : { receipt: operation.id } })
      if (assigned.ownerNode !== to.ownerNode || assigned.placement !== undefined) return refuse('ownership authority is unavailable')
      if (operation === undefined) return { moved: true }
      const confirmed = this.checkHandoverReceipt(taskId, to, operation)
      if (confirmed?.moved !== true) throw new Error('The result of the placement could not be confirmed.')
      return confirmed
    }
    if (project?.autoRun !== true) return refuse('board does not run on its own')
    if (project.rebalanceWaiting === false) return refuse('moving waiting tasks is off')
    const at = Date.now()
    const route = task.route
    const queued = isQueuedForRouting(task)
    if (!expired) {
      if (queued ? !this.hasWorkAhead(task) : task.status !== 'Backlog' || task.dispatchState !== undefined) {
        return refuse('not waiting in Backlog')
      }
      if (waitingForTask(task, id => projects.task(id, project.id)).length > 0) return refuse('waiting for a parent')
      if (task.pin !== undefined) return refuse('pinned')
      if (task.placement !== undefined) return refuse('awaiting placement')
      if (queued) {
        if (checkedQueue !== task || work.states().some(run => run.taskId === taskId && run.state === 'working')) {
          return refuse('queued task started or its folder was not verified clean')
        }
      } else if (!neverStarted(task) || !work.canRebalance(task)) return refuse('started before')
      if ((route?.moves ?? 0) >= 2) return refuse('moved twice')
      if (route !== undefined && at - route.at <= 300_000) return refuse('moved lately')
    }
    if (to.ownerNode === task.ownerNode) return refuse('same computer')
    const roster = to.agentId !== undefined || reclaim !== undefined ? this.ctx.get('roster')?.list() : undefined
    if (to.agentId !== undefined) {
      const node = roster?.find(node => node.nodeId === to.ownerNode)
      const agent = node?.agents.find(each => each.id === to.agentId)
      const blocked = buildAccessNotice((to.ownerNode === self.id ? bots.get(to.agentId) : undefined) ?? agent, project.id)
      if (blocked !== undefined) return refuse(blocked)
      if (agent === undefined || !supportsRemoteAccess(project, node, agent.runtime, agent.accessLevels)) {
        return refuse('The destination agent cannot work at this project’s access level.')
      }
      const destination = nodes.list().find(node => node.id === to.ownerNode)
      if (buildCandidates([agent], destination?.pressure).length === 0) {
        return refuse('The destination agent cannot build right now.')
      }
    }

    const sourceAgent = reclaim === undefined ? bots.get(task.agentId ?? '')
      : roster?.find(node => node.nodeId === reclaim.nodeId)?.agents.find(agent => agent.id === task.agentId)
    const runtime = route === undefined ? sourceAgent?.runtime : route.runtime
    const agentName = to.agentId === undefined ? undefined : to.agentName
    const where = `${to.ownerName}${agentName === undefined ? '' : `, ${agentName}`}`
    const fromName = reclaim === undefined ? (ownerless ? 'no computer' : self.name)
      : expired ? task.ownerName ?? reclaim.nodeId : reclaim.name
    const scope = projectScope(task.projectId)
    const reclaimProof = expired && why.rule === EXPIRED_TASK_LEASE_RULE
      ? this.ctx.oplog.routerReclaimProof(scope, taskId, reclaim.nodeId, reclaim.counter, to.ownerNode, to.agentId, at) : undefined
    const move = {
      at, from: task.ownerNode ?? '', fromName, to: to.ownerNode, toName: to.ownerName,
      ...(agentName === undefined ? {} : { agentName }), rule: why.rule, text: why.text,
      ...(operation === undefined ? {} : { receipt: operation.id }),
      ...reclaimProof,
    }
    const assigned = projects.reassign(taskId, {
      ownerNode: to.ownerNode, ownerName: to.ownerName, agentId: to.agentId, agentName,
      rebalanceNotice: ownerless ? `Assigned to ${where}: ${why.text}` : `Moved from ${fromName} to ${where}: ${why.text}`,
      route: { moves: (route?.moves ?? 0) + 1, at, runtime, last: [...(route?.last ?? []), move].slice(-3) },
      ...(expired || queued ? { recoverStarted: true } : {}),
    })
    if (assigned.ownerNode !== to.ownerNode || assigned.agentId !== to.agentId || assigned.route?.moves !== (route?.moves ?? 0) + 1) {
      return refuse('ownership authority is unavailable')
    }
    if (operation !== undefined && this.checkHandoverReceipt(taskId, to, operation)?.moved !== true) {
      throw new Error('The result of the handover could not be confirmed.')
    }
    journalHandover(this.ctx, taskId, task, to.ownerNode, why.rule, why.text, true)
    return { moved: true }
  }

  overview() {
    return this.look.overview()
  }

  get takes(): boolean {
    return this.acceptingTasks
  }

  setTakes(takes: boolean): boolean {
    writeJson(this.settingsFile, { takes })
    this.acceptingTasks = takes
    return takes
  }

  status(snapshot = this.ctx.projects.boardSnapshot()): RouterStatus {
    const { nodes, brakes, work } = this.ctx
    const self = nodes.self()
    const { limit, running, queued, setting, hold, load, cores } = work.builderStatus()
    const latest = this.ctx.get('nodeLoad')?.latest
    const bots = this.ctx.bots.list()
    const byBusiness = new Map(this.ctx.orgs.list().map(org => [org.id, buildersFor(bots, org.id).candidates.map(bot => bot.id)]))
    const builderIds = new Set([...byBusiness.values()].flat())
    const assigned = new Set<string>()
    const workAhead = new Set<string>()
    for (const run of work.states()) {
      if (run.state === 'queued' && isFolderWait(run.text)) continue
      if (run.state === 'working' || assigned.has(run.agentId)) workAhead.add(run.agentId)
      assigned.add(run.agentId)
    }
    const builders = bots.filter(bot => builderIds.has(bot.id)).map(bot => this.builder(bot))
    const hasAccessFailure = builders.some(bot => bot.buildAccessNotice !== undefined)

    return {
      version: ROUTING_VERSION,
      handoverReceipts: true,
      placementReceipts: true,
      at: Date.now(),
      nodeId: self.id,
      name: self.name,
      stopped: brakes.stopped,
      updating: nodes.updater?.holdingStarts === true,
      updatePending: self.updatePending === true,
      takes: this.takes,
      limit,
      targetLimit: setting === undefined ? limit : builderTargetLimit(setting, cores),
      builderSetting: setting,
      ...(load === undefined ? {} : { builderLoad: { load, cores } }),
      ...(hold === undefined ? {} : { hold }),
      working: running,
      queued,
      ...(latest == null ? {} : { load: { cpuBusy: latest.cpuBusy, at: latest.at } }),
      ...(latest == null ? {} : { memory: { freePercent: latest.memoryFreePercent, swapUsedPercent: latest.swapUsedPercent, at: latest.at } }),
      workAhead: [...workAhead].filter(id => builderIds.has(id)),
      builders,
      projects: Object.fromEntries(Array.from(snapshot.values(), ({ project, tasks }) => {
        const { candidates, accessFailures, permissionsBlocked } = projectBuilders(this.ctx, project, true)
        return [project.id, {
          folder: this.folders.get(project.id)?.ready === true,
          held: this.isHeld(project, tasks),
          ...(permissionsBlocked ? { permissionsBlocked: true as const } : {}),
          ...(work.githubAccessBlocked(project.id) ? { githubAccessBlocked: true as const } : {}),
          // The router applies its copy of the shared project exclusions, even to status from older peers.
          builders: candidates.map(bot => bot.id),
          ...(hasAccessFailure || accessFailures.length > 0
            ? { accessFailures: Object.fromEntries(accessFailures.map(({ id, reason }) => [id, reason])) } : {}),
        }]
      })),
    }
  }
}
