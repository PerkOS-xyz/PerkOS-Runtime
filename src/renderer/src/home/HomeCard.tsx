import { type ReactNode, useId, useState } from 'react'
import { Maximize2 } from 'lucide-react'

// Only fixed wording and validated counts can reach a card headline.
const headlines = {
  load: { title: 'Load per core', summary: (n: number) => `${n} ${n === 1 ? 'computer' : 'computers'}` },
  recap: { title: 'Recap', summary: (n: number) => n === 0 ? 'Nothing waiting for you' : `${n} waiting for you` },
  rings: { title: 'Project rings', summary: (n: number) => n === 0 ? 'No projects yet' : `${n} ${n === 1 ? 'project' : 'projects'}` },
  projects: { title: 'Projects', summary: (n: number) => `${n} recent ${n === 1 ? 'project' : 'projects'}` },
  conversations: { title: 'Conversations', summary: (n: number) => `${n} recent ${n === 1 ? 'conversation' : 'conversations'}` },
  repair: { title: 'Self-repair', summary: (n: number) => n === 0 ? 'No repair or size activity reported' : `Activity in ${n} ${n === 1 ? 'project' : 'projects'} this week` },
}

export function HomeCard({ action, preview, children, ...content }: {
  action: { label: string; run: () => void; disabled?: boolean }
  preview?: ReactNode
  children: ReactNode
} & ({ kind: keyof typeof headlines; count: number } | { kind: 'flow'; overview: ReactNode })) {
  const [expanded, setExpanded] = useState(false)
  const id = useId()
  const title = content.kind === 'flow' ? 'Development flow' : headlines[content.kind].title
  return (
    <section className="home-card" aria-labelledby={id}>
      <div>
        <h2 id={id}>{title}</h2>
        {content.kind !== 'flow' && <p>{headlines[content.kind].summary(Number.isSafeInteger(content.count) && content.count >= 0 ? content.count : 0)}</p>}
      </div>
      {content.kind === 'flow' ? content.overview : preview}
      <div className="home-card-actions">
        <button type="button" className="ghost" data-home-quick onClick={action.run} disabled={action.disabled}>{action.label}</button>
        <button type="button" className="ghost" aria-haspopup="dialog" aria-label={`Maximize ${title}`} onClick={() => setExpanded(true)}>
          <Maximize2 size={14} aria-hidden="true" />Maximize
        </button>
      </div>
      {expanded && (
        <HomeCardDetail title={title} onClose={() => setExpanded(false)}>{children}</HomeCardDetail>
      )}
    </section>
  )
}

export function HomeCardDetail({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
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
