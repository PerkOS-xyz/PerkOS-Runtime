import type { AgentLoad } from '../../../shared/contract'

const STAGES = [
  { key: 'backlog', label: 'Backlog' },
  { key: 'working', label: 'Working' },
  { key: 'review', label: 'Review' },
  { key: 'done', label: 'Done' },
] as const

export function AgentTaskCounts({ load }: { load: AgentLoad | undefined }) {
  return <dl className="agent-card-load">
    {STAGES.map(({ key, label }) => (
      <div key={key} data-stage={key}>
        <dt>{label}</dt>
        <dd>{load?.[key] ?? 0}</dd>
      </div>
    ))}
  </dl>
}
