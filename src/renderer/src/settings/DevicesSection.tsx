import { NodeFingerprint } from '../nodes/NodeFingerprint'
import { encryptionLine } from '../nodes/nodeLine'
import { SettingRow, SettingSelect, SettingSwitch } from './SettingControls'
import { useEffect, useRef, useState } from 'react'
import { LENDING_ACTIONS, type CoreEvent, type DeviceScope, type DeviceView, type LendingAudit, type LendingGrantDraft, type LendingGrantView, type LendingReconciliation, type LendingRequestView, type LendingSeatView, type RemoteStatus } from '../../../shared/contract'
import { ROUTE_CLASS_LABELS } from '../../../shared/model-choice'
import { ConnectAgent } from './ConnectAgent'
import { InviteComputer } from './InviteComputer'
import { usePairingQr } from './usePairingQr'
import { LinkPermissionRow } from './LinkPermissionRow'
import { useOnDevice } from '../remote/device'
import { MAX_RATE_LENGTH } from './inference-estimate'
import { estimateLendingCost } from './lending-estimate'

function ago(at: number | undefined): string {
  if (at === undefined) return 'never connected'
  const minutes = Math.round((Date.now() - at) / 60000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  return hours < 24 ? `${hours} h ago` : new Date(at).toLocaleDateString()
}

/** What a paired phone or browser may do, as the person chooses it. */
const SCOPES: ReadonlyArray<[DeviceScope, string]> = [['view', 'Only look'], ['act', 'Look and act'], ['coordinate', 'Coordinate (no approvals)']]

const LENDING_LIMITS = [
  ['taskLimit', 'Accepted results'], ['tokenBudget', 'Tokens'], ['minuteBudget', 'Minutes'],
  ['maxBundleBytes', 'Bundle bytes per task'], ['maxPatchBytes', 'Patch bytes per task'],
  ['maxTaskMinutes', 'Minutes per task'],
] as const

const FINGERPRINT_WORDS = 'zero one two three four five six seven eight nine alpha bravo charlie delta echo foxtrot'.split(' ')

const SANDBOX_LIMITS = [['cpus', 'CPUs', 1], ['memoryMiB', 'Memory (MiB)', 16], ['diskMiB', 'Disk (MiB)', 1]] as const

function fingerprintWords(fingerprint: string): string {
  const bytes = atob(fingerprint.slice(0, 12).replace(/-/g, '+').replace(/_/g, '/')).slice(0, 8)
  return Array.from(bytes, byte => {
    const value = byte.charCodeAt(0)
    return `${FINGERPRINT_WORDS[value >> 4]} ${FINGERPRINT_WORDS[value & 15]}`
  }).join(' · ')
}

const RECONCILIATION_LABEL = {
  'no-activity': 'No receipt activity',
  pending: 'Receipt or outcome missing',
  difference: 'Usage differs from signed receipts',
  matched: 'Totals match on this computer',
  unavailable: 'Metered usage is unreadable',
} as const

const LENDING_ACCESS_LABEL = {
  active: 'Active',
  expired: 'Expired',
  'grant-ended': 'Grant ended',
  'link-ended': 'Link ended',
} as const

const formatLendingCount = (value: number): string => value.toLocaleString(undefined, { maximumFractionDigits: 4 })

function GrantAuditTotals({ summary }: { summary: LendingAudit['summary'] }) {
  const metered = summary.meteredUsage
  return <section aria-label="Lending reconciliation">
    <dl>
      <dt>Accepted tasks</dt><dd>{summary.acceptedTasks}</dd>
      <dt>Receipts with both signatures</dt><dd>{summary.countersignedReceipts} / {summary.signedReceipts}</dd>
      <dt>{summary.hasRevokedUsage ? 'Claims missing signed evidence' : 'Known claims without a receipt'}</dt><dd>{summary.claimsWithoutReceipt}</dd>
      <dt>{summary.hasRevokedUsage ? 'Signed usage evidence' : 'Signed receipt usage'}</dt><dd>{formatLendingCount(summary.receiptUsage.tokens)} tokens · {formatLendingCount(summary.receiptUsage.minutes)} min</dd>
      <dt>Metered usage</dt><dd>{metered === undefined ? 'Unavailable' : `${metered.tasks} accepted tasks · ${formatLendingCount(metered.tokens)} tokens · ${formatLendingCount(metered.minutes)} min`}</dd>
      <dt>Reconciliation</dt><dd>{RECONCILIATION_LABEL[summary.reconciliation]}</dd>
      <dt>Grant lifecycle</dt><dd>{LENDING_ACCESS_LABEL[summary.access.state]}
        {summary.access.at !== undefined && <> · {new Date(summary.access.at).toLocaleString()}
          {summary.access.journalSigned ? ' · Signed in this journal' : ' · No signed end in this journal'}</>}</dd>
    </dl>
    <p>Each accepted task counts once. Metered usage can include attempts that produced no receipt.
      {summary.direction === 'borrowed' && ' A countersigned outcome may still be awaiting the granting computer’s acknowledgment.'}</p>
  </section>
}

const COPY_COMPARISON_LABEL: Record<LendingReconciliation['state'], string> = {
  'no-activity': 'Neither copy has receipt activity.',
  pending: 'More signed evidence is needed.',
  matched: 'The receipts in both copies agree.',
  divergent: 'Signed evidence differs between the copies.',
  invalid: 'The file could not be verified for this lending grant.',
}

function LendingCostEstimate({ result }: { result: LendingReconciliation }) {
  const [currency, setCurrency] = useState('')
  const [tokenRate, setTokenRate] = useState('')
  const [minuteRate, setMinuteRate] = useState('')
  const [otherCosts, setOtherCosts] = useState('')
  const estimate = estimateLendingCost(result, currency, tokenRate, minuteRate, otherCosts)
  const entered = [currency, tokenRate, minuteRate].every(value => value.trim() !== '')

  return <fieldset className="field">
    <legend>Estimated operating cost</legend>
    <label className="field">Currency code
      <input value={currency} onChange={event => setCurrency(event.target.value)} maxLength={3} spellCheck={false} />
    </label>
    <label className="field">Cost per million total tokens
      <input inputMode="decimal" value={tokenRate} onChange={event => setTokenRate(event.target.value)} maxLength={MAX_RATE_LENGTH} />
    </label>
    <label className="field">Cost per minute of execution
      <input inputMode="decimal" value={minuteRate} onChange={event => setMinuteRate(event.target.value)} maxLength={MAX_RATE_LENGTH} />
    </label>
    <label className="field">Other measured costs (optional)
      <input inputMode="decimal" value={otherCosts} onChange={event => setOtherCosts(event.target.value)} maxLength={MAX_RATE_LENGTH} />
    </label>
    <p className="hint">Include supervision, incidents or waiting when you have measured those costs.</p>
    {estimate === undefined && entered && <p className="hint">Enter a supported currency code and nonnegative amounts. Use a decimal point and up to six decimal places.</p>}
    {estimate !== undefined && <dl aria-live="polite">
      <dt>Total estimated cost</dt><dd>{estimate.total}</dd>
      {estimate.perAcceptedTask !== undefined && <><dt>Estimated cost per accepted delivery</dt><dd>{estimate.perAcceptedTask}</dd></>}
    </dl>}
  </fieldset>
}

function LendingCopyComparison({ result }: { result: LendingReconciliation }) {
  return <section aria-label="Lending audit comparison">
    <p role="status">{result.state === 'matched' && result.matchedRevocations !== undefined
      ? 'The signed evidence in both copies agrees.' : COPY_COMPARISON_LABEL[result.state]}</p>
    {result.state !== 'invalid' && <dl>
      <dt>Grant revocation</dt><dd>{result.agreedGrantEndAt === undefined
        ? 'These copies do not verify that both computers recorded revocation.'
        : `Both copies verify the grant revocation effective ${new Date(result.agreedGrantEndAt).toLocaleString()}.`}</dd>
      <dt>Agreed receipts</dt><dd>{result.matchedReceipts}</dd>
      {result.matchedRevocations !== undefined && <><dt>Revoked attempts with agreed usage</dt><dd>{result.matchedRevocations}</dd></>}
      <dt>Pending claims</dt><dd>{result.pendingClaims}</dd>
      <dt>Divergent claims</dt><dd>{result.divergentClaims}</dd>
      <dt>Agreed usage</dt><dd>{result.observedUsage.tasks} accepted tasks · {formatLendingCount(result.observedUsage.tokens)} tokens · {formatLendingCount(result.observedUsage.minutes)} min</dd>
    </dl>}
    {result.state === 'matched' && result.metering === 'agreed' && result.matchedRevocations === undefined && <LendingCostEstimate result={result} />}
    {result.state === 'matched' && result.metering === 'agreed' && result.matchedRevocations !== undefined &&
      <p className="hint">Cost estimates are unavailable for trails with revoked attempts.</p>}
    {result.state === 'matched' && result.metering !== 'agreed' &&
      <p className="hint">{result.metering === 'different' ? 'The signed meters and receipt totals disagree.' : 'The signed metered totals could not be verified.'} Cost estimate unavailable.</p>}
  </section>
}

function GrantAudit({ grantId }: { grantId: string }) {
  const [audit, setAudit] = useState<LendingAudit>()
  const [comparison, setComparison] = useState<{ revision: number; result: LendingReconciliation }>()
  const comparisonRevision = useRef(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const remote = window.perkos.remote
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true)
    setError(undefined)
    try { await action() }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { setBusy(false) }
  }
  const load = () => run(async () => setAudit(await remote.lendingAudit(grantId)))

  return <details onToggle={event => { if (event.currentTarget.open) void load() }}>
    <summary>Lending audit trail</summary>
    {audit?.summary !== undefined && <GrantAuditTotals summary={audit.summary} />}
    {audit?.journal.entries.length === 0 && <p>No signed activity has been recorded.</p>}
    {audit !== undefined && audit.journal.entries.length > 0 && <textarea aria-label="Verified lending audit trail"
      readOnly rows={12} value={JSON.stringify(audit, null, 2)} />}
    <button type="button" className="ghost" disabled={busy} onClick={() => { void load() }}>Refresh trail</button>
    <button type="button" className="ghost" disabled={busy} onClick={() => { void run(() => remote.exportLendingAudit(grantId)) }}>Export trail</button>
    <button type="button" className="ghost" disabled={busy} onClick={() => { void run(async () => {
      const revision = ++comparisonRevision.current
      setComparison(undefined)
      const result = await remote.reconcileLendingAudit(grantId)
      if (result !== null && revision === comparisonRevision.current) setComparison({ revision, result })
    }) }}>Compare audit file</button>
    {comparison && <LendingCopyComparison key={comparison.revision} result={comparison.result} />}
    {error !== undefined && <p className="error-line" role="alert">{error}</p>}
  </details>
}

function LendingGrants({ devices, grants, requests, origin, executionUnavailable }: {
  devices: DeviceView[]; grants: LendingGrantView[]; requests: LendingRequestView[]; origin?: string; executionUnavailable?: string
}) {
  const [form, setForm] = useState<'invite' | 'grant' | LendingRequestView>()
  const [seats, setSeats] = useState<LendingSeatView[]>([])
  const [seatId, setSeatId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const onDevice = useOnDevice()
  const remote = window.perkos.remote
  const borrowers = devices.filter(device => device.computer && device.fingerprint !== undefined
    && device.problem === undefined && device.permission?.endedAt === undefined
    && (device.permission?.until ?? Infinity) > Date.now()
    && (device.permission?.completed ?? 0) < (device.permission?.taskLimit ?? Infinity))
  if (grants.length === 0 && borrowers.length === 0 && requests.length === 0 && origin === undefined) return null
  const request = typeof form === 'object' ? form : undefined
  const selected = seats.find(seat => seat.id === seatId)
  const route = request?.offer ?? selected?.route
  const inviting = form === 'invite'
  const expires = request === undefined ? undefined
    : new Date(request.limits.until - new Date(request.limits.until).getTimezoneOffset() * 60_000).toISOString().slice(0, 16)

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setError(undefined)
    try { await action() } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }
  const chooseSeat = (mode: 'invite' | 'grant') => { void run(async () => {
    setSeats((await remote.lendingSeats()).filter(seat => seat.route !== undefined))
    setSeatId('')
    setForm(mode)
  }) }
  return <div className="computer-invitation">
    <h3>Lending grants</h3>
    {executionUnavailable !== undefined && <p>{executionUnavailable}</p>}
    {grants.length > 0 && <ul className="devices-list" aria-label="Lending grants">
      {grants.map(({ grant, direction, peerName, usage, endedAt }) => {
        const { limits, issuer, holder } = grant
        const lent = direction === 'lent'
        const expired = limits.until <= Date.now()
        const used = Math.max(usage.tasks / limits.taskLimit, usage.tokens / limits.tokenBudget, usage.minutes / limits.minuteBudget)
        return <li key={grant.id}>
          <div>
            <b>{grant.seat.id} · {lent ? 'Lent to' : 'Borrowed from'} {peerName}</b>
            <span>{grant.seat.modelRoute} · Expires {new Date(limits.until).toLocaleString()}</span>
            <span>{usage.tasks} / {limits.taskLimit} accepted results · {usage.tokens} / {limits.tokenBudget} tokens · {usage.minutes} / {limits.minuteBudget} minutes</span>
            {endedAt !== undefined ? <span role="status">Ended {new Date(endedAt).toLocaleString()}</span>
              : expired ? <span role="status">Expired</span>
                : used >= 1 ? <span role="status">Recorded usage reached a budget.</span>
                  : used >= 0.8 ? <span role="status">A budget has reached 80%.</span> : null}
            <details>
              <summary>Verify fingerprints and view signed grant</summary>
              <p>Compare each computer’s words aloud with the other person.</p>
              <p>This computer <code>{fingerprintWords(lent ? issuer : holder)}</code></p>
              <p>{peerName} <code>{fingerprintWords(lent ? holder : issuer)}</code></p>
              <textarea aria-label="Signed lending grant JSON" readOnly rows={12} value={JSON.stringify(grant, null, 2)} />
            </details>
            {!onDevice && <GrantAudit grantId={grant.id} />}
          </div>
          {lent && endedAt === undefined && !expired && <button type="button" className="ghost" disabled={busy}
            onClick={() => { void run(() => remote.endLendingGrant(grant.id)) }}>End grant</button>}
        </li>
      })}
    </ul>}
    {requests.length > 0 && <ul className="devices-list" aria-label="Lending requests">{requests.map(each =>
      <li key={each.deviceId}>
        <div>
          <b>{each.borrower} requests {each.offer.agent.name} for {each.projectName}</b>
          <span>{each.purpose}</span>
          <span>{each.expectedTasks} expected tasks · {each.offer.modelRoute}
            {each.offer.routeClass !== undefined && ` · ${ROUTE_CLASS_LABELS[each.offer.routeClass]}`} · {each.network}</span>
        </div>
        <button type="button" className="ghost" disabled={busy} onClick={() => setForm(each)}>Review lending request</button>
      </li>)}</ul>}
    {error !== undefined && <p className="error-line" role="alert">{error}</p>}
    {form !== undefined && <form key={request?.deviceId ?? form.toString()} className="link-permission-form"
      aria-label={inviting ? 'Create a lending offer' : 'Issue a lending grant'} onSubmit={event => {
      event.preventDefault()
      if (busy || route === undefined) return
      const data = new FormData(event.currentTarget)
      const field = (name: string) => String(data.get(name) ?? '')
      const limit = (name: string) => Number(field(name))
      const draft: LendingGrantDraft = {
        seat: { id: request?.offer.seatId ?? seatId, modelRoute: route.modelRoute },
        may: LENDING_ACTIONS.filter(action => data.has(action)),
        limits: {
          until: new Date(field('until')).getTime(), taskLimit: limit('taskLimit'), tokenBudget: limit('tokenBudget'),
          minuteBudget: limit('minuteBudget'), concurrent: 1, maxBundleBytes: limit('maxBundleBytes'),
          maxPatchBytes: limit('maxPatchBytes'), maxTaskMinutes: limit('maxTaskMinutes'),
        },
        ...(!inviting && { sandbox: { cpus: limit('cpus'), memoryMiB: limit('memoryMiB'), diskMiB: limit('diskMiB') } }),
        network: { egress: field('egress').split(/[,\s]+/).filter(Boolean) },
        terms: { outputOwner: field('outputOwner') === 'lender' ? 'lender' : 'borrower', deletionPromise: field('deletionPromise') },
      }
      void run(async () => {
        if (inviting && origin !== undefined) await remote.inviteForLending(origin, {
          seatId, limits: draft.limits, terms: draft.terms,
        })
        else await remote.issueLendingGrant(request?.deviceId ?? field('borrower'), draft)
        setForm(undefined)
      })
    }}>
      {!inviting && request === undefined && <label>Borrower <select name="borrower" required>{borrowers.map(device =>
        <option key={device.id} value={device.id}>{device.name} · {device.fingerprint}</option>)}</select></label>}
      {request !== undefined && <p>Review limits for {request.borrower}. You can reduce the amounts requested.</p>}
      {request === undefined ? <label>Guest seat <select value={seatId} required onChange={event => setSeatId(event.target.value)}>
        <option value="">Choose a guest seat</option>
        {seats.map(seat => <option key={seat.id} value={seat.id}>{seat.name}</option>)}
      </select></label> : <p>{request.offer.agent.name} · {request.offer.agent.role}</p>}
      {request === undefined && seats.length === 0 && <p>Create a guest seat with an available route in Agents.</p>}
      {route !== undefined && <label>Model route <input name="modelRoute" readOnly
        value={route.modelRoute + (route.routeClass === undefined ? '' : ` · ${ROUTE_CLASS_LABELS[route.routeClass]}`)} /></label>}
      {route?.modelRouteNotice !== undefined && <p>{route.modelRouteNotice}</p>}
      {request !== undefined && <p>Lending pack {request.offer.packLabels?.join(', ') || 'None'}</p>}
      {!inviting && <fieldset><legend>Allowed actions</legend>{LENDING_ACTIONS.map(action =>
          <label key={action}><input name={action} type="checkbox" defaultChecked /> {action}</label>)}</fieldset>}
      <label>Expires <input name="until" type="datetime-local" required defaultValue={expires} max={expires} /></label>
      <fieldset><legend>Budgets and limits</legend>{LENDING_LIMITS.map(([name, label]) =>
        <label key={name}>{label} <input name={name} type="number" min="1" step="1" required
          defaultValue={request?.limits[name]} max={request?.limits[name]} /></label>)}
        <span>One task at a time</span>
      </fieldset>
      {!inviting && <>
        <fieldset><legend>Sandbox limits per task</legend>{SANDBOX_LIMITS.map(([name, label, min]) =>
          <label key={name}>{label} <input name={name} type="number" min={min} step="1" required /></label>)}</fieldset>
        <label>Model and package registry hosts <input name="egress" placeholder="Empty means no egress"
          title="For a local model, enter its IPv4 address and port." /></label>
      </>}
      <label>Output owner {request === undefined
        ? <select name="outputOwner"><option value="borrower">Borrower</option><option value="lender">Lender</option></select>
        : <input name="outputOwner" value={request.offer.terms.outputOwner} readOnly />}</label>
      <label>Deletion promise <input name="deletionPromise" required maxLength={1200}
        defaultValue={request?.offer.terms.deletionPromise} readOnly={request !== undefined} /></label>
      <div className="link-permission-actions">
        <button type="submit" className="primary" disabled={busy || route === undefined}>{inviting ? 'Create lending invitation' : 'Review grant'}</button>
        <button type="button" className="ghost" disabled={busy} onClick={() => setForm(undefined)}>Cancel</button>
      </div>
    </form>}
    {form === undefined && borrowers.length > 0 && <button type="button" className="ghost" disabled={busy} onClick={() => chooseSeat('grant')}>Lend a guest seat</button>}
    {form === undefined && origin !== undefined && <button type="button" className="ghost" disabled={busy}
      onClick={() => chooseSeat('invite')}>Invite a borrower</button>}
  </div>
}

/**
 * Settings, Devices: let the person's phone or another computer reach the
 * agents on this one, pair it with a one-time code, and unpair it.
 */
export function DevicesSection() {
  const [status, setStatus] = useState<RemoteStatus | undefined>()
  const [error, setError] = useState<string | undefined>()
  const [renewing, setRenewing] = useState<string | undefined>()
  const [now, setNow] = useState(Date.now)

  useEffect(() => {
    let active = true
    const off = window.perkos.onEvent((event: CoreEvent) => {
      if (event.type === 'remote') setStatus(event.remote)
    })
    void window.perkos.remote.status().then(value => { if (active) setStatus(value) },
      failure => { if (active) setError(String(failure)) })
    return () => { active = false; off() }
  }, [])

  const pairing = status?.pairing !== undefined && status.pairing.expiresAt > now ? status.pairing : undefined
  const address = status?.urls[0]
  const endpoint = address === undefined ? undefined : new URL(address)
  const fingerprint = status?.fingerprint
  const link = pairing === undefined || endpoint === undefined || fingerprint === undefined ? undefined
    : new URL('/?' + new URLSearchParams({ pair: pairing.code, fingerprint }), endpoint).href
  const qr = usePairingQr(link)
  useEffect(() => {
    if (status?.pairing === undefined) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [status?.pairing])

  const run = (action: () => Promise<RemoteStatus>): void => {
    setError(undefined)
    action().then(setStatus, (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))
  }

  const renewLink = (id: string, retry: boolean): void => {
    setRenewing(id)
    run(() => window.perkos.remote.renewLink(id, retry).finally(() => setRenewing(undefined)))
  }

  if (status === undefined) {
    return (
      <section className="settings-section">
        <div className="conn-section-head"><h3>Your devices</h3><p>{error ?? 'Loading…'}</p></div>
      </section>
    )
  }
  const listedAsAgent = (device: DeviceView): boolean =>
    'invitedAgent' in device && device.invitedAgent === true && window.runtimeAgentConnection?.list !== undefined
  const devices = status.devices.filter(device => device.scope === 'coordinate' || !listedAsAgent(device))
  const updatePermission = (device: DeviceView) => (
    <div title="This device can ask a linked computer to install an update when it is idle.">
      <span>May update computers</span>
      <SettingSwitch label="May update computers" checked={device.updateComputers === true}
        onChange={on => run(() => window.perkos.remote.setUpdateComputers(device.id, on))} />
    </div>
  )
  const left = pairing === undefined ? 0 : Math.max(0, Math.ceil((pairing.expiresAt - now) / 1000))
  return (
    <section className="settings-section devices" aria-labelledby="devices-title">
      <div className="conn-section-head">
        <h3 id="devices-title">Your devices</h3>
        <p>Open your agents from your phone or another computer on this network, or on your Tailscale network. Your agents, chats and keys stay on this computer; the other device shows them.</p>
      </div>

      <InviteComputer />
      <LendingGrants devices={devices} grants={status.lendingGrants ?? []} requests={status.lendingRequests ?? []} executionUnavailable={status.lendingExecutionUnavailable}
        origin={status.enabled && status.reach !== 'local' && status.problem === undefined ? endpoint?.origin : undefined} />
      <NodeFingerprint value={status.fingerprint} local />
      <div className="devices-switch">
        <div>
          <b>{status.enabled ? (status.reach === 'local' || address === undefined ? 'Programs on this computer can reach the board' : 'Other devices can reach this computer') : 'Remote access is off'}</b>
          {status.enabled && endpoint !== undefined && <span>Listening on port {endpoint.port || (endpoint.protocol === 'https:' ? 443 : 80)}.</span>}
          {!status.enabled && <span>Turn it on to pair your phone.</span>}
        </div>
        <button type="button" className={status.enabled ? 'ghost' : 'primary'} onClick={() => run(status.enabled ? window.perkos.remote.disable : window.perkos.remote.enable)}>
          {status.enabled ? 'Turn off' : 'Turn on'}
        </button>
      </div>
      <SettingRow label="Who can reach it" help="Choose where remote access listens.">
        <SettingSelect label="Who can reach it" value={status.reach ?? 'network'}
          onChange={value => run(() => window.perkos.remote.setReach(value === 'local' ? 'local' : 'network'))}
          options={[{ value: 'local', label: 'Only this computer' }, { value: 'network', label: 'This computer and your network' }]} />
      </SettingRow>
      {status.problem !== undefined && <div className="notice error" role="alert">{status.problem}</div>}
      {error !== undefined && <div className="notice error" role="alert">{error}</div>}

      {status.enabled && (
        <>
          <div className="devices-urls">
            <span>{status.reach === 'local' ? 'Open on this computer' : "This computer's addresses. Open one on the other device:"}</span>
            {(status.networks?.length ?? status.urls.length) === 0
              ? <code>No network found. Connect this computer to Wi-Fi or Tailscale.</code>
              : status.networks?.map(({ label, url }) => <div key={url}>{label} <code>{url}</code></div>)
                ?? status.urls.map(url => <code key={url}>{url}</code>)}
          </div>
          {pairing === undefined
            ? <button type="button" className="primary devices-pair" onClick={() => run(window.perkos.remote.pair)} disabled={status.urls.length === 0}>Pair a device</button>
            : (
              <div className="devices-code">
                {qr !== undefined && <img src={qr} alt="Scan to open PerkOS Runtime with this code" width={180} height={180} />}
                <div>
                  <span>{status.reach === 'local' ? 'Use this code to pair a program on this computer' : 'Scan it with your phone, or open the address and type this code'}</span>
                  <strong>{pairing.code.slice(0, 3)} {pairing.code.slice(3)}</strong>
                  <small>Works once, for {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')} more.</small>
                </div>
              </div>
            )}
          <p className="devices-warning">New devices start with Only look. You can change what they may do here after pairing.</p>
        </>
      )}

      {window.runtimeAgentConnection && <ConnectAgent connection={window.runtimeAgentConnection} enabled={status.enabled} />}

      {devices.length > 0 && (
        <ul className="devices-list" aria-label="Linked computers and paired devices">
          {devices.map(device => listedAsAgent(device) ? (
            <li key={device.id}>
              <div><b>{device.name}</b></div>
              <div className="devices-agents">{updatePermission(device)}</div>
            </li>
          ) : (
            <li key={device.id}>
              <span className="devices-dot" data-online={device.online} aria-label={device.online ? 'Connected' : 'Not connected'} />
              <div>
                <b>{device.name}</b>
                {device.computer ? <>
                  <span>Fingerprint {device.fingerprint === undefined ? 'unavailable' : <code>{device.fingerprint}</code>}</span>
                  <span>Linked {new Date(device.pairedAt).toLocaleString()} · {device.invitationId !== undefined
                    ? <>Invitation <code>{device.invitationId}</code></> : device.linkedByAccount ? 'Same account' : 'Invitation unavailable'}</span>
                  <span>Last seen {device.lastSeenAt === undefined ? (device.online ? 'just now' : 'unavailable') : ago(device.lastSeenAt)}</span>
                  <span>{device.encrypted === false ? `Still using the plain port. Update ${device.name} to connect securely.` : encryptionLine(device)}</span>
                  <div className="link-permission-actions">
                    <button type="button" className="ghost" disabled={renewing !== undefined || !device.online || device.encrypted !== true}
                      onClick={() => renewLink(device.id, device.renewal === 'pending')}>{renewing === device.id ? 'Renewing…' : device.renewal === 'pending' ? 'Retry renewal' : 'Renew this link'}</button>
                  </div>
                  {device.renewal === 'pending' && <span role="status">Renewal pending. It will resume when this computer reconnects.</span>}
                  {device.renewal === 'renewed' && <span role="status">Link renewed.</span>}
                </> : <span>{device.online ? 'Connected now' : `Last seen ${ago(device.lastSeenAt)}`} · paired {new Date(device.pairedAt).toLocaleDateString()}</span>}
                {!device.computer && device.fingerprint !== undefined && <span>Linked fingerprint <code>{device.fingerprint}</code></span>}
                {device.problem !== undefined && <span role="alert">{device.problem}</span>}
                {device.permission !== undefined && <LinkPermissionRow device={device} permission={device.permission} setStatus={setStatus} />}
              </div>
              {device.scope !== undefined && (
                <div className="segmented devices-scope" role="radiogroup" aria-label={`What ${device.name} may do`}>
                  {SCOPES.filter(([scope]) => !device.mcp || scope !== 'act').map(([scope, label]) => (
                    <button key={scope} type="button" role="radio" aria-checked={device.scope === scope} onClick={() => device.scope !== scope && run(async () => window.perkos.remote.setScope(device.id, scope))}>{label}</button>
                  ))}
                </div>
              )}
              {device.scope === 'coordinate' && (
                <div className="devices-agents">
                  <div title="It can add agents and change their name, role, runtime, model, daily limit and instructions, here and on linked computers. It never removes agents or changes what they can reach.">
                    <span>May create and edit agents</span>
                    <SettingSwitch label="May create and edit agents" checked={device.manageAgents === true}
                      onChange={on => run(() => window.perkos.remote.setManageAgents(device.id, on))} />
                  </div>
                  <div title="It can link and unlink computers and choose which computer routes a project’s tasks.">
                    <span>May link computers and choose the router</span>
                    <SettingSwitch label="May link computers and choose the router" checked={device.linkRouter === true}
                      onChange={on => run(() => window.perkos.remote.setLinkRouter(device.id, on))} />
                  </div>
                  <div title="This device can delete a whole project, including its tasks and chat. A deleted project cannot be brought back.">
                    <span>May delete projects</span>
                    <SettingSwitch label="May delete projects" checked={device.removeProjects === true}
                      onChange={on => run(() => window.perkos.remote.setRemoveProjects(device.id, on))} />
                  </div>
                  {updatePermission(device)}
                  <div>
                    <span>May work on tasks</span>
                    <SettingSwitch label="May work on tasks" checked={device.buildTasks === true}
                      onChange={on => run(() => window.perkos.remote.setBuildTasks(device.id, on))} />
                  </div>
                </div>
              )}
              {device.permission === undefined && <button type="button" className="ghost" onClick={() => run(async () => window.perkos.remote.revoke(device.id))}>{device.computer ? 'End link' : 'Unpair'}</button>}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
