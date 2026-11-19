import { useEffect, useState } from 'react'
import type { NodeView } from '../../../shared/contract'
import { type RepairStep, selfRepairLine, selfRepairScore, type SelfRepairProjectInfo, sizeScore, sizeScoreLine } from '../../../shared/self-repair'
import type { StatFacts } from '../../../shared/stats'
import { HomeCard } from './HomeCard'

/** How many days the card looks back, today included. */
const DAYS = 7

/** @returns the start of the local day `back` days before `now`. */
function dayStart(now: number, back: number): number {
  const date = new Date(now)
  date.setHours(0, 0, 0, 0)
  date.setDate(date.getDate() - back)
  return date.getTime()
}

export function repairWeek(now: number): { from: number; to: number } {
  return { from: dayStart(now, DAYS - 1), to: now }
}

/** "4 min", "2 h", "3 d". */
function span(ms: number): string {
  const minutes = Math.round(ms / 60_000)
  if (minutes < 60) return `${Math.max(1, minutes)} min`
  const hours = Math.round(minutes / 60)
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} d`
}

/**
 * The self-repair card on Home, from the facts of the computers that answered: per project, today and the last
 * 7 days, what the app repaired alone, what it handed to the person, and what was moved by hand.
 * @param missing - the names of the linked computers that did not answer.
 */
export function SelfRepairCard({ facts, missing, onRefresh, refreshing = false, now = Date.now() }: { facts: readonly StatFacts[]; missing: readonly string[]; onRefresh: () => void; refreshing?: boolean; now?: number }) {
  const projects = new Map<string, SelfRepairProjectInfo>()
  const steps: RepairStep[] = []
  for (const fact of facts) {
    for (const project of fact.projects) if (!projects.has(project.id)) projects.set(project.id, project)
    steps.push(...(fact.repairs ?? []))
  }
  const range = repairWeek(now)
  const week = selfRepairScore(steps, [...projects.values()], range)
  const today = new Map(selfRepairScore(steps, [...projects.values()], { from: dayStart(now, 0), to: now }).map(each => [each.projectId, each.total]))
  const sizes = sizeScore(steps, range)
  const scored = new Set(week.map(project => project.projectId))
  const measuredOnly = [...projects.values()].filter(project => !scored.has(project.id) && (sizes.get(project.id)?.measured ?? 0) > 0)
  if (week.length === 0 && measuredOnly.length === 0 && missing.length === 0) return null
  return (
    <HomeCard kind="repair" count={week.length + measuredOnly.length} action={{ label: 'Refresh', run: onRefresh, disabled: refreshing }}>
      {week.map(project => {
        const day = today.get(project.projectId)
        const size = sizes.get(project.projectId)
        const most = Math.max(1, ...project.days.map(each => each.repaired + each.handed + each.byHand))
        return (
          <div key={project.projectId} className="self-repair-project">
            <span className="resume-name">{project.name}</span>
            <span className="resume-meta">Today: {day === undefined ? 'nothing to count' : selfRepairLine(day)}</span>
            <span className="resume-meta">7 days: {selfRepairLine(project.total)}</span>
            {project.total.stuck !== null && <span className="resume-meta">Typically stuck {span(project.total.stuck.median)} before a repair, at most {span(project.total.stuck.p90)} for 9 in 10</span>}
            {project.total.settledMs !== null && <span className="resume-meta">Handed work typically waited {span(project.total.settledMs)} for you</span>}
            <span className="self-repair-bars" role="img" aria-label={project.days.map(each => `${each.day}: ${each.repaired + each.handed + each.byHand}`).join(', ')}>
              {project.days.map(each => {
                const all = each.repaired + each.handed + each.byHand
                return (
                  <i key={each.day} title={`${each.day}: ${selfRepairLine(each)}`} style={{ height: `${Math.round((all / most) * 100)}%` }}>
                    <b style={{ height: `${all === 0 ? 0 : Math.round(each.share * 100)}%` }} />
                  </i>
                )
              })}
            </span>
            {project.total.topHanded.length > 0 && (
              <ul className="self-repair-reasons">
                {project.total.topHanded.map(reason => <li key={reason.reason} className="resume-meta">{reason.reason}: {reason.tasks.join(', ')}</li>)}
              </ul>
            )}
            {size !== undefined && size.measured > 0 && <span className="resume-meta">{sizeScoreLine(size)}</span>}
          </div>
        )
      })}
      {measuredOnly.map(project => (
        <div key={project.id} className="self-repair-project">
          <span className="resume-name">{project.name}</span>
          <span className="resume-meta">{sizeScoreLine(sizes.get(project.id)!)}</span>
        </div>
      ))}
      {missing.length > 0 && <span className="resume-meta" role="note">Without {missing.join(', ')}: {missing.length === 1 ? 'it' : 'they'} did not answer.</span>}
    </HomeCard>
  )
}

/** Home shares one weekly read across the problems and self-repair cards. */
export function useRepairFacts(enabled: boolean) {
  const [read, setRead] = useState<{ facts: StatFacts[]; missing: string[]; now: number } | undefined>(undefined)
  const [requested, setRequested] = useState(0)
  const [loaded, setLoaded] = useState(-1)
  useEffect(() => {
    if (!enabled) return
    let listening = true
    const now = Date.now()
    const range = repairWeek(now)
    void (async () => {
      const [own, nodes, self] = await Promise.all([
        window.perkos.stats.get(range).catch(() => undefined),
        window.perkos.nodes.list().catch((): NodeView[] => []),
        window.perkos.nodes.self().catch(() => undefined),
      ])
      // This computer is read once, above.
      const linked = nodes.filter(node => node.id !== self?.id)
      const answers = await Promise.all(linked.map(node => window.perkos.nodes.call<StatFacts>(node.id, 'stats.get', [range]).then(facts => ({ node, facts }), () => ({ node, facts: undefined }))))
      if (!listening) return
      const facts = [...(own === undefined ? [] : [own]), ...answers.flatMap(each => (each.facts === undefined ? [] : [each.facts]))]
      const missing = answers.filter(each => each.facts?.repairs === undefined).map(each => each.node.name)
      if (own?.repairs === undefined) missing.unshift(self?.name ?? 'this computer')
      setRead({ facts, missing, now })
    })().catch(() => undefined).finally(() => { if (listening) setLoaded(requested) })
    return () => { listening = false }
  }, [enabled, requested])
  return { read, refreshing: enabled && loaded !== requested, refresh: () => setRequested(request => request + 1) }
}
