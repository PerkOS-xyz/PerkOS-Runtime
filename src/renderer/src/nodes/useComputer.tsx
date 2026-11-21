import { SettingRow, SettingSwitch } from '../settings/SettingControls'
import { useEffect, useState } from 'react'
import { buildNumber, buildStatus, computerUpdateLine, formatBuildVersion, latestKnownBuild } from '../../../shared/build-version'
import { LocalUpdate } from './LocalUpdate'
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

const latestVersion = 'Keep this computer on the latest version'
const updateWhenBusy = 'Update even when busy'
export const computerUpdateNames = [latestVersion, updateWhenBusy] as const

export function ComputerUpdateSetting({ nodes }: { nodes: readonly ComputerVersion[] }) {
  const computer = useComputer()
  const [error, setError] = useState('')
  const installedBuild = buildNumber(computer.version)
  const latestBuild = latestKnownBuild([computer, ...nodes])
  const status = buildStatus(computer.version, latestBuild)
  const behindMain = installedBuild !== undefined && installedBuild < latestBuild
  if (!computer.updatesSupported && computer.version === undefined) return null
  return (
    <section className="settings-card" aria-labelledby="updates-title">
      <header><h3 id="updates-title">Updates</h3></header>
      <div className="setting-row">
        <div className="settings-update-status">
          <strong>{installedBuild === undefined ? 'Version unknown' : 'Installed version ' + formatBuildVersion(computer.version)}</strong>
          <p className="hint">{behindMain ? status + ' main' : status}</p>
          <LocalUpdate computer={computer} showAction={installedBuild === undefined || behindMain} />
        </div>
      </div>
      {computer.updatesSupported && <>
        <SettingRow label={latestVersion} help="Install available updates automatically.">
          <SettingSwitch label={latestVersion} checked={computer.keepLatest === true} onChange={on => {
            void window.perkos.nodes.keepLatest(on).catch(failure => setError(String(failure)))
          }} />
        </SettingRow>
        <SettingRow label={updateWhenBusy} help="Allow updates while the computer is working.">
          <SettingSwitch label={updateWhenBusy} checked={computer.updateEvenWhenBusy !== false} onChange={on => {
            void window.perkos.nodes.updateEvenWhenBusy(on).catch(failure => setError(String(failure)))
          }} />
        </SettingRow>
      </>}
      {error && <p className="hint" role="alert">{error}</p>}
    </section>
  )
}
