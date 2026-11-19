import { useEffect, useMemo, useState } from 'react'
import type { HomeSummary, NodeView } from '../../../shared/contract'
import {
  agoText, combineHeld, computerParts, dayBuckets, dayName, distinctDone, duration, foldedLine, handledLine, heldLine, journalStart,
  rangeLabel, recapRange, recapStartsFolded, startOfDay, weekTable, type RecapRange, type RecapView,
} from '../../../shared/recap'
import { statsTable, type StatFacts } from '../../../shared/stats'

type Waiting = HomeSummary['review'][number]
type Project = HomeSummary['projects'][number]
interface Computer { id: string; name: string }
interface Loaded { range: RecapRange; facts: StatFacts[]; computers: Computer[]; unreached: Computer[] }

const VIEWS: ReadonlyArray<{ id: RecapView; label: string }> = [
  { id: 'since', label: 'Since you looked' },
  { id: 'today', label: 'Today' },
  { id: 'week', label: '7 days' },
]

/** Asks every computer for its own facts of the range; one that cannot be reached is named, never counted as zero. */
async function load(range: RecapRange): Promise<Loaded | undefined> {
  const api = window.perkos
  if (api.stats === undefined || api.nodes === undefined) return undefined
  const self = await api.nodes.self()
  const linked: NodeView[] = await api.nodes.list().catch(() => [])
  const computers: Computer[] = [{ id: self.id, name: self.name }, ...linked.map(node => ({ id: node.id, name: node.name }))]
  const answers = await Promise.all(computers.map(async (computer, index): Promise<StatFacts | undefined> => {
    if (index > 0 && linked[index - 1]?.state === 'offline') return undefined
    try { return index === 0 ? await api.stats.get(range) : await api.nodes.call<StatFacts>(computer.id, 'stats.get', [range]) } catch { return undefined }
  }))
  const facts = answers.flatMap(answer => (answer === undefined ? [] : [answer]))
  return { range, facts, computers, unreached: computers.filter((_, index) => answers[index] === undefined) }
}

const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`

/**
 * The recap at the top of Home: what happened since the person last looked, what each computer did and what waits.
 * Everything is counted from the shared records, so it stays whole while a computer is off.
 */
export function RecapCard({ waiting, projects, onOpenProject, onOpenNodes, onOpenProjectSettings }: {
  /** What needs the person, built with `needsYou`, the longest wait first. */
  waiting: readonly Waiting[]
  projects: readonly Project[]
  onOpenProject: (projectId: string, orgId: string) => void
  onOpenNodes?: (nodeId: string) => void
  onOpenProjectSettings?: (projectId: string, orgId: string) => void
}) {
  const [view, setView] = useState<RecapView>('since')
  const [seen, setSeen] = useState<{ at: number | undefined } | undefined>()
  const [loaded, setLoaded] = useState<Loaded | 'failed' | undefined>()
  const [todayDone, setTodayDone] = useState<number>()
  const [folded, setFolded] = useState<boolean | undefined>()
  const [list, setList] = useState(false)
  const [by, setBy] = useState<'computer' | 'project'>('computer')

  useEffect(() => {
    let live = true
    const api = window.perkos.recap
    if (api === undefined) setSeen({ at: undefined })
    else api.seen().then(at => { if (live) setSeen({ at }) }, () => { if (live) setSeen({ at: undefined }) })
    return () => { live = false }
  }, [])

  useEffect(() => {
    if (seen === undefined) return
    let live = true
    load(recapRange(view, Date.now(), seen.at)).then(result => { if (live) setLoaded(result ?? 'failed') }, () => { if (live) setLoaded('failed') })
    return () => { live = false }
  }, [view, seen])

  const facts = loaded === undefined || loaded === 'failed' ? undefined : loaded
  const sorted = useMemo(() => [...waiting].sort((a, b) => a.since - b.since), [waiting])
  const done = useMemo(() => distinctDone(facts?.facts ?? []), [facts])
  const table = useMemo(() => (facts === undefined || facts.facts.length === 0 ? undefined : statsTable(facts.facts, { by: 'computer', now: facts.range.to })), [facts])

  // It starts folded when there is little to say; once the person opens or folds it, it stays as they left it.
  useEffect(() => {
    if (folded === undefined && facts !== undefined) setFolded(recapStartsFolded(facts.range, done.length, sorted.length))
  }, [facts, folded, done.length, sorted.length])

  useEffect(() => {
    if (!folded || facts === undefined || facts.range.from <= startOfDay(facts.range.to)) return
    let live = true
    window.perkos.stats.get(recapRange('today', Date.now())).then(result => {
      if (live) setTodayDone(distinctDone([result]).length)
    }, () => undefined)
    return () => { live = false }
  }, [folded, facts])

  if (loaded === undefined) return null
  const now = Date.now()
  const names = new Map((facts?.computers ?? []).map(computer => [computer.id, computer.name]))
  const projectOf = (projectId: string): Project | undefined => projects.find(project => project.projectId === projectId)

  const column = (
    <div className="recap-wait" data-recap="waiting">
      <h3>Waiting for you</h3>
      {sorted.length === 0
        ? <p className="recap-none">Nothing waits for you.</p>
        : (
          <ul>
            {sorted.map(item => (
              <li key={item.taskId ?? item.questionId}>
                <div className="recap-wait-text">
                  <span className="recap-wait-name">{item.code === undefined ? '' : <b>{item.code} </b>}{item.name}</span>
                  <span className="recap-meta">{[item.reason, item.ownerNode === undefined ? undefined : names.get(item.ownerNode), duration(Math.max(0, now - item.since))].filter(Boolean).join(' · ')}</span>
                </div>
                <button type="button" className="ghost" onClick={() => { if (item.action === 'open') onOpenProject(item.projectId, item.orgId); else if (item.pr) void window.perkos.openExternal(item.pr) }}>{item.action === 'open-pull-request' ? 'Open the pull request' : 'Open'}</button>
              </li>
            ))}
          </ul>
        )}
    </div>
  )

  if (facts === undefined || table === undefined) {
    // No computer answered: what waits is still known from the board.
    return sorted.length === 0 ? null : <section className="recap" aria-label="Recap" data-state="failed"><div className="recap-body">{column}</div></section>
  }

  const range = facts.range
  const midnight = startOfDay(range.to)
  if (folded !== false) {
    return (
      <section className="recap" aria-label="Recap" data-folded="true">
        <p className="recap-folded">{foldedLine(range.from <= midnight ? done.filter(task => task.at >= midnight).length : todayDone ?? done.length, sorted.length)} · <button type="button" className="link-button" onClick={() => setFolded(false)}>Open summary</button></p>
      </section>
    )
  }

  const number = (metric: string): number => {
    const cell = table.rows.find(row => row.metric === metric)?.combined
    return typeof cell === 'number' ? cell : 0
  }
  const typical = table.rows.find(row => row.metric === 'startToDone')?.combined
  const spread = typical !== null && typeof typical === 'object' ? typical : undefined
  const doneProjects = new Set(done.map(task => task.projectId)).size
  const doneComputers = new Set(done.flatMap(task => (task.ownerNode === undefined || task.ownerNode === '' ? [] : [task.ownerNode]))).size
  const parts = computerParts(done, names)
  const merged = number('mergedByApp') + number('mergedByHand')
  const busy = table.rows.find(row => row.metric === 'busyMs')?.combined
  const held = heldLine(combineHeld(facts.facts))
  const handled = handledLine(number('failed'), number('timedOut'), table.rows.flatMap(row =>
    row.metric.startsWith('failed:') && typeof row.combined === 'number' ? [{ name: row.label, count: row.combined }] : []))
  const week = view === 'week'
  const buckets = week ? dayBuckets(done.map(task => task.at), now) : []
  const heldProject = held === undefined ? undefined : projectOf(held.projectId)
  const first = week ? journalStart(facts.facts, range) : undefined
  const headline = view === 'since' ? `Since you looked, ${agoText(range.from, now)}` : view === 'today' ? 'Today' : 'The last 7 days'

  const sentence = [
    doneProjects > 0 ? `in ${plural(doneProjects, 'project')}` : undefined,
    doneComputers > 0 ? `on ${plural(doneComputers, 'computer')}` : undefined,
    spread === undefined ? undefined : `half took ${duration(spread.median)} or less from start to Done`,
  ].filter(Boolean).join(' · ')

  return (
    <section className="recap" aria-label="Recap" data-view={view}>
      <header className="recap-head">
        <h2>{headline}</h2>
        <div className="recap-switch" role="group" aria-label="Range">
          {VIEWS.map(item => <button key={item.id} type="button" aria-pressed={view === item.id} onClick={() => { setView(item.id); setList(false) }}>{item.label}</button>)}
        </div>
      </header>
      <div className="recap-wrap">
        <div className="recap-body">
          <div className="recap-done" data-recap="done">
            <button type="button" className="recap-hero" aria-expanded={list} onClick={() => setList(open => !open)}>{done.length} {done.length === 1 ? 'task' : 'tasks'} Done</button>
            {list && (
              <ul className="recap-tasks" aria-label="Tasks that reached Done">
                {done.map(task => {
                  const project = projectOf(task.projectId)
                  return (
                    <li key={task.taskId}>
                      <button type="button" disabled={project === undefined} onClick={() => project !== undefined && onOpenProject(project.projectId, project.orgId)}>
                        {task.code === undefined ? '' : <b>{task.code} </b>}{task.name}
                        <span className="recap-meta"> · {[project?.name, task.ownerNode === undefined ? undefined : names.get(task.ownerNode)].filter(Boolean).join(' · ')}</span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
            {sentence !== '' && <p className="recap-sentence">{sentence}</p>}
            <ul className="recap-numbers">
              <li><b>{merged}</b> pull requests merged{number('mergedByApp') > 0 ? ` · ${number('mergedByApp')} by the app` : ''}</li>
              <li><b>{number('tasksReviewed')}</b> tasks reviewed · {number('reviewedTwice')} needed another round</li>
              <li>Agents busy <b>{typeof busy === 'number' ? duration(busy) : '0 min'}</b></li>
            </ul>
            {parts.length > 0 && (
              <div className="recap-bar" role="group" aria-label="Done by computer">
                {parts.map((part, index) => {
                  const style = { flexGrow: part.count, background: part.nodeId === undefined ? 'var(--text-muted)' : `var(--chart-${(index % 3) + 1})` }
                  const text = <>{part.name} <b>{part.count}</b></>
                  return part.nodeId === undefined || onOpenNodes === undefined
                    ? <span key={part.nodeId ?? part.name} className="recap-part" style={style} title={`${part.name}: ${part.count}`}>{text}</span>
                    : <button key={part.nodeId} type="button" className="recap-part" style={style} title={`${part.name}: ${part.count}`} onClick={() => onOpenNodes(part.nodeId!)}>{text}</button>
                })}
              </div>
            )}
          </div>
          {column}
        </div>
        {held !== undefined && (
          <p className="recap-held">
            {held.text}
            {' · '}
            <button type="button" className="link-button" disabled={heldProject === undefined || onOpenProjectSettings === undefined} onClick={() => heldProject !== undefined && onOpenProjectSettings?.(heldProject.projectId, heldProject.orgId)}>Change the limit</button>
          </p>
        )}
        {handled !== undefined && <p className="recap-handled">{handled}</p>}
        {week && (
          <>
            <div className="recap-chart">
              <svg viewBox="0 0 280 90" role="img" aria-label="Tasks Done per day, last 7 days" preserveAspectRatio="xMidYMid meet">
                {buckets.map((bucket, index) => {
                  const peak = Math.max(1, ...buckets.map(item => item.count))
                  const height = Math.round((bucket.count / peak) * 56)
                  return (
                    <g key={bucket.start}>
                      <rect x={index * 40 + 8} y={66 - height} width={24} height={height} rx={3} className="recap-bar-rect"><title>{`${dayName(bucket.start)}: ${bucket.count}`}</title></rect>
                      <text x={index * 40 + 20} y={61 - height} textAnchor="middle" className="recap-bar-count">{bucket.count}</text>
                      <line x1={index * 40 + 6} x2={index * 40 + 34} y1={66} y2={66} className="recap-bar-base" />
                      <text x={index * 40 + 20} y={82} textAnchor="middle" className="recap-bar-day">{dayName(bucket.start).slice(0, 3)}</text>
                    </g>
                  )
                })}
              </svg>
              <table className="recap-sr">
                <caption>Tasks Done per day</caption>
                <thead><tr><th scope="col">Day</th><th scope="col">Done</th></tr></thead>
                <tbody>{buckets.map(bucket => <tr key={bucket.start}><th scope="row">{dayName(bucket.start)}</th><td>{bucket.count}</td></tr>)}</tbody>
              </table>
            </div>
            <WeekTable facts={facts} by={by} onBy={setBy} />
          </>
        )}
      </div>
      <footer className="recap-foot">
        <p>{rangeLabel(range)}</p>
        <p>Counted from the shared records of {plural(facts.facts.length, 'computer')}{facts.unreached.length > 0 ? `. Could not reach ${facts.unreached.map(computer => computer.name).join(', ')}` : ''}.{first === undefined ? '' : ` The journals hold data from ${dayName(first)}.`}</p>
        <button type="button" className="ghost" onClick={() => {
          const mark = window.perkos.recap?.markSeen()
          void mark?.then(at => { setFolded(true); setList(false); setView('today'); setSeen({ at }) }, () => undefined)
        }}>Got it</button>
      </footer>
    </section>
  )
}

/** The weekly report: one column per computer (or project) and Combined. */
function WeekTable({ facts, by, onBy }: { facts: Loaded; by: 'computer' | 'project'; onBy: (by: 'computer' | 'project') => void }) {
  const table = useMemo(() => statsTable(facts.facts, { by, now: facts.range.to }), [facts, by])
  const view = useMemo(() => weekTable(table, by, facts.computers, new Set(facts.unreached.map(computer => computer.id))), [table, by, facts])
  return (
    <div className="recap-week">
      <div className="recap-switch" role="group" aria-label="Columns">
        <button type="button" aria-pressed={by === 'computer'} onClick={() => onBy('computer')}>Computers</button>
        <button type="button" aria-pressed={by === 'project'} onClick={() => onBy('project')}>Projects</button>
      </div>
      <table>
        <thead>
          <tr>
            <th scope="col"><span className="recap-sr">Measure</span></th>
            {view.columns.map(column => <th key={column.id} scope="col" title={column.missing ? `${column.name} could not be reached` : column.name}>{column.name}</th>)}
            <th scope="col">Combined</th>
          </tr>
        </thead>
        <tbody>
          {view.rows.map(row => (
            <tr key={row.metric}>
              <th scope="row">{row.label}</th>
              {row.cells.map((text, index) => {
                const column = view.columns[index]!
                return <td key={column.id} title={column.missing ? `${column.name} could not be reached` : undefined}>{text}</td>
              })}
              <td>{row.combined}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
