import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { NodeView } from '../../../shared/contract'
import type { BoardStore } from '../work/activity-store'
import { FolderCriterionEvidence } from '../work/FolderCriterionEvidence'
import { FolderDeliveryCopy } from '../work/FolderDeliveryCopy'
import { ReviewCriterionEvidence } from '../work/ReviewCriterionEvidence'

export function InboxTaskDetails({ boards, target, node, onBack }: {
  boards: BoardStore
  target: { nodeId: string; projectId: string; taskId: string; computer: string }
  node: NodeView | undefined
  onBack: () => void
}) {
  const { nodeId, projectId, taskId, computer } = target
  const linkedAt = node?.linkedAt
  const available = node?.state === 'online' && node.permissionEnded === undefined
  const subscribe = useCallback((listener: () => void) => boards.subscribe(projectId, listener, nodeId), [boards, projectId, nodeId])
  const get = useCallback(() => boards.get(projectId, nodeId)?.tasks, [boards, projectId, nodeId])
  const tasks = useSyncExternalStore(subscribe, get)
  const task = tasks?.find(item => item.id === taskId && item.projectId === projectId)
  const [loading, setLoading] = useState(tasks === undefined)
  const headingId = useId()
  const heading = useRef<HTMLHeadingElement>(null)
  useLayoutEffect(() => { heading.current?.focus() }, [])
  useEffect(() => {
    if (!available) return
    let active = true
    void boards.ensure(projectId, nodeId).then(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [available, boards, linkedAt, nodeId, projectId])

  return <section className="inbox-view" aria-labelledby={headingId}>
    <h1 id={headingId} ref={heading} tabIndex={-1}>Task details</h1>
    <div className="inbox-list">
      <div><button type="button" className="ghost" onClick={onBack}>Back to Inbox</button></div>
      {!available || (task === undefined && !loading) ? <p role="status">This task is unavailable. It may have been removed or sharing may have changed.</p>
        : task === undefined ? <p role="status">Loading task details…</p>
        : <article className="inbox-row">
          <h2>{task.code ? task.code + ' · ' : ''}{task.name}</h2>
          <p>{task.status}</p>
          <p className="inbox-copy">{task.prompt}</p>
          {task.acceptance && <><h3>Acceptance criteria</h3><p className="inbox-copy">{task.acceptance}</p></>}
          {task.result && <><h3>Result</h3><p className="inbox-copy">{task.result}</p></>}
          <ReviewCriterionEvidence task={task} editable={false} linkedNode={nodeId} />
          {task.folderDeliveries?.slice().reverse().map(delivery => <details key={delivery.runId}>
            <summary>Files at hand-in · Attempt {delivery.attempt}</summary>
            <ul>{delivery.files.map(file => <li key={file.path}>
              <span>{file.path}</span>
              {file.stored && delivery.copiedOn !== undefined && (
                <FolderDeliveryCopy taskId={task.id} runId={delivery.runId} file={file} origin={delivery.copiedOn} />
              )}
            </li>)}</ul>
            <FolderCriterionEvidence task={task} delivery={delivery} editable={false} linked />
          </details>)}
        </article>}
      <p>Open PerkOS Runtime on {node?.name ?? computer} for the full project board.</p>
    </div>
  </section>
}
