import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { Listener, ListenerDraft, ListenerMailInbox, ListenerTestResult } from '../../shared/contract'
import { BY_ITSELF } from '../../shared/initiator'
import { compileListenerRule, listenerWakeNoteId, matchesListenerRule, normalizeListenerEvent } from '../../shared/listeners'
import { ListenerCloudAdapter, type ListenerCloudTransport } from './listener-cloud'
import { githubListenerRepository, githubOriginMatches, githubSample } from './listener-github'
import { ListenerMailAdapter, type ListenerMailProvider } from './listener-mail'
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
  private readonly mail: ListenerMailAdapter
  private readonly mailOperations = new Map<string, AbortController>()
  private readonly store: ListenerStore
  private readonly ownerNode: string
  private readonly rotatingKeys = new Set<string>()
  private readonly cloudReplays = new Map<string, AbortController>()
  private readonly lifetime = new AbortController()
  private keyRevision = 0

  constructor(ctx: Context, config: { now?: () => number; cloudTransport?: ListenerCloudTransport; mailProvider?: ListenerMailProvider } = {}) {
    super(ctx, 'listeners')
    this.ownerNode = ctx.nodes.self().id
    this.store = new ListenerStore(ctx.db, this.ownerNode, config.now)
    this.cloud = new ListenerCloudAdapter(this.store, config.cloudTransport, config.now)
    this.mail = new ListenerMailAdapter(config.mailProvider)
    this.store.interruptReservedWakes()
    ctx.effect(() => () => this.lifetime.abort())
  }

  list(projectId: string): Listener[] {
    this.requireProject(projectId)
    return this.store.list(projectId).filter(listener => listener.ownerNode === this.ownerNode)
  }

  save(projectId: string, draft: ListenerDraft): Listener {
    this.checkDraft(projectId, draft)
    if (draft.source.kind !== 'local-webhook') throw new Error('Choose a local webhook.')
    return this.store.save(projectId, draft)
  }

  async saveGitHub(projectId: string, draft: ListenerDraft): Promise<Listener> {
    const availability = this.cloud.githubAvailability()
    if (availability.state === 'unavailable') throw new Error(availability.reason)
    this.checkDraft(projectId, draft)
    compileListenerRule('github', draft.rule)
    if (!draft.name.trim() || draft.name.length > 120 || !draft.action.prompt.trim()) {
      throw new Error('Enter a name and valid action instructions.')
    }
    const repository = await githubListenerRepository(this.requireProject(projectId).folder)
    const current = draft.id === undefined ? undefined : this.requireListener(projectId, draft.id)
    const id = current?.id ?? randomUUID()
    const revision = randomUUID()
    const source = current?.source.kind === 'github' ? current.source : await this.cloud.bindGitHub(
      repository, { projectId, listenerId: id, nodeId: this.ownerNode, revision }, AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(5_000)]),
    )
    this.checkDraft(projectId, draft)
    if (source.repository !== repository || !githubOriginMatches(this.requireProject(projectId).folder, repository)) {
      throw new Error('The GitHub repository changed. Create a listener for the new repository.')
    }
    this.cloudReplays.get(id)?.abort()
    return this.store.save(projectId, draft, { ...source, binding: { ...source.binding, revision } })
  }

  async saveMail(projectId: string, draft: ListenerDraft): Promise<Listener> {
    if (draft.source.kind !== 'email') throw new Error('Choose a dedicated email inbox.')
    this.checkDraft(projectId, draft)
    compileListenerRule('email', draft.rule)
    const existing = draft.id === undefined ? undefined : this.requireListener(projectId, draft.id)
    const inboxId = draft.source.inboxId
    if (existing?.source.kind === 'email') {
      if (existing.source.inbox.inboxId !== inboxId) throw new Error('Create a new listener to change its inbox.')
      return this.store.save(projectId, draft, existing.source)
    }
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(5_000)])
    const inbox = await this.mail.bind(inboxId, signal)
    this.checkDraft(projectId, draft)
    return this.store.save(projectId, draft, { kind: 'email', inbox })
  }

  private checkDraft(projectId: string, draft: ListenerDraft): void {
    this.requireProject(projectId)
    if (draft.id !== undefined && this.requireListener(projectId, draft.id).source.kind !== draft.source.kind) {
      throw new Error('Create a new listener to change its source.')
    }
    this.checkDestination(projectId, draft.action)
    if (draft.action.prompt.length > 8000) {
      const action = draft.action.kind === 'wake-sparky' ? 'Sparky' : 'Board task'
      throw new Error(action + ' instructions must be at most 8000 characters.')
    }
  }

  pause(projectId: string, id: string, paused: boolean): Listener | Promise<Listener> {
    const listener = this.requireListener(projectId, id)
    if (!paused) this.checkDestination(projectId, listener.action)
    if (listener.source.kind === 'email') {
      if (paused) this.mailOperations.get(id)?.abort()
      else if (!listener.enabled) return this.resumeMail(projectId, id, listener.source.inbox)
    }
    if (!paused && listener.source.kind === 'github') {
      const availability = this.cloud.githubAvailability()
      if (availability.state === 'unavailable') throw new Error(availability.reason)
      if (!githubOriginMatches(this.requireProject(projectId).folder, listener.source.repository)) {
        throw new Error('The project’s GitHub repository changed.')
      }
    }
    if (listener.enabled !== !paused) this.cloudReplays.get(id)?.abort()
    this.store.setEnabled(projectId, id, !paused)
    return this.requireListener(projectId, id)
  }

  private async resumeMail(projectId: string, id: string, inbox: ListenerMailInbox) {
    const operation = this.beginMailOperation(id)
    if (!operation) throw new Error('An inbox connection check is in progress.')
    try {
      return await this.mail.checkpoint(inbox, operation.signal, cursor => {
        const current = this.requireListener(projectId, id)
        this.checkDestination(projectId, current.action)
        this.store.setEnabled(projectId, id, true, cursor)
        return this.requireListener(projectId, id)
      })
    } finally {
      operation.finish()
    }
  }

  test(projectId: string, id: string, sample: unknown): ListenerTestResult {
    const listener = this.requireListener(projectId, id)
    const source = listener.source.kind
    const event = source === 'github' ? githubSample(sample) : normalizeListenerEvent(source, sample)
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
    this.cloudReplays.get(id)?.abort()
    this.mailOperations.get(id)?.abort()
    this.revokeWebhookKey(projectId, id)
    this.store.remove(projectId, id)
  }

  removeProject(projectId: string): void {
    for (const listener of this.store.list(projectId)) {
      this.cloudReplays.get(listener.id)?.abort()
      this.mailOperations.get(listener.id)?.abort()
      this.revokeWebhookKey(projectId, listener.id)
    }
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

  async replayGitHub(): Promise<void> {
    if (this.cloud.githubAvailability().state !== 'available' || this.lifetime.signal.aborted) return
    for (const { id, projectId, source } of this.store.activeListeners('github')) {
      if (source.kind !== 'github' || this.cloudReplays.has(id)) continue
      const current = () => {
        const listener = this.store.get(projectId, id)
        if (listener?.enabled && listener.source.kind === 'github' &&
          githubOriginMatches(this.ctx.projects.project(projectId)?.folder, listener.source.repository)) {
          return { state: 'active' as const, binding: listener.source.binding }
        }
      }
      const controller = new AbortController()
      this.cloudReplays.set(id, controller)
      try {
        const signal = AbortSignal.any([controller.signal, this.lifetime.signal, AbortSignal.timeout(5_000)])
        await this.cloud.replay(current, signal, source)
      } catch (error) {
        this.ctx.get('log')?.error('scheduler.look', 'listener-cloud.ts', error)
      } finally {
        this.cloudReplays.delete(id)
      }
    }
  }

  private beginMailOperation(id: string) {
    const active = this.mailOperations.get(id)
    if (this.lifetime.signal.aborted || (active && !active.signal.aborted)) return
    const controller = new AbortController()
    this.mailOperations.set(id, controller)
    return {
      signal: AbortSignal.any([controller.signal, this.lifetime.signal, AbortSignal.timeout(5_000)]),
      finish: () => {
        if (this.mailOperations.get(id) === controller) this.mailOperations.delete(id)
      },
    }
  }

  async pollMail(): Promise<void> {
    for (const { id, projectId, source } of this.store.activeListeners('email')) {
      if (source.kind !== 'email' || !this.ctx.projects.project(projectId)) continue
      const state = this.store.mailState(projectId, id)
      if (!state) continue
      const operation = this.beginMailOperation(id)
      if (!operation) continue
      try {
        await this.mail.poll(source.inbox, state.cursor, operation.signal, (cursor, deliveries) => {
          if (this.ctx.projects.project(projectId)) this.store.acceptMail(projectId, id, state, cursor, deliveries)
        })
      } catch {
        if (!operation.signal.aborted) {
          this.ctx.get('log')?.error('scheduler.look', 'listener-mail.ts', new Error('Inbox poll failed. The cursor was retained.'))
        }
      } finally {
        operation.finish()
      }
    }
  }

  dispatch(): void {
    this.store.prune()
    for (const listener of this.store.pendingListeners()) {
      const source = listener.source
      const originMatches = source.kind !== 'github' ||
        githubOriginMatches(this.ctx.projects.project(listener.projectId)?.folder, source.repository)
      for (let i = 0; i < LISTENER_LIMITS.pendingPerListener; i++) {
        const pending = this.store.nextPending(listener.projectId, listener.id)
        if (!pending) break
        if (!originMatches) this.store.complete(listener.projectId, listener.id, pending.run.id, { status: 'dispatch-failed' })
        else if (this.dispatchDelivery(listener, pending) === 'deferred') break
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
      const listeners = this.ctx.get('listeners')
      await listeners?.replayGitHub()
      await listeners?.pollMail()
      listeners?.dispatch()
    } catch (error) {
      this.ctx.get('log')?.error('scheduler.look', 'listeners.ts', error)
    }
    return super.look()
  }
}
