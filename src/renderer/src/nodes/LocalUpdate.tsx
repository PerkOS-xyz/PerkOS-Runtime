import { useEffect, useState } from 'react'
import { updateWaitLine } from '../../../shared/build-version'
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
  const [updateError, setUpdateError] = useState('')
  return <>
    <UpdateWait computer={computer} />
    {showAction && computer.keepLatest && computer.updatingTo && computer.updateWaitReason !== 'installing' && <button type="button" className="ghost" onClick={() => {
      setUpdateError('')
      void window.perkos.nodes.updateNow().catch(failure => setUpdateError(String(failure)))
    }}>Update now</button>}
    {computer.updateError && <pre role="alert">{computer.updateError}</pre>}
    {updateError && <p role="alert">{updateError}</p>}
  </>
}
