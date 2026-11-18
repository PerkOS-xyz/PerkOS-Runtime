import { statSync } from 'node:fs'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { Task } from '../../../shared/contract'
import { reviewHold } from '../../../shared/review-limit'
import { pickBuilder, ROUTING_VERSION, type RouterStatus } from '../../../shared/routing'
import { buildersFor } from '../../core/work'
import type { RouterLook } from './look'

declare module '@deepseek-ai/cordis' {
  interface Context {
    router: RouterHand
  }
}

function hasFolder(folder: string | undefined): boolean {
  if (!folder) return false
  try {
    return statSync(folder).isDirectory()
  } catch {
    return false
  }
}

export class RouterHand extends Service {
  private readonly lastEnded = new Map<string, number>()

  private readonly look: RouterLook

  constructor(ctx: Context, startLook: (status: () => RouterStatus) => RouterLook) {
    super(ctx, 'router')
    this.look = startLook(() => this.status())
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

  private builder({ id, name, runtime }: Pick<RouterStatus['builders'][number], 'id' | 'name' | 'runtime'>): RouterStatus['builders'][number] {
    const idleSince = this.lastEnded.get(id)
    return { id, name, runtime, free: !this.ctx.work.busy(id), ...(idleSince === undefined ? {} : { idleSince }) }
  }

  pick(task: Task) {
    const project = this.ctx.projects.project(task.projectId)
    if (project === undefined || task.ownerNode !== this.ctx.nodes.self().id) return undefined
    const { candidates } = buildersFor(this.ctx.bots.list(), project.orgId)
    return pickBuilder(candidates.map(bot => this.builder(bot)))
  }

  overview() {
    return this.look.overview()
  }

  status(): RouterStatus {
    const { nodes, brakes, work } = this.ctx
    const self = nodes.self()
    const { limit, running } = work.builderStatus()
    const latest = this.ctx.get('nodeLoad')?.read().latest
    const bots = this.ctx.bots.list()
    const byBusiness = new Map(this.ctx.orgs.list().map(org => [org.id, buildersFor(bots, org.id).candidates.map(bot => bot.id)]))
    const builderIds = new Set([...byBusiness.values()].flat())

    return {
      version: ROUTING_VERSION,
      at: Date.now(),
      nodeId: self.id,
      name: self.name,
      stopped: brakes.stopped,
      updating: nodes.updater?.updating === true || nodes.updater?.applying === true,
      updatePending: self.updatePending === true,
      takes: true,
      limit,
      working: running,
      queued: work.load().queued,
      ...(latest == null ? {} : { load: { cpuBusy: latest.cpuBusy, at: latest.at } }),
      builders: bots.filter(bot => builderIds.has(bot.id)).map(bot => this.builder(bot)),
      projects: Object.fromEntries(this.ctx.projects.list().map(project => [project.id, {
        folder: hasFolder(project.folder),
        held: reviewHold(project, this.ctx.projects.board(project.id)).held,
        builders: byBusiness.get(project.orgId) ?? [],
      }])),
    }
  }
}
