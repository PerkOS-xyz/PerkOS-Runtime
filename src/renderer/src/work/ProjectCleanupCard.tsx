import { useState } from 'react'
import type { ProjectCleanupOffer } from '../../../shared/contract'

export function ProjectCleanupCard({ projectId, offer }: { projectId: string; offer: ProjectCleanupOffer }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const gb = offer.bytes / 1_000_000_000
  const space = gb > 0 && gb < 0.001 ? 'less than 0.001' : gb.toLocaleString(undefined, { maximumFractionDigits: 3 })
  async function decide(decision: 'clean' | 'keep'): Promise<void> {
    setBusy(true)
    setError(undefined)
    try {
      await window.perkos.projects.decideCleanup(projectId, offer.id, decision)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
      setBusy(false)
    }
  }
  return <section className="sparky-card" aria-label="Project cleanup">
    <div className="sparky-card-head">All tasks are finished: free {space} GB on these computers?</div>
    <p className="sparky-proposal-blocked">{offer.computers.join(', ')}</p>
    <div className="sparky-proposal-buttons">
      <button type="button" className="primary" disabled={busy} onClick={() => void decide('clean')}>Clean up</button>
      <button type="button" className="ghost" disabled={busy} onClick={() => void decide('keep')}>Keep</button>
    </div>
    {error !== undefined && <p className="sparky-proposal-blocked" role="alert">{error}</p>}
  </section>
}
