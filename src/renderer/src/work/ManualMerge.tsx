import type { Task } from '../../../shared/contract'
import { manualMergeLine } from '../../../shared/review'

export function ManualMerge({ task }: { task: Task }) {
  const line = manualMergeLine(task)
  if (!line || !task.pr || task.status === 'Done') return null
  return <div className="merge-approval" role="status" onClick={event => event.stopPropagation()}>
    <span className="board-card-review">{line}</span>
    <button type="button" className="ghost" onClick={() => void window.perkos.openExternal(task.pr!)}>Open pull request on GitHub</button>
  </div>
}
