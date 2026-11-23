import { createHash } from 'node:crypto'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { Listener, ListenerDraft, ListenerTestResult } from '../../shared/contract'
import { BY_ITSELF } from '../../shared/initiator'
import { compileListenerRule, matchesListenerRule, normalizeListenerEvent } from '../../shared/listeners'
import { LISTENER_LIMITS, ListenerStore } from './listener-store'
import { Scheduler } from './scheduler'

declare module '@deepseek-ai/cordis' {
  interface Context {
    listeners: Listeners
  }
}

export class Listeners extends Service {
  static readonly inject = ['db', 'nodes', 'bots', 'projects']
  private readonly store: ListenerStore
  private readonly ownerNode: string

  constructor(ctx: Context, config: { now?: () => number } = {}) {
    super(ctx, 'listeners')
    this.ownerNode = ctx.nodes.self().id
    this.store = new ListenerStore(ctx.db, this.ownerNode, config.now)
  }

  list(projectId: string): Listener[] {
    this.requireProject(projectId)
    return this.store.list(projectId).filter(listener => listener.ownerNode === this.ownerNode)
  }

  save(projectId: string, draft: ListenerDraft): Listener {
    this.requireProject(projectId)
    if (draft.id !== undefined) this.requireListener(projectId, draft.id)
    if (!this.validDestination(projectId, draft.action.agentId)) throw new Error('Choose a local agent for this project’s business.')
    if (draft.action.prompt.length > 8000) throw new Error('Board task instructions must be at most 8000 characters.')
    return this.store.save(projectId, draft)
  }

  pause(projectId: string, id: string, paused: boolean): Listener {
    const listener = this.requireListener(projectId, id)
    if (!paused && !this.validDestination(projectId, listener.action.agentId)) {
      throw new Error('Choose a local agent for this project’s business.')
    }
    this.store.setEnabled(projectId, id, !paused)
    return { ...listener, enabled: !paused }
  }

  test(projectId: string, id: string, sample: unknown): ListenerTestResult {
    const listener = this.requireListener(projectId, id)
    const source = listener.source.kind
    const matched = matchesListenerRule(compileListenerRule(source, listener.rule), normalizeListenerEvent(source, sample))
    const run = this.store.recordTest(projectId, id, matched)!
    return matched ? { run, preview: { name: listener.name, ...listener.action } } : { run }
  }

  log(projectId: string, id: string) {
    this.requireListener(projectId, id)
    return this.store.log(projectId, id)
  }

  remove(projectId: string, id: string): void {
    this.requireListener(projectId, id)
    this.store.remove(projectId, id)
  }

  removeProject(projectId: string): void {
    this.store.removeProject(projectId)
  }

  /** Internal ingress for authenticated deliveries. */
  accept(projectId: string, id: string, deliveryId: string, payload: unknown) {
    const listener = this.store.get(projectId, id)
    if (listener?.ownerNode !== this.ownerNode || !this.ctx.projects.project(projectId)) return 'missing'
    return this.store.accept(projectId, id, deliveryId, payload)
  }

  private requireProject(projectId: string) {
    const project = this.ctx.projects.project(projectId)
    if (!project) throw new Error('That project no longer exists.')
    return project
  }

  private requireListener(projectId: string, id: string): Listener {
    this.requireProject(projectId)
    const listener = this.store.get(projectId, id)
    if (listener?.ownerNode !== this.ownerNode) throw new Error('Listener not found on this computer.')
    return listener
  }

  private validDestination(projectId: string, agentId: string): boolean {
    const project = this.ctx.projects.project(projectId)
    const agent = this.ctx.bots.get(agentId)
    return project !== undefined && agent !== undefined && (agent.orgId === undefined || agent.orgId === project.orgId)
  }

  dispatch(): void {
    this.store.prune()
    for (const listener of this.store.pendingListeners()) {
      for (let i = 0; i < LISTENER_LIMITS.pendingPerListener; i++) {
        const pending = this.store.nextPending(listener.projectId, listener.id)
        if (!pending) break
        this.dispatchDelivery(listener, pending)
      }
    }
  }

  private dispatchDelivery(listener: Listener, pending: NonNullable<ReturnType<ListenerStore['nextPending']>>): void {
    const { projectId } = listener
    const { run, event, deliveryKey } = pending
    const complete = (outcome: Parameters<ListenerStore['complete']>[3]) =>
      this.store.complete(projectId, listener.id, run.id, outcome)
    try {
      if (!matchesListenerRule(compileListenerRule(listener.source.kind, listener.rule), event)) {
        complete({ status: 'no-match' })
      } else if (!this.validDestination(projectId, listener.action.agentId)) {
        complete({ status: 'destination-unavailable' })
      } else {
        const taskId = createHash('sha256').update(JSON.stringify([projectId, listener.id, deliveryKey])).digest('hex')
        this.ctx.db.transaction(() => {
          if (!complete({ status: 'handed-off', taskId })) return
          const suffix = ' (' + run.id + ')'
          this.ctx.projects.createTask({
            projectId, name: listener.name.slice(0, 120 - suffix.length) + suffix,
            prompt: listener.action.prompt, agentId: listener.action.agentId,
            ownerNode: this.ownerNode, pin: true, status: 'Backlog',
          }, { kind: 'computer', nodeId: this.ownerNode, ...BY_ITSELF }, taskId)
        })
      }
    } catch {
      complete({ status: 'dispatch-failed' })
    }
  }
}

// Use the board scheduler's startup, periodic and change-triggered passes.
export class ListenerScheduler extends Scheduler {
  override async look(): Promise<string[]> {
    try {
      this.ctx.get('listeners')?.dispatch()
    } catch (error) {
      this.ctx.get('log')?.error('scheduler.look', 'listeners.ts', error)
    }
    return super.look()
  }
}
