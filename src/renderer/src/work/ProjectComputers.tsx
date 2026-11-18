import type { RunAssignment } from '../../../shared/work-assignments'
import { useId, useState } from 'react'
import { projectComputers } from '../../../shared/project-computers'
import type { Project, Task } from '../../../shared/contract'
import type { Crew } from './crews'

type Counts = { working: number; waiting: number; reviewing: number; free: number }
export const computerCounts = (counts: Counts): string =>
  `${counts.working} working · ${counts.waiting} waiting · ${counts.reviewing} reviewing · ${counts.free} free`

export function teamTotals(rows: readonly Counts[]): Counts {
  return rows.reduce((total, row) => ({
    working: total.working + row.working, waiting: total.waiting + row.waiting,
    reviewing: total.reviewing + row.reviewing, free: total.free + row.free,
  }), { working: 0, waiting: 0, reviewing: 0, free: 0 })
}

/** Project team with independently remembered computer details. */
export function ProjectComputers({ project, tasks, work, crews }: { project: Pick<Project, 'id' | 'orgId'>; tasks: readonly Task[]; work: readonly RunAssignment[]; crews: readonly Crew[] }) {
  const storageKey = `perkos.projectComputers.open.${project.id}`
  const [expanded, setExpanded] = useState<string[]>(() => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
      return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : []
    } catch { return [] }
  })
  const listId = useId()
  const rows = projectComputers(project, tasks, work, crews)
  return <section className="project-computers" aria-label="Team">
    <strong className="rail-project-adopt-head">Team</strong>
    <p role="status">{computerCounts(teamTotals(rows))}</p>
    <ul>{rows.map((row, index) => {
      const open = expanded.includes(row.nodeId)
      const fullName = crews.find(crew => crew.nodeId === row.nodeId)?.name ?? row.name
      return <li key={row.nodeId} data-offline={row.offline}>
        <button type="button" aria-expanded={open} aria-controls={`${listId}-${index}`} onClick={() => {
          const next = open ? expanded.filter(id => id !== row.nodeId) : [...expanded, row.nodeId]
          setExpanded(next)
          try { localStorage.setItem(storageKey, JSON.stringify(next)) } catch { /* Remembering is optional. */ }
        }} title={`${fullName} · ${row.local ? 'This computer · ' : ''}${row.offline ? 'Offline' : 'Online'} · ${computerCounts(row)}`}>
          <span className="rail-team-name"><i className="rail-chip-dot" data-state={row.offline ? 'idle' : 'working'} aria-hidden="true" /><span>{row.name}</span><span aria-hidden="true">{open ? '▾' : '▸'}</span></span>
          {row.offline && <span>Offline</span>}
          <span>{computerCounts(row)}</span>
        </button>
        {open && <ul id={`${listId}-${index}`} className="rail-team-agents">{row.agents.map(agent => {
          const label = `${agent.name}: ${agent.activities.length === 0 ? 'free' : agent.activities.map(activity => `${activity.state} ${activity.task}`).join(', ')}`
          return <li key={agent.id} title={label}>{label}</li>
        })}</ul>}
      </li>
    })}</ul>
  </section>
}
