import { useEffect, useState } from 'react'
import { formatBuildVersion } from '../../../shared/build-version'
import { computerUpdateLine } from '../../../shared/build-version'
import type { ComputerVersion } from '../../../shared/contract'

export function computerLabel(name: string, computer: ComputerVersion): string {
  const version = computer.version === undefined ? '' : ' · ' + formatBuildVersion(computer.version)
  const update = computerUpdateLine(computer)
  return name + version + (update === undefined ? '' : ' · ' + update)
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
