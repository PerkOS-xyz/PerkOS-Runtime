import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { Activity, ChevronUp, Cpu, Mic, Palette, Settings, Smartphone, Sparkles, UserRound } from 'lucide-react'
import { buildNumber, formatBuildVersion } from '../../../shared/build-version'
import { useComputer } from '../nodes/useComputer'
import type { Profile } from '../../../shared/contract'
import type { ActivityTab } from '../activity/ActivityView'
import type { SettingsTab } from './SettingsView'
import { hasVoice } from './SpeechSetting'

/** Up to two initials from the person's name. */
function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  return ((parts[0]?.[0] ?? '') + (parts.length > 1 ? parts.at(-1)?.[0] ?? '' : '')).toUpperCase() || 'Y'
}

/** FNV-1a, so the person's colour stays the same for the same name. */
function hue(name: string): number {
  let value = 0x811c9dc5
  for (let i = 0; i < name.length; i += 1) value = Math.imul(value ^ name.charCodeAt(i), 0x01000193)
  return (value >>> 0) % 360
}

/**
 * The person at the bottom of the left column, with the settings menu above it.
 * The menu opens Settings on a section, opens Themes or Health, or runs setup again.
 */
export function UserMenu({ profile, active, onSettings, onRunSetup, onSupport, onDocumentation }: {
  profile: Profile
  active: boolean
  onSettings: (tab: SettingsTab | ActivityTab) => void
  onRunSetup: () => void
  onSupport?: () => void
  onDocumentation?: () => void
}) {
  const computer = useComputer()
  const legacyCommit = buildNumber(computer.version) === undefined ? computer.version : undefined
  const commit = computer.versionCommit ?? legacyCommit
  const shortCommit = commit?.slice(0, 7) ?? 'unknown'
  const version = formatBuildVersion(computer.version)
  const label = computer.updatingTo ? version + ' · Updating' : version
  const title = [version, commit, computer.versionDate, computer.updatingTo && 'Updating to ' + computer.updatingTo, 'Click to copy ' + shortCommit].filter(Boolean).join(' · ')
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
  const h = hue(profile.name)

  return (
    <div className="user-menu" ref={root}>
      {open && (
        <div className="user-pop" role="menu" aria-label="Settings menu">
          <div className="user-pop-title"><Settings aria-hidden="true" />Settings</div>
          <button type="button" role="menuitem" onClick={() => pick(() => onSettings('general'))}><Settings aria-hidden="true" />General</button>
          <button type="button" role="menuitem" onClick={() => pick(() => onSettings('themes'))}><Palette aria-hidden="true" />Themes</button>
          <button type="button" role="menuitem" onClick={() => pick(() => onSettings('models'))}><Cpu aria-hidden="true" />Models</button>
          {hasVoice() && <button type="button" role="menuitem" onClick={() => pick(() => onSettings('voice'))}><Mic aria-hidden="true" />Voice</button>}
          <button type="button" role="menuitem" onClick={() => pick(() => onSettings('devices'))}><Smartphone aria-hidden="true" />Devices</button>
          <button type="button" role="menuitem" onClick={() => pick(() => onSettings('account'))}><UserRound aria-hidden="true" />Account</button>
          <div className="user-pop-line" />
          <button type="button" role="menuitem" onClick={() => pick(onRunSetup)}><Sparkles aria-hidden="true" />Run setup again</button>
          <div className="user-pop-line" />
          <button type="button" role="menuitem" onClick={() => pick(() => onSettings('health'))}><Activity aria-hidden="true" />Health</button>
          {onSupport && <button type="button" role="menuitem" onClick={() => pick(onSupport)}>Support</button>}
          {onDocumentation && <button type="button" role="menuitem" onClick={() => pick(onDocumentation)}>Documentation</button>}
        </div>
      )}
      <button type="button" className="user-row" title={`${profile.name} · Settings`} aria-label={`${profile.name} · Settings`} aria-haspopup="menu" aria-expanded={open} aria-current={active} onClick={() => setOpen(value => !value)}>
        <span className="user-face" style={{ '--tile-hue': h, '--tile-hue-end': (h + 40) % 360 } as CSSProperties} aria-hidden="true">{initials(profile.name)}</span>
        <span className="user-text">
          <span className="user-name" title={profile.name}>{profile.name}</span>
          <span className="user-meta" title="Settings">Settings</span>
        </span>
        <ChevronUp className="user-chevron" aria-hidden="true" />
      </button>
      <button type="button" className="user-version" title={title} aria-label={`${label}. Copy commit`} onClick={() => { void navigator.clipboard.writeText(shortCommit).catch(() => undefined) }}>
        <span className="user-version-full">{label}</span>
        <span className="user-version-short">
          {version}
          {computer.updatingTo && <span className="user-version-updating">Updating</span>}
        </span>
      </button>
    </div>
  )
}
