import { useState } from 'react'

export function NodeFingerprint({ value, local = false }: { value: string | undefined; local?: boolean }) {
  const [status, setStatus] = useState('')
  if (value === undefined) return null
  return <div className="node-fingerprint">
    <span>{local ? "This computer's fingerprint" : 'Linked fingerprint'} <code>{value}</code></span>
    <button type="button" className="ghost" aria-label="Copy fingerprint" onClick={async () => {
      try {
        await navigator.clipboard.writeText(value)
        setStatus('Copied')
      } catch {
        setStatus('Could not copy')
      }
    }}>Copy</button>
    {status && <span role="status">{status}</span>}
  </div>
}
