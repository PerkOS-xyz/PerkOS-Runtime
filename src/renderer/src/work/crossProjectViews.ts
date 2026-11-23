import type { Bot, Task, WorkState } from '../../../shared/contract'
import type { JoinedProject } from '../../../shared/projects-across-nodes'
import type { StatusItem } from '../../../shared/sparky-status'

type Decision = Pick<StatusItem, 'taskId' | 'code' | 'name' | 'reason' | 'personAction' | 'since' | 'causeCode'>
type Agent = Pick<Bot, 'id' | 'name'>
type LiveRun = WorkState & { startedAt?: number }

export interface CrossProjectProject {
  project: Pick<JoinedProject, 'projectId' | 'name' | 'nodes' | 'orgId'>
  businessName?: string
  sourceComputerId?: string
  board?: { tasks: readonly Task[]; stale?: boolean }
  decisions?: readonly Decision[]
}

export interface CrossProjectComputer {
  id: string
  name: string
  offline?: boolean
  /** Absent if no roster is available, including from cache. */
  agents?: readonly Agent[]
  /** Absent when activity is unavailable or has expired. */
  work?: readonly LiveRun[]
}

export interface CrossProjectSnapshot {
  localComputerId: string
  projects: readonly CrossProjectProject[]
  computers: readonly CrossProjectComputer[]
}

export interface CrossProjectFilters {
  projectId?: string
  /** Undefined selects all computers. Null selects unassigned tasks. */
  computerId?: string | null
}

export interface MyTaskRow {
  key: string
  taskId?: string
  task?: Task
  name: string
  code?: string
  /** Null means an unassigned card. Undefined means there is no card to attribute. */
  computerId?: string | null
  computerName?: string
  createdByPerson: boolean
  decisions: Decision[]
}

export interface MyTaskGroup {
  source: CrossProjectProject
  rows: MyTaskRow[]
  completed: MyTaskRow[]
}

interface AgentRun {
  run: LiveRun
  source?: CrossProjectProject
  task?: Task
  label: string
  phase: 'building' | 'reviewing' | 'checking' | 'queued'
  elapsedMs?: number
}

export interface MyAgentRow {
  key: string
  agent: Agent
  computer: CrossProjectComputer
  status: 'working' | 'queued' | 'idle' | 'offline' | 'unavailable'
  working: AgentRun[]
  queued: AgentRun[]
}

export function isHumanTaskAuthor(createdBy?: string): boolean {
  const author = createdBy?.replace(/^computer:[^/]+\//, '')
  return author === 'person' || (author?.startsWith('person:') === true && author.length > 'person:'.length)
}

/** Each project supplies one board and decision source, regardless of membership. */
function projectSources(snapshot: CrossProjectSnapshot) {
  return new Map(snapshot.projects.map(source => [source.project.projectId, source]))
}

function decisionTime(row: MyTaskRow): number {
  return row.decisions.reduce((oldest, decision) => Math.min(oldest, decision.since ?? Infinity), Infinity)
}

function compareTaskRows(a: MyTaskRow, b: MyTaskRow): number {
  return Number(b.decisions.length > 0) - Number(a.decisions.length > 0)
    || decisionTime(a) - decisionTime(b)
    || (b.task?.updatedAt ?? 0) - (a.task?.updatedAt ?? 0)
    || a.key.localeCompare(b.key)
}

export function selectMyTasks(snapshot: CrossProjectSnapshot, filters: CrossProjectFilters = {}): MyTaskGroup[] {
  const names = new Map(snapshot.computers.map(computer => [computer.id, computer.name]))
  for (const { project } of snapshot.projects) {
    for (const node of project.nodes) {
      const id = node.nodeId ?? snapshot.localComputerId
      if (!names.has(id)) names.set(id, node.name)
    }
  }

  const groups: MyTaskGroup[] = []
  for (const [projectId, source] of projectSources(snapshot)) {
    if (filters.projectId !== undefined && filters.projectId !== projectId) continue
    const tasks = new Map<string, MyTaskRow>()
    const projectDecisions: MyTaskRow[] = []
    for (const task of source.board?.tasks ?? []) {
      if (task.projectId !== projectId) continue
      const computerId = task.ownerNode ?? task.createdOn ?? null
      tasks.set(task.id, {
        key: JSON.stringify([projectId, 'task', task.id]),
        taskId: task.id,
        task,
        name: task.name,
        code: task.code,
        computerId,
        computerName: computerId === null ? 'Unassigned' : names.get(computerId) ?? task.ownerName ?? computerId,
        createdByPerson: isHumanTaskAuthor(task.createdBy),
        decisions: [],
      })
    }
    for (const [index, decision] of (source.board?.stale ? [] : source.decisions ?? []).entries()) {
      if (!decision.personAction) continue
      const { taskId, name, code } = decision
      if (taskId === undefined) {
        projectDecisions.push({
          key: JSON.stringify([projectId, 'decision', decision.causeCode, index]),
          name, code, createdByPerson: false, decisions: [decision],
        })
        continue
      }
      const row = tasks.get(taskId) ?? {
        key: JSON.stringify([projectId, 'task', taskId]),
        taskId, name, code, createdByPerson: false, decisions: [],
      }
      row.decisions.push(decision)
      tasks.set(taskId, row)
    }

    const rows: MyTaskRow[] = []
    const completed: MyTaskRow[] = []
    for (const row of [...tasks.values(), ...projectDecisions]) {
      if (!row.createdByPerson && row.decisions.length === 0) continue
      if (filters.computerId !== undefined && filters.computerId !== row.computerId) continue
      if (row.task?.status === 'Done' && row.decisions.length === 0) completed.push(row)
      else rows.push(row)
    }
    if (rows.length || completed.length) {
      groups.push({ source, rows: rows.sort(compareTaskRows), completed: completed.sort(compareTaskRows) })
    }
  }
  return groups.sort((a, b) => compareTaskRows(a.rows[0] ?? a.completed[0]!, b.rows[0] ?? b.completed[0]!))
}

function indexCards(sources: ReadonlyMap<string, CrossProjectProject>) {
  const cards = new Map<string, { tasks: Map<string, Task>; reviews: Map<string, Task> }>()
  for (const [projectId, source] of sources) {
    const tasks = new Map<string, Task>()
    const reviews = new Map<string, Task>()
    for (const task of source.board?.tasks ?? []) {
      if (task.projectId !== projectId) continue
      tasks.set(task.id, task)
      for (const review of task.reviews ?? []) reviews.set(review.id, task)
    }
    cards.set(projectId, { tasks, reviews })
  }
  return cards
}

const agentRank: Record<MyAgentRow['status'], number> = { working: 0, queued: 1, idle: 2, offline: 2, unavailable: 2 }

export function selectMyAgentsWork(snapshot: CrossProjectSnapshot, filters: CrossProjectFilters = {}, now?: number) {
  const sources = projectSources(snapshot)
  const cards = indexCards(sources)
  const rows: MyAgentRow[] = []
  const rosterGaps: CrossProjectComputer[] = []
  for (const computer of new Map(snapshot.computers.map(each => [each.id, each])).values()) {
    if (filters.computerId !== undefined && filters.computerId !== computer.id) continue
    if (computer.agents === undefined) rosterGaps.push(computer)
    const agents = new Map(computer.agents?.map(agent => [agent.id, agent]))
    const liveWork = computer.offline ? undefined : computer.work
    const runsByAgent = new Map<string, AgentRun[]>()
    for (const run of liveWork ?? []) {
      if (filters.projectId !== undefined && filters.projectId !== run.projectId) continue
      const board = cards.get(run.projectId)
      const task = (run.phase === 'review' ? board?.reviews : board?.tasks)?.get(run.taskId)
      const phase = run.state === 'queued' ? 'queued'
        : run.phase === 'review' ? 'reviewing'
          : run.phase === 'checks' ? 'checking' : 'building'
      const elapsedMs = run.state === 'working' && run.startedAt !== undefined && Number.isFinite(run.startedAt) && now !== undefined
        ? Math.max(0, now - run.startedAt)
        : undefined
      const runs = runsByAgent.get(run.agentId) ?? []
      runs.push({ run, source: sources.get(run.projectId), task, phase, elapsedMs, label: task?.name ?? run.taskLabel ?? run.taskId })
      runsByAgent.set(run.agentId, runs)
      if (!agents.has(run.agentId)) agents.set(run.agentId, { id: run.agentId, name: run.agentId })
    }

    for (const agent of agents.values()) {
      const runs = runsByAgent.get(agent.id) ?? []
      if (filters.projectId !== undefined && runs.length === 0) continue
      const working = runs.filter(({ run }) => run.state === 'working')
      const queued = runs.filter(({ run }) => run.state === 'queued')
      const status = working.length > 0 ? 'working' : queued.length > 0 ? 'queued'
        : computer.offline ? 'offline' : liveWork === undefined ? 'unavailable' : 'idle'
      rows.push({ key: JSON.stringify([computer.id, agent.id]), agent, computer, status, working, queued })
    }
  }
  return {
    rows: rows.sort((a, b) => agentRank[a.status] - agentRank[b.status]
      || a.agent.name.localeCompare(b.agent.name)
      || a.computer.name.localeCompare(b.computer.name)
      || a.computer.id.localeCompare(b.computer.id)
      || a.agent.id.localeCompare(b.agent.id)),
    rosterGaps,
  }
}

interface FilterOption<Id extends string | null> {
  id: Id
  label: string
}

function namedOptions<Id extends string | null>(items: Iterable<FilterOption<Id>>): FilterOption<Id>[] {
  const options = [...items]
  const counts = new Map<string, number>()
  for (const { label } of options) counts.set(label, (counts.get(label) ?? 0) + 1)
  return options.map(({ id, label }) => ({ id, label: counts.get(label) === 1 ? label : label + ' (' + (id ?? 'no computer') + ')' }))
    .sort((a, b) => a.label.localeCompare(b.label))
}

export function selectCrossProjectFilterOptions(snapshot: CrossProjectSnapshot, view: 'tasks' | 'agents') {
  const projects = new Map<string, FilterOption<string>>()
  for (const [id, { project, businessName }] of projectSources(snapshot)) {
    projects.set(id, { id, label: businessName ? project.name + ' · ' + businessName : project.name })
  }
  const computers = new Map<string | null, FilterOption<string | null>>(
    snapshot.computers.map(computer => [computer.id, { id: computer.id, label: computer.name }]),
  )
  if (view === 'tasks') {
    for (const { rows, completed } of selectMyTasks(snapshot)) {
      for (const { computerId, computerName } of [...rows, ...completed]) {
        if (computerId !== undefined && computerName !== undefined && !computers.has(computerId)) {
          computers.set(computerId, { id: computerId, label: computerName })
        }
      }
    }
  } else {
    for (const computer of snapshot.computers) {
      for (const run of computer.offline ? [] : computer.work ?? []) {
        if (!projects.has(run.projectId)) projects.set(run.projectId, { id: run.projectId, label: run.projectId })
      }
    }
  }
  return { projects: namedOptions(projects.values()), computers: namedOptions(computers.values()) }
}
