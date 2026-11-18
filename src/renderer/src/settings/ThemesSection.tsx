import { useState } from 'react'
import { Check } from 'lucide-react'

type ThemeScheme = 'dark' | 'light'

declare global {
  interface Window {
    perkosTheme?: {
      themes: Readonly<Record<string, { label: string; scheme: ThemeScheme }>>
      getPreference: () => string
      getSystemTheme: (scheme: ThemeScheme) => string
      choose: (id: string) => void
      chooseSystemTheme: (scheme: ThemeScheme, id: string) => void
    }
  }
}

export function ThemesSection() {
  const appearance = window.perkosTheme
  if (!appearance) return <section className="settings-section"><h3>Themes</h3><p>Theme controls are unavailable.</p></section>
  return <ThemeControls appearance={appearance} />
}

function ThemeControls({ appearance }: { appearance: NonNullable<Window['perkosTheme']> }) {
  const [selected, setSelected] = useState(appearance.getPreference)
  const readSystemThemes = () => ({ dark: appearance.getSystemTheme('dark'), light: appearance.getSystemTheme('light') })
  const [systemThemes, setSystemThemes] = useState(readSystemThemes)
  const choose = (id: string): void => {
    appearance.choose(id)
    setSelected(appearance.getPreference())
    setSystemThemes(readSystemThemes())
  }

  return (
    <section className="settings-section" aria-labelledby="themes-title">
      <div className="conn-section-head"><h3 id="themes-title">Themes</h3></div>
      <label className="theme-system">
        <input type="checkbox" checked={selected === 'system'} onChange={event => choose(event.target.checked ? 'system' : document.documentElement.dataset.theme ?? 'ember-night')} />
        <span>
          <strong>Match the system</strong>
          <span>Switch between your dark and light themes when your computer’s appearance changes.</span>
        </span>
      </label>
      <div className="theme-system-pickers">
        {(['dark', 'light'] as const).map(scheme => (
          <label className="field" key={scheme}>
            {scheme === 'dark' ? 'Dark theme' : 'Light theme'}
            <select value={systemThemes[scheme]} onChange={event => {
              appearance.chooseSystemTheme(scheme, event.target.value)
              setSystemThemes(readSystemThemes())
            }}>
              {Object.entries(appearance.themes).filter(([, theme]) => theme.scheme === scheme).map(([id, { label }]) => (
                <option key={id} value={id}>{label}</option>
              ))}
            </select>
          </label>
        ))}
      </div>
      <div className="theme-grid" role="group" aria-label="Built-in themes">
        {Object.entries(appearance.themes).map(([id, { label }]) => (
          <button key={id} type="button" className="theme-card" aria-pressed={selected === id} onClick={() => choose(id)}>
            <span className="theme-preview" data-theme={id} aria-hidden="true">
              <span className="theme-preview-title" />
              <span className="theme-preview-action" />
              <span className="theme-preview-columns">
                {[2, 1, 2, 1].map((cards, index) => (
                  <span className="theme-preview-column" key={index}>
                    <span className="theme-preview-heading" />
                    {Array.from({ length: cards }, (_, card) => <span className="theme-preview-task" key={card} />)}
                  </span>
                ))}
              </span>
            </span>
            <span className="theme-card-label">{label}{selected === id && <Check size={16} aria-hidden="true" />}</span>
          </button>
        ))}
      </div>
    </section>
  )
}
