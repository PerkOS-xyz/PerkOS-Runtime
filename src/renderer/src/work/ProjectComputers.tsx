import { useId, useState } from 'react'
import { projectComputers } from '../../../shared/project-computers'
import type { Project, Task, WorkState } from '../../../shared/contract'
import type { Crew } from './crews'

/** One compact, foldable row for each computer of the project. */
export function ProjectComputers({ project, tasks, work, crews }: { project: Project; tasks: readonly Task[]; work: readonly WorkState[]; crews: readonly Crew[] }) {
  const storageKey = `perkos.projectComputers.folded.${project.id}`
  const [folded, setFolded] = useState(() => {
    try { return localStorage.getItem(storageKey) === '1' } catch { return false }
  })
  const listId = useId()
  const rows = projectComputers(project, tasks, work, crews)
  return <section className="project-computers" aria-label="Project computers">
    <header><strong>Agents by computer</strong><button type="button" className="ghost" aria-expanded={!folded} aria-controls={listId} onClick={() => {
      const next = !folded
      setFolded(next)
      try { localStorage.setItem(storageKey, next ? '1' : '0') } catch { /* Remembering is optional. */ }
    }}>{folded ? 'Show' : 'Fold'}</button></header>
    {!folded && <ul id={listId}>{rows.map(row => {
      const counts = `${row.working} working, ${row.waiting} waiting, ${row.reviewing} reviewing, ${row.free} free`
      const details = row.agents.map(agent => `${agent.name}: ${agent.activities.length === 0 ? 'free' : agent.activities.map(activity => `${activity.state} ${activity.task}`).join(', ')}`).join(' · ')
      return <li key={row.nodeId} title={`${row.name}: ${counts} · ${row.offline ? 'Offline' : 'Online'} · ${details}`}>
        <strong>{row.name}: {row.agents.length === 0 ? 'no agents here yet' : counts}</strong>
        <span>{row.local ? 'This computer · ' : ''}{row.offline ? 'Offline' : 'Online'}</span>
        {details !== '' && <span>{details}</span>}
      </li>
    })}</ul>}
  </section>
}
