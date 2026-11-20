import { ChevronDown } from 'lucide-react'
import { createContext, useContext, useId, useRef, useState, type ReactNode } from 'react'

const SettingHelp = createContext<string | undefined>(undefined)

export function SettingRow({ label, help, children }: { label: ReactNode; help: ReactNode; children: ReactNode }) {
  const helpId = useId()
  return <div className="setting-row">
    <div><strong>{label}</strong><span id={helpId} className="setting-help">{help}</span></div>
    <div className="setting-control"><SettingHelp.Provider value={helpId}>{children}</SettingHelp.Provider></div>
  </div>
}

export function SettingSwitch({ label, checked, disabled, onChange }: {
  label: string; checked: boolean | undefined; disabled?: boolean; onChange: (checked: boolean) => void
}) {
  const help = useContext(SettingHelp)
  return <button type="button" className="setting-switch" role="switch" aria-label={label} aria-describedby={help}
    aria-checked={checked === true} disabled={disabled || checked === undefined} onClick={() => onChange(!checked)}>
    <span className="setting-switch-track" aria-hidden="true" />
    <span>{checked === undefined ? 'Unavailable' : checked ? 'On' : 'Off'}</span>
  </button>
}

export function SettingSelect({ label, options, value, disabled, name, onChange }: {
  label: string; options: ReadonlyArray<{ value: string; label: string }>; value: string; disabled?: boolean
  name?: string; onChange: (value: string) => void
}) {
  const id = useId()
  const help = useContext(SettingHelp)
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const selected = options.find(option => option.value === value)
  const close = () => { trigger.current?.focus(); setOpen(false) }
  return <div className="setting-select" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false)
  }} onKeyDown={event => {
    if (event.key === 'Escape' && open) {
      event.preventDefault()
      event.stopPropagation()
      close()
    }
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault()
      if (!open) { setOpen(true); return }
      const buttons = Array.from(list.current?.querySelectorAll('button') ?? [])
      const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
        : Math.max(0, Math.min(buttons.length - 1, current + (event.key === 'ArrowUp' ? -1 : 1)))
      buttons[next]?.focus()
    }
  }}>
    {name && <input type="hidden" name={name} value={value} disabled={disabled} />}
    <button ref={trigger} type="button" className="setting-select-trigger" disabled={disabled} aria-label={label}
      aria-describedby={[id + '-value', help].filter(Boolean).join(' ')} aria-haspopup="listbox" aria-expanded={open && !disabled}
      aria-controls={open && !disabled ? id : undefined} onClick={() => setOpen(!open)}>
      <span id={id + '-value'}>{selected?.label ?? 'Unavailable'}</span><ChevronDown aria-hidden="true" />
    </button>
    {open && !disabled && <div ref={node => {
      list.current = node
      const first = node?.querySelector<HTMLButtonElement>('[aria-selected="true"]') ?? node?.querySelector('button')
      first?.focus()
    }} id={id} className="setting-options" role="listbox" aria-label={label}>
      {options.map(option => <button key={option.value} type="button" role="option" tabIndex={-1}
        aria-selected={value === option.value} onClick={() => { close(); if (option.value !== value) onChange(option.value) }}>
        {option.label}
      </button>)}
    </div>}
  </div>
}
