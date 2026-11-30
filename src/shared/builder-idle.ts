import type { CoordinationMessage, Project, Task } from './contract'
import { wasMerged } from './leftover'
import { mergeRetry, needsYou, waitsForBuilder, type NeedsYouItem } from './needs-you'
import { waitingFor } from './tasks'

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
  activeIds?: ReadonlySet<string>
}

function readWaitingBoard(board: Board) {
  const { project, tasks, messages, activeIds } = board
  const waits = waitingFor(tasks)
  const waitingIds = new Set([...waits].filter(([, blockers]) => blockers.length > 0).map(([id]) => id))
  const attention = needsYou(project, tasks, messages, { publicReasons: true, waitingIds, ...(activeIds && { activeIds }) })
  const person = new Set(attention.map(item => item.taskId))
  const ready = tasks.some(task => task.status === 'Backlog' && task.dispatchState === undefined
    && !waitingIds.has(task.id) && !person.has(task.id) && !waitsForBuilder(task) && !activeIds?.has(task.id))
  return { ...board, waits, attention, person, ready }
}

export function hasReadyBuild(board: Board): boolean {
  return readWaitingBoard(board).ready
}

export function explainBuilderIdle(boards: readonly Board[], computers: readonly BuilderIdleComputer[], localId: string, projectId?: string) {
  const queued = new Set(boards.flatMap(({ tasks }) => tasks.flatMap(task =>
    task.dispatchState !== undefined && waitsForBuilder(task) ? [task.ownerNode ?? task.createdOn ?? localId] : [])))
  const free = computers.filter(computer => !queued.has(computer.id) && freeBuilderSlots(computer) > 0)
  if (free.length === 0) return undefined
  const waiting = boards.map(readWaitingBoard)
  if (waiting.some(({ ready }) => ready)) return undefined

  const groups = new Map<string, WaitingGroup>()
  const peopleHoldingTasks: NeedsYouItem[] = []
  for (const { project, tasks, activeIds, waits, attention, person } of waiting) {
    if (projectId !== undefined && project.id !== projectId) continue
    peopleHoldingTasks.push(...attention.filter(item => item.waitingTasks !== undefined))
    for (const task of tasks) {
      if (task.status === 'Done' || wasMerged(task) || task.mergeRequest?.state === 'merged') continue
      const blockers = waits.get(task.id) ?? []
      const parents = blockers.map(parent => parent.code || parent.name).sort()
      const retry = task.status === 'Review' ? mergeRetry(task) : undefined
      const reason: Omit<WaitingGroup, 'count' | 'taskIds'> =
        parents.length > 0 ? { kind: 'parent', parents }
          : retry !== undefined ? { kind: 'retry', ...retry }
          : waitsForBuilder(task) ? { kind: 'queued' }
          : person.has(task.id) ? { kind: 'person' }
          : task.dispatchState === 'awaiting_merge' || task.mergeRequest?.state === 'merging' || task.mergeRequest?.state === 'ready' ? { kind: 'merge' }
          : task.dispatchState === 'working' || activeIds?.has(task.id) || task.status === 'In progress' ? { kind: 'running' }
          : task.status === 'Review' ? { kind: 'review' }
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
  peopleHoldingTasks.sort((a, b) => (b.waitingTasks ?? 0) - (a.waitingTasks ?? 0) || a.since - b.since)
  const parentLines = peopleHoldingTasks.map(({ code, name, waitingTasks }) =>
    `${code || name} waits for you and holds up ${waitingTasks} ${waitingTasks === 1 ? 'task' : 'tasks'}.`)
  const blocker = peopleHoldingTasks[0]?.taskId
  return {
    idleReason: [...parentLines, 'Nothing is ready to build.'].join(' '),
    ...(blocker === undefined ? {} : { blocker }),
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
