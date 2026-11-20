import { useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { Check } from 'lucide-react'

import type { ProjectTheme, ThemeFile, ThemeScheme } from '../../../shared/themes'
type Appearance = NonNullable<Window['perkosTheme']>
type Form = { kind: 'import'; theme: ThemeFile }
  | { kind: 'duplicate'; theme: ThemeFile; original: ThemeFile }
  | { kind: 'rename'; id: string; name: string }

declare global {
  interface Window {
    perkosTheme?: {
      themes: Readonly<Record<string, { label: string; scheme: ThemeScheme }>>
      colorTokens: readonly string[]
      maxBytes: number
      parseTheme: (text: string, bytes: number) => ThemeFile
      cssTokens: (theme: ThemeFile) => CSSProperties
      pickerColor: (value: string) => string
      serializeColor: (token: string, value: string) => string
      editColor: (value: string, hex: string) => string
      getRevision: () => number
      getCustomTheme: (id: string) => ThemeFile | undefined
      preview: (theme?: ThemeFile) => void
      saveTheme: (theme: ThemeFile) => void
      renameTheme: (id: string, name: string) => void
      deleteTheme: (id: string) => void
      getPreference: () => string
      getUseProjectThemes: () => boolean
      setUseProjectThemes: (enabled: boolean) => void
      setProjectTheme: (theme?: ProjectTheme, animate?: boolean) => void
      getSystemTheme: (scheme: ThemeScheme) => string
      choose: (id: string) => void
      chooseSystemTheme: (scheme: ThemeScheme, id: string) => void
    }
  }
}

function readPalette(appearance: Appearance, name: string, scheme: ThemeScheme, preview: Element): ThemeFile {
  const style = getComputedStyle(preview)
  const read = (token: string): string => style.getPropertyValue(token).trim()
    .replace(/var\((--[\w-]+)\)/g, (_, name: string) => read(name))
  const tokens: Record<string, string> = {}
  for (const token of [...appearance.colorTokens, '--radius', '--font-display', '--font-mono']) {
    tokens[token] = appearance.serializeColor(token, read(token))
  }
  return { name, scheme, version: 1, tokens }
}

function downloadTheme(theme: ThemeFile) {
  const file = new Blob([JSON.stringify(theme, null, 2) + '\n'], { type: 'application/json' })
  const url = URL.createObjectURL(file)
  const link = document.createElement('a')
  link.href = url
  const slug = theme.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  link.download = `${slug || 'theme'}.perkos-theme.json`
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

function ThemePreview({ id, theme, appearance }: { id?: string; theme?: ThemeFile; appearance: Appearance }) {
  return (
    <span className="theme-preview" data-theme={id} data-theme-scheme={theme?.scheme}
      style={theme && appearance.cssTokens(theme)} aria-hidden="true">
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
  )
}

export function ThemesSection() {
  const appearance = window.perkosTheme
  if (!appearance) return <section className="settings-section"><h3>Themes</h3><p>Theme controls are unavailable.</p></section>
  return <ThemeControls appearance={appearance} />
}

function ThemeControls({ appearance }: { appearance: Appearance }) {
  const [useProjectThemes, setUseProjectThemes] = useState(appearance.getUseProjectThemes)
  const [selected, setSelected] = useState(appearance.getPreference)
  const readSystemThemes = () => ({ dark: appearance.getSystemTheme('dark'), light: appearance.getSystemTheme('light') })
  const [systemThemes, setSystemThemes] = useState(readSystemThemes)
  const [form, setForm] = useState<Form>()
  const [error, setError] = useState('')
  const [reading, setReading] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const editing = form?.kind === 'duplicate'

  useEffect(() => {
    if (editing) return () => appearance.preview()
  }, [appearance, editing])

  const refresh = (): void => {
    setSelected(appearance.getPreference())
    setSystemThemes(readSystemThemes())
  }

  const choose = (id: string): void => {
    appearance.choose(id)
    refresh()
  }

  const reportError = (reason: unknown): void => {
    setError(reason instanceof Error ? reason.message : 'The theme could not be opened.')
  }

  const importFile = async (file: File): Promise<void> => {
    setError('')
    setReading(true)
    try {
      const text = file.size <= appearance.maxBytes ? await file.text() : ''
      setForm({ kind: 'import', theme: appearance.parseTheme(text, file.size) })
    } catch (reason) {
      reportError(reason)
    } finally {
      setReading(false)
    }
  }

  const cancel = (): void => {
    setError('')
    setForm(undefined)
  }

  const submit = (): void => {
    if (!form) return
    try {
      if (form.kind === 'rename') appearance.renameTheme(form.id, form.name)
      else appearance.saveTheme(form.theme)
      refresh()
      cancel()
    } catch (reason) {
      reportError(reason)
    }
  }

  const edit = (theme: ThemeFile, original: ThemeFile): void => {
    appearance.preview(theme)
    setForm({ kind: 'duplicate', theme, original })
  }

  return (
    <section className="settings-section" aria-labelledby="themes-title">
      <div className="conn-section-head">
        <h3 id="themes-title">Themes</h3>
        {!form && <button type="button" className="ghost" disabled={reading} onClick={() => fileInput.current?.click()}>Import theme</button>}
        <input hidden ref={fileInput} type="file" accept=".perkos-theme.json,application/json" onChange={event => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ''
          if (file) void importFile(file)
        }} />
      </div>
      {error && <p role="alert">{error}</p>}
      {form ? (
        <form className="theme-form" onSubmit={event => { event.preventDefault(); submit() }}>
          {form.kind === 'import' ? (
            <>
              <strong>{form.theme.name}</strong>
              <ThemePreview theme={form.theme} appearance={appearance} />
            </>
          ) : (
            <label className="field">
              Theme name
              <input required maxLength={80} value={form.kind === 'rename' ? form.name : form.theme.name} onChange={event => {
                const name = event.target.value
                setForm(form.kind === 'rename' ? { ...form, name } : { ...form, theme: { ...form.theme, name } })
              }} />
            </label>
          )}
          {form.kind === 'duplicate' && (
            <div className="theme-colors">
              {appearance.colorTokens.map(token => {
                const color = form.theme.tokens[token]
                if (color === undefined) return null
                return (
                  <label key={token} className="theme-color">
                    <input type="color" value={appearance.pickerColor(color)} onChange={event => {
                      const value = appearance.editColor(color, event.target.value)
                      const theme = { ...form.theme, tokens: { ...form.theme.tokens, [token]: value } }
                      // Keep the editable name separate from palette validation until Save.
                      appearance.preview({ ...theme, name: form.original.name })
                      setForm({ ...form, theme })
                    }} />
                    {token.slice(2)}
                  </label>
                )
              })}
            </div>
          )}
          <div className="theme-actions">
            <button type="submit" className="primary">{form.kind === 'import' ? 'Use' : 'Save'}</button>
            {form.kind === 'duplicate' && <button type="button" className="ghost" onClick={() => {
              const theme = { ...form.theme, tokens: form.original.tokens }
              appearance.preview({ ...theme, name: form.original.name })
              setForm({ ...form, theme })
            }}>Reset</button>}
            <button type="button" className="ghost" onClick={cancel}>Cancel</button>
          </div>
        </form>
      ) : (
        <>
          <label className="theme-system">
            <input type="checkbox" role="switch" checked={useProjectThemes} onChange={event => {
              setUseProjectThemes(event.target.checked)
              appearance.setUseProjectThemes(event.target.checked)
            }} />
            <span><strong>Use project themes</strong></span>
          </label>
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
                  refresh()
                }}>
                  {Object.entries(appearance.themes).filter(([, theme]) => theme.scheme === scheme).map(([id, { label }]) => (
                    <option key={id} value={id}>{label}</option>
                  ))}
                </select>
              </label>
            ))}
          </div>
          <div className="theme-grid" role="group" aria-label="Themes">
            {Object.entries(appearance.themes).map(([id, { label, scheme }]) => {
              const theme = appearance.getCustomTheme(id)
              return (
                <div className="theme-entry" key={id} role="group" aria-label={label}>
                  <button type="button" className="theme-card" aria-pressed={selected === id} onClick={() => choose(id)}>
                    <ThemePreview id={id} theme={theme} appearance={appearance} />
                    <span className="theme-card-label">{label}{selected === id && <Check size={16} aria-hidden="true" />}</span>
                  </button>
                  <div className="theme-actions">
                    {(['Export', 'Duplicate'] as const).map(action => (
                      <button key={action} type="button" className="ghost" disabled={reading} onClick={event => {
                        setError('')
                        try {
                          const preview = event.currentTarget.closest('.theme-entry')!.querySelector('.theme-preview')!
                          const source = action === 'Export' && theme ? theme : readPalette(appearance, label, scheme, preview)
                          if (action === 'Export') downloadTheme(source)
                          else {
                            const copy = { ...source, name: `${source.name.slice(0, 75)} copy` }
                            edit(copy, copy)
                          }
                        } catch (reason) {
                          reportError(reason)
                        }
                      }}>{action}</button>
                    ))}
                    {theme && <>
                      <button type="button" className="ghost" disabled={reading} onClick={() => {
                        setError('')
                        setForm({ kind: 'rename', id, name: theme.name })
                      }}>Rename</button>
                      <button type="button" className="ghost" onClick={() => {
                        setError('')
                        try {
                          appearance.deleteTheme(id)
                          refresh()
                        } catch (reason) {
                          reportError(reason)
                        }
                      }}>Delete</button>
                    </>}
                  </div>
                </div>
              )
            })}
          </div>
        </>
      )}
    </section>
  )
}
