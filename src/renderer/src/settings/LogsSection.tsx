import { SettingSelect } from './SettingControls'
import { Fragment, useEffect, useState, type FormEvent } from 'react'
import type { PerkosApi } from '../../../shared/contract'
import { logLevels, logTimeBounds, type LogEntry, type LogLevel, type LogQuery, type LogResults } from '../../../shared/logs'
import { useOnDevice } from '../remote/device'

type LogsApi = { logs: Pick<PerkosApi['logs'], 'queryAll' | 'export'>; nodes: Pick<PerkosApi['nodes'], 'self' | 'list'>; projects: Pick<PerkosApi['projects'], 'list'> }
type Selection = { filter: LogQuery; computers: 'all' | string[] }
const hours = { hour: 1, day: 24, week: 168 }
const range = (duration: number): LogQuery => {
  const now = Date.now()
  return { from: new Date(now - duration * 3_600_000).toISOString(), to: new Date(now).toISOString() }
}
const message = (error: unknown) => error instanceof Error ? error.message : String(error)

function LogRow({ entry }: { entry: LogEntry }) {
  const [open, setOpen] = useState(false)
  return (
    <Fragment>
      <tr>
        <td><time dateTime={entry.ts}>{new Date(entry.ts).toLocaleString()}</time></td>
        <td>{entry.computer || entry.nodeId}</td>
        <td><span className="logs-level" data-level={entry.level}>{entry.level}</span></td>
        <td><button type="button" className="logs-event" aria-expanded={open} onClick={() => setOpen(!open)}>{entry.event}</button></td>
        <td>{entry.taskCode ?? entry.taskId ?? '—'}</td>
        <td>{entry.msg ?? '—'}</td>
      </tr>
      {open && <tr className="logs-detail"><td colSpan={6}><pre>{JSON.stringify(entry.data ?? null, null, 2)}</pre></td></tr>}
    </Fragment>
  )
}

export function LogsSection({ api = window.perkos, initialComputer = 'this' }: { api?: LogsApi; initialComputer?: 'this' | 'all' }) {
  const onDevice = useOnDevice()
  const [self, setSelf] = useState<string>()
  const [linked, setLinked] = useState<Awaited<ReturnType<LogsApi['nodes']['list']>>>([])
  const [projects, setProjects] = useState<Awaited<ReturnType<LogsApi['projects']['list']>>>([])
  const [computerFilter, setComputerFilter] = useState<string>(initialComputer)
  const [levelFilter, setLevelFilter] = useState('')
  const markDirty = () => { setDirty(true); setSaved(false) }
  const [time, setTime] = useState<keyof typeof hours | 'custom'>('day')
  const [selection, setSelection] = useState<Selection>()
  const [results, setResults] = useState<LogResults>()
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    void api.nodes.self().then(node => {
      if (!active) return
      setSelf(node.id)
      setSelection({ filter: range(hours.day), computers: initialComputer === 'all' ? 'all' : [node.id] })
    }, failure => {
      if (!active) return
      setError(message(failure))
      setLoading(false)
    })
    void api.nodes.list().then(nodes => { if (active) setLinked(nodes) }, () => {})
    void api.projects.list().then(items => { if (active) setProjects(items) }, () => {})
    return () => { active = false }
  }, [api, initialComputer])

  useEffect(() => {
    if (!selection) return
    let active = true
    void api.logs.queryAll(selection.filter, selection.computers).then(
      page => { if (active) setResults(page) },
      failure => { if (active) setError(message(failure)) },
    ).finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [api, selection])

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (self === undefined || loading || saving) return
    const fields = new FormData(event.currentTarget)
    const value = (name: string) => String(fields.get(name) ?? '').trim()
    const computer = value('computer')
    const level = value('level') as LogLevel | ''
    setSaved(false)
    try {
      const filter = time === 'custom'
        ? { from: new Date(value('from')).toISOString(), to: new Date(value('to')).toISOString() }
        : range(hours[time])
      logTimeBounds(filter)
      if (level) filter.level = level
      for (const key of ['eventPrefix', 'taskCode', 'projectId'] as const) {
        const term = value(key)
        if (term) filter[key] = term
      }
      setError('')
      setLoading(true)
      setDirty(false)
      setResults(undefined)
      setSelection({ filter, computers: computer === 'all' ? 'all' : [computer === 'this' ? self : computer.slice(5)] })
    } catch {
      setError('Choose a valid journal time range.')
    }
  }

  async function loadMore() {
    if (!selection || !results?.cursor || loading || saving) return
    setLoading(true)
    setError('')
    try {
      const next = await api.logs.queryAll({ ...selection.filter, cursor: results.cursor }, selection.computers)
      setResults({ ...next, entries: [...results.entries, ...next.entries] })
    } catch (failure) {
      setError(message(failure))
    } finally {
      setLoading(false)
    }
  }

  async function exportLogs() {
    if (!selection || !results || loading || saving || dirty) return
    setSaving(true)
    setSaved(false)
    setError('')
    try {
      setSaved(await api.logs.export(selection.filter, selection.computers))
    } catch (failure) {
      setError(message(failure))
    } finally {
      setSaving(false)
    }
  }

  // A computer that answers on a later page can return newer entries.
  const rows = results?.entries.map((entry, index) => ({ entry, index }))
    .sort((a, b) => b.entry.ts.localeCompare(a.entry.ts))
  const unanswered = results?.computers.filter(computer => !computer.answered) ?? []
  return (
    <section className="settings-section logs" aria-label="Logs">
      <form className="logs-filters" onSubmit={apply} onChange={markDirty}>
        <div className="field">Computer
          <SettingSelect label="Computer" name="computer" value={computerFilter} onChange={value => { setComputerFilter(value); markDirty() }}
            options={[{ value: 'this', label: 'This computer' }, { value: 'all', label: 'All computers' },
              ...linked.filter(node => node.id !== self).map(node => ({ value: 'node:' + node.id, label: node.name }))]} />
        </div>
        <div className="field">Time
          <SettingSelect label="Time" name="time" value={time} onChange={value => { setTime(value as typeof time); markDirty() }}
            options={[{ value: 'hour', label: 'Last hour' }, { value: 'day', label: 'Last 24 hours' },
              { value: 'week', label: 'Last 7 days' }, { value: 'custom', label: 'Custom range' }]} />
        </div>
        <div className="field">Minimum level
          <SettingSelect label="Minimum level" name="level" value={levelFilter} onChange={value => { setLevelFilter(value); markDirty() }}
            options={[{ value: '', label: 'Any level' }, ...logLevels.map(value => ({ value, label: value }))]} />
        </div>
        <label className="field">Event prefix<input name="eventPrefix" placeholder="Any event" /></label>
        <label className="field">Task code<input name="taskCode" placeholder="Any task" /></label>
        <label className="field">Project<input name="projectId" list="logs-projects" placeholder="Any project" /></label>
        <datalist id="logs-projects">{projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}</datalist>
        {time === 'custom' && <>
          <label className="field">From<input name="from" type="datetime-local" required /></label>
          <label className="field">To<input name="to" type="datetime-local" required /></label>
        </>}
        <div className="logs-actions">
          <button type="submit" className="ghost" disabled={loading || saving || self === undefined}>Apply filters</button>
          {!onDevice && <button type="button" className="ghost" disabled={!results || loading || saving || dirty} onClick={() => void exportLogs()}>{saving ? 'Saving…' : 'Export'}</button>}
          {saved && <span className="hint" role="status">Logs saved.</span>}
        </div>
      </form>
      {error && <p className="error-line" role="alert">{error}</p>}
      {unanswered.length > 0 && (
        <div className="logs-unanswered" role="status">
          <p>Computers that did not answer</p>
          <ul>{unanswered.map(computer => <li key={computer.id}>{computer.name} · {computer.error ?? 'No response'}</li>)}</ul>
        </div>
      )}
      {rows && rows.length > 0 && (
        <div className="logs-table-wrap">
          <table className="logs-table" aria-label="Journal entries">
            <thead><tr>{['Local time', 'Computer', 'Level', 'Event', 'Task', 'Message'].map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
            <tbody>{rows.map(({ entry, index }) => <LogRow key={index} entry={entry} />)}</tbody>
          </table>
        </div>
      )}
      {loading && <p className="hint" role="status">Loading logs…</p>}
      {!loading && results?.entries.length === 0 && <p className="hint">No matching logs.</p>}
      {results?.cursor && <button type="button" className="ghost" disabled={loading || saving} onClick={() => void loadMore()}>Load more</button>}
    </section>
  )
}
