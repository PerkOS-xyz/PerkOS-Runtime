import { useState } from 'react'
import { Check } from 'lucide-react'

declare global {
  interface Window {
    perkosTheme: {
      themes: Readonly<Record<string, { label: string; scheme: 'light' | 'dark' }>>
      getPreference: () => string
      choose: (id: string) => void
    }
  }
}

export function ThemesSection() {
  const appearance = window.perkosTheme
  const [selected, setSelected] = useState(appearance.getPreference)
  const choose = (id: string): void => {
    appearance.choose(id)
    setSelected(appearance.getPreference())
  }

  return (
    <section className="settings-section" aria-labelledby="themes-title">
      <div className="conn-section-head"><h3 id="themes-title">Themes</h3></div>
      <label className="theme-system">
        <input type="checkbox" checked={selected === 'system'} onChange={event => choose(event.target.checked ? 'system' : document.documentElement.dataset.theme ?? 'ember-night')} />
        <span>
          <strong>Match the system</strong>
          <span>Use Ember night or Ember day to match your computer’s appearance.</span>
        </span>
      </label>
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
