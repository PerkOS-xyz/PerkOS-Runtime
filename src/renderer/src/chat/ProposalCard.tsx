import type { SparkyCard } from '../../../shared/sparky-status'

export function ProposalCard({ proposal: { intro, rows }, active, blockedReason, onDecision }: {
  proposal: Extract<SparkyCard, { kind: 'proposal' }>
  active: boolean
  blockedReason: string | undefined
  onDecision: (accept: boolean) => void
}) {
  return <>
    {intro !== '' && <div className="sparky-proposal-text">{intro}</div>}
    <section className="sparky-card" aria-label="Proposed actions">
      <div className="sparky-card-head">Proposed actions</div>
      <ul className="sparky-block">
        {rows.map((row, index) => <li className="sparky-proposal-row" key={index}>
          {row.details.length === 0 ? row.label : <details open={row.setting}>
            <summary>{row.label}</summary>
            {row.details.map((detail, at) => <p className="sparky-proposal-text" key={at}>{detail}</p>)}
          </details>}
        </li>)}
      </ul>
      {active && blockedReason !== undefined && <p className="sparky-proposal-blocked" role="status">{blockedReason}</p>}
      {active && <div className="sparky-proposal-buttons">
        <button type="button" className="primary" disabled={blockedReason !== undefined} onClick={() => onDecision(true)}>Do it</button>
        <button type="button" className="ghost" disabled={blockedReason !== undefined} onClick={() => onDecision(false)}>Cancel</button>
      </div>}
    </section>
  </>
}
