import { ArrowRight } from 'lucide-react'
import { useId } from 'react'

export type HomeDecision = {
  id: string
  title: string
  action: string
  project?: string | undefined
  waitingTasks?: number | undefined
}

export function HomeDecisions({ items, count, status, onOpen }: {
  items: readonly HomeDecision[]
  count: number | undefined
  status: string | undefined
  onOpen: (rowId?: string) => void
}) {
  const heading = useId()
  return <section className="home-decisions" aria-labelledby={heading}>
    <header>
      <h2 id={heading}>Pending decisions</h2>
      {count !== undefined && <span>{count} pending</span>}
    </header>
    {status && <p className="home-decisions-status" role="status">{status}</p>}
    {items.length === 0 && count === 0 && !status && <p>No approvals needed.</p>}
    {items.length > 0 && <ol>
      {items.map(item => <li key={item.id}>
        <button type="button" className="home-decision-row" onClick={() => onOpen(item.id)}>
          <span>
            <strong>{item.title}</strong>
            <small>{[item.project, item.action].filter(Boolean).join(' · ')}</small>
          </span>
          {item.waitingTasks !== undefined && <span className="home-decision-impact">
            {item.waitingTasks} {item.waitingTasks === 1 ? 'task waits' : 'tasks wait'}
          </span>}
          <ArrowRight size={16} aria-hidden="true" />
        </button>
      </li>)}
    </ol>}
    {(items.length > 0 || (status && count !== undefined)) && <button type="button" className="link-button"
      onClick={() => onOpen()}>View all decisions</button>}
  </section>
}
