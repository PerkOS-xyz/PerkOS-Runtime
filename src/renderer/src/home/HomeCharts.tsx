import { useState, type ReactNode } from 'react'
import type { ProjectHome, ProjectProgress, TaskStatus } from '../../../shared/contract'
import { repositoryComponent, type HomeComponent } from '../../../shared/desks'
import { HomeCard } from './HomeCard'

import { ComputerLoadCard } from './ComputerLoadCard'

type Part = { label: string; count: number; color: string }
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
  return <ul className="home-chart-legend">{parts.map(part => (
    <li key={part.label}><i style={{ background: part.color }} /><span>{part.label}</span><b>{part.count}</b></li>
  ))}</ul>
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

function ProjectChart({ component, project, onOpen }: { component: HomeComponent; project: ProjectProgress; onOpen: () => void }) {
  const home = project.home
  if (home === undefined) return null
  switch (component) {
    case 'flow':
      return home.flow === undefined ? null : <DevelopmentFlow flow={home.flow} onOpen={onOpen} />
    case 'problems': {
      const parts = [
        { label: 'Failed', count: home.problems.failed, color: 'var(--danger)' },
        { label: 'Sent back', count: home.problems.sentBack, color: review },
        ...(home.repository ? [{ label: 'Merge blocked', count: home.problems.mergeBlocked, color: backlog }] : []),
      ]
      const count = parts.reduce((sum, part) => sum + part.count, 0)
      return <section className="home-card" aria-label="Problems">
        <h3>Problems</h3>
        <div className="home-chart-body"><Circle parts={parts} ring>{count}</Circle><Legend parts={parts} /></div>
      </section>
    }
    case 'load':
      return <ComputerLoadCard key={project.projectId} projectId={project.projectId} />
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

export function HomeCharts({ projects, onOpenProject }: {
  projects: readonly ProjectProgress[]
  onOpenProject: (projectId: string, orgId: string) => void
}) {
  const [selected, setSelected] = useState<string>()
  const project = projects.find(item => item.projectId === selected) ?? projects[0]
  const components = project?.home?.components.filter(component => project.home?.repository || !repositoryComponent(component)) ?? []
  const open = () => { if (project !== undefined) onOpenProject(project.projectId, project.orgId) }
  const rings = projects.length === 0 ? null : (
    <ul className="home-rings">
      {projects.map(item => {
        const percent = item.total === 0 ? 0 : Math.round(item.done / item.total * 100)
        const parts = [
          { label: 'Done', count: item.done, color: done },
          { label: 'Remaining', count: item.total - item.done, color: 'var(--line)' },
        ]
        return <li key={item.projectId}>
          <button type="button" className="ghost" aria-label={`${item.name}, ${percent}% done`} aria-pressed={project?.projectId === item.projectId} onClick={() => setSelected(item.projectId)}>
            <Circle ring parts={parts}>{percent}%</Circle>
            <span>{item.name}</span>
          </button>
        </li>
      })}
    </ul>
  )
  return <>
    <HomeCard kind="rings" count={projects.length} preview={rings} action={{ label: 'Open project', run: open, disabled: project === undefined }}>
      {projects.length === 0 ? <p>No projects yet.</p> : (
        <ul className="home-ring-details">
          {projects.map(item => (
            <li key={item.projectId}>
              <h3>{item.name}</h3>
              <p>{item.done} of {item.total} tasks done · {item.total - item.done} remaining</p>
            </li>
          ))}
        </ul>
      )}
    </HomeCard>
    {project !== undefined && <section className="home-project-charts" aria-label={project.name}>
      <h2>{project.name}</h2>
      {components.length > 0 && <div className="home-chart-grid">{components.map(component => <ProjectChart key={component} component={component} project={project} onOpen={open} />)}</div>}
    </section>}
  </>
}
