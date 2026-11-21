import { type ComponentProps, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { Bell } from 'lucide-react'
import { SparkyNotes } from './SparkyNotes'

export function ProjectNotifications({ count, open, onToggle, onOpen, ...notes }: Omit<ComponentProps<typeof SparkyNotes>, 'inNotifications'> & {
  count: number
  open: boolean
  onToggle: (open: boolean) => void
}) {
  const id = useId()
  const anchor = `--project-notifications-${id.replace(/[^a-zA-Z0-9-]/g, '')}`
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLElement>(null)
  const previousCount = useRef(count)
  const [highlight, setHighlight] = useState(false)
  const native = typeof HTMLElement.prototype.showPopover === 'function'

  useEffect(() => {
    const increased = count > previousCount.current
    previousCount.current = count
    setHighlight(increased && !open)
    if (increased && !open) {
      const timer = setTimeout(() => setHighlight(false), 1500)
      return () => clearTimeout(timer)
    }
  }, [count, open])

  useLayoutEffect(() => {
    if (!open) return
    const element = panel.current
    element?.showPopover?.()
    element?.focus()
    const outside = (event: MouseEvent): void => {
      const target = event.target
      if (target instanceof Node && !element?.contains(target) && !trigger.current?.contains(target)) onToggle(false)
    }
    const escape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      onToggle(false)
    }
    document.addEventListener('click', outside, true)
    document.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('click', outside, true)
      document.removeEventListener('keydown', escape, true)
      if (native && element?.matches(':popover-open')) element.hidePopover()
      trigger.current?.focus()
    }
  }, [open, onToggle, native])

  return <>
    <button ref={trigger} type="button" className="ghost icon-label project-notifications-button" style={{ anchorName: anchor }}
      aria-label={count === 0 ? 'Notifications' : `${count} ${count === 1 ? 'item needs' : 'items need'} you`}
      aria-haspopup="dialog" aria-controls={id} aria-expanded={open} data-highlight={highlight || undefined} onClick={() => onToggle(!open)}>
      <Bell aria-hidden="true" />{count > 0 && <span className="sparky-notes-count">{count}</span>}
    </button>
    <section ref={panel} id={id} className="project-notifications-panel" role={open ? 'dialog' : undefined} aria-label="Project notifications"
      tabIndex={-1} popover={native ? 'manual' : undefined} hidden={!open} style={{ positionAnchor: anchor }}>
      <SparkyNotes {...notes} inNotifications onOpen={task => { onToggle(false); onOpen(task) }} />
    </section>
  </>
}
