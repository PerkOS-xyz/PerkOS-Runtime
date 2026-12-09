import { type FormEvent, useEffect, useRef, useState } from 'react'
import type { AccountView, PerkosApi } from '../../../shared/contract'
import { supportGuide, supportKindLabels, supportKinds, supportLimits, type SupportDraft, type SupportKind, type SupportReceipt, type SupportSubmitter } from '../../../shared/support'

const message = (error: unknown): string => error instanceof Error ? error.message : 'Could not complete the request.'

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
    const expected = String(values.get('expected') ?? '').trim()
    const impact = String(values.get('impact') ?? '').trim()
    const draft = pending.current ?? {
      requestId: request.current ??= crypto.randomUUID(), kind,
      title: String(values.get('title') ?? ''), description: String(values.get('description') ?? ''),
      ...(expected ? { expected } : {}), ...(impact ? { impact } : {}),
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
      const retry = error instanceof SupportResponseError ? error.status === 0 || error.status >= 500
        : /PerkOS Support (?:is unavailable|could not complete)/.test(message(error))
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

export function SupportGuide() {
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

export function SupportView({ api, accountApi, onEvent, onSignIn, onOpenGuide }: {
  api: SupportSubmitter
  accountApi?: Pick<PerkosApi['account'], 'status'>
  onEvent: PerkosApi['onEvent']
  onSignIn: () => void
  onOpenGuide: () => void
}) {
  const [account, setAccount] = useState<AccountView | null>()
  useEffect(() => {
    if (accountApi === undefined) return
    let current = true
    let changed = false
    const off = onEvent(event => {
      if (event.type !== 'account') return
      changed = true
      setAccount(event.account ?? null)
    })
    void accountApi.status().then(
      status => { if (current && !changed) setAccount(status.account ?? null) },
      () => { if (current && !changed) setAccount(null) },
    )
    return () => { current = false; off() }
  }, [accountApi, onEvent])
  return <div className="support-page">
    <h1>Support</h1>
    <button type="button" className="ghost" onClick={onOpenGuide}>How to report</button>
    {accountApi === undefined ? <p>Open Support in the Runtime desktop app to use your PerkOS account.</p>
      : account === undefined ? <p role="status">Checking your PerkOS session…</p>
      : account === null ? <section>
        <p>Sign in to PerkOS to send and track your reports.</p>
        <button type="button" className="primary" onClick={onSignIn}>Sign in to PerkOS</button>
      </section>
      : <ReportForm key={`${account.chain}:${account.wallet}:${account.signedInAt}`} api={api} />}
  </div>
}

export function ExternalSupport() {
  const [reporter, setReporter] = useState<SupportSubmitter>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  function connect(key: string) {
    setBusy(true)
    const client: SupportSubmitter = { submit: draft => send(key, draft), mine: () => send(key) }
    void client.mine().then(() => {
      setReporter(client)
      setError('')
    }, error => setError(message(error))).finally(() => setBusy(false))
  }
  return <main className="support-page support-external">
    <h1>Support</h1>
    <details className="support-guide-example">
      <summary>{supportGuide.title}</summary>
      <SupportGuide />
    </details>
    {reporter ? <>
      <button type="button" className="ghost" onClick={() => setReporter(undefined)}>Forget access key</button>
      <ReportForm api={reporter} />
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
