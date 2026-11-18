import { Fragment, useEffect, useState } from 'react'
import type { NodeView, PerkosApi, Project } from '../../../shared/contract'
import { logLevels, type LogEntry, type LogLevel, type LogQuery, type LogResults } from '../../../shared/logs'
import { useOnDevice } from '../remote/device'

type Selection = { filter: LogQuery; computers: 'all' | string[] }
const hours = 3600_000
const failureText = (error: unknown): string => error instanceof Error ? error.message : String(error)

type LogsApi = {
  logs: Pick<PerkosApi['logs'], 'queryAll' | 'export'>
  nodes: Pick<PerkosApi['nodes'], 'self' | 'list'>
  projects: Pick<PerkosApi['projects'], 'list'>
  onEvent?: PerkosApi['onEvent']
}

export function LogsSection({ api = window.perkos }: { api?: LogsApi } = {}) {
  const onDevice = useOnDevice()
  const [nodes, setNodes] = useState<Pick<NodeView, 'id' | 'name'>[]>([])
  const [projects, setProjects] = useState<Pick<Project, 'id' | 'name'>[]>([])
  const [self, setSelf] = useState<string>()
  const [computer, setComputer] = useState('')
  const [range, setRange] = useState('24')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [level, setLevel] = useState('')
  const [eventPrefix, setEvent] = useState('')
  const [taskCode, setTask] = useState('')
  const [projectId, setProject] = useState('')
  const [selection, setSelection] = useState<Selection>()
  const [results, setResults] = useState<LogResults>()
  const [expanded, setExpanded] = useState<number>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  async function read(next: Selection, cursor?: string) {
    setBusy(true)
    setError('')
    setNotice('')
    if (!cursor) {
      setExpanded(undefined)
      setResults(undefined)
      setSelection(undefined)
    }
    try {
      const page = await api.logs.queryAll({ ...next.filter, cursor }, next.computers)
      setResults(previous => ({ ...page, entries: cursor ? [...(previous?.entries ?? []), ...page.entries] : page.entries }))
      setSelection(next)
    } catch (failure) { setError(failureText(failure)) }
    finally { setBusy(false) }
  }

  useEffect(() => {
    void api.nodes.list().then(setNodes, failure => setError(failureText(failure)))
    void api.projects.list().then(setProjects, failure => setError(failureText(failure)))
    void api.nodes.self().then(node => {
      setSelf(node.id)
      const now = Date.now()
      return read({ computers: [node.id], filter: { from: new Date(now - 24 * hours).toISOString(), to: new Date(now).toISOString() } })
    }, failure => setError(failureText(failure)))
    return api.onEvent?.(event => {
      if (event.type === 'nodes') setNodes(event.nodes)
    })
  }, [])

  function apply() {
    if (!self) return
    const now = Date.now()
    const filter: LogQuery = {
      from: range === 'custom' ? from ? new Date(from).toISOString() : undefined : new Date(now - Number(range) * hours).toISOString(),
      to: range === 'custom' && to ? new Date(to).toISOString() : new Date(now).toISOString(),
      level: level ? level as LogLevel : undefined,
      eventPrefix: eventPrefix.trim() || undefined,
      taskCode: taskCode.trim() || undefined,
      projectId: projectId || undefined,
    }
    void read({ filter, computers: computer === 'all' ? 'all' : [computer || self] })
  }

  async function save() {
    if (!selection) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      if (await api.logs.export(selection.filter, selection.computers)) setNotice('Logs saved.')
    } catch (failure) { setError(failureText(failure)) }
    finally { setBusy(false) }
  }

  function row(entry: LogEntry, index: number) {
    return (
      <Fragment key={index}>
        <tr>
          <td>{new Date(entry.ts).toLocaleString()}</td>
          <td>{entry.computer}</td>
          <td>{entry.level}</td>
          <td><button type="button" className="ghost" aria-expanded={expanded === index} onClick={() => setExpanded(expanded === index ? undefined : index)}>{entry.event}</button></td>
          <td>{entry.taskCode}</td>
          <td>{entry.msg}</td>
        </tr>
        {expanded === index && <tr><td colSpan={6}><pre>{JSON.stringify(entry.data ?? null, null, 2)}</pre></td></tr>}
      </Fragment>
    )
  }

  return (
    <section className="settings-section logs-section" aria-label="Logs">
      <form className="logs-filters" onSubmit={e => { e.preventDefault(); apply() }}>
        <label className="field">Computer<select value={computer} onChange={e => setComputer(e.target.value)}>
          <option value="">This computer</option><option value="all">All computers</option>
          {nodes.map(node => <option key={node.id} value={node.id}>{node.name}</option>)}
        </select></label>
        <label className="field">Time<select value={range} onChange={e => setRange(e.target.value)}>
          <option value="1">Last hour</option><option value="24">Last 24 hours</option><option value="168">Last 7 days</option><option value="custom">Custom range</option>
        </select></label>
        {range === 'custom' && <>
          <label className="field">From<input type="datetime-local" value={from} onChange={e => setFrom(e.target.value)} /></label>
          <label className="field">To<input type="datetime-local" value={to} onChange={e => setTo(e.target.value)} /></label>
        </>}
        <label className="field">Minimum level<select value={level} onChange={e => setLevel(e.target.value)}>
          <option value="">All levels</option>{logLevels.map(level => <option key={level}>{level}</option>)}
        </select></label>
        <label className="field">Event prefix<input value={eventPrefix} onChange={e => setEvent(e.target.value)} /></label>
        <label className="field">Task code<input value={taskCode} onChange={e => setTask(e.target.value)} /></label>
        <label className="field">Project<select value={projectId} onChange={e => setProject(e.target.value)}>
          <option value="">All projects</option>{projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select></label>
        <div className="profile-actions">
          <button className="primary" type="submit" disabled={busy || !self}>Apply filters</button>
          {!onDevice && <button className="ghost" type="button" disabled={busy || !selection} onClick={() => void save()}>Export</button>}
        </div>
      </form>
      {error && <p className="error-line" role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {busy && <p role="status">Working…</p>}
      {results?.computers.filter(computer => !computer.answered).map(computer => <p key={computer.id} className="error-line">{computer.name}: {computer.error ?? 'No answer'}</p>)}
      {results && !results.entries.length && <p>No matching entries from the computers that answered.</p>}
      {!!results?.entries.length && <div className="logs-table"><table>
        <thead><tr>{['Local time', 'Computer', 'Level', 'Event', 'Task', 'Message'].map(label => <th scope="col" key={label}>{label}</th>)}</tr></thead>
        <tbody>{results.entries.map(row)}</tbody>
      </table></div>}
      {selection && results?.cursor && <button type="button" className="ghost" disabled={busy} onClick={() => void read(selection, results.cursor ?? undefined)}>Load more</button>}
    </section>
  )
}
