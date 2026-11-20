import { took } from './board-stats'
import type { Task, TaskReview, WorkState } from './contract'
import { shortNodeName } from './projects-across-nodes'
import { REVIEW_ROUND_CAP } from './review'
import { type StatFacts, statsTable } from './stats'

export function boardPace(facts: readonly StatFacts[], projectId: string): Partial<Record<Task['status'], number>> {
  const { rows } = statsTable(facts, { by: 'project', projectId })
  const typical = (metric: string): number | undefined => {
    const value = rows.find(row => row.metric === metric)?.combined
    return typeof value === 'object' && value !== null && value.n >= 5 ? value.median : undefined
  }
  const backlog = typical('waitToStart')
  const building = typical('building')
  const review = typical('inReview')
  return { ...(backlog === undefined ? {} : { Backlog: backlog }), ...(building === undefined ? {} : { 'In progress': building }), ...(review === undefined ? {} : { Review: review }) }
}

export function slowCardLine(task: Pick<Task, 'status' | 'statusAt'>, typical: number | undefined, now: number): string | undefined {
  if (task.statusAt === undefined || typical === undefined) return undefined
  const age = now - task.statusAt
  if (age < 30 * 60_000 || age <= 2 * typical) return undefined
  return `In ${task.status === 'In progress' ? 'progress' : task.status} ${took(age)}, typical ${took(typical)}`
}

export function stillCardLine(task: Pick<Task, 'statusAt'>, typical: number | undefined, now: number): string | undefined {
  if (task.statusAt === undefined || typical === undefined) return undefined
  const age = now - task.statusAt
  return age > 3 * typical ? `Still for ${took(age)}` : undefined
}

interface QueueComputer {
  nodeId: string
  short: string
  local: boolean
  offline: boolean
  agents: readonly { id: string; runtime: string }[]
  busyAgents?: ReadonlySet<string>
  runtimes?: readonly { id: string; state: string }[]
}

export function queueSummary<T extends Pick<Task, 'status' | 'dispatchState' | 'ownerNode' | 'ownerName' | 'agentId' | 'reviewAttempt' | 'reviews'>>(
  tasks: readonly T[], computers: readonly QueueComputer[], work: readonly Pick<WorkState, 'agentId'>[],
): { first: T; line: string } | undefined {
  const queued = tasks.filter(task => task.status === 'In progress' && task.dispatchState === 'queued')
  const first = queued[0]
  if (first === undefined) return undefined
  const local = computers.find(computer => computer.local)?.nodeId
  const groups = new Map<string | undefined, { name: string; count: number }>()
  for (const task of queued) {
    const owner = task.ownerNode ?? local
    const group = groups.get(owner)
    if (group !== undefined) group.count++
    else groups.set(owner, { name: computers.find(computer => computer.nodeId === owner)?.short ?? shortNodeName(task.ownerName ?? 'Another computer'), count: 1 })
  }
  const availability = freeAgentsByComputer(tasks, computers, work)
  const free = computers.flatMap(computer => {
    const count = availability.get(computer.nodeId) ?? 0
    return count === 0 ? [] : [`${computer.short} has ${count} free ${count === 1 ? 'agent' : 'agents'}`]
  })
  const counts = [...groups.values()].map(group => `${group.name} ${group.count}`).join(', ')
  return { first, line: [`${queued.length} queued: ${counts}`, ...free].join(' · ') }
}

export function freeAgentsByComputer(
  tasks: readonly Pick<Task, 'status' | 'dispatchState' | 'ownerNode' | 'agentId' | 'reviewAttempt' | 'reviews'>[],
  computers: readonly QueueComputer[], work: readonly Pick<WorkState, 'agentId'>[],
): ReadonlyMap<string, number> {
  const local = computers.find(computer => computer.local)?.nodeId
  const busy = new Map<string | undefined, Set<string>>()
  const markBusy = (node: string | undefined, agent: string): void => {
    const ids = busy.get(node) ?? new Set<string>()
    ids.add(agent)
    busy.set(node, ids)
  }
  for (const run of work) markBusy(local, run.agentId)
  for (const task of tasks) {
    if (task.status !== 'Done' && task.agentId !== undefined && (task.dispatchState === 'working' || task.dispatchState === 'queued')) markBusy(task.ownerNode ?? local, task.agentId)
    const review = task.reviews?.find(record => record.id === task.reviewAttempt)
    if (review?.state === 'queued' || review?.state === 'reviewing') markBusy(review.nodeId, review.agentId)
  }
  return new Map(computers.map(computer => [computer.nodeId, computer.offline ? 0 : computer.agents.filter(agent =>
    !busy.get(computer.nodeId)?.has(agent.id) && !computer.busyAgents?.has(agent.id)
    && computer.runtimes?.some(runtime => runtime.id === agent.runtime && runtime.state === 'ready')).length]))
}

export function reviewPace(task: Pick<Task, 'reviewRounds' | 'reviewRoundLimit' | 'statusAt'>, typical: number | undefined, now: number, roundLimit = REVIEW_ROUND_CAP): string {
  const limit = task.reviewRoundLimit ?? roundLimit
  const round = Math.min(limit, (task.reviewRounds ?? 0) + 1)
  const pace = task.statusAt === undefined ? '' : ` · in Review ${took(now - task.statusAt)}${typical === undefined ? '' : ` (typical ${took(typical)})`}`
  return `Round ${round} of ${limit}${pace}`
}

export function reviewRoundLine(review: Pick<TaskReview, 'round' | 'agentName' | 'nodeName' | 'state' | 'startedAt' | 'finishedAt'>): string {
  const duration = review.startedAt === undefined || review.finishedAt === undefined || review.finishedAt < review.startedAt
    ? '' : ` · ${took(review.finishedAt - review.startedAt)}`
  return `${review.state === 'failed' ? 'Failed attempt' : `Round ${review.round}`} · ${review.agentName} on ${shortNodeName(review.nodeName)} · ${review.state}${duration}`
}
