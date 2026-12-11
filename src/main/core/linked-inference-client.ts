import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { LinkedInferenceDeskView } from '../../shared/contract'
import { readLinkedInferenceBinding, type LinkedInferenceBinding, type LinkedInferenceGrant, type LinkedInferenceModels } from '../../shared/linked-inference'

type Seat = LinkedInferenceDeskView['seats'][number] & { binding: LinkedInferenceBinding }
type Reservation = { nodeId: string; binding: LinkedInferenceBinding; grant: LinkedInferenceGrant; models: LinkedInferenceModels; releasePending?: true }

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
        agent.runtime, agent.model, project.access ?? 'ask', project.allow,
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

  private returnCapacity({ nodeId, binding, grant }: Pick<Reservation, 'nodeId' | 'binding' | 'grant'>): Promise<boolean> {
    // Silent: Keep release unconfirmed for retry. The provider frees the slot when the connection closes.
    return this.ctx.nodes.releaseLinkedInference(nodeId, grant.id, binding).catch(() => false)
  }

  revalidate(): void {
    for (const [projectId, reservation] of this.reservations) {
      if (reservation.grant.expiresAt <= Date.now()) {
        this.reservations.delete(projectId)
      } else if (!reservation.releasePending && (!this.current(reservation.binding)
        || !this.providers().some(provider => provider.id === reservation.nodeId))) {
        void this.release(projectId)
      }
    }
  }

  view(projectId: string): LinkedInferenceDeskView {
    this.revalidate()
    const seats = this.seats(projectId).map(({ binding: _binding, ...seat }) => seat)
    const current = this.reservations.get(projectId)
    return {
      enabled: seats.length > 0, seats, providers: this.providers(),
      ...(current === undefined ? {} : { reservation: {
        nodeId: current.nodeId, seatId: current.binding.seatId, model: current.models.model,
        expiresAt: current.grant.expiresAt, requestsLeft: current.models.requestsLeft, contextWindow: current.models.contextWindow,
        ...(current.releasePending ? { releasePending: true } : {}),
      } }),
    }
  }

  async request(projectId: string, seatId: string, nodeId: string): Promise<LinkedInferenceDeskView> {
    this.revalidate()
    const selected = this.seats(projectId).find(seat => seat.id === seatId)?.binding
    if (selected === undefined || this.disposed || !this.providers().some(provider => provider.id === nodeId)) {
      throw new Error('Choose an eligible local builder seat and a connected encrypted computer.')
    }
    if (this.pending.has(projectId) || this.reservations.has(projectId)) throw new Error('This Desk already has an inference request or reservation.')
    this.pending.add(projectId)
    let grant: LinkedInferenceGrant | undefined
    try {
      grant = await this.ctx.nodes.requestLinkedInference(nodeId, selected)
      if (!this.current(selected)) throw new Error('The Desk builder seat changed during the reservation.')
      const models = await this.ctx.nodes.linkedInferenceModels(nodeId, grant.id, selected)
      if (!this.current(selected) || grant.expiresAt <= Date.now() || models.model !== grant.model || models.requestsLeft === 0) {
        throw new Error('The Desk builder seat or inference reservation changed.')
      }
      this.reservations.set(projectId, { nodeId, binding: selected, grant, models })
      return this.view(projectId)
    } catch (error) {
      if (grant !== undefined) await this.returnCapacity({ nodeId, binding: selected, grant })
      throw error
    } finally { this.pending.delete(projectId) }
  }

  async check(projectId: string): Promise<LinkedInferenceDeskView> {
    this.revalidate()
    const current = this.reservations.get(projectId)
    if (current === undefined || current.releasePending) return this.view(projectId)
    try {
      const models = await this.ctx.nodes.linkedInferenceModels(current.nodeId, current.grant.id, current.binding)
      if (this.reservations.get(projectId) !== current) return this.view(projectId)
      if (!this.current(current.binding) || current.grant.expiresAt <= Date.now()
        || models.model !== current.grant.model || models.requestsLeft === 0) return this.release(projectId)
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
      if (await this.returnCapacity(current) && this.reservations.get(projectId) === current) this.reservations.delete(projectId)
    }
    return this.view(projectId)
  }

  dispose(): void {
    this.disposed = true
    for (const current of this.reservations.values()) void this.returnCapacity(current)
    this.reservations.clear()
  }
}
