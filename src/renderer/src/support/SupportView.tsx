import { type FormEvent, useEffect, useRef, useState } from 'react'
import type { PerkosApi, Project } from '../../../shared/contract'
import { supportGuide, supportKindLabels, supportKinds, supportLimits, type SupportAccess, type SupportDraft, type SupportKind, type SupportReceipt, type SupportReport, type SupportSubmitter } from '../../../shared/support'

const message = (error: unknown): string => error instanceof Error ? error.message : 'Could not complete the request.'
const supportSession = 'perkos-support-key'

function receiptLine(report: SupportReceipt) {
  return <small>{supportKindLabels[report.kind]} · {report.status} · {new Date(report.createdAt).toLocaleDateString()}</small>
}

function ReportForm({ api }: { api: SupportSubmitter }) {
  const request = useRef<string | undefined>(undefined)
  const [kind, setKind] = useState<SupportKind>('bug')
  const [reports, setReports] = useState<SupportReceipt[]>([])
  const [sent, setSent] = useState<SupportReceipt>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [waiting, setWaiting] = useState(false)
  const pending = useRef<SupportDraft | undefined>(undefined)
  const load = () => void api.mine().then(setReports, error => setError(message(error)))

  useEffect(() => { load() }, [api])

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = event.currentTarget
    const values = new FormData(form)
    const draft = pending.current ?? {
      requestId: request.current ??= crypto.randomUUID(), kind,
      title: String(values.get('title') ?? ''), description: String(values.get('description') ?? ''),
      expected: String(values.get('expected') ?? ''), impact: String(values.get('impact') ?? ''),
    }
    setBusy(true)
    setError('')
    try {
      const report = await api.submit(draft)
      setSent(report)
      setReports(current => [report, ...current.filter(item => item.id !== report.id)])
      pending.current = request.current = undefined
      setWaiting(false)
      form.reset()
      setKind('bug')
    } catch (error) {
      const retry = error instanceof SupportResponseError && (error.status === 0 || error.status >= 500)
      if (retry) pending.current = draft
      else { pending.current = request.current = undefined }
      setWaiting(retry)
      setError(message(error))
    } finally {
      setBusy(false)
    }
  }

  return <>
    <form className="support-form" onSubmit={submit}>
      <h2>New report</h2>
      <fieldset disabled={busy || waiting}>
        <label>Type<select value={kind} onChange={event => setKind(event.target.value as SupportKind)}>
          {supportKinds.map(value => <option key={value} value={value}>{supportKindLabels[value]}</option>)}
        </select></label>
        <label>Title<input name="title" required maxLength={supportLimits.title} /></label>
        <label>{kind === 'bug' ? 'What happened? Include steps to reproduce it.' : 'What would you improve?'}<textarea name="description" required maxLength={supportLimits.description} rows={4} /></label>
        <label>Expected result <small>(optional)</small><textarea name="expected" maxLength={supportLimits.expected} rows={2} /></label>
        <label>Impact <small>(optional)</small><input name="impact" maxLength={supportLimits.impact} /></label>
      </fieldset>
      <button type="submit" className="primary" disabled={busy}>{busy ? 'Sending…' : waiting ? 'Retry sending' : 'Send report'}</button>
      {waiting && <button type="button" className="ghost" disabled={busy} onClick={() => {
        pending.current = request.current = undefined
        setWaiting(false)
        setError('')
      }}>Edit report</button>}
      {error && <p className="notice error" role="alert">{error}</p>}
      {sent && <p role="status">Report received. Reference <code>{sent.id}</code></p>}
    </form>
    <section className="support-list">
      <div className="support-heading"><h2>My reports</h2><button type="button" className="ghost" onClick={load}>Refresh</button></div>
      {reports.length === 0 ? <p>No reports yet.</p> : <ul>{reports.map(report => <li key={report.id}>
        <b>{report.title}</b>{receiptLine(report)}
      </li>)}</ul>}
    </section>
  </>
}

function ReportDetails({ report, projects, convert, onOpenTask }: {
  report: SupportReport
  projects: Project[]
  convert: (id: string, projectId: string, title: string, brief: string) => Promise<void>
  onOpenTask: (projectId: string, id: string) => void
}) {
  const [project, setProject] = useState(report.projectId ?? (projects.length === 1 ? projects[0]?.id ?? '' : ''))
  const [title, setTitle] = useState(report.title)
  const [brief, setBrief] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  return <li>
    <details>
      <summary><b>{report.title}</b>{receiptLine(report)}<small>{report.reporter} · {report.channel === 'mcp' ? 'MCP' : report.channel === 'web' ? 'Web' : 'App'}</small></summary>
      <p className="support-description">{report.description}</p>
      {report.expected && <p className="support-description"><b>Expected result</b> {report.expected}</p>}
      {report.impact && <p className="support-description"><b>Impact</b> {report.impact}</p>}
      <small>Reference <code>{report.id}</code></small>
      {report.task && report.projectId
        ? <button type="button" className="ghost" onClick={() => onOpenTask(report.projectId!, report.task!.id)}>Open task {report.task.code ?? ''}</button>
        : <form className="support-form" onSubmit={event => {
          event.preventDefault()
          setBusy(true)
          setError('')
          void convert(report.id, project, title, brief).catch(error => setError(message(error))).finally(() => setBusy(false))
        }}>
          <label>Project<select required value={project} disabled={busy || report.projectId !== undefined} onChange={event => setProject(event.target.value)}>
            <option value="">Choose a project</option>
            {projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></label>
          <label>Task title<input required maxLength={supportLimits.title} value={title} onChange={event => setTitle(event.target.value)} /></label>
          <label>Task brief<textarea required rows={3} maxLength={7000} value={brief} onChange={event => setBrief(event.target.value)} /></label>
          <button className="primary" type="submit" disabled={busy || !project || !title.trim() || !brief.trim()}>{busy ? 'Creating…' : 'Create task'}</button>
          {error && <p className="notice error" role="alert">{error}</p>}
        </form>}
    </details>
  </li>
}

function TeamInbox({ api, projects, onOpenTask }: { api: PerkosApi['support']; projects: Project[]; onOpenTask: (projectId: string, id: string) => void }) {
  const [reports, setReports] = useState<SupportReport[]>([])
  const [access, setAccess] = useState<SupportAccess>({ reporters: [] })
  const [invite, setInvite] = useState<{ name: string; token: string }>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [all, setAll] = useState(false)
  const load = async () => {
    const [reports, access] = await Promise.all([api.inbox(), api.access()])
    setReports(reports)
    setAccess(access)
  }
  const shown = all ? reports : reports.filter(report => report.status === 'Received')

  useEffect(() => {
    void load().catch(error => setError(message(error)))
    const timer = setInterval(() => void load().catch(() => undefined), 10_000)
    return () => clearInterval(timer)
  }, [api])
  const run = (action: () => Promise<void>) => {
    setBusy(true)
    setError('')
    void action().catch(error => setError(message(error))).finally(() => setBusy(false))
  }

  return <>
    <section className="support-list">
      <div className="support-heading"><h2>{all ? 'All reports' : 'To review'}</h2>
        <button type="button" className="ghost" onClick={() => setAll(current => !current)}>{all ? 'Show to review' : 'Show all'}</button>
        <button type="button" className="ghost" onClick={() => run(load)} disabled={busy}>Refresh</button>
      </div>
      {shown.length === 0 ? <p>No reports in this view.</p> : <ul>{shown.map(report => <ReportDetails key={report.id}
        report={report} projects={projects} onOpenTask={onOpenTask} convert={async (id, projectId, title, brief) => {
          const changed = await api.convert(id, projectId, title, brief)
          setReports(current => current.map(item => item.id === id ? changed : item))
          setAll(true)
        }} />)}</ul>}
    </section>
    <section className="support-list">
      <h2>Reporter access</h2>
      {access.url === undefined
        ? <p>Enable device access in Settings to connect external reporters.</p>
        : <>
          <p>{access.url.startsWith('https:') ? 'Share the link and a key with each reporter.' : 'This address is local. Configure Device HTTPS on this Runtime host for other computers.'}</p>
          <label>Browser form<input readOnly value={access.url + '/?support=1'} /></label>
          <label>MCP endpoint<input readOnly value={access.url + '/support/mcp'} /></label>
          <form className="support-form" onSubmit={event => {
            event.preventDefault()
            const form = event.currentTarget
            const name = String(new FormData(form).get('name') ?? '')
            run(async () => {
              setInvite(await api.invite(name))
              form.reset()
              await load()
            })
          }}>
            <label>Reporter name<input name="name" required maxLength={60} /></label>
            <button type="submit" className="primary" disabled={busy}>Create access key</button>
          </form>
        </>}
      {invite && <div className="support-key">
        <label>Access key for {invite.name}<input readOnly value={invite.token} /></label>
        <p>Copy this key now. For MCP, send it as a bearer token.</p>
        <button type="button" className="ghost" onClick={() => setInvite(undefined)}>Hide key</button>
      </div>}
      <ul>{access.reporters.map(reporter => <li key={reporter.id} className="support-heading">
        <b>{reporter.name}</b>
        <button type="button" className="ghost" disabled={busy} onClick={() => run(async () => {
          await api.revoke(reporter.id)
          setInvite(undefined)
          await load()
        })}>Revoke access</button>
      </li>)}</ul>
      {error && <p className="notice error" role="alert">{error}</p>}
    </section>
  </>
}

function SupportGuide() {
  return <>
    <dl className="support-guide">
      {supportGuide.sections.map(section => <div key={section.title}>
        <dt>{section.title}</dt>
        <dd>{section.text}</dd>
      </div>)}
    </dl>
    <details className="support-guide-example">
      <summary>MCP report example</summary>
      <p>Call <code>support_report</code> with these fields. {supportGuide.mcpRetry}</p>
      <pre>{JSON.stringify(supportGuide.mcpExample, null, 2)}</pre>
    </details>
  </>
}

export function DocumentationView({ onOpenSupport }: { onOpenSupport: () => void }) {
  return <div className="support-page">
    <h1>Documentation</h1>
    <section aria-labelledby="documentation-support">
      <h2 id="documentation-support">{supportGuide.title}</h2>
      <SupportGuide />
      <button type="button" className="primary" onClick={onOpenSupport}>Open Support</button>
    </section>
  </div>
}

export function SupportView({ api, projects, onOpenTask, onOpenGuide, canTriage = true }: {
  api: PerkosApi['support']
  projects: Project[]
  onOpenTask: (projectId: string, taskId: string) => void
  canTriage?: boolean
  onOpenGuide?: () => void
}) {
  const [team, setTeam] = useState(false)
  return <div className="support-page">
    <h1>Support</h1>
    {canTriage && <nav className="support-heading" aria-label="Support">
      <button type="button" aria-pressed={!team} onClick={() => setTeam(false)}>Report and follow up</button>
      <button type="button" aria-pressed={team} onClick={() => setTeam(true)}>Team inbox</button>
    </nav>}
    {onOpenGuide && <button type="button" className="ghost" onClick={onOpenGuide}>How to report</button>}
    {canTriage && team ? <TeamInbox api={api} projects={projects} onOpenTask={onOpenTask} /> : <ReportForm api={api} />}
  </div>
}

class SupportResponseError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

async function send<T>(token: string, draft?: SupportDraft): Promise<T> {
  const response = await fetch('/support/api', {
    headers: { authorization: 'Bearer ' + token, ...(draft === undefined ? {} : { 'content-type': 'application/json' }) },
    cache: 'no-store',
    ...(draft === undefined ? {} : { method: 'POST', body: JSON.stringify(draft) }),
  }).catch(() => { throw new SupportResponseError('Runtime is unavailable. Try again when it reconnects.', 0) })
  const value = await response.json().catch(() => ({}))
  if (!response.ok) throw new SupportResponseError(value.error ?? 'Support could not respond. Try again.', response.status)
  return value as T
}

export function ExternalSupport() {
  const [api, setApi] = useState<SupportSubmitter>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  function connect(token: string) {
    setBusy(true)
    const client: SupportSubmitter = { submit: draft => send(token, draft), mine: () => send(token) }
    void client.mine().then(() => {
      try { sessionStorage.setItem(supportSession, token) } catch { /* Keep access for this visit. */ }
      setApi(client)
      setError('')
    }, error => setError(message(error))).finally(() => setBusy(false))
  }
  useEffect(() => {
    try {
      const saved = sessionStorage.getItem(supportSession)
      if (saved) connect(saved)
    } catch { /* A key can still be entered manually. */ }
  }, [])
  return <main className="support-page support-external">
    <h1>PerkOS Runtime Support</h1>
    <details className="support-guide-example">
      <summary>{supportGuide.title}</summary>
      <SupportGuide />
    </details>
    {api ? <>
      <button type="button" className="ghost" onClick={() => {
        try { sessionStorage.removeItem(supportSession) } catch { /* Nothing stored. */ }
        setApi(undefined)
      }}>Forget access key</button>
      <ReportForm api={api} />
    </> : <form className="support-form" onSubmit={event => {
      event.preventDefault()
      connect(String(new FormData(event.currentTarget).get('key') ?? '').trim())
    }}>
      <label>Support access key<input type="password" name="key" required autoComplete="off" /></label>
      <button type="submit" className="primary" disabled={busy}>{busy ? 'Connecting…' : 'Open Support'}</button>
      {error && <p className="notice error" role="alert">{error}</p>}
    </form>}
  </main>
}
