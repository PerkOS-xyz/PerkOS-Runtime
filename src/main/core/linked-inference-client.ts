import { createHash, createHmac, randomBytes } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { LOCAL_INFERENCE_RESERVATION, type LinkedInferenceDeskView, type Task } from '../../shared/contract'
import type { BotRuntime } from './runtime'
import { openLinkedInferenceRuntime } from './reserved-inference-runtime'
import { readLinkedInferenceBinding, type LinkedInferenceBinding, type LinkedInferenceGrant, type LinkedInferenceModels } from '../../shared/linked-inference'

type Seat = LinkedInferenceDeskView['seats'][number] & { binding: LinkedInferenceBinding }
type TaskScope = { id: string; selection: string }
type Reservation = {
  nodeId: string
  identity: string
  binding: LinkedInferenceBinding
  grant: LinkedInferenceGrant
  models: LinkedInferenceModels
  stop: AbortController
  selectionKey: Buffer
  task?: TaskScope
  releasePending?: true
}

export const LINKED_BUILD_WAIT = 'Choose this task again after approving a linked inference reservation.'
export const LINKED_BUILD_ENDED = 'The linked inference reservation ended before this build could finish.'

export interface LinkedInferenceRun {
  runtime: BotRuntime
  model: string
  signal: AbortSignal
  validate(): void
  confirm(): Promise<void>
  close(): void
}

export class LinkedInferenceClient {
  private readonly reservations = new Map<string, Reservation>()
  private readonly pending = new Set<string>()
  private disposed = false

  constructor(private readonly ctx: Context) {}

  private seats(projectId: string): Seat[] {
    if (this.disposed) return []
    const project = this.ctx.projects.project(projectId)
    const desk = project?.desk?.descriptor
    if (!project || !desk || project.access === 'full' || !this.ctx.projects.projectMadeHere(projectId)) return []
    const local = this.ctx.nodes.self().id
    const columns = this.ctx.projects.boardColumns(projectId)
    return desk.seats.flatMap(seat => {
      const buildColumns = columns?.filter(column => column.kind === 'build' && column.seat === seat.id)
      if (seat.role.trim().toLowerCase() !== 'builder' || buildColumns?.length === 0) return []
      const assignment = project.team?.find(each => each.seat === seat.id && each.nodeId === local)
      const agent = assignment && this.ctx.bots.get(assignment.agentId)
      if (agent === undefined || agent.orgId !== project.orgId || agent.role.trim().toLowerCase() !== 'builder') return []
      const revision = createHash('sha256').update(JSON.stringify([
        projectId, project.orgId, desk.id, desk.version, seat, buildColumns, agent.id, agent.createdAt, agent.profileVersion,
        agent.runtime, agent.model, project.folder, project.access ?? 'ask', project.allow, project.sanitizeKnowledge,
      ])).digest('hex')
      const binding = readLinkedInferenceBinding({ projectId, seatId: seat.id, agentId: agent.id, revision })
      return binding ? [{ id: seat.id, name: seat.name, agentName: agent.name, binding }] : []
    })
  }

  private providers(): LinkedInferenceDeskView['providers'] {
    return this.ctx.nodes.list().flatMap(({ id, name, state, encrypted, fingerprint, permissionEnded }) =>
      state === 'online' && encrypted === true && fingerprint !== undefined && permissionEnded === undefined ? [{ id, name }] : [])
  }

  private current(binding: LinkedInferenceBinding): boolean {
    return !this.disposed && this.seats(binding.projectId).some(seat => seat.id === binding.seatId && seat.binding.revision === binding.revision)
  }

  private matchesSeat(task: Task, binding: LinkedInferenceBinding): boolean {
    if (task.projectId !== binding.projectId || !this.ctx.projects.owns(task)) return false
    const stage = this.ctx.projects.taskStage(task)
    if (stage.kind === 'legacy') return task.agentId === binding.agentId
    return stage.kind === 'build' && stage.seat?.seat === binding.seatId && stage.seat.agentId === binding.agentId
  }

  private available(reservation: Reservation): boolean {
    return !reservation.stop.signal.aborted && !reservation.releasePending && reservation.grant.expiresAt > Date.now()
      && this.current(reservation.binding) && this.ctx.nodes.linkedInferenceIdentity(reservation.nodeId) === reservation.identity
  }

  private matchesTask(task: Task | undefined, reservation: Reservation): boolean {
    const selected = reservation.task
    return task !== undefined && selected?.id === task.id && (task.status === 'Backlog' || task.status === 'In progress')
      && this.matchesSeat(task, reservation.binding) && selected.selection === this.taskSelection(task, reservation)
  }

  private canSelect(task: Task, reservation: Reservation): boolean {
    return reservation.models.requestsLeft > 0 && task.cloudRunIntent === undefined && task.status === 'Backlog'
      && this.matchesSeat(task, reservation.binding)
      && (task.linkedInference === true || (task.attempt === undefined && task.result === undefined))
      && (reservation.task === undefined || reservation.task.id === task.id)
  }

  private taskSelection(task: Task, reservation: Reservation): string {
    return createHmac('sha256', reservation.selectionKey).update(JSON.stringify([
      task.projectId, task.id, task.name, task.prompt, task.acceptance, task.files, task.feedback,
    ])).digest('hex')
  }

  selectTask(task: Task, selection: string): void {
    this.revalidate()
    const reservation = this.reservations.get(task.projectId)
    if (reservation === undefined || !this.available(reservation) || !this.canSelect(task, reservation)
      || selection !== this.taskSelection(task, reservation)) throw new Error(LINKED_BUILD_WAIT)
    reservation.task = { id: task.id, selection }
  }

  canRun(task: Task): boolean {
    const reservation = this.reservations.get(task.projectId)
    return reservation !== undefined && reservation.models.requestsLeft > 0 && this.available(reservation) && this.matchesTask(task, reservation)
  }

  async openForTask(task: Task, agentId: string, signal: AbortSignal): Promise<LinkedInferenceRun> {
    const reservation = this.reservations.get(task.projectId)
    if (reservation === undefined || reservation.binding.agentId !== agentId || !this.canRun(task)) throw new Error(LINKED_BUILD_WAIT)
    const { nodeId, identity, binding, grant } = reservation
    const expiry = AbortSignal.timeout(Math.min(LOCAL_INFERENCE_RESERVATION.durationMs, Math.max(0, grant.expiresAt - Date.now())))
    const lifetime = AbortSignal.any([reservation.stop.signal, expiry])
    const runSignal = AbortSignal.any([lifetime, signal])
    const release = () => {
      if (this.reservations.get(task.projectId) === reservation && !reservation.releasePending) void this.release(task.projectId)
    }
    const validate = () => {
      const current = this.ctx.projects.task(task.id, task.projectId)
      if (lifetime.aborted || this.reservations.get(task.projectId) !== reservation
        || !this.available(reservation) || !this.matchesTask(current, reservation)) throw new Error(LINKED_BUILD_ENDED)
      signal.throwIfAborted()
    }
    try {
      validate()
      const opened = await openLinkedInferenceRuntime({
        model: grant.model, signal: runSignal,
        models: async requestSignal => {
          requestSignal.throwIfAborted()
          validate()
          const models = await this.ctx.nodes.linkedInferenceModels(nodeId, grant.id, binding, identity)
          requestSignal.throwIfAborted()
          validate()
          return models
        },
        chat: async (body, requestSignal) => {
          requestSignal.throwIfAborted()
          validate()
          const response = await this.ctx.nodes.linkedInferenceChat(nodeId, grant.id, binding, body, requestSignal, { identity, onUnavailable: release })
          try {
            if ([401, 403, 409].includes(response.status)) release()
            requestSignal.throwIfAborted()
            validate()
            return response
          } catch (error) {
            // Silent: A cleanup failure must preserve the original request error.
            await response.body?.cancel().catch(() => {})
            throw error
          }
        },
      })
      try { validate() } catch (error) { opened.close(); throw error }
      const confirm = async () => {
        validate()
        try {
          if (!await this.ctx.nodes.linkedInferenceActive(nodeId, grant.id, binding, identity)) throw new Error(LINKED_BUILD_ENDED)
          validate()
        } catch {
          release()
          throw new Error(LINKED_BUILD_ENDED)
        }
      }
      return { runtime: opened.runtime, model: grant.model, signal: lifetime, validate, confirm, close: () => {
        opened.close()
        release()
      } }
    } catch (error) {
      release()
      throw error
    }
  }

  private returnCapacity({ nodeId, identity, binding, grant }: Pick<Reservation, 'nodeId' | 'identity' | 'binding' | 'grant'>): Promise<boolean> {
    // Silent: Keep release unconfirmed for retry. The provider frees the slot when the connection closes.
    return this.ctx.get('nodes')?.releaseLinkedInference(nodeId, grant.id, binding, identity).catch(() => false) ?? Promise.resolve(false)
  }

  revalidate(): void {
    for (const [projectId, reservation] of this.reservations) {
      if (reservation.grant.expiresAt <= Date.now()) {
        this.reservations.delete(projectId)
        reservation.stop.abort()
      } else if (!reservation.releasePending) {
        const task = reservation.task === undefined ? undefined : this.ctx.projects.task(reservation.task.id, projectId)
        // Work validates the reservation immediately before publishing Review, then closes it.
        const submitted = task?.status === 'Review' || task?.status === 'Done'
        if (!this.available(reservation) || (reservation.task !== undefined && !submitted && !this.matchesTask(task, reservation))) {
          void this.release(projectId)
        }
      }
    }
  }

  private inUse(reservation: Reservation): boolean {
    return reservation.task !== undefined
      && this.ctx.projects.task(reservation.task.id, reservation.binding.projectId)?.status === 'In progress'
  }

  view(projectId: string): LinkedInferenceDeskView {
    if (this.disposed) return { enabled: false, seats: [], providers: [] }
    this.revalidate()
    const seats = this.seats(projectId).map(({ binding: _binding, ...seat }) => seat)
    const current = this.reservations.get(projectId)
    return {
      enabled: seats.length > 0, seats, providers: this.providers(),
      ...(current === undefined ? {} : { reservation: {
        nodeId: current.nodeId, seatId: current.binding.seatId, model: current.models.model,
        expiresAt: current.grant.expiresAt, requestsLeft: current.models.requestsLeft, contextWindow: current.models.contextWindow,
        ...(current.releasePending ? { releasePending: true } : this.inUse(current) ? { inUse: true } : {}),
      }, ...(!current.releasePending && { tasks: this.ctx.projects.board(projectId).flatMap(task =>
        this.canSelect(task, current) ? [{ id: task.id, name: task.name, selection: this.taskSelection(task, current),
          ...(task.code === undefined ? {} : { code: task.code }) }] : []) }) }),
    }
  }

  async request(projectId: string, seatId: string, nodeId: string): Promise<LinkedInferenceDeskView> {
    this.revalidate()
    const selected = this.seats(projectId).find(seat => seat.id === seatId)?.binding
    const identity = this.ctx.nodes.linkedInferenceIdentity(nodeId)
    if (selected === undefined || identity === undefined || this.disposed || !this.providers().some(provider => provider.id === nodeId)) {
      throw new Error('Choose an eligible local builder seat and a connected encrypted computer.')
    }
    if (this.pending.has(projectId) || this.reservations.has(projectId)) throw new Error('This Desk already has an inference request or reservation.')
    this.pending.add(projectId)
    let grant: LinkedInferenceGrant | undefined
    try {
      grant = await this.ctx.nodes.requestLinkedInference(nodeId, selected, identity)
      if (!this.current(selected)) throw new Error('The Desk builder seat changed during the reservation.')
      const models = await this.ctx.nodes.linkedInferenceModels(nodeId, grant.id, selected, identity)
      // Silent: A provider that cannot confirm the active reservation must not offer any tasks for it.
      const active = await this.ctx.nodes.linkedInferenceActive(nodeId, grant.id, selected, identity).catch(() => false)
      if (!active) throw new Error('The inference provider could not confirm that this reservation is active.')
      if (!this.current(selected) || this.ctx.nodes.linkedInferenceIdentity(nodeId) !== identity
        || grant.expiresAt <= Date.now() || models.model !== grant.model || models.requestsLeft === 0) {
        throw new Error('The Desk builder seat or inference reservation changed.')
      }
      this.reservations.set(projectId, { nodeId, identity, binding: selected, grant, models,
        stop: new AbortController(), selectionKey: randomBytes(32) })
      return this.view(projectId)
    } catch (error) {
      if (grant !== undefined) await this.returnCapacity({ nodeId, identity, binding: selected, grant })
      throw error
    } finally { this.pending.delete(projectId) }
  }

  async check(projectId: string): Promise<LinkedInferenceDeskView> {
    this.revalidate()
    const current = this.reservations.get(projectId)
    // The last generation can still be streaming after the provider has counted its quota.
    if (current === undefined || current.releasePending || this.inUse(current)) return this.view(projectId)
    try {
      const models = await this.ctx.nodes.linkedInferenceModels(current.nodeId, current.grant.id, current.binding, current.identity)
      if (this.reservations.get(projectId) !== current) return this.view(projectId)
      if (!this.current(current.binding) || current.grant.expiresAt <= Date.now()
        || models.model !== current.grant.model) return this.release(projectId)
      current.models = models
    } catch (error) {
      if (this.reservations.get(projectId) !== current) return this.view(projectId)
      await this.release(projectId)
      throw error
    }
    return this.view(projectId)
  }

  async release(projectId: string): Promise<LinkedInferenceDeskView> {
    const current = this.reservations.get(projectId)
    if (current !== undefined) {
      current.releasePending = true
      current.stop.abort()
      if (await this.returnCapacity(current) && this.reservations.get(projectId) === current) this.reservations.delete(projectId)
    }
    return this.view(projectId)
  }

  dispose(): void {
    this.disposed = true
    for (const current of this.reservations.values()) {
      current.stop.abort()
      void this.returnCapacity(current)
    }
    this.reservations.clear()
  }
}
