import { createContext, useContext, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { ClipboardList, Users } from 'lucide-react'
import { watchVisiblePolling } from '../visible-polling'
import { took } from '../../../shared/board-stats'
import type { WorkState } from '../../../shared/contract'

export interface CrossProjectFilters {
  projectId: string
  computerId: string
}

export interface CrossProjectOption {
  id: string
  label: string
  context?: string
}

type LocalTarget = { kind: 'local'; projectId: string; orgId: string; taskId?: string }
export type CrossProjectTarget = LocalTarget | { kind: 'remote'; computer: string }

interface TaskSummary {
  title: string
  code?: string
  column?: string
  nextAction?: string
  target?: CrossProjectTarget
}

export interface MyTaskRow extends TaskSummary {
  id: string
  computer?: CrossProjectOption
  projectDecision?: boolean
  createdByPerson?: boolean
  decision?: { since?: number }
  completed?: boolean
  updatedAt?: number
}

export interface MyTaskGroup {
  project: CrossProjectOption
  rows: readonly MyTaskRow[]
}

export interface AgentRunRow extends TaskSummary {
  id: string
  project: CrossProjectOption
  state: WorkState['state']
  phase?: WorkState['phase']
  startedAt?: number
}

export interface MyAgentRow {
  id: string
  name: string
  computer: CrossProjectOption
  availability: 'available' | 'offline' | 'unavailable'
  runs: readonly AgentRunRow[]
}

interface ViewProps {
  filters: CrossProjectFilters
  onFiltersChange: (filters: CrossProjectFilters) => void
  projects: readonly CrossProjectOption[]
  computers: readonly CrossProjectOption[]
  loading?: boolean
  /** Messages identifying missing boards, decisions, activity or rosters. */
  issues?: readonly string[]
  onRefresh?: () => void
  onNavigate: (target: LocalTarget) => void
}

const unassigned = { id: 'unassigned', label: 'Unassigned' }

function optionLabel(option: CrossProjectOption) {
  return option.context ? `${option.label} · ${option.context}` : option.label
}

function ViewFrame({ tasks, hasRows, children, ...props }: ViewProps & {
  tasks?: boolean
  hasRows: boolean
  children: ReactNode
}) {
  const Icon = tasks ? ClipboardList : Users
  const filtered = Boolean(props.filters.projectId || props.filters.computerId)
  const partial = Boolean(props.issues?.length)

  function filter(key: keyof CrossProjectFilters, label: string, options: readonly CrossProjectOption[]) {
    return <label className="field">
      <span>{label}</span>
      <select value={props.filters[key]} onChange={event => props.onFiltersChange({ ...props.filters, [key]: event.target.value })}>
        <option value="">All {label.toLowerCase()}s</option>
        {options.map(option => <option key={option.id} value={option.id}>{optionLabel(option)}</option>)}
      </select>
    </label>
  }

  return <main className="stage overview cross-project-view">
    <header className="stage-head">
      <span className="head-tile"><Icon aria-hidden="true" /></span>
      <div><h1>{tasks ? 'My tasks' : 'My agents’ work'}</h1></div>
      {props.onRefresh && <div className="head-actions">
        <button type="button" className="ghost" onClick={props.onRefresh}>Refresh</button>
      </div>}
    </header>
    <div className="overview-scroll">
      <div className="cross-project-filters" role="group" aria-label="Filters">
        {filter('projectId', 'Project', props.projects)}
        {filter('computerId', 'Computer', props.computers)}
        <button type="button" className="ghost" disabled={!filtered}
          onClick={() => props.onFiltersChange({ projectId: '', computerId: '' })}>Clear filters</button>
      </div>
      <div className="cross-project-status" role="status">
        {props.loading && <p>Loading {tasks ? 'tasks' : 'agent activity'}…</p>}
        {partial && <>
          <p>Some data is unavailable.</p>
          <ul>{props.issues?.map((issue, index) => <li key={index}>{issue}</li>)}</ul>
        </>}
        {!props.loading && !hasRows && <p>{partial ? 'No results in the available data.'
          : filtered ? 'No results match these filters.' : tasks ? 'No tasks to show.' : 'No agents to show.'}</p>}
      </div>
      {children}
    </div>
  </main>
}

function TaskLink({ task, onNavigate, showNextAction }: {
  task: TaskSummary
  onNavigate: ViewProps['onNavigate']
  showNextAction?: boolean
}) {
  const label = <>{task.code && <code>{task.code} </code>}{task.title}</>
  const { target } = task
  if (target?.kind === 'local') {
    return <button type="button" className="ghost cross-project-task-link" onClick={() => onNavigate(target)}>{label}</button>
  }
  if (target?.kind === 'remote') {
    return <details className="cross-project-task-details">
      <summary>{label}</summary>
      <div>
        <p>Read-only summary. Open the project board on <strong>{target.computer}</strong> to act.</p>
        {task.column && <p>Board column · {task.column}</p>}
        {showNextAction && task.nextAction && <p>{task.nextAction}</p>}
      </div>
    </details>
  }
  return <span>{label}</span>
}

function taskOrder(a: MyTaskRow, b: MyTaskRow) {
  if (a.decision && b.decision) {
    return (a.decision.since ?? Infinity) - (b.decision.since ?? Infinity) || 0
  }
  if (a.decision || b.decision) return a.decision ? -1 : 1
  return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
}

export function MyTasksView(props: ViewProps & { groups: readonly MyTaskGroup[] }) {
  const { projectId, computerId } = props.filters
  const groups = props.groups
    .filter(group => !projectId || group.project.id === projectId)
    .map(group => ({
      ...group,
      rows: group.rows.filter(row => !computerId ||
        (!row.projectDecision && (row.computer?.id ?? unassigned.id) === computerId)).sort(taskOrder),
    }))
    .filter(group => group.rows.length > 0)
    .sort((a, b) => Number(Boolean(b.rows[0]?.decision)) - Number(Boolean(a.rows[0]?.decision)))

  function taskRows(rows: readonly MyTaskRow[]) {
    return <ul className="cross-project-rows">{rows.map(row => <li key={row.id}>
      <TaskLink task={row} onNavigate={props.onNavigate} />
      <div className="cross-project-meta">
        {row.column && <span>{row.column}</span>}
        {!row.projectDecision && <span>{row.computer ? optionLabel(row.computer) : unassigned.label}</span>}
        {row.createdByPerson && <span>Created by you</span>}
        {row.decision && <span className="needs-you">Needs your decision</span>}
      </div>
      {row.nextAction && <p>{row.nextAction}</p>}
    </li>)}</ul>
  }

  return <ViewFrame {...props} tasks hasRows={groups.length > 0} computers={[...props.computers, unassigned]}>
    {groups.map(({ project, rows }) => {
      const completed = rows.filter(row => row.completed && !row.decision)
      const open = rows.filter(row => !row.completed || row.decision)
      return <section className="cross-project-group" key={project.id}>
        <h2>{project.label} {project.context && <small>{project.context}</small>}</h2>
        {open.length > 0 && taskRows(open)}
        {completed.length > 0 && <details className="cross-project-completed">
          <summary>Completed ({completed.length})</summary>
          {taskRows(completed)}
        </details>}
      </section>
    })}
  </ViewFrame>
}

function runLabel(run: AgentRunRow) {
  if (run.state === 'queued') return 'Queued'
  if (run.phase === 'review') return 'Reviewing'
  if (run.phase === 'checks') return 'Checking'
  return 'Building'
}

function agentOrder(agent: MyAgentRow) {
  if (agent.runs.some(run => run.state === 'working')) return 0
  return agent.runs.length ? 1 : 2
}

function hasClock(run: AgentRunRow): run is AgentRunRow & { startedAt: number } {
  return run.state === 'working' && run.startedAt !== undefined && Number.isFinite(run.startedAt)
}

function elapsed(startedAt: number, now: number) {
  const ms = Math.max(0, now - startedAt)
  return ms < 60_000 ? `${Math.floor(ms / 1000)} s` : took(ms)
}

const WorkElapsedTime = createContext(0)

function WorkElapsedClock({ ticking, children }: { ticking: boolean; children: ReactNode }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!ticking) return
    return watchVisiblePolling(() => {
      setNow(Date.now())
      const timer = window.setInterval(() => setNow(Date.now()), 1000)
      return () => window.clearInterval(timer)
    })
  }, [ticking])
  return <WorkElapsedTime.Provider value={now}>{children}</WorkElapsedTime.Provider>
}

function WorkElapsedLabel({ startedAt }: { startedAt: number }) {
  const now = useContext(WorkElapsedTime)
  return <span>{elapsed(startedAt, now)} elapsed</span>
}

export function MyAgentsWorkView(props: ViewProps & { agents: readonly MyAgentRow[] }) {
  const { projectId, computerId } = props.filters
  const agents = props.agents
    .filter(agent => !computerId || agent.computer.id === computerId)
    .map(agent => ({
      ...agent,
      runs: agent.availability === 'available'
        ? agent.runs.filter(run => !projectId || run.project.id === projectId)
        : [],
    }))
    .filter(agent => !projectId || agent.runs.length > 0)
    .sort((a, b) => agentOrder(a) - agentOrder(b) || a.name.localeCompare(b.name)
      || a.computer.label.localeCompare(b.computer.label))

  const ticking = agents.some(agent => agent.runs.some(hasClock))
  const rows = agents.length > 0 && <ul className="cross-project-rows cross-project-agents">
    {agents.map(agent => <li key={JSON.stringify([agent.computer.id, agent.id])}>
      <h2>{agent.name} <small>{optionLabel(agent.computer)}</small></h2>
      {agent.runs.length === 0 ? <p>{agent.availability === 'offline' ? 'Offline' :
        agent.availability === 'unavailable' ? 'Activity unavailable' : 'No active task'}</p> :
        <ul className="cross-project-runs">
          {(['working', 'queued'] as const).flatMap(state => agent.runs.filter(run => run.state === state)).map(run =>
            <li key={run.id}>
              <div className="cross-project-meta">
                <strong>{runLabel(run)}</strong>
                <span>{optionLabel(run.project)}</span>
                {hasClock(run) && <WorkElapsedLabel startedAt={run.startedAt} />}
              </div>
              <TaskLink task={run} onNavigate={props.onNavigate} showNextAction />
            </li>)}
        </ul>}
    </li>)}
  </ul>
  return <ViewFrame {...props} hasRows={agents.length > 0}>
    <WorkElapsedClock ticking={ticking}>{rows}</WorkElapsedClock>
  </ViewFrame>
}
