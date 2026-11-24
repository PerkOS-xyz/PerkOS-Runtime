import { useId, useLayoutEffect, useRef, useState } from 'react'
import type { BoardSnapshot } from '../../../shared/board-events'
import type { NodeView, Task } from '../../../shared/contract'

export function InboxTaskDetails({ target, node, onBack }: {
  target: { nodeId: string; projectId: string; taskId: string; computer: string }
  node: NodeView | undefined
  onBack: () => void
}) {
  const { nodeId, projectId, taskId, computer } = target
  const linkedAt = node?.linkedAt
  const available = node?.state === 'online' && node.permissionEnded === undefined
  // Undefined means a read is pending. Null covers a task outside the current share or missing from the board.
  const [task, setTask] = useState<Task | null>()
  const headingId = useId()
  const heading = useRef<HTMLHeadingElement>(null)
  useLayoutEffect(() => { heading.current?.focus() }, [])
  useLayoutEffect(() => {
    setTask(undefined)
    if (!available) return
    let generation = 0
    const read = async () => {
      const request = ++generation
      setTask(undefined)
      try {
        const board = await window.perkos.nodes.call<BoardSnapshot>(nodeId, 'tasks.snapshot', [projectId])
        if (request !== generation) return
        setTask(board.projectId === projectId
          ? board.tasks.find(item => item.id === taskId && item.projectId === projectId) ?? null
          : null)
      } catch {
        if (request === generation) setTask(null)
      }
    }
    const off = window.perkos.onEvent(event => {
      if (event.type === 'link/share' || event.type === 'account' ||
        (event.type === 'node/reset' && event.nodeId === nodeId) ||
        (event.type === 'node/event' && event.nodeId === nodeId && event.event.type === 'link/share')) {
        void read()
      }
    })
    void read()
    return () => {
      generation++
      off()
    }
  }, [available, linkedAt, nodeId, projectId, taskId])

  return <section className="inbox-view" aria-labelledby={headingId}>
    <h1 id={headingId} ref={heading} tabIndex={-1}>Task details</h1>
    <div className="inbox-list">
      <div><button type="button" className="ghost" onClick={onBack}>Back to Inbox</button></div>
      {!available || task === null ? <p role="status">This task is unavailable. It may have been removed or sharing may have changed.</p>
        : task === undefined ? <p role="status">Loading task details…</p>
        : <article className="inbox-row">
          <h2>{task.code ? task.code + ' · ' : ''}{task.name}</h2>
          <p>{task.status}</p>
          <p className="inbox-copy">{task.prompt}</p>
          {task.acceptance && <><h3>Acceptance criteria</h3><p className="inbox-copy">{task.acceptance}</p></>}
          {task.result && <><h3>Result</h3><p className="inbox-copy">{task.result}</p></>}
        </article>}
      <p>Open PerkOS Runtime on {node?.name ?? computer} for the full project board.</p>
    </div>
  </section>
}
