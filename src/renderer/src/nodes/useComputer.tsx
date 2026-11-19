import { useEffect, useState } from 'react'
import type { ComputerVersion } from '../../../shared/contract'

export function computerLabel(name: string, computer: ComputerVersion): string {
  const version = computer.version ? ` · ${computer.version}` : ''
  if (!computer.updatingTo) return `${name}${version}`
  const update = computer.updatePending
    ? `Update to ${computer.updatingTo} waits for merges to settle`
    : `Updating to ${computer.updatingTo} after the current runs`
  return `${name}${version} · ${update}`
}

export function useComputer() {
  const [computer, setComputer] = useState<ComputerVersion & { name?: string }>({})
  useEffect(() => {
    void window.perkos.nodes.self().then(setComputer).catch(() => undefined)
    return window.perkos.onEvent(event => {
      if (event.type === 'computer') setComputer(current => ({ ...(current.name === undefined ? {} : { name: current.name }), ...event.computer }))
      // The person gave this computer another name.
      if (event.type === 'computer-name') setComputer(current => ({ ...current, name: event.name }))
    })
  }, [])
  return computer
}

export function ComputerUpdateSetting() {
  const computer = useComputer()
  const [error, setError] = useState('')
  if (!computer.updatesSupported) return null
  return (
    <section className="profile-actions">
      <label>
        <input type="checkbox" checked={computer.keepLatest === true} onChange={event => {
          void window.perkos.nodes.keepLatest(event.target.checked).catch(failure => setError(String(failure)))
        }} /> Keep this computer on the latest main · {computer.keepLatest === true ? 'On' : 'Off'}
      </label>
      <label>
        <input type="checkbox" checked={computer.updateEvenWhenBusy !== false} onChange={event => {
          void window.perkos.nodes.updateEvenWhenBusy(event.target.checked).catch(failure => setError(String(failure)))
        }} /> Update even when busy
      </label>
      {error && <p role="alert">{error}</p>}
    </section>
  )
}
