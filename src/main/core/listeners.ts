import { createHash, randomBytes } from 'node:crypto'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { Listener, ListenerDraft, ListenerTestResult } from '../../shared/contract'
import { BY_ITSELF } from '../../shared/initiator'
import { compileListenerRule, listenerWakeNoteId, matchesListenerRule, normalizeListenerEvent } from '../../shared/listeners'
import { ListenerCloudAdapter } from './listener-cloud'
import { LISTENER_LIMITS, ListenerStore } from './listener-store'
import { Scheduler } from './scheduler'

declare module '@deepseek-ai/cordis' {
  interface Context {
    listeners: Listeners
  }
}

export class Listeners extends Service {
  static readonly inject = ['db', 'nodes', 'bots', 'projects', 'secrets']
  readonly cloud: ListenerCloudAdapter
  private readonly store: ListenerStore
  private readonly ownerNode: string
  private readonly rotatingKeys = new Set<string>()
  private keyRevision = 0

  constructor(ctx: Context, config: { now?: () => number } = {}) {
    super(ctx, 'listeners')
    this.ownerNode = ctx.nodes.self().id
    this.store = new ListenerStore(ctx.db, this.ownerNode, config.now)
    this.cloud = new ListenerCloudAdapter(this.store, undefined, config.now)
    this.store.interruptReservedWakes()
  }

  list(projectId: string): Listener[] {
    this.requireProject(projectId)
    return this.store.list(projectId).filter(listener => listener.ownerNode === this.ownerNode)
  }

  save(projectId: string, draft: ListenerDraft): Listener {
    this.requireProject(projectId)
    if (draft.id !== undefined) this.requireListener(projectId, draft.id)
    this.checkDestination(projectId, draft.action)
    if (draft.action.prompt.length > 8000) {
      const action = draft.action.kind === 'wake-sparky' ? 'Sparky' : 'Board task'
      throw new Error(action + ' instructions must be at most 8000 characters.')
    }
    return this.store.save(projectId, draft)
  }

  pause(projectId: string, id: string, paused: boolean): Listener {
    const listener = this.requireListener(projectId, id)
    if (!paused) this.checkDestination(projectId, listener.action)
    this.store.setEnabled(projectId, id, !paused)
    return { ...listener, enabled: !paused }
  }

  test(projectId: string, id: string, sample: unknown): ListenerTestResult {
    const listener = this.requireListener(projectId, id)
    const source = listener.source.kind
    const event = normalizeListenerEvent(source, sample)
    const matched = matchesListenerRule(compileListenerRule(source, listener.rule), event)
    const run = this.store.recordTest(projectId, id, matched)!
    if (!matched) return { run }
    const { name, action } = listener
    return { run, preview: action.kind === 'wake-sparky' ? { name, ...action, fields: event.fields } : { name, ...action } }
  }

  log(projectId: string, id: string) {
    this.requireListener(projectId, id)
    return this.store.log(projectId, id)
  }

  remove(projectId: string, id: string): void {
    this.requireListener(projectId, id)
    this.revokeWebhookKey(projectId, id)
    this.store.remove(projectId, id)
  }

  removeProject(projectId: string): void {
    for (const listener of this.store.list(projectId)) this.revokeWebhookKey(projectId, listener.id)
    this.store.removeProject(projectId)
  }

  webhookKeyIssued(projectId: string, id: string): boolean {
    this.requireWebhook(projectId, id)
    return this.ctx.secrets.has(this.webhookKeyRef(projectId, id))
  }

  async rotateWebhookKey(projectId: string, id: string): Promise<string> {
    this.requireWebhook(projectId, id)
    const ref = this.webhookKeyRef(projectId, id)
    if (this.rotatingKeys.has(ref)) throw new Error('The webhook key is already being issued.')
    this.rotatingKeys.add(ref)
    try {
      const key = randomBytes(32).toString('hex')
      await this.ctx.secrets.set(ref, key)
      // Keychain encryption can finish after a concurrent listener or project deletion.
      if (!this.ownsWebhook(projectId, id)) {
        this.ctx.secrets.delete(ref)
        throw new Error('Listener not found on this computer.')
      }
      return key
    } finally {
      this.keyRevision++
      this.rotatingKeys.delete(ref)
    }
  }

  async webhookCredential(projectId: string, id: string) {
    if (!this.ownsWebhook(projectId, id)) return
    const ref = this.webhookKeyRef(projectId, id)
    const revision = this.keyRevision
    const key = await this.ctx.secrets.get(ref)
    if (key) return { key, current: () => revision === this.keyRevision && !this.rotatingKeys.has(ref) }
  }

  private revokeWebhookKey(projectId: string, id: string): void {
    this.keyRevision++
    this.ctx.secrets.delete(this.webhookKeyRef(projectId, id))
  }

  private webhookKeyRef(projectId: string, id: string): string {
    return 'listener-webhook/' + JSON.stringify([projectId, id])
  }

  private requireWebhook(projectId: string, id: string): void {
    if (this.requireListener(projectId, id).source.kind !== 'local-webhook') throw new Error('Choose a local webhook listener.')
  }

  private ownsWebhook(projectId: string, id: string): boolean {
    const listener = this.store.get(projectId, id)
    return listener?.ownerNode === this.ownerNode && listener.source.kind === 'local-webhook' &&
      this.ctx.projects.project(projectId) !== undefined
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

  private checkDestination(projectId: string, action: ListenerDraft['action']): void {
    if (action.kind === 'board-task' && !this.validDestination(projectId, action.agentId)) {
      throw new Error('Choose a local agent for this project’s business.')
    }
    if (action.kind === 'wake-sparky' && !this.ctx.get('sparkyDesk')?.listenerWakeTarget(projectId)) {
      throw new Error('Add a local Sparky agent for this project’s business.')
    }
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
        if (this.dispatchDelivery(listener, pending) === 'deferred') break
      }
    }
  }

  private dispatchDelivery(listener: Listener, pending: NonNullable<ReturnType<ListenerStore['nextPending']>>): 'deferred' | void {
    const { projectId, action } = listener
    const { run, event, deliveryKey } = pending
    const complete = (outcome: Parameters<ListenerStore['complete']>[3]) =>
      this.store.complete(projectId, listener.id, run.id, outcome)
    try {
      if (!matchesListenerRule(compileListenerRule(listener.source.kind, listener.rule), event)) {
        complete({ status: 'no-match' })
      } else if (action.kind === 'wake-sparky') {
        const desk = this.ctx.get('sparkyDesk')
        const target = desk?.listenerWakeTarget(projectId)
        if (!desk || !target) {
          complete({ status: 'destination-unavailable' })
          return
        }
        if (desk.listenerWakeBusy(projectId)) return 'deferred'
        if (!complete({ status: 'wake-reserved' })) return
        const finish = (succeeded: boolean) => this.store.finishWake(projectId, listener.id, run.id, succeeded)
        try {
          desk.wakeFromListener(projectId, target, {
            name: listener.name, prompt: action.prompt, fields: event.fields, noteId: listenerWakeNoteId(run.id),
          }, finish)
        } catch {
          finish(false)
        }
      } else if (!this.validDestination(projectId, action.agentId)) {
        complete({ status: 'destination-unavailable' })
      } else {
        const taskId = createHash('sha256').update(JSON.stringify([projectId, listener.id, deliveryKey])).digest('hex')
        this.ctx.db.transaction(() => {
          if (!complete({ status: 'handed-off', taskId })) return
          const suffix = ' (' + run.id + ')'
          this.ctx.projects.createTask({
            projectId, name: listener.name.slice(0, 120 - suffix.length) + suffix,
            prompt: action.prompt, agentId: action.agentId,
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
