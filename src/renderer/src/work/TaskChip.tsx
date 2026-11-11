import { X } from 'lucide-react'
import type { Task } from '../../../shared/contract'

/** A task link with a fixed status and an optional remove action. */
export function TaskChip({ task, onOpen, onRemove }: {
  task: Task
  onOpen: () => void
  onRemove?: () => void
}) {
  const label = [task.code, task.name].filter(Boolean).join(' ')
  return <span className="parent-chip" data-done={task.status === 'Done'}>
    <button type="button" className="parent-chip-link" title={label} onClick={onOpen}>{label}</button>
    <span className="parent-chip-status">· {task.status}</span>
    {onRemove && <button type="button" className="parent-chip-remove" aria-label={`Stop waiting for ${task.name}`} onClick={onRemove}><X aria-hidden="true" /></button>}
  </span>
}
