import { type ReactNode, useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, type LucideIcon } from 'lucide-react'

export interface CrumbItem {
  id: string
  label: string
  /** A short line after the label, such as a task count. */
  meta?: string
  lead?: ReactNode
  checked?: boolean
  onPick: () => void
}

export interface CrumbAction {
  label: string
  Icon: LucideIcon
  onPick: () => void
}

/**
 * One step of the path at the top of the window, such as the business or the
 * project. It names where you are, and opens a menu to go to a sibling or
 * make a new one. The last step reads as the current page.
 */
export function Crumb({ lead, label, heading, items, actions, current = false }: {
  lead?: ReactNode
  label: string
  /** The menu's title, such as "Your businesses". */
  heading: string
  items: CrumbItem[]
  actions: CrumbAction[]
  current?: boolean
}) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const close = (event: MouseEvent): void => {
      if (root.current !== null && !root.current.contains(event.target as Node)) setOpen(false)
    }
    const escape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', escape)
    }
  }, [open])

  const pick = (action: () => void): void => {
    setOpen(false)
    action()
  }

  return (
    <div className="crumb" ref={root}>
      <button type="button" className="crumb-button" data-current={current} aria-haspopup="menu" aria-expanded={open} aria-current={current ? 'page' : undefined} onClick={() => setOpen(value => !value)}>
        {lead}
        <span className="crumb-label">{label}</span>
        <ChevronDown className="crumb-chevron" aria-hidden="true" />
      </button>
      {open && (
        <div className="crumb-pop" role="menu" aria-label={heading}>
          <div className="crumb-pop-title">{heading}</div>
          {items.length === 0 && <p className="crumb-pop-empty">None yet.</p>}
          {items.map(item => (
            <button key={item.id} type="button" role="menuitemradio" aria-checked={item.checked === true} onClick={() => pick(item.onPick)}>
              {item.lead}
              <span className="crumb-pop-name">{item.label}</span>
              {item.meta !== undefined && <span className="crumb-pop-meta">{item.meta}</span>}
              {item.checked === true && <Check className="crumb-check" aria-hidden="true" />}
            </button>
          ))}
          {actions.length > 0 && <div className="crumb-pop-line" />}
          {actions.map(action => (
            <button key={action.label} type="button" role="menuitem" className="crumb-pop-action" onClick={() => pick(action.onPick)}>
              <action.Icon aria-hidden="true" />{action.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
