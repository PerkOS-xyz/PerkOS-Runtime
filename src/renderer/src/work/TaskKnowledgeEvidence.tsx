import { useEffect, useState } from 'react'
import type { KnowledgeEvidence, KnowledgeEvidenceSource } from '../../../shared/knowledge-evidence'

const SOURCE_TYPE = { match: 'Search match', excerpt: 'Excerpt', rule: 'Project rule' } as const
const SOURCE_STATE = { available: 'Current', changed: 'Changed since this attempt', restricted: 'Restricted source', unavailable: 'Source unavailable' } as const

function Sources({ sources }: { sources: KnowledgeEvidenceSource[] }) {
  return <ul>{sources.map(({ title, state, kind }, index) => <li key={index}>
    {title === undefined ? SOURCE_STATE[state] : <>{title} · {SOURCE_TYPE[kind]} · {SOURCE_STATE[state]}</>}
  </li>)}</ul>
}

export function TaskKnowledgeEvidence({ projectId, taskId, reviewRevision }: { projectId: string; taskId: string; reviewRevision?: string }) {
  const [open, setOpen] = useState(false)
  const [result, setResult] = useState<KnowledgeEvidence | null>()
  const [error, setError] = useState(false)

  useEffect(() => {
    if (!open) return
    let active = true
    let request = 0
    const refresh = () => {
      const next = ++request
      setResult(undefined)
      setError(false)
      void window.perkos.tasks.knowledgeEvidence(projectId, taskId).then(value => {
        if (active && request === next) setResult(value ?? null)
      }, () => {
        if (active && request === next) setError(true)
      })
    }
    refresh()
    const stop = window.perkos.onEvent?.(event => {
      if (event.type === 'knowledge' || event.type === 'knowledge/privacy') refresh()
    })
    return () => { active = false; stop?.() }
  }, [open, projectId, taskId, reviewRevision])

  return <details className="field" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Knowledge sources</summary>
    {open && <>
      {error ? <p role="status">Could not check the sources for this attempt.</p>
        : result === undefined ? <p role="status">Checking sources…</p>
          : result === null ? <p>No source receipt for this attempt on this computer.</p>
            : <>
              <h4>Builder sources</h4>
              {result.sources.length > 0 ? <>
                <h5>Attempt {result.attempt}</h5>
                <Sources sources={result.sources} />
              </> : <p>No source receipt for this attempt on this computer.</p>}
              {result.previous?.map(({ runId, attempt, sources }) => <div key={runId}>
                <h5>{attempt === undefined ? 'Earlier recorded run' : `Attempt ${attempt} · earlier run`}</h5>
                <Sources sources={sources} />
              </div>)}
              {!!result.reviewer?.length && <>
                <h4>Reviewer sources</h4>
                {result.reviewer.map(({ reviewId, attempt, round, part, sources }) => <div key={reviewId}>
                  <h5>Delivery {attempt} · Round {round}{part && ` · Part ${part.index} of ${part.total}`}</h5>
                  <Sources sources={sources} />
                </div>)}
              </>}
            </>}
    </>}
  </details>
}
