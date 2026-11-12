import { useId, useState } from 'react'
import { ChevronDown, GitPullRequest } from 'lucide-react'
import type { Project, Task } from '../../../shared/contract'
import { pendingMerges } from '../../../shared/merges'
import { MergeApproval } from './MergeApproval'

function folded(projectId: string): boolean | undefined {
  try { const saved = localStorage.getItem(`perkos.mergeTray.folded.${projectId}`); return saved === null ? undefined : saved === '1' } catch { return undefined }
}

/**
 * The merges still open in the project chat, above the conversation in a
 * small tray that folds and scrolls on its own, so they never cover it.
 */
export function MergeTray({ project, tasks }: { project: Project; tasks: readonly Task[] }) {
  const pending = pendingMerges(project, tasks)
  const ready = pending.filter(task => task.mergeRequest?.state === 'ready').length
  const [isFolded, setFolded] = useState<boolean | undefined>(() => folded(project.id))
  const listId = useId()
  if (pending.length === 0) return null
  // Until the person chooses, the tray opens when a merge waits for them.
  const shut = isFolded ?? ready === 0
  const fold = (): void => {
    const next = !shut
    setFolded(next)
    try { localStorage.setItem(`perkos.mergeTray.folded.${project.id}`, next ? '1' : '0') } catch { /* Only a convenience. */ }
  }
  return (
    <section className="merge-tray" aria-label="Merges" data-folded={shut}>
      <button type="button" className="merge-tray-head" aria-expanded={!shut} aria-controls={listId} onClick={fold}>
        <GitPullRequest aria-hidden="true" />
        <strong>{pending.length} {pending.length === 1 ? 'merge' : 'merges'}</strong>
        {ready > 0 && <span className="merge-tray-ready">{ready} {ready === 1 ? 'waits' : 'wait'} for you</span>}
        <ChevronDown aria-hidden="true" className="merge-tray-chevron" />
      </button>
      {!shut && <div id={listId} className="merge-tray-list">{pending.map(task => <MergeApproval key={task.id} project={project} task={task} named />)}</div>}
    </section>
  )
}
