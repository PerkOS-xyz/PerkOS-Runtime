import { useEffect, useMemo, useState } from 'react'
import type { HomeSummary } from '../../../shared/contract'
import { duration } from '../../../shared/recap'
import { HomeCardFrame } from './HomeCard'

type Waiting = HomeSummary['review'][number]

const itemKey = (item: Waiting): string => JSON.stringify([item.projectId, item.taskId, item.questionId])
const itemName = (item: Waiting): string => [item.code, item.name].filter(Boolean).join(' ')

export function NeedsYouCard({ waiting, projects, onOpenItem }: {
  waiting: readonly Waiting[]
  projects: readonly HomeSummary['projects'][number][]
  onOpenItem: (item: Waiting) => void
}) {
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map())
  const hasOwners = waiting.some(item => item.ownerNode !== undefined)
  useEffect(() => {
    const api = window.perkos.nodes
    if (!hasOwners || api === undefined) return
    let active = true
    void Promise.all([
      api.self().catch(() => undefined),
      api.list().catch(() => []),
    ]).then(([self, linked]) => {
      const computers = self === undefined ? linked : [self, ...linked]
      if (active) setNames(new Map(computers.map(node => [node.id, node.name])))
    })
    return () => { active = false }
  }, [hasOwners])

  const now = Date.now()
  const sorted = useMemo(() => [...waiting].sort((a, b) => a.since - b.since), [waiting])
  const projectNames = new Map(projects.map(project => [project.projectId, project.name]))
  const empty = <p>Nothing waits for you.</p>
  const details = sorted.length === 0 ? empty : (
    <dl className="needs-you-details">
      {sorted.map(item => {
        const project = projectNames.get(item.projectId)
        const computer = item.ownerNode === undefined ? undefined : names.get(item.ownerNode) ?? item.ownerNode
        return (
          <div key={itemKey(item)}>
            <dt>{itemName(item)}</dt>
            <dd>{item.reason}</dd>
            {project !== undefined && <dd>Project: {project}</dd>}
            {computer !== undefined && <dd>Computer: {computer}</dd>}
            <dd>Waiting for {duration(Math.max(0, now - item.since))}</dd>
          </div>
        )
      })}
    </dl>
  )

  return (
    <HomeCardFrame title="Needs you" details={details}>
      {sorted.length === 0 ? empty : (
        <ul className="needs-you-items">
          {sorted.map(item => {
            const pr = item.action === 'open-pull-request' ? item.pr : undefined
            const question = item.questionId !== undefined
            const subject = item.taskId === undefined ? projectNames.get(item.projectId) ?? item.name : itemName(item)
            const name = subject.replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '')
            const sentence = pr !== undefined
              ? 'The pull request for “' + name + '” needs your attention.'
              : question
                ? 'The coordinator has a question about “' + name + '”.'
                : '“' + name + '” needs your attention.'
            const label = pr !== undefined ? 'Open the pull request' : question ? 'Open question' : item.taskId === undefined ? 'Open project' : 'Open task'
            return (
              <li key={itemKey(item)}>
                <p>{sentence}</p>
                <button type="button" className="ghost" onClick={() => {
                  if (pr === undefined) onOpenItem(item)
                  else void window.perkos.openExternal(pr)
                }}>{label}</button>
              </li>
            )
          })}
        </ul>
      )}
    </HomeCardFrame>
  )
}
