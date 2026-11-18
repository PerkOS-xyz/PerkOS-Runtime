import type { Task } from '../../../shared/contract'
import { mergeFailureOutput } from '../../../shared/merges'
import { manualMergeLine } from '../../../shared/review'

export function ManualMerge({ task, sparky = true, today }: { task: Task; sparky?: boolean; today?: number }) {
  const line = manualMergeLine(task, sparky, today)
  if (!line || !task.pr || task.status === 'Done') return null
  return <div className="merge-approval" role="status" onClick={event => event.stopPropagation()}>
    <span className="board-card-review" title={mergeFailureOutput(task)}>{line}</span>
    <button type="button" className="ghost" onClick={() => void window.perkos.openExternal(task.pr!)}>Open pull request on GitHub</button>
  </div>
}
