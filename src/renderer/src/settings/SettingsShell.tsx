import { Activity, ChartColumn, Cpu, List, Mic, Monitor, Palette, Search, Settings, Smartphone, UserRound } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { hasVoice } from './SpeechSetting'

const SECTIONS = [
  { id: 'general', label: 'General', Icon: Settings },
  { id: 'computer', label: 'This computer', Icon: Monitor },
  { id: 'models', label: 'Models', Icon: Cpu },
  { id: 'voice', label: 'Voice', Icon: Mic },
  { id: 'devices', label: 'Devices', Icon: Smartphone },
  { id: 'themes', label: 'Themes', Icon: Palette },
  { id: 'account', label: 'Account', Icon: UserRound },
  { id: 'usage', label: 'Usage', Icon: ChartColumn },
  { id: 'health', label: 'Health', Icon: Activity },
  { id: 'logs', label: 'Logs', Icon: List },
] as const

export type SettingsTab = typeof SECTIONS[number]['id']
export type SettingEntry = { names: readonly string[]; content: ReactNode }

export function SettingsShell({ tab, onTab, entries, summary, voice = hasVoice(), shot = false }: {
  tab: SettingsTab; onTab: (tab: SettingsTab) => void; entries: Partial<Record<SettingsTab, SettingEntry[]>>
  summary?: string; voice?: boolean; shot?: boolean
}) {
  const [search, setSearch] = useState('')
  const term = search.trim().toLocaleLowerCase()
  const sections = SECTIONS.filter(section => section.id !== 'voice' || voice)
  const heading = useRef<HTMLHeadingElement>(null)
  const focusSetting = useRef<string>(undefined)
  const body = useRef<HTMLDivElement>(null)
  const active = sections.find(section => section.id === tab)
  const matches = term ? sections.flatMap(section => {
    const names = [...new Set([section.label, ...(entries[section.id] ?? []).flatMap(entry => entry.names)])]
      .filter(name => name.toLocaleLowerCase().includes(term))
    return names.map(name => ({ section, name }))
  }) : []
  useEffect(() => {
    const name = focusSetting.current
    if (term || !name) return
    focusSetting.current = undefined
    const controls = body.current?.querySelectorAll<HTMLElement>('button, label[for]')
    const match = Array.from(controls ?? []).find(control => (control.getAttribute('aria-label') ?? control.textContent) === name)
    const target = match instanceof HTMLLabelElement ? match.control : match
    if (target?.matches(':enabled')) target.focus()
    else heading.current?.focus()
  }, [tab, term])
  const openSection = (section: SettingsTab, name: string) => {
    focusSetting.current = name
    setSearch('')
    onTab(section)
  }

  return <main className="stage settings" data-shot-ready={shot || undefined}>
    <header className="stage-head">
      <span className="head-tile"><Settings aria-hidden="true" /></span>
      <div><h1>Settings</h1>{summary && <div className="source">{summary}</div>}</div>
    </header>
    <div className="settings-layout">
      <aside className="settings-rail">
        <label className="settings-search">
          <Search aria-hidden="true" />
          <input type="search" aria-label="Search settings" placeholder="Search settings" value={search} onChange={event => setSearch(event.target.value)} />
        </label>
        <nav aria-label="Settings sections">
          {sections.map(({ id, label, Icon }) => <button key={id} type="button" className="settings-tab"
            data-utility={id === 'usage' || undefined} aria-current={!term && tab === id} onClick={() => { setSearch(''); onTab(id) }}>
            <Icon aria-hidden="true" />{label}
          </button>)}
        </nav>
      </aside>
      <div className="settings-body" ref={body}>
        <h2 ref={heading} tabIndex={-1}>{term ? 'Search results' : active?.label}</h2>
        {term ? (
          matches.length === 0 ? <p role="status">No settings found.</p> :
            <ul className="settings-results">
              {matches.map(({ section, name }) => <li key={section.id + ':' + name}>
                <button type="button" className="ghost" onClick={() => openSection(section.id, name)}>
                  <strong>{name}</strong>{name !== section.label && <span>{section.label}</span>}
                </button>
              </li>)}
            </ul>
        ) : (entries[tab] ?? []).map(entry => <div key={entry.names[0]}>{entry.content}</div>)}
      </div>
    </div>
  </main>
}
