import { ProposalCard } from './chat/ProposalCard'

export function ShotThemeProposal() {
  return (
    <main className="shot-chat" data-shot-ready>
      <ProposalCard active at={Date.now() - 120_000} blockedReason={undefined} onDecision={() => {}} proposal={{
        kind: 'proposal', available: true, intro: 'I suggest Matrix for this project.',
        rows: [{ label: 'Change the project theme', setting: true,
          details: ['Current: Ember', 'Proposed: Matrix'], theme: { current: 'ember-night', proposed: 'matrix' } }],
      }} />
    </main>
  )
}
