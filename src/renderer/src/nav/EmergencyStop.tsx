import { useEffect, useState } from 'react'
import { OctagonX, Play } from 'lucide-react'
import type { CoreEvent, EmergencyStop } from '../../../shared/contract'

/** The emergency stop's state, kept current from every linked computer. */
export function useEmergencyStop(): EmergencyStop | undefined {
  const [state, setState] = useState<EmergencyStop | undefined>()
  useEffect(() => {
    let live = true
    void window.perkos.brakes.get().then(value => { if (live) setState(value) }, () => undefined)
    const off = window.perkos.onEvent((event: CoreEvent) => { if (event.type === 'brakes') setState(event.brakes) })
    return () => { live = false; off() }
  }, [])
  return state
}

function when(at: number | undefined): string {
  return at === undefined ? '' : new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

/** The top bar's Stop button: one confirm, then every computer stops. */
export function EmergencyStopButton({ state }: { state: EmergencyStop | undefined }) {
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  if (state?.stopped === true) return null
  const stop = (): void => {
    setBusy(true)
    void window.perkos.brakes.stop().then(() => { setAsking(false); setError('') }, (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure))).finally(() => setBusy(false))
  }
  return (
    <div className="estop">
      <button type="button" className="estop-button" aria-expanded={asking} onClick={() => setAsking(value => !value)} title="Stop everything on every computer">
        <OctagonX aria-hidden="true" /> Stop
      </button>
      {asking && (
        <div className="estop-confirm" role="alertdialog" aria-label="Stop everything">
          <strong>Stop everything on every computer?</strong>
          <p>Running tasks and reviews stop where they are and wait. Nothing starts, merges or updates until you press Resume.</p>
          {error !== '' && <p className="error-line" role="alert">{error}</p>}
          <div className="estop-actions">
            <button type="button" className="estop-go" disabled={busy} onClick={stop} autoFocus>Stop everything</button>
            <button type="button" className="ghost" onClick={() => setAsking(false)}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  )
}

/** Across the top of the app while everything is stopped, with the way back. */
export function EmergencyStopBanner({ state }: { state: EmergencyStop | undefined }) {
  const [busy, setBusy] = useState(false)
  if (state?.stopped !== true) return null
  const resume = (): void => {
    setBusy(true)
    void window.perkos.brakes.resume().finally(() => setBusy(false))
  }
  return (
    <div className="estop-banner" role="alert">
      <OctagonX aria-hidden="true" />
      <span><strong>Everything is stopped</strong>{state.by !== undefined && ` by ${state.by}`}{state.at !== undefined && ` at ${when(state.at)}`}. Nothing runs, merges or updates on any computer until you resume.</span>
      <button type="button" className="estop-resume" disabled={busy} onClick={resume}><Play aria-hidden="true" /> Resume</button>
    </div>
  )
}
