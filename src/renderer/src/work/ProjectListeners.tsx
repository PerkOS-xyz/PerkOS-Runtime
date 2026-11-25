import { useEffect, useState } from 'react'
import type { Listener, ListenerRun, ListenerSource, ListenerTestResult, ListenerWebhookEndpoint, PerkosApi, Task } from '../../../shared/contract'
import { compileListenerRule, LISTENER_CLOUD_UNAVAILABLE, LISTENER_GITHUB_RULE_EXAMPLE, LISTENER_GITHUB_SAMPLE, LISTENER_MAIL_RULE_EXAMPLE, LISTENER_MAIL_SAMPLE, LISTENER_MAIL_UNAVAILABLE, LISTENER_RULE_EXAMPLE } from '../../../shared/listeners'
import type { Crew } from './crews'

const example = JSON.stringify({ event: 'invoice.paid', environment: 'production' }, null, 2)
const message = (failure: unknown) => failure instanceof Error ? failure.message : String(failure)
const outcomes: Record<ListenerRun['outcome']['status'], string> = {
  queued: 'Queued',
  'cloud-received': 'Accepted from Cloud',
  paused: 'Skipped while paused',
  expired: 'Expired before dispatch',
  'no-match': 'Rule did not match',
  'destination-unavailable': 'Agent unavailable',
  'dispatch-failed': 'Could not create task',
  'wake-reserved': 'Sparky is answering',
  'wake-interrupted': 'Sparky wake interrupted',
  'sparky-woke': 'Sparky posted a project note',
  'test-match': 'Test matched',
  'test-no-match': 'Test did not match',
  'handed-off': 'Task created',
}

function interpret(source: ListenerSource['kind'], rule: string) {
  if (!rule.trim()) return {}
  try {
    return { text: compileListenerRule(source, rule).conditions
      .map(({ field, value }) => field + ' equals ' + JSON.stringify(value)).join(' and ') }
  } catch (failure) {
    return { error: message(failure) }
  }
}

export function ProjectListeners({ projectId, crews, tasks, onOpenTask }: {
  projectId: string
  crews: Crew[]
  tasks: Task[]
  onOpenTask: (task: Task) => void
}) {
  const api = window.perkos.listeners
  const agents = crews.find(crew => crew.local)?.agents ?? []
  const [listeners, setListeners] = useState<Listener[]>()
  const [selected, setSelected] = useState<string>()
  const [creating, setCreating] = useState(false)
  const [action, setAction] = useState<Listener['action']['kind']>('board-task')
  const [source, setSource] = useState<ListenerSource['kind']>('local-webhook')
  const [rule, setRule] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const interpreted = interpret(source, rule)
  const listener = listeners?.find(row => row.id === selected)
  const agentName = (id: string) => agents.find(bot => bot.id === id)?.name ?? id

  useEffect(() => {
    if (!api) { setError('Listeners are unavailable.'); return }
    let active = true
    api.list(projectId).then(rows => { if (active) setListeners(rows) },
      failure => { if (active) setError(message(failure)) })
    return () => { active = false }
  }, [api, projectId])

  return <section className="settings-body" role="tabpanel" aria-label="Listeners">
    <div><button type="button" className="primary" disabled={!listeners || creating} onClick={() => {
      setSelected(undefined)
      setError('')
      setRule('')
      setSource('local-webhook')
      setAction('board-task')
      setCreating(true)
    }}>New listener</button></div>
    {error && <p className="error-line" role="alert">{error}</p>}
    {creating && <form aria-label="New listener" onSubmit={async event => {
      event.preventDefault()
      const fields = new FormData(event.currentTarget)
      const agent = agents.find(bot => bot.id === fields.get('agent'))
      if (saving || !interpreted.text || (action === 'board-task' && !agent)) return
      setSaving(true)
      setError('')
      try {
        const prompt = String(fields.get('prompt')).trim()
        const saved = await api.save(projectId, {
          name: String(fields.get('name')).trim(), rule: rule.trim(),
          source: source === 'email' ? { kind: source, inboxId: String(fields.get('inbox')).trim() } : { kind: source },
          action: action === 'board-task' ? { kind: action, agentId: agent!.id, prompt } : { kind: action, prompt },
        })
        setListeners(rows => [...(rows ?? []), saved])
        setSelected(saved.id)
        setCreating(false)
      } catch (failure) { setError(message(failure)) }
      finally { setSaving(false) }
    }}>
      <fieldset disabled={saving}>
        <legend>Listener setup</legend>
        <label className="field">Source<select name="source" value={source} onChange={event => {
          setError('')
          const kind = event.target.value
          setSource(kind === 'github' || kind === 'email' ? kind : 'local-webhook')
        }} aria-describedby="listener-cloud-unavailable">
          <option value="local-webhook">Local webhook</option>
          <option value="github">GitHub repository</option>
          <option value="email">Dedicated email inbox</option>
          <option value="cloud-webhook" disabled>Cloud webhook (unavailable)</option>
        </select></label>
        <p id="listener-cloud-unavailable">{LISTENER_CLOUD_UNAVAILABLE}</p>
        {source === 'email' && <>
          <label className="field">Inbox ID<input name="inbox" required maxLength={256} aria-describedby="listener-mail-prerequisite" /></label>
          <p id="listener-mail-prerequisite">{LISTENER_MAIL_UNAVAILABLE}</p>
        </>}
        <label className="field">Name<input name="name" required maxLength={120} /></label>
        <label className="field">Rule<input name="rule" value={rule} onChange={event => setRule(event.target.value)} required maxLength={2048} placeholder={source === 'email' ? LISTENER_MAIL_RULE_EXAMPLE : source === 'github' ? LISTENER_GITHUB_RULE_EXAMPLE : LISTENER_RULE_EXAMPLE} /></label>
        {interpreted.text && <p>Interpreted rule · {interpreted.text}</p>}
        {interpreted.error && <p className="error-line" role="alert">{interpreted.error}</p>}
        <label className="field">Action<select name="action" value={action} onChange={event => setAction(event.target.value === 'wake-sparky' ? 'wake-sparky' : 'board-task')}>
          <option value="board-task">Create a board task</option>
          <option value="wake-sparky">Wake Sparky</option>
        </select></label>
        {action === 'board-task' && <><label className="field">Local agent<select name="agent" required>
          <option value="">Choose an agent</option>
          {agents.map(bot => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
        </select></label>
        {agents.length === 0 && <p>No agents are available on this computer for this project.</p>}</>}
        <label className="field">{action === 'board-task' ? 'Task instructions' : 'Sparky instructions'}<textarea name="prompt" required maxLength={8000} /></label>
        <div className="project-settings-actions">
          <button className="primary" type="submit" disabled={!interpreted.text || (action === 'board-task' && agents.length === 0)}>Save paused</button>
          <button className="ghost" type="button" onClick={() => { setCreating(false); setError('') }}>Cancel</button>
        </div>
      </fieldset>
    </form>}
    {listeners?.map(row => <div key={row.id}>
      <button type="button" className="ghost" disabled={creating} aria-expanded={selected === row.id}
        onClick={() => setSelected(selected === row.id ? undefined : row.id)}>{row.name}</button>
      <span>{row.source.kind === 'email' ? 'Email · ' + row.source.inbox.inboxId
        : row.source.kind === 'github' ? 'GitHub · ' + row.source.repository : 'Local webhook'} · This computer · {row.enabled ? 'Enabled' : 'Paused'}</span>
    </div>)}
    {listener && <ListenerDetails key={listener.id} api={api} listener={listener} tasks={tasks}
      agentName={agentName} onUpdate={row => setListeners(rows => rows?.map(item => item.id === row.id ? row : item))}
      onOpenTask={onOpenTask} />}
  </section>
}

function ListenerDetails({ api, listener, tasks, agentName, onUpdate, onOpenTask }: {
  api: PerkosApi['listeners']
  listener: Listener
  tasks: Task[]
  agentName: (id: string) => string
  onUpdate: (listener: Listener) => void
  onOpenTask: (task: Task) => void
}) {
  const { projectId, id } = listener
  const local = listener.source.kind === 'local-webhook'
  const email = listener.source.kind === 'email'
  const [endpoint, setEndpoint] = useState<ListenerWebhookEndpoint>()
  const [signingKey, setSigningKey] = useState('')
  const [confirmRotation, setConfirmRotation] = useState(false)
  const [runs, setRuns] = useState<ListenerRun[]>()
  const [result, setResult] = useState<ListenerTestResult>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function change(action: () => Promise<void>) {
    setBusy(true)
    setError('')
    try { await action() }
    catch (failure) { setError(message(failure)) }
    finally { setBusy(false) }
  }

  useEffect(() => {
    let active = true
    const report = (failure: unknown) => { if (active) setError(message(failure)) }
    if (local) api.endpoint(projectId, id).then(value => { if (active) setEndpoint(current => current ?? value) }, report)
    api.log(projectId, id).then(value => { if (active) setRuns(current => current ?? value) }, report)
    return () => { active = false }
  }, [api, projectId, id, local])

  return <section aria-label={listener.name}>
    <p>Interpreted rule · {interpret(listener.source.kind, listener.rule).text}</p>
    <p>{listener.action.kind === 'board-task' ? 'Create a board task for ' + agentName(listener.action.agentId) : 'Wake Sparky'}</p>
    {error && <p className="error-line" role="alert">{error}</p>}
    <button type="button" className="ghost" disabled={busy}
      onClick={() => void change(async () => onUpdate(await api.pause(projectId, id, listener.enabled)))}>
      {listener.enabled ? 'Pause' : 'Resume'}
    </button>
    {email && <p>Resuming checks the read-only inbox connection and skips messages already in the inbox.</p>}
    {local && (endpoint ? <>
      <label className="field">Webhook endpoint<input readOnly value={endpoint.url} /></label>
      <button type="button" className="ghost" disabled={busy}
        onClick={() => void change(() => navigator.clipboard.writeText(endpoint.url))}>Copy endpoint</button>
      <button type="button" className="ghost" disabled={busy || Boolean(signingKey)} onClick={() => {
        if (endpoint.keyIssued && !confirmRotation) { setConfirmRotation(true); return }
        void change(async () => {
          const { key, url, keyIssued } = await api.rotateKey(projectId, id)
          setEndpoint({ url, keyIssued })
          setSigningKey(key)
          setConfirmRotation(false)
        })
      }}>{confirmRotation ? 'Confirm key rotation' : endpoint.keyIssued ? 'Rotate signing key' : 'Issue signing key'}</button>
      {confirmRotation && <>
        <p>Rotation replaces the current signing key.</p>
        <button type="button" className="ghost" disabled={busy} onClick={() => setConfirmRotation(false)}>Cancel rotation</button>
      </>}
    </> : <button type="button" className="ghost" disabled={busy} onClick={() => void change(async () => {
      setEndpoint(await api.endpoint(projectId, id))
    })}>Load endpoint</button>)}
    {signingKey && <>
      <p>Copy this signing key now. It is shown once.</p>
      <label className="field">Signing key<input readOnly value={signingKey} /></label>
      <button type="button" className="ghost" disabled={busy}
        onClick={() => void change(() => navigator.clipboard.writeText(signingKey))}>Copy signing key</button>
      <button type="button" className="ghost" onClick={() => setSigningKey('')}>Hide signing key</button>
    </>}
    <form aria-label="Test listener" onSubmit={event => {
      event.preventDefault()
      if (busy) return
      const raw = String(new FormData(event.currentTarget).get('sample'))
      setResult(undefined)
      void change(async () => {
        let sample: unknown
        try { sample = JSON.parse(raw) }
        catch { throw new Error('Enter a valid JSON sample.') }
        const tested = await api.test(projectId, id, sample)
        setResult(tested)
        setRuns(await api.log(projectId, id))
      })
    }}>
      <label className="field">Sample JSON<textarea name="sample" required defaultValue={local ? example : JSON.stringify(email ? LISTENER_MAIL_SAMPLE : LISTENER_GITHUB_SAMPLE, null, 2)} /></label>
      <button type="submit" className="primary" disabled={busy}>Test without dispatch</button>
    </form>
    {result && <div role="status">
      <p>{outcomes[result.run.outcome.status]}</p>
      {result.preview && <>
        <p>{result.preview.kind === 'board-task' ? 'Task preview · ' + result.preview.name + ' · ' + agentName(result.preview.agentId) : 'Wake Sparky preview · ' + result.preview.name}</p>
        <p>{result.preview.prompt}</p>
        {result.preview.kind === 'wake-sparky' && <pre>{JSON.stringify(result.preview.fields, null, 2)}</pre>}
      </>}
    </div>}
    <h4>Delivery history</h4>
    <button type="button" className="ghost" disabled={busy} onClick={() => void change(async () => {
      setRuns(await api.log(projectId, id))
    })}>Refresh history</button>
    {runs?.length === 0 && <p>No deliveries or tests yet.</p>}
    {runs && runs.length > 0 && <ul>{runs.map(run => {
      const taskId = run.outcome.status === 'handed-off' ? run.outcome.taskId : undefined
      const task = tasks.find(task => task.id === taskId && task.projectId === projectId)
      return <li key={run.id}>
        <time dateTime={new Date(run.receivedAt).toISOString()}>{new Date(run.receivedAt).toLocaleString()}</time>
        {' · '}{run.outcome.status === 'dispatch-failed' && listener.action.kind === 'wake-sparky'
          ? 'Sparky wake failed' : outcomes[run.outcome.status]}
        {run.outcome.status === 'sparky-woke' && <> · <code>{run.outcome.noteId}</code></>}
        {task && <> · <button type="button" className="link-button" onClick={() => onOpenTask(task)}>{task.code ?? task.name}</button></>}
      </li>
    })}</ul>}
  </section>
}
