import { type ReactNode, useId, useState } from 'react'
import { Maximize2 } from 'lucide-react'

// Only fixed wording and validated counts can reach a card headline.
const headlines = {
  recap: { title: 'Recap', summary: (n: number) => n === 0 ? 'Nothing waiting for you' : `${n} waiting for you` },
  projects: { title: 'Projects', summary: (n: number) => `${n} recent ${n === 1 ? 'project' : 'projects'}` },
  conversations: { title: 'Conversations', summary: (n: number) => `${n} recent ${n === 1 ? 'conversation' : 'conversations'}` },
  repair: { title: 'Self-repair', summary: (n: number) => n === 0 ? 'No repair or size activity reported' : `Activity in ${n} ${n === 1 ? 'project' : 'projects'} this week` },
}

export function HomeCard({ kind, count, action, children }: {
  kind: keyof typeof headlines
  count: number
  action: { label: string; run: () => void; disabled?: boolean }
  children: ReactNode
}) {
  const { title, summary } = headlines[kind]
  return (
    <HomeCardFrame
      title={title}
      summary={summary(Number.isSafeInteger(count) && count >= 0 ? count : 0)}
      action={<button type="button" className="ghost" data-home-quick onClick={action.run} disabled={action.disabled}>{action.label}</button>}
      details={children}
    />
  )
}

export function HomeCardFrame({ title, summary, action, details, children }: {
  title: string
  summary?: string
  action?: ReactNode
  details: ReactNode
  children?: ReactNode
}) {
  const [expanded, setExpanded] = useState(false)
  const id = useId()
  return (
    <section className="home-card" aria-labelledby={id}>
      <div>
        <h2 id={id}>{title}</h2>
        {summary !== undefined && <p>{summary}</p>}
      </div>
      <div className="home-card-actions">
        {action}
        <button type="button" className="ghost" aria-haspopup="dialog" aria-label={`Maximize ${title}`} onClick={() => setExpanded(true)}>
          <Maximize2 size={14} aria-hidden="true" />Maximize
        </button>
      </div>
      {children}
      {expanded && (
        <HomeCardDetail title={title} onClose={() => setExpanded(false)}>{details}</HomeCardDetail>
      )}
    </section>
  )
}

function HomeCardDetail({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const id = useId()
  return (
    <dialog className="dialog home-card-detail" aria-labelledby={id}
      ref={element => { if (element && !element.open) element.showModal() }}
      onClose={onClose}>
      <header className="home-card-detail-head">
        <h2 id={id}>{title}</h2>
        <button type="button" className="ghost" autoFocus onClick={event => event.currentTarget.closest('dialog')?.close()}>Close</button>
      </header>
      {children}
    </dialog>
  )
}
