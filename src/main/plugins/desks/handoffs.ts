import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { AccessMode, Bot, Task } from '../../../shared/contract'
import { DESK_HANDOFF_LIMITS, type DeskHandoff, type DeskHandoffDecision, type DeskHandoffDraft, type DeskHandoffSeat, type DeskHandoffView } from '../../../shared/desk-handoff'
import { supportsReview } from '../../../shared/review'
import { runtimeAccess } from '../../../shared/setup'
import { hasUnseen } from '../../../shared/unseen'
import { field } from '../../core/json'
import type {} from '../../core/usage'
import { readJson, writeJson } from '../../core/store'

const LIFETIME = 30 * 60_000
const MAX_HANDOFFS = 24

function readDraft(value: unknown): DeskHandoffDraft {
  const bounded = (key: string, max: number) => {
    const text = field(value, key)
    if (typeof text !== 'string' || text.trim() === '' || text.length > max || hasUnseen(text)) throw new Error(`Enter a valid handoff ${key}.`)
    return text.trim()
  }
  const requestId = bounded('requestId', 36)
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(requestId)) throw new Error('Could not identify the handoff request.')
  const tokenBudget = field(value, 'tokenBudget')
  if (tokenBudget !== undefined && (typeof tokenBudget !== 'number' || !Number.isSafeInteger(tokenBudget)
    || tokenBudget < 1 || tokenBudget > DESK_HANDOFF_LIMITS.tokenBudget)) throw new Error('Enter a valid handoff token budget.')
  return { requestId, runId: bounded('runId', 120), fromSeat: bounded('fromSeat', 40), toSeat: bounded('toSeat', 40),
    brief: bounded('brief', DESK_HANDOFF_LIMITS.brief), acceptance: bounded('acceptance', DESK_HANDOFF_LIMITS.acceptance),
    ...(typeof tokenBudget === 'number' ? { tokenBudget } : {}) }
}

type Scope = { task: Task; senders: DeskHandoffSeat[]; recipients: DeskHandoffSeat[]; permissionDigest?: string }

const sameSeat = (actual: DeskHandoffSeat, expected: DeskHandoffSeat) => actual.id === expected.id
  && actual.agentId === expected.agentId && actual.role === expected.role

function receiptFor(record: DeskHandoff) {
  const identity = ['desk-handoff-follow-up', record.projectId, record.taskId, record.requestId]
  return {
    taskId: createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 32),
    fingerprint: createHash('sha256').update(JSON.stringify([...identity, record.attemptId, record.ownerCounter,
      record.from.agentId, record.from.id, record.to.agentId, record.to.id, record.permissionDigest,
      record.brief, record.acceptance, record.tokenBudget])).digest('hex'),
  }
}

/** Offers stay local. A person can create one held follow-up for an accepted offer. */
export class DeskHandoffs {
  constructor(private readonly ctx: Context, private readonly directory: string) {}

  view(projectId: string, taskId: string): DeskHandoffView {
    const scope = this.scope(projectId, taskId)
    const { task, senders, recipients } = scope
    const handoffs = this.records(scope).map(record => this.withFollowUp(scope, record))
    return { ...(task.attempt === undefined ? {} : { attempt: { runId: task.attempt.runId, runNumber: task.attempt.runNumber } }),
      senders, recipients, handoffs }
  }

  offer(projectId: string, taskId: string, value: unknown): DeskHandoff {
    const draft = readDraft(value)
    const scope = this.scope(projectId, taskId)
    const { task } = scope
    this.requireOwner(task)
    const records = this.records(scope)
    const saved = records.find(record => record.requestId === draft.requestId)
    if (saved !== undefined) {
      const { requestId, runId, from, to, brief, acceptance, tokenBudget } = saved
      const original = { requestId, runId, fromSeat: from.id, toSeat: to.id, brief, acceptance, ...(tokenBudget === undefined ? {} : { tokenBudget }) }
      if (JSON.stringify(original) !== JSON.stringify(draft)) throw new Error('This handoff request already has different details.')
      return saved
    }
    const attempt = task.attempt
    const from = scope.senders.find(seat => seat.id === draft.fromSeat)
    const to = scope.recipients.find(seat => seat.id === draft.toSeat)
    if (!attempt || draft.runId !== attempt.runId) throw new Error('The task attempt changed. Open it again to review the handoff.')
    if (!from || !to || !scope.permissionDigest || from.agentId === to.agentId) throw new Error('Choose two eligible seats for this task in the same Desk.')
    if (this.overBudget(to, draft.tokenBudget)) throw new Error('The proposed token budget is greater than the recipient’s daily limit.')
    if (records.some(record => record.state === 'pending' && record.runId === attempt.runId && sameSeat(from, record.from) && sameSeat(to, record.to))) {
      throw new Error('These seats already have a pending handoff for this attempt.')
    }
    if (records.length >= MAX_HANDOFFS) throw new Error('This task already has its full handoff history.')
    const { requestId, runId, brief, acceptance, tokenBudget } = draft
    const createdAt = Date.now()
    const handoff: DeskHandoff = { requestId, projectId, taskId, runId, attemptId: attempt.attemptId, runNumber: attempt.runNumber, from, to,
      brief, acceptance, permissionDigest: scope.permissionDigest, ...(task.ownerCounter === undefined ? {} : { ownerCounter: task.ownerCounter }),
      ...(tokenBudget === undefined ? {} : { tokenBudget }),
      state: 'pending', createdAt, expiresAt: createdAt + LIFETIME }
    writeJson(this.file(task), [...records, handoff])
    return handoff
  }

  decide(projectId: string, taskId: string, requestId: string, decision: DeskHandoffDecision): DeskHandoff {
    const scope = this.scope(projectId, taskId)
    const { task } = scope
    this.requireOwner(task)
    const records = this.records(scope)
    const record = records.find(item => item.requestId === requestId)
    if (record === undefined) throw new Error('That handoff does not belong to this task.')
    if (record.state === decision) return record
    if (record.state === 'accepted' && decision === 'cancelled') {
      if (this.ctx.projects.taskForCreationRequest(projectId, receiptFor(record)) !== undefined) {
        throw new Error('This handoff already has a follow-up task.')
      }
      if (record.followUpRevokedAt !== undefined) return record
      const revoked = { ...record, followUpRevokedAt: Date.now() }
      writeJson(this.file(task), records.map(item => item === record ? revoked : item))
      return revoked
    }
    if (record.state !== 'pending') throw new Error('This handoff has already been decided or expired.')
    const decided: DeskHandoff = { ...record, state: decision, decidedAt: Date.now(), decidedBy: 'person' }
    writeJson(this.file(task), records.map(item => item === record ? decided : item))
    return decided
  }

  createFollowUp(projectId: string, taskId: string, requestId: string): Task {
    const scope = this.scope(projectId, taskId)
    const { task } = scope
    this.requireOwner(task)
    const record = this.records(scope).find(item => item.requestId === requestId)
    if (record?.state !== 'accepted') throw new Error('Accept this handoff before creating its follow-up.')
    const receipt = receiptFor(record)
    const previous = this.ctx.projects.taskForCreationRequest(projectId, receipt)
    if (previous !== undefined) return previous
    const recipient = this.recipient(scope, record)
    if (recipient === undefined) throw new Error('This follow-up expired or its recipient no longer qualifies.')
    const limit = recipient.dailyTokens
    if (limit !== undefined && limit > 0) {
      const usage = this.ctx.get('usage')
      if (usage === undefined) throw new Error('Could not check the recipient’s daily token limit.')
      const left = limit - usage.today(recipient.id)
      if (left <= 0 || record.tokenBudget !== undefined && record.tokenBudget > left) {
        throw new Error('The recipient has too few tokens remaining today for this handoff.')
      }
    }
    return this.ctx.projects.createTask({
      projectId, name: `Follow up ${task.code ?? task.name} with ${record.to.name}`,
      prompt: record.brief, acceptance: record.acceptance, agentId: recipient.id, ownerNode: this.ctx.nodes.self().id,
      status: 'Backlog', holdForStart: true, pin: true,
    }, { kind: 'person' }, receipt)
  }

  private recipient(scope: Scope, record: DeskHandoff): Bot | undefined {
    if (record.followUpRevokedAt !== undefined || !this.stillCurrent(record, scope)
      || record.to.role.trim().toLowerCase() === 'reviewer' || this.ctx.projects.boardColumns(record.projectId) !== undefined) return
    return this.ctx.bots.get(record.to.agentId)
  }

  private withFollowUp(scope: Scope, record: DeskHandoff): DeskHandoffView['handoffs'][number] {
    if (record.state !== 'accepted') return record
    try {
      const task = this.ctx.projects.taskForCreationRequest(record.projectId, receiptFor(record))
      if (task !== undefined) {
        return { ...record, followUp: { state: 'created', taskId: task.id, ...(task.code ? { taskCode: task.code } : {}) } }
      }
      return { ...record, followUp: { state: this.recipient(scope, record) === undefined ? 'unavailable' : 'ready' } }
    } catch {
      return { ...record, followUp: { state: 'unavailable' } }
    }
  }

  private scope(projectId: string, taskId: string): Scope {
    const task = this.ctx.projects.task(taskId, projectId)
    if (!task || task.projectId !== projectId) throw new Error('Choose a task in this project.')
    const project = this.ctx.projects.project(projectId)
    const desk = project?.desk?.descriptor
    const active = task.status === 'In progress' || task.status === 'Review'
    if (!project || !desk || !task.attempt || !active
      || task.ownerNode !== this.ctx.nodes.self().id || task.agentId !== task.attempt.agentId) return { task, senders: [], recipients: [] }
    const team = project.team ?? []
    const seats = desk.seats.flatMap(seat => {
      const matches = team.filter(item => item.seat === seat.id)
      const assigned = matches[0]
      if (!assigned || matches.length !== 1 || assigned.nodeId !== task.ownerNode || assigned.role !== seat.role) return []
      const agent = this.ctx.bots.get(assigned.agentId)
      if (agent === undefined || agent.orgId !== undefined && agent.orgId !== project.orgId) return []
      const reviewer = seat.role.trim().toLowerCase() === 'reviewer'
      if (reviewer !== (agent.role.trim().toLowerCase() === 'reviewer') || reviewer && !supportsReview(agent.runtime)) return []
      return [{ seat: { id: seat.id, name: seat.name, agentId: agent.id, agentName: agent.name, role: seat.role }, runtime: agent.runtime }]
    })
    const senders = seats.filter(({ seat }) => seat.agentId === task.attempt?.agentId).map(({ seat }) => seat)
    const recipients = seats.filter(({ seat, runtime }) => seat.agentId !== task.attempt?.agentId
      && this.supportsAccess(runtime, project.access ?? 'ask')).map(({ seat }) => seat)
    const permissionDigest = createHash('sha256').update(JSON.stringify([
      project.access ?? 'ask', [...(project.allow ?? [])].sort(),
      seats.map(({ seat, runtime }) => [seat.id, runtime]),
    ])).digest('hex')
    return { task, senders, recipients, permissionDigest }
  }

  private supportsAccess(id: string, access: AccessMode): boolean {
    const runtime = this.ctx.runtimes.get(id)
    return runtime !== undefined && runtimeAccess(id, runtime.accessLevels).includes(access)
  }

  private stillCurrent(record: DeskHandoff, { task, senders, recipients, permissionDigest }: Scope): boolean {
    return record.expiresAt > Date.now() && record.runId === task.attempt?.runId && record.attemptId === task.attempt?.attemptId
      && record.ownerCounter === task.ownerCounter && record.permissionDigest === permissionDigest
      && senders.some(seat => sameSeat(seat, record.from)) && recipients.some(seat => sameSeat(seat, record.to))
      && !this.overBudget(record.to, record.tokenBudget)
  }

  private current(record: DeskHandoff, scope: Scope): DeskHandoff {
    if (record.state !== 'pending' && (record.state !== 'accepted' || record.followUpRevokedAt !== undefined)) return record
    if (this.stillCurrent(record, scope)) return record
    return record.state === 'pending' ? { ...record, state: 'expired' } : { ...record, followUpRevokedAt: Date.now() }
  }

  private overBudget(recipient: DeskHandoffSeat, proposed?: number): boolean {
    const limit = this.ctx.bots.get(recipient.agentId)?.dailyTokens
    return proposed !== undefined && limit !== undefined && limit > 0 && proposed > limit
  }

  private requireOwner(task: Task): void {
    if (task.ownerNode !== this.ctx.nodes.self().id) throw new Error('Only the computer that owns this task can record its handoff.')
  }

  private file(task: Task): string {
    const key = createHash('sha256').update(JSON.stringify([task.projectId, task.id])).digest('hex')
    return join(this.directory, 'desk-handoffs', key + '.json')
  }

  private records(scope: Scope): DeskHandoff[] {
    const { task } = scope
    const path = this.file(task)
    const records = readJson(path, []) as DeskHandoff[]
    if (!Array.isArray(records) || records.length > MAX_HANDOFFS || records.some(record => record?.projectId !== task.projectId || record.taskId !== task.id)) {
      throw new Error('Could not read the handoff history for this task.')
    }
    const updated = records.map(record => this.current(record, scope))
    if (updated.some((record, index) => record !== records[index])) writeJson(path, updated)
    return updated
  }
}
