import type { AgentWeek } from '../../../shared/activity-stats'
import { formatAgentWeek } from './activityFormat'
import type { AgentLoad } from '../../../shared/contract'

const STAGES = [
  { key: 'backlog', label: 'Backlog' },
  { key: 'working', label: 'Working' },
  { key: 'review', label: 'Review' },
  { key: 'done', label: 'Done' },
] as const

export function AgentWeekLine({ week, role, inline = false }: { week: AgentWeek | undefined; role: string; inline?: boolean }) {
  const line = formatAgentWeek(week, role.trim().toLowerCase() === 'reviewer')
  if (line === undefined) return null
  const Line = inline ? 'span' : 'p'
  return <Line className="agent-week">{line.done !== undefined
    ? <><strong className="activity-done">{line.done}</strong> · {line.text}</>
    : <>{line.text} · <span className={week?.failed ? 'activity-failed' : undefined} title={line.tooltip}>{line.failed}</span></>}</Line>
}

export function AgentTaskCounts({ load, done }: { load: AgentLoad | undefined; done: number | undefined }) {
  return <dl className="agent-card-load">
    {STAGES.map(({ key, label }) => (
      <div key={key} data-stage={key}>
        <dt>{label}</dt>
        <dd>{key === 'done' ? done ?? '?' : load?.[key] ?? 0}</dd>
      </div>
    ))}
  </dl>
}
