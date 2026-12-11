import { ArrowRight } from 'lucide-react'
import { useId } from 'react'
import { agoText } from '../../../shared/recap'

export type HomeDecision = {
  id: string
  title: string
  action: string
  project?: string | undefined
  computer?: string | undefined
  assignedAgent?: string | undefined
  requestedBy?: string | undefined
  since?: number | undefined
  reason?: string | undefined
  task?: boolean
  highPriority?: boolean
  waitingTasks?: number | undefined
}

export function HomeDecisions({ items, count, status, onOpen }: {
  items: readonly HomeDecision[]
  count: number | undefined
  status: string | undefined
  onOpen: (rowId?: string, openTask?: boolean) => void
}) {
  const heading = useId()
  const now = Date.now()
  return <section className="home-decisions" aria-labelledby={heading}>
    <header>
      <h2 id={heading}>Pending decisions</h2>
      {count !== undefined && <span>{count} pending</span>}
    </header>
    {status && <p className="home-decisions-status" role="status">{status}</p>}
    {items.length === 0 && count === 0 && !status && <p>No approvals needed.</p>}
    {items.length > 0 && <ol>
      {items.map(item => {
        const since = new Date(item.since ?? 0)
        const context = [
          item.project === item.title ? undefined : item.project,
          item.assignedAgent ? 'Assigned to ' + item.assignedAgent : undefined,
          item.requestedBy ? 'Requested by ' + item.requestedBy : undefined,
          item.computer, item.highPriority ? 'High priority' : undefined, item.action,
        ].filter(Boolean).join(' · ')
        return <li key={item.id}>
          <button type="button" className="home-decision-row" onClick={() => onOpen(item.id)}>
            <span>
              <strong>{item.title}</strong>
              <small>{context}{since.getTime() > 0 && <> · <time dateTime={since.toISOString()} title={since.toLocaleString()}>
                {agoText(since.getTime(), now)}
              </time></>}</small>
              {item.reason && item.reason !== item.title && item.reason !== item.action && <small className="home-decision-reason">{item.reason}</small>}
            </span>
            {item.waitingTasks !== undefined && <span className="home-decision-impact">
              {item.waitingTasks} {item.waitingTasks === 1 ? 'task waits' : 'tasks wait'}
            </span>}
            <ArrowRight size={16} aria-hidden="true" />
          </button>
          {item.task && <button type="button" className="link-button home-decision-task"
            aria-label={`Open task ${item.title}`} onClick={() => onOpen(item.id, true)}>Open task</button>}
        </li>
      })}
    </ol>}
    {(items.length > 0 || (status && count !== undefined)) && <button type="button" className="link-button"
      onClick={() => onOpen()}>View all decisions</button>}
  </section>
}
