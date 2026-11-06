import { useEffect, useRef, useState } from 'react'
import { Building, Check, ChevronsUpDown, PencilLine, Plus } from 'lucide-react'
import type { Org } from '../../../shared/contract'

/** FNV-1a, so a business keeps its colour. */
function hue(name: string): number {
  let value = 0x811c9dc5
  for (let i = 0; i < name.length; i += 1) value = Math.imul(value ^ name.charCodeAt(i), 0x01000193)
  return (value >>> 0) % 360
}

/** The business that is open, at the top of the left column, with the others one click away. */
export function BusinessSwitcher({ orgs, activeOrgId, onNew, onRename }: {
  orgs: Org[]
  activeOrgId: string
  onNew: () => void
  onRename: (org: Org) => void
}) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const active = orgs.find(org => org.id === activeOrgId)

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
  const tile = (org: Org | undefined, size: number) => {
    const h = hue(org?.name ?? '')
    return (
      <span className="business-tile" style={{ width: size, height: size, background: `linear-gradient(140deg, hsla(${h}, 70%, 58%, 0.95), hsla(${(h + 50) % 360}, 65%, 34%, 0.95))` }} aria-hidden="true">
        {(org?.name.trim()[0] ?? 'B').toUpperCase()}
      </span>
    )
  }

  return (
    <div className="business" ref={root}>
      <button type="button" className="business-row" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        {tile(active, 32)}
        <span className="business-text">
          <span className="business-name">{active?.name ?? 'Business'}</span>
          <span className="business-meta">Business</span>
        </span>
        <ChevronsUpDown className="business-chevron" aria-hidden="true" />
      </button>
      {open && (
        <div className="business-pop" role="menu" aria-label="Businesses">
          <div className="user-pop-title"><Building aria-hidden="true" />Your businesses</div>
          {orgs.map(org => (
            <button key={org.id} type="button" role="menuitemradio" aria-checked={org.id === activeOrgId} onClick={() => pick(() => void window.perkos.orgs.setActive(org.id))}>
              {tile(org, 22)}
              <span className="business-pop-name">{org.name}</span>
              {org.id === activeOrgId && <Check className="business-check" aria-hidden="true" />}
            </button>
          ))}
          <div className="user-pop-line" />
          <button type="button" role="menuitem" onClick={() => pick(onNew)}><Plus aria-hidden="true" />New business</button>
          {active !== undefined && <button type="button" role="menuitem" onClick={() => pick(() => onRename(active))}><PencilLine aria-hidden="true" />Rename {active.name}</button>}
        </div>
      )}
    </div>
  )
}
