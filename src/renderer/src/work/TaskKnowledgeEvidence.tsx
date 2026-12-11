import { useEffect, useState } from 'react'
import { taskChatId } from '../../../shared/chats'
import type { KnowledgeEvidence, KnowledgeEvidenceSource } from '../../../shared/knowledge-evidence'

const SOURCE_TYPE = { match: 'Search match', excerpt: 'Excerpt', rule: 'Project rule' } as const
const SOURCE_STATE = { available: 'Current', changed: 'Changed since this attempt', restricted: 'Restricted source', unavailable: 'Source unavailable' } as const

function Sources({ sources, changed = SOURCE_STATE.changed }: { sources: KnowledgeEvidenceSource[]; changed?: string }) {
  return <ul>{sources.map(({ title, state, kind }, index) => <li key={index}>
    {title === undefined ? SOURCE_STATE[state] : <>{title} · {SOURCE_TYPE[kind]} · {state === 'changed' ? changed : SOURCE_STATE[state]}</>}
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

export function TaskChatKnowledge({ taskId }: { taskId: string }) {
  const chatId = taskChatId(taskId)
  const [answers, setAnswers] = useState<Array<{ id: string; at: number; sources: KnowledgeEvidenceSource[] }>>([])
  useEffect(() => {
    if (window.perkos.chats?.history === undefined || window.perkos.chats.knowledgeEvidence === undefined) return
    let request = 0
    let active = true
    const refresh = () => {
      const next = ++request
      setAnswers(previous => previous.map(answer => ({ ...answer, sources: [] })))
      void window.perkos.chats.history(chatId).then(async messages => {
        const replies = messages.flatMap(({ id, role, at }) => role === 'assistant' && id !== undefined ? [{ id, at }] : [])
        const sources = replies.length ? await window.perkos.chats.knowledgeEvidence(chatId, replies.map(({ id }) => id)) : {}
        if (active && request === next) setAnswers(replies.flatMap(reply => sources[reply.id]?.length
          ? [{ ...reply, sources: sources[reply.id]! }] : []).reverse())
      }).catch(() => { if (active && request === next) setAnswers([]) })
    }
    refresh()
    const stop = window.perkos.onEvent?.(event => {
      if (event.type === 'knowledge' || event.type === 'knowledge/privacy' ||
        (event.type === 'turn/done' && event.chatId === chatId)) refresh()
    })
    return () => { active = false; stop?.() }
  }, [chatId])

  return answers.length === 0 ? null : <details className="field">
    <summary>Task chat sources</summary>
    {answers.map(({ id, at, sources }) => <div key={id}>
      <h4>Reply · {new Date(at).toLocaleString()}</h4>
      {sources.length ? <Sources sources={sources} changed="Changed since this reply" /> : <span role="status">Checking sources…</span>}
    </div>)}
  </details>
}
