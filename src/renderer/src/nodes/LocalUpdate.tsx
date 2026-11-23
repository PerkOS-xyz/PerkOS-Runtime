import { useEffect, useState } from 'react'
import { buildStatus, updateWaitLine } from '../../../shared/build-version'
import type { ComputerVersion } from '../../../shared/contract'

function useWaitClock(since: number | undefined) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (since === undefined) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [since])
  return now
}

function UpdateWait({ computer }: { computer: ComputerVersion }) {
  const line = updateWaitLine(computer, useWaitClock(computer.updatePendingSince))
  return line === undefined ? null : <p>{line}</p>
}

export function MergeUpdateWait({ computer, name }: { computer: ComputerVersion; name?: string }) {
  const since = computer.mergeUpdateWaitSince
  const now = useWaitClock(since)
  if (since === undefined) return null
  const minutes = Math.max(0, Math.floor((now - since) / 60_000))
  return <p role="status">{name ? `${name} · ` : ''}Merges waiting for an update · {minutes < 1 ? 'less than 1 min' : `${minutes} min`}</p>
}

export function LocalUpdate({ computer, showAction = true }: { computer: ComputerVersion; showAction?: boolean }) {
  return <>
    <UpdateWait computer={computer} />
    <MergeUpdateWait computer={computer} />
    {showAction && computer.keepLatest && computer.updatingTo && computer.updateWaitReason !== 'installing' && <UpdateNow />}
    {computer.updateError && <pre role="alert">{computer.updateError}</pre>}
  </>
}

export function SparkyUpdate({ computer }: { computer: ComputerVersion }) {
  if (!computer.keepLatest || !computer.updatingTo || computer.updateWaitReason !== 'sparky') return null
  const lag = buildStatus(computer.version, computer.latestBuild ?? 0)
  return <div className="sparky-update">
    <span role="status">Update waiting · {lag}</span>
    <UpdateNow />
  </div>
}

function UpdateNow() {
  const [updateError, setUpdateError] = useState('')
  return <>
    <button type="button" className="ghost" onClick={() => {
      setUpdateError('')
      void window.perkos.nodes.updateNow().catch(failure => setUpdateError(String(failure)))
    }}>Update now</button>
    {updateError && <p role="alert">{updateError}</p>}
  </>
}
