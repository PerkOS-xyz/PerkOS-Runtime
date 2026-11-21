import { useEffect, useState } from 'react'
import { buildStatus, updateWaitLine } from '../../../shared/build-version'
import type { ComputerVersion } from '../../../shared/contract'

function UpdateWait({ computer }: { computer: ComputerVersion }) {
  const since = computer.updatePendingSince
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (since === undefined) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [since])
  const line = updateWaitLine(computer, now)
  return line === undefined ? null : <p>{line}</p>
}

export function LocalUpdate({ computer, showAction = true }: { computer: ComputerVersion; showAction?: boolean }) {
  return <>
    <UpdateWait computer={computer} />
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
