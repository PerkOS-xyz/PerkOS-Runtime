import { useCallback, useEffect, useRef, useState } from 'react'
import { LOCAL_INFERENCE_RESERVATION, type LocalInferenceConnection, type LocalInferenceProtocol, type LocalInferenceReservation, type LocalInferenceReceiptExport, type LocalInferenceReservationUsage } from '../../../shared/contract'

import { estimateInferenceCost, inferenceEstimateBasis, MAX_RATE_LENGTH } from './inference-estimate'

function ReservationCostEstimate({ receipt }: { receipt: LocalInferenceReceiptExport | undefined }) {
  const [currency, setCurrency] = useState('')
  const [inputRate, setInputRate] = useState('')
  const [outputRate, setOutputRate] = useState('')
  const basis = inferenceEstimateBasis(receipt)
  if ('unavailable' in basis) return <p className="hint">Cost estimate unavailable. {basis.unavailable}</p>
  const estimate = estimateInferenceCost(basis.tokens, currency, inputRate, outputRate)
  return <fieldset className="field">
    <legend>Cost estimate for completed generations</legend>
    <p className="hint">Uses engine-reported tokens. Failed or cancelled requests may also consume resources.</p>
    <label className="field">Currency code
      <input value={currency} onChange={event => setCurrency(event.target.value)} maxLength={3} spellCheck={false} />
    </label>
    <label className="field">Input rate per million tokens
      <input inputMode="decimal" value={inputRate} onChange={event => setInputRate(event.target.value)} maxLength={MAX_RATE_LENGTH} />
    </label>
    <label className="field">Output rate per million tokens
      <input inputMode="decimal" value={outputRate} onChange={event => setOutputRate(event.target.value)} maxLength={MAX_RATE_LENGTH} />
    </label>
    <output aria-label="Estimated cost">{estimate}</output>
    {estimate === undefined && [currency, inputRate, outputRate].every(value => value.trim() !== '') &&
      <p className="hint">Enter a supported currency code and nonnegative rates with up to nine whole digits and six decimal places.</p>}
  </fieldset>
}

export function LocalInferenceControls({ model }: { model?: string }) {
  const api = window.runtimeInference
  const [connection, setConnection] = useState<LocalInferenceConnection | null>(null)
  const [reservation, setReservation] = useState<LocalInferenceReservation | null>(null)
  const [observed, setObserved] = useState<LocalInferenceReceiptExport | LocalInferenceReservationUsage | null>(null)
  const [reservedKey, setReservedKey] = useState<{ id: string; key: string }>()
  const [protocol, setProtocol] = useState<LocalInferenceProtocol>('chat')
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [failed, setFailed] = useState(false)
  const reservationRead = useRef(0)
  const refreshReservation = useCallback(async () => {
    if (api === undefined) return
    const read = ++reservationRead.current
    const value = await api.reservation().catch((error: unknown) => {
      if (read === reservationRead.current) throw error
    })
    if (value === undefined || read !== reservationRead.current) return
    const current = value !== null && value.expiresAt > Date.now() ? value : null
    setReservation(current)
    setReservedKey(previous => previous?.id === current?.id ? previous : undefined)
    return current
  }, [api])
  const observeReservation = useCallback(() => {
    // Silent: a failed background read leaves the last observed reservation available for checking again.
    void refreshReservation().catch(() => {})
  }, [refreshReservation])

  useEffect(() => {
    let present = true
    void api?.status().then(value => { if (present) setConnection(value) }, () => {})
    const stopWatching = api?.onReservationChanged?.(observeReservation)
    observeReservation()
    if (typeof api?.reservationUsage === 'function') {
      void api.reservationUsage().then(value => { if (present) setObserved(value) }, () => {})
    }
    return () => {
      present = false
      reservationRead.current++
      stopWatching?.()
    }
  }, [api, observeReservation])

  useEffect(() => {
    if (reservation === null) return
    const timeout = setTimeout(() => {
      setReservation(previous => previous?.id === reservation.id ? null : previous)
      setReservedKey(previous => previous?.id === reservation.id ? undefined : previous)
    }, Math.max(0, reservation.expiresAt - Date.now()))
    return () => clearTimeout(timeout)
  }, [reservation])

  if (api === undefined) return null
  const canReadUsage = typeof api.reservationUsage === 'function'
  const refreshUsage = async () => {
    if (canReadUsage) setObserved(await api.reservationUsage())
  }
  const receipt = observed !== null && 'receipt' in observed ? observed : undefined
  const usage = observed && ('receipt' in observed ? observed.receipt.usage : observed)
  const estimateReceipt = reservation !== null && reservation.id !== receipt?.receipt.usage.id ? undefined : receipt
  const unresolved = receipt?.receipt.pendingRequests ?? (usage === null ? 0 : usage.admitted - usage.completed - usage.failed - usage.cancelled)
  const base = connection === null ? '' : connection.origin + (protocol === 'messages' ? '' : '/v1')
  const run = async (operation: () => Promise<string>) => {
    setBusy(true)
    setFeedback('')
    setFailed(false)
    try { setFeedback(await operation()) }
    catch (error) {
      setFailed(true)
      setFeedback(error instanceof Error ? error.message : String(error))
    } finally { setBusy(false) }
  }
  const copy = (value: string, label: string) => void run(async () => {
    await navigator.clipboard.writeText(value)
    return label
  })

  return (
    <div className="bm-row">
      <div className="bm-main">
        <strong>Local inference API</strong>
        <p className="hint">Connect clients on this computer to your selected local model. The address and key change when you restart the API.</p>
        {connection === null && model === undefined && <p className="hint">Choose an installed local model to start the API.</p>}
        {connection !== null && <>
          <label className="field">Client API
            <select value={protocol} onChange={event => setProtocol(event.target.value as LocalInferenceProtocol)}>
              <option value="chat">Chat Completions</option>
              <option value="responses">Responses</option>
              <option value="messages">Messages</option>
            </select>
          </label>
          <p><code>{base}</code></p>
          {model !== undefined && <p>Model <code>{model}</code></p>}
          <button type="button" className="ghost" disabled={busy} onClick={() => copy(base, 'Address copied.')}>Copy address</button>
          <button type="button" className="ghost" disabled={busy} onClick={() => copy(connection.key, 'API key copied.')}>Copy API key</button>
          <button type="button" className="ghost" disabled={busy || (reservation?.requestsLeft ?? 0) > 0} onClick={() => void run(async () => {
            const model = await api.test(protocol)
            return `Connection verified with ${model}.`
          })}>Test connection</button>
          <button type="button" className="ghost" disabled={busy} onClick={() => void run(async () => {
            await api.stop()
            setConnection(null)
            reservationRead.current++
            setReservation(null)
            setReservedKey(undefined)
            await refreshUsage().catch(() => {})
            return 'Local API stopped.'
          })}>Stop API</button>
          <details onToggle={event => { if (event.currentTarget.open) observeReservation() }}>
            <summary>Inference reservations{reservation !== null && ' · Active'}</summary>
            <p className="hint">Give one client the local API slot for up to {LOCAL_INFERENCE_RESERVATION.durationMs / 60_000} minutes, with {LOCAL_INFERENCE_RESERVATION.requests} requests and {LOCAL_INFERENCE_RESERVATION.maxOutputTokens} output tokens per request. Other local API clients resume when it ends or uses its requests. A busy model can ask the reserved client to retry without using a request.</p>
            {reservation === null ? <button type="button" className="ghost" disabled={busy || model === undefined} onClick={() => void run(async () => {
              const read = reservationRead.current
              const { key, origin: _origin, ...current } = await api.reserve().catch(error => {
                observeReservation()
                throw error
              })
              if (read === reservationRead.current) setReservation(current)
              setReservedKey({ id: current.id, key })
              observeReservation()
              setObserved(null)
              await refreshUsage().catch(() => {})
              return 'Reservation created.'
            })}>Reserve local capacity</button> : <>
              <p>Model <code>{reservation.model}</code> · Ends at {new Date(reservation.expiresAt).toLocaleTimeString()} · {reservation.requestsLeft} requests left at last check</p>
              {reservation.linkedClient && <p>Linked computer {reservation.linkedClient.name} · <code>{reservation.linkedClient.fingerprint}</code>
                {' · '}{reservation.linkedClient.requestLimit} {reservation.linkedClient.requestLimit === 1 ? 'request' : 'requests'} approved</p>}
              {reservedKey !== undefined && reservedKey.id === reservation.id &&
                <button type="button" className="ghost" disabled={busy} onClick={() => copy(reservedKey.key, 'Reservation key copied.')}>Copy reservation key</button>}
              <button type="button" className="ghost" disabled={busy} onClick={() => void run(async () => {
                const revoked = await api.revokeReservation(reservation.id)
                setReservation(previous => previous?.id === reservation.id ? null : previous)
                setReservedKey(previous => previous?.id === reservation.id ? undefined : previous)
                observeReservation()
                await refreshUsage().catch(() => {})
                return revoked ? 'Reservation revoked.' : 'That reservation has ended.'
              })}>Revoke reservation</button>
            </>}
            <button type="button" className="ghost" disabled={busy} onClick={() => void run(async () => {
              const current = await refreshReservation()
              if (current === undefined) return 'A newer reservation check superseded this one.'
              return current === null ? 'No active reservation.' : 'Reservation checked.'
            })}>Check reservation</button>
          </details>
        </>}
        {canReadUsage && <details>
          <summary>Last reservation usage</summary>
          <p className="hint">Runtime keeps the last reservation's observed usage on this computer.</p>
          <button type="button" className="ghost" disabled={busy} onClick={() => void run(async () => {
            await refreshUsage()
            return 'Usage refreshed.'
          })}>Refresh reservation usage</button>
          {receipt && typeof api.exportReservationUsage === 'function' && <button type="button" className="ghost" disabled={busy} onClick={() => void run(async () =>
            await api.exportReservationUsage(receipt.sha256) ? 'Reservation receipt exported.' : 'Export canceled.',
          )}>Export receipt</button>}
          {usage && <dl>
            <dt>Reservation</dt><dd><code>{usage.id}</code></dd>
            <dt>Model</dt><dd>{usage.model}</dd>
            <dt>State</dt><dd>{usage.state === 'active' ? 'Active' : usage.state === 'ended' ? 'Ended' : 'Ended when Runtime restarted'}</dd>
            <dt>Requests admitted</dt><dd>{usage.admitted}</dd>
            {unresolved > 0 && <><dt>Requests without a recorded outcome</dt><dd>{unresolved}</dd></>}
            <dt>Completed</dt><dd>{usage.completed}</dd>
            <dt>Failed or cancelled</dt><dd>{usage.failed} failed · {usage.cancelled} cancelled</dd>
            <dt>Engine request attempts</dt><dd>{usage.upstreamRequests}</dd>
            <dt>Elapsed for engine requests</dt><dd>{usage.upstreamElapsedMs.toLocaleString()} ms</dd>
            {usage.tokenUsage && <>
              <dt>Reported input tokens</dt><dd>{usage.tokenUsage.counted > 0 ? usage.tokenUsage.input.toLocaleString() : '—'}</dd>
              <dt>Reported output tokens</dt><dd>{usage.tokenUsage.counted > 0 ? usage.tokenUsage.output.toLocaleString() : '—'}</dd>
              <dt>Token counts reported</dt><dd>{usage.tokenUsage.counted} of {usage.tokenUsage.counted + usage.tokenUsage.unreported} completed generations</dd>
            </>}
            {receipt && <><dt>SHA-256</dt><dd><code>{receipt.sha256}</code></dd></>}
          </dl>}
          <ReservationCostEstimate key={estimateReceipt?.receipt.usage.id} receipt={estimateReceipt} />
        </details>}
        {feedback && <p className={failed ? 'error-line' : 'hint'} role={failed ? 'alert' : 'status'}>{feedback}</p>}
      </div>
      {connection === null && <button type="button" className="ghost" disabled={busy || model === undefined} onClick={() => void run(async () => {
        setConnection(await api.start())
        return 'Local API started.'
      })}>Start API</button>}
    </div>
  )
}
