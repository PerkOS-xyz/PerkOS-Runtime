import type { CoordinationMessage, Project, Task } from './contract'
import { wasMerged } from './leftover'
import { MANY_WAITING_TASKS, needsYou, waitingTasksLine, type NeedsYouItem } from './needs-you'
import { baseCheckDue, CHECKS_WITHOUT_CHANGE, mergeAgainAfter, MERGE_CHECK_TIMEOUT, UNTOUCHED_FAILURES } from './review-exits'
import { taskLabel, waitingFor } from './tasks'

export interface BuilderIdleComputer {
  id: string
  online: boolean
  used: number | null
  allowed: number | null
  queued: number | undefined
}

export interface WaitingGroup {
  kind: 'merge' | 'retry' | 'person' | 'parent' | 'review' | 'running' | 'queued' | 'held'
  count: number
  taskIds: string[]
  parents?: string[]
  retryAt?: number
}

export interface BuilderIdleReason {
  idleReason: string
  waitingGroups: WaitingGroup[]
}

export function freeBuilderSlots({ online, used, allowed, queued }: BuilderIdleComputer): number {
  return online && queued === 0 && used !== null && allowed !== null ? Math.max(0, allowed - used) : 0
}

type Board = {
  project: Pick<Project, 'id' | 'merger' | 'selfRepair' | 'mergeAfterApproval'>
  tasks: readonly Task[]
  messages?: readonly CoordinationMessage[]
}

function retryFor(task: Task): { retryAt?: number } | undefined {
  const card = task.mergeRequest
  if (card?.state === 'retry') return {}
  const notice = card?.state === 'blocked' ? card.reason : task.reviewNotice
  if (notice?.startsWith(CHECKS_WITHOUT_CHANGE)) {
    const checks = card?.checksWithout ?? task.checksWithout
    return checks === undefined ? {} : { retryAt: baseCheckDue(checks.since ?? checks.at, checks.at) }
  }
  if (!UNTOUCHED_FAILURES.test(notice ?? '') && !MERGE_CHECK_TIMEOUT.test(notice ?? '')) return undefined
  if (task.dispatchState !== 'awaiting_merge') return undefined
  const cardRetry = card?.state === 'blocked'
  if (cardRetry ? task.approvalBy !== 'person' || task.approvedHead !== card.head : task.approvalBy !== 'reviewer') return undefined
  const wait = mergeAgainAfter(notice, (cardRetry ? card.tries : task.mergeAgain?.tries) ?? 0)
  if (wait === undefined) return undefined
  const at = cardRetry ? card.blockedAt : task.reviewNoticeAt === undefined ? undefined
    : Math.max(task.reviewNoticeAt, task.mergeAgain?.at ?? 0)
  return at === undefined ? {} : { retryAt: at + wait }
}

export function hasReadyBuild(tasks: readonly Task[], waits = waitingFor(tasks)): boolean {
  return tasks.some(task => task.status === 'Backlog' && task.dispatchState === undefined
    && waits.get(task.id)?.length === 0)
}

function buildQueued(task: Task): boolean {
  return task.dispatchState === 'queued' || task.dispatchState === 'command_retry' || task.dispatchState === 'after_update'
}

export function explainBuilderIdle(boards: readonly Board[], computers: readonly BuilderIdleComputer[], localId: string, projectId?: string) {
  const queued = new Set(boards.flatMap(({ tasks }) => tasks.flatMap(task =>
    buildQueued(task) ? [task.ownerNode ?? task.createdOn ?? localId] : [])))
  const free = computers.filter(computer => !queued.has(computer.id) && freeBuilderSlots(computer) > 0)
  if (free.length === 0) return undefined
  const waiting = boards.map(board => ({ ...board, waits: waitingFor(board.tasks) }))
  if (waiting.some(({ tasks, waits }) => hasReadyBuild(tasks, waits))) return undefined

  const groups = new Map<string, WaitingGroup>()
  let largest: { item: NeedsYouItem; count: number } | undefined
  for (const { project, tasks, messages, waits } of waiting) {
    if (projectId !== undefined && project.id !== projectId) continue
    const waitingIds = new Set([...waits].filter(([, blockers]) => blockers.length > 0).map(([id]) => id))
    const attention = needsYou(project, tasks, messages, { publicReasons: true, waitingIds, includeLargeBlockers: true })
    const person = new Set(attention.map(item => item.taskId))
    const first = attention[0]
    const count = first?.waitingTasks ?? 0
    if (first !== undefined && count >= MANY_WAITING_TASKS && count > (largest?.count ?? 0)) largest = { item: first, count }
    for (const task of tasks) {
      if (task.status === 'Done' || wasMerged(task)) continue
      const blockers = waits.get(task.id) ?? []
      const parents = blockers.map(parent => parent.code || parent.name).sort()
      const retry = task.status === 'Review' ? retryFor(task) : undefined
      const autoMerge = task.mergeRequest?.state === 'ready' && task.approvalBy === 'person'
        && project.mergeAfterApproval === true && task.approvedHead === task.mergeRequest.head
      const reason: Omit<WaitingGroup, 'count' | 'taskIds'> =
        retry !== undefined ? { kind: 'retry', ...retry }
          : autoMerge ? { kind: 'merge' }
          : person.has(task.id) ? { kind: 'person' }
          : parents.length > 0 ? { kind: 'parent', parents }
          : task.dispatchState === 'awaiting_merge' || task.mergeRequest?.state === 'merging' ? { kind: 'merge' }
          : task.status === 'Review' ? { kind: 'review' }
          : buildQueued(task) ? { kind: 'queued' }
          : task.dispatchState === 'working' || task.status === 'In progress' ? { kind: 'running' }
          : { kind: 'held' }
      // Retry timestamps in the same displayed minute belong to one group.
      const key = JSON.stringify([reason.kind, reason.kind === 'parent' ? blockers.map(parent => parent.id).sort() : null,
        reason.retryAt === undefined ? null : Math.floor(reason.retryAt / 60_000)])
      const group = groups.get(key) ?? { ...reason, count: 0, taskIds: [] }
      if (group.retryAt !== undefined && reason.retryAt !== undefined) group.retryAt = Math.min(group.retryAt, reason.retryAt)
      group.count++
      group.taskIds.push(task.id)
      groups.set(key, group)
    }
  }
  return {
    idleReason: largest === undefined ? 'Nothing is ready to build.'
      : `${taskLabel(largest.item)} · ${waitingTasksLine(largest.count)}. Nothing is ready to build.`,
    ...(largest === undefined ? {} : { blocker: largest.item.taskId }),
    waitingGroups: [...groups.values()].sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind)),
    free,
  }
}

export type BuilderIdleProject = Board['project'] & Pick<Project, 'name' | 'router'>

export function builderIdleNotice(
  idle: BuilderIdleReason,
  projects: readonly BuilderIdleProject[],
  computers: readonly { id: string; name: string }[],
): string {
  const count = (kind: WaitingGroup['kind']) => idle.waitingGroups.reduce(
    (total, group) => total + (group.kind === kind ? group.count : 0), 0)
  const waits = (total: number, reason: string) => `${total} ${total === 1 ? 'task waits' : 'tasks wait'} for ${reason}`
  const exclusions: string[] = []
  for (const project of projects) {
    const settings = project.router?.settings
    for (const { id, name } of computers) {
      const scope = projects.length > 1 ? ` for ${project.name}` : ''
      if (settings?.excluded?.includes(id)) {
        exclusions.push(`${name} is excluded from building${scope} by project settings.`)
      } else if (id === project.merger?.nodeId && settings?.mergerBuilds !== 'any') {
        const fallback = project.router !== undefined && settings?.mergerBuilds !== 'never'
        exclusions.push(`${name} is reserved for merges and merge checks${scope}${fallback ? ' and builds only as a fallback' : ''}.`)
      }
    }
  }
  const alerts = count('person')
  return [idle.idleReason, `${waits(count('parent'), 'another task')}. ${alerts} project ${alerts === 1 ? 'alert' : 'alerts'}.`, ...exclusions].join(' ')
}

export function builderIdleLine(free: number): string {
  return `${free} ${free === 1 ? 'builder' : 'builders'} free: no task is ready to build`
}

export function waitingGroupText(group: WaitingGroup): string {
  const wait = group.count === 1 ? 'waits' : 'wait'
  const at = group.retryAt === undefined ? '' : ' at ' + new Intl.DateTimeFormat(undefined, {
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(group.retryAt)
  const reasons = {
    merge: `${wait} for ${group.count === 1 ? 'its' : 'their'} merge`,
    retry: `${group.count === 1 ? 'retries' : 'retry'} merge checks${at}`,
    person: `${wait} for you`,
    parent: `${wait} for ${group.parents?.join(' and ')}`,
    review: `${wait} for review`,
    queued: `${wait} for a builder`,
    running: group.count === 1 ? 'is in progress' : 'are in progress',
    held: group.count === 1 ? 'is held' : 'are held',
  }
  return `${group.count} ${reasons[group.kind]}`
}

export function builderIdleText({ idleReason, waitingGroups }: BuilderIdleReason): string {
  return waitingGroups.length === 0 ? idleReason : `${idleReason} ${waitingGroups.map(waitingGroupText).join(', ')}.`
}
