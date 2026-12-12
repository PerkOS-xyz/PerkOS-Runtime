import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Project, Task } from '../../../shared/contract'
import type { LinkedDeskFollowUpDestination, LinkedDeskHandoffClaim, LinkedDeskHandoffDestination } from '../../../shared/desk-handoff'
import { buildAgentExclusion, buildNodeExclusion } from '../../../shared/routing'
import { runtimeAccess } from '../../../shared/setup'
import { field } from '../../core/json'

const digest = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex')
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,160}$/.test(value)

function assignedSeats(project: Project) {
  return (project.desk?.descriptor?.seats ?? []).flatMap(seat => {
    const matches = (project.team ?? []).filter(item => item.seat === seat.id)
    const member = matches[0]
    return matches.length === 1 && member && member.role === seat.role
      ? [{ id: seat.id, name: seat.name, role: seat.role, agentId: member.agentId, agentName: member.agentName, nodeId: member.nodeId }] : []
  })
}

function destinationSeats(project: Project) {
  return assignedSeats(project).filter(seat => seat.role.trim().toLowerCase() !== 'reviewer'
    && !buildNodeExclusion(project, seat.nodeId) && !buildAgentExclusion(project, seat.nodeId, seat.agentId))
}

export function localFollowUpDestination(ctx: Context, source: Project, project: Project, claim: LinkedDeskHandoffClaim): LinkedDeskFollowUpDestination | undefined {
  if (project.orgId !== source.orgId || ctx.projects.boardColumns(project.id)) return undefined
  const self = ctx.nodes.self().id
  const seats = destinationSeats(project).filter(member => member.nodeId === self && member.agentId === claim.agentId)
  const seat = seats[0]
  const bot = ctx.bots.get(claim.agentId)
  const runtime = bot && ctx.runtimes.get(bot.runtime)
  if (seats.length !== 1 || !seat || !bot || !runtime || bot.role.trim().toLowerCase() === 'reviewer'
    || (bot.orgId !== undefined && bot.orgId !== project.orgId)
    || !runtimeAccess(runtime.id, runtime.accessLevels).includes(project.access ?? 'ask')) return undefined
  const folder = ctx.projects.readyFolder(project.id)
  if (!folder) return undefined
  return { projectId: project.id, name: project.name, seatId: seat.id, seatName: seat.name,
    key: digest([source.id, project.id, project.orgId, claim.taskId, claim.attemptId, claim.seatId, seat.id, self, bot.id,
      linkedHandoffPolicy(project), folder.path, folder.common, ctx.projects.folderOrigin(project.id)]) }
}

export function linkedHandoffDestinations(ctx: Context, project: Project): LinkedDeskHandoffDestination[] {
  if (ctx.projects.isLocalOnly(project.id)) return []
  const nodes = new Map(ctx.nodes.list().map(node => [node.id, node.name]))
  return destinationSeats(project).flatMap(seat => {
    const name = nodes.get(seat.nodeId)
    return name === undefined || seat.nodeId === ctx.nodes.self().id ? [] : [{ ...seat, nodeName: name }]
  })
}

export function linkedHandoffPolicy(project: Project): string {
  return digest([project.desk?.id, project.desk?.version, project.access ?? 'ask', [...(project.allow ?? [])].sort(),
    [...(project.excludedBuildNodes ?? [])].sort(), [...(project.excludedBuildAgents ?? [])].sort()])
}

export function confirmsLinkedEvidenceAuthority(ctx: Context, task: Task, recipient: string, authority: unknown): boolean {
  const project = ctx.projects.project(task.projectId)
  const owner = ctx.nodes.self().id
  return !!project?.desk?.descriptor && task.ownerNode === owner
    && field(authority, 'ownerCounter') === (task.ownerCounter ?? null) && field(authority, 'policy') === linkedHandoffPolicy(project)
    && assignedSeats(project).some(seat => seat.nodeId === owner && seat.agentId === task.agentId)
    && destinationSeats(project).some(seat => seat.nodeId === recipient
      && seat.id === field(authority, 'seatId') && seat.agentId === field(authority, 'agentId'))
}

export function linkedHandoffClaim(project: Project, task: Task & { attempt: NonNullable<Task['attempt']> },
  destination: Pick<LinkedDeskHandoffDestination, 'id' | 'agentId'>): LinkedDeskHandoffClaim {
  return { taskId: task.id, runId: task.attempt.runId, attemptId: task.attempt.attemptId,
    ...(task.ownerCounter === undefined ? {} : { ownerCounter: task.ownerCounter }), seatId: destination.id, agentId: destination.agentId,
    policy: linkedHandoffPolicy(project) }
}

export function linkedHandoffKey(projectId: string, owner: string, receiver: string, claim: LinkedDeskHandoffClaim): string {
  return digest(['desk-handoff-preflight-v1', projectId, owner, receiver, claim])
}

const claimFields = new Set(['taskId', 'runId', 'attemptId', 'ownerCounter', 'seatId', 'agentId', 'policy'])

export function verifyLinkedHandoff(ctx: Context, projectId: string, peer: string, input: unknown, state: 'pending' | 'accepted' = 'pending') {
  if (typeof input !== 'object' || !input || Array.isArray(input) || Object.keys(input).some(key => !claimFields.has(key))) {
    throw new Error('Choose an exact Desk handoff target.')
  }
  const taskId = field(input, 'taskId')
  const seatId = field(input, 'seatId')
  const agentId = field(input, 'agentId')
  if (!identifier(projectId) || !identifier(taskId) || !identifier(seatId) || !identifier(agentId)) throw new Error('Choose an exact Desk handoff target.')
  const project = ctx.projects.project(projectId)
  const task = ctx.projects.task(taskId, projectId)
  const runId = field(input, 'runId')
  const attemptId = field(input, 'attemptId')
  const currentAttempt = task?.attempt !== undefined && task.agentId === task.attempt.agentId
    && task.attempt.runId === runId && task.attempt.attemptId === attemptId
    && (task.status === 'Review' || task.status === 'In progress')
  if (!project?.desk?.descriptor || ctx.projects.isLocalOnly(projectId) || !task || task.ownerNode !== peer
    || typeof runId !== 'string' || typeof attemptId !== 'string' || (state === 'pending' && !currentAttempt)
    || task.ownerCounter !== field(input, 'ownerCounter')
    || !assignedSeats(project).some(member => member.nodeId === peer && member.agentId === task.agentId)) {
    throw new Error('This computer cannot confirm the current project and task attempt.')
  }
  const self = ctx.nodes.self().id
  const seat = destinationSeats(project).find(each => each.id === seatId && each.nodeId === self && each.agentId === agentId)
  const bot = seat && ctx.bots.get(seat.agentId)
  const runtime = bot && ctx.runtimes.get(bot.runtime)
  if (!seat || !bot || !runtime || bot.role.trim().toLowerCase() === 'reviewer'
    || bot.orgId !== undefined && bot.orgId !== project.orgId
    || !runtimeAccess(runtime.id, runtime.accessLevels).includes(project.access ?? 'ask')) {
    throw new Error('This computer cannot confirm the selected Desk seat and its project access.')
  }
  const policy = linkedHandoffPolicy(project)
  if (policy !== field(input, 'policy')) throw new Error('The linked project permissions are out of date.')
  const current: LinkedDeskHandoffClaim = { taskId, runId, attemptId,
    ...(task.ownerCounter === undefined ? {} : { ownerCounter: task.ownerCounter }), seatId, agentId, policy }
  return { nodeId: self, key: linkedHandoffKey(projectId, peer, self, current), claim: current }
}
