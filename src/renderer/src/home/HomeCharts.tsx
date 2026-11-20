import { useState, type ReactNode } from 'react'
import type { ProjectHome, ProjectProgress, TaskStatus } from '../../../shared/contract'
import { repositoryComponent, type HomeComponent } from '../../../shared/desks'
import { dayOf, selfRepairKey, selfRepairKind, type RepairStep, type SelfRepairKind } from '../../../shared/self-repair'
import { HomeCard } from './HomeCard'
import { repairWeek, type useRepairFacts } from './SelfRepair'

import { ComputerLoadCard, useHomeWorkload } from './ComputerLoadCard'

type Part = { label: string; count: number; color: string; percent?: number }
const backlog = 'var(--chart-3)'
const working = 'var(--chart-1)'
const review = 'var(--chart-2)'
const done = 'var(--ok)'

function taskParts(project: ProjectProgress): Part[] {
  return [
    { label: 'Backlog', count: Math.max(0, project.total - project.done - project.working - project.review), color: backlog },
    { label: 'In progress', count: project.working, color: working },
    { label: 'Review', count: project.review, color: review },
  ]
}

/** Color is paired with counts in the legend or inside the project ring. */
function Circle({ parts, ring = false, children }: { parts: Part[]; ring?: boolean; children?: ReactNode }) {
  const total = parts.reduce((sum, part) => sum + part.count, 0)
  let position = 0
  const stops = parts.filter(part => part.count > 0).map(part => {
    const from = position
    position += part.count / total * 100
    return `${part.color} ${from}% ${position}%`
  })
  return (
    <span className="home-circle" data-ring={ring} aria-hidden="true" style={{ background: stops.length ? `conic-gradient(${stops.join(', ')})` : 'var(--line)' }}>
      {ring && <span>{children}</span>}
    </span>
  )
}

function Legend({ parts }: { parts: Part[] }) {
  return <ul className="home-chart-legend">{parts.map((part, index) => (
    <li key={index}><i style={{ background: part.color }} /><span>{part.label}</span><b>{part.count}{part.percent !== undefined && ` (${part.percent}%)`}</b></li>
  ))}</ul>
}

const problemGroups = [
  { kind: 'repaired', label: 'Fixed alone', color: done },
  { kind: 'handed', label: 'Handed to the person', color: review },
  { kind: 'byHand', label: 'Moved by hand', color: backlog },
] as const

type RepairRead = ReturnType<typeof useRepairFacts>

function ProblemsChart({ projectId, repair }: { projectId: string; repair: RepairRead }) {
  const { read, refreshing, refresh } = repair
  const problems = new Map<string, { step: RepairStep; kind: SelfRepairKind }>()
  if (read !== undefined) {
    const { from, to } = repairWeek(read.now)
    const project = read.facts.flatMap(fact => fact.projects).find(item => item.id === projectId)
    for (const { repairs = [] } of read.facts) {
      for (const step of repairs) {
        if (step.projectId !== projectId || step.taskId === '' || step.at < from || step.at > to) continue
        const kind = selfRepairKind(step, project?.review === 'reviewer')
        if (kind === undefined) continue
        const key = selfRepairKey(step, kind)
        const previous = problems.get(key)
        if (previous === undefined || step.at < previous.step.at) problems.set(key, { step, kind })
      }
    }
  }
  const rows = [...problems].sort((a, b) => b[1].step.at - a[1].step.at)
  const groups = problemGroups.map(group => {
    const entries = rows.filter(([, row]) => row.kind === group.kind)
    return { ...group, entries, count: entries.length }
  })
  const status = read === undefined ? (refreshing ? 'Loading problems…' : 'Problem history is unavailable.')
    : read.missing.length > 0 ? `Problem history unavailable from ${read.missing.join(', ')}.` : undefined
  return (
    <HomeCard kind="problems" count={rows.length} action={{ label: 'Refresh', run: refresh, disabled: refreshing }} preview={
      <>
        {read !== undefined && <div className="home-chart-body"><Circle parts={groups} ring>{rows.length}</Circle><Legend parts={groups} /></div>}
        {status !== undefined && <p role="status">{status}</p>}
      </>
    }>
      {status !== undefined && <p>{status}</p>}
      {read !== undefined && rows.length === 0 && <p>No problems reported in the last 7 days.</p>}
      {groups.map(group => group.count === 0 ? null : (
        <section key={group.kind}>
          <h3>{group.label}</h3>
          <ul>
            {group.entries.map(([key, { step }]) => (
              <li key={key}>
                <strong>{step.taskCode ?? step.taskId}</strong>{' · '}
                <time dateTime={dayOf(step.at)}>{dayOf(step.at)}</time>{' · '}
                {step.reason?.trim() || step.event.replace(/[._]/g, ' ')}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </HomeCard>
  )
}

const flowSteps = [
  { status: 'Backlog', label: 'Waiting to start', color: backlog },
  { status: 'In progress', label: 'Building', color: working },
  { status: 'Review', label: 'Reviewed and checked', color: review },
  { status: 'Done', label: 'Done', color: done },
] satisfies { status: TaskStatus; label: string; color: string }[]

function DevelopmentFlow({ flow, onOpen }: { flow: NonNullable<ProjectHome['flow']>; onOpen: () => void }) {
  const parts = flowSteps.map(({ status, label, color }) => ({ label, color, count: flow[status].length }))
  const overview = (
    <div className="home-flow-overview">
      <div className="home-flow" aria-hidden="true">{parts.filter(part => part.count > 0).map(part =>
        <i key={part.label} style={{ flexGrow: part.count, background: part.color }} />,
      )}</div>
      <Legend parts={parts} />
    </div>
  )
  return (
    <HomeCard kind="flow" overview={overview} action={{ label: 'Open board', run: onOpen }}>
      <div className="home-flow-details">
        {flowSteps.map(({ status, label }) => (
          <section key={status}>
            <h3>{label}</h3>
            {flow[status].length === 0 ? <p>No tasks</p> : <ul>{flow[status].map(task => <li key={task.id}>{task.name}</li>)}</ul>}
          </section>
        ))}
      </div>
    </HomeCard>
  )
}

function OpenTasksByComputer({ workload, status, refresh }: ReturnType<typeof useHomeWorkload>) {
  const slices = workload?.openTasks.slices ?? []
  const colors = [working, review, backlog]
  const wedgeCount = slices.filter(slice => slice.value > 0).length
  let wedgeIndex = 0
  const parts = slices.map(({ label, value, percent }) => {
    const colorIndex = wedgeIndex % colors.length
    // Only visible wedges touch, and the last one also touches the first.
    const closesOnFirstColor = value > 0 && wedgeCount > 1 && wedgeIndex === wedgeCount - 1 && colorIndex === 0
    if (value > 0) wedgeIndex += 1
    return { label, count: value, percent, color: colors[closesOnFirstColor ? 1 : colorIndex]! }
  })
  const message = status === 'failed' ? 'Could not refresh open tasks.' : 'Reading open tasks…'

  return <HomeCard kind="openTasks" count={parts.reduce((sum, part) => sum + part.count, 0)}
    action={{ label: 'Refresh workload', run: refresh, disabled: status === 'reading' }}
    preview={<div aria-busy={status === 'reading'}>
      {(status === 'failed' || workload === undefined) && <p role="status">{message}</p>}
      {workload && <div className="home-chart-body"><Circle parts={parts} /><Legend parts={parts} /></div>}
    </div>}>
    {workload === undefined && <p>{message}</p>}
    {workload?.openTaskGroups.map(group => <section className="home-load-detail" key={group.computerId}>
      <h3>{group.name}</h3>
      {group.tasks.length === 0 ? <p>No open tasks</p> : <ul>{group.tasks.map(task =>
        <li key={task.id}>{[task.code, task.name].filter(Boolean).join(' ')} · {task.status}</li>,
      )}</ul>}
    </section>)}
  </HomeCard>
}

function ProjectChart({ component, project, repair, onOpen, workload }: {
  component: HomeComponent; project: ProjectProgress; repair: RepairRead; onOpen: () => void; workload: ReturnType<typeof useHomeWorkload>
}) {
  const home = project.home
  if (home === undefined) return null
  switch (component) {
    case 'flow':
      return home.flow === undefined ? null : <DevelopmentFlow flow={home.flow} onOpen={onOpen} />
    case 'problems':
      return <ProblemsChart key={project.projectId} projectId={project.projectId} repair={repair} />
    case 'load':
      return <ComputerLoadCard {...workload} />
    case 'open-tasks-by-computer':
      return <OpenTasksByComputer {...workload} />
    case 'open-tasks': {
      const parts = taskParts(project)
      return <section className="home-card" aria-label="Open tasks">
        <h3>Open tasks</h3>
        <div className="home-chart-body"><Circle parts={parts} /><Legend parts={parts} /></div>
      </section>
    }
    case 'pull-requests':
      return <section className="home-card" aria-label="Pull requests"><h3>Pull requests</h3><p className="home-chart-number">{home.pullRequests} open</p></section>
    case 'merges':
      return <section className="home-card" aria-label="Merges"><h3>Merges</h3><p className="home-chart-number">{home.merges} merged</p></section>
  }
}

function ProjectChartGrid({ components, project, repair, onOpen }: {
  components: HomeComponent[]; project: ProjectProgress; repair: RepairRead; onOpen: () => void
}) {
  const readsWorkload = components.some(component => component === 'load' || component === 'open-tasks-by-computer')
  const workload = useHomeWorkload(readsWorkload ? project.projectId : undefined)
  return <div className="home-chart-grid">{components.map(component =>
    <ProjectChart key={component} component={component} project={project} repair={repair} onOpen={onOpen} workload={workload} />,
  )}</div>
}

export function HomeCharts({ projects, onOpenProject, repair }: {
  projects: readonly ProjectProgress[]
  repair: RepairRead
  onOpenProject: (projectId: string, orgId: string) => void
}) {
  const [selected, setSelected] = useState<string>()
  const project = projects.find(item => item.projectId === selected) ?? projects[0]
  const components = project?.home?.components.filter(component => project.home?.repository || !repositoryComponent(component)) ?? []
  const open = () => { if (project !== undefined) onOpenProject(project.projectId, project.orgId) }
  return <>
    <section className="home-card" aria-label="Project rings">
      <h2>Projects</h2>
      {projects.length === 0 ? <p>No projects yet.</p> : <ul className="home-rings">{projects.map(item => {
        const percent = item.total === 0 ? 0 : Math.round(item.done / item.total * 100)
        return <li key={item.projectId}>
          <button type="button" className="ghost" aria-pressed={project?.projectId === item.projectId} onClick={() => setSelected(item.projectId)}>
            <Circle ring parts={[{ label: 'Done', count: item.done, color: done }, { label: 'Remaining', count: item.total - item.done, color: 'var(--line)' }]}>{percent}%</Circle>
            <span>{item.name}<small>{item.done} of {item.total} done</small></span>
          </button>
        </li>
      })}</ul>}
    </section>
    {project !== undefined && <section className="home-project-charts" aria-label={project.name}>
      <header><h2>{project.name}</h2><button type="button" className="link-button" onClick={open}>Open project</button></header>
      {components.length > 0 && <ProjectChartGrid key={project.projectId} components={components} project={project} repair={repair} onOpen={open} />}
    </section>}
  </>
}
