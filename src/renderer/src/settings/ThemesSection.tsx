import { styleTokens } from '../../public/theme-palette.js'
import { SettingRow, SettingSelect, SettingSwitch } from './SettingControls'
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import type { CSSProperties } from 'react'
import { Check } from 'lucide-react'
import { ThemePreview } from '../ThemePreview'
import { themeNotices } from '../../../shared/trademarks'

import { MAX_THEME_TEMPLATE_BYTES, parseThemeTemplateFile } from '../../../shared/theme-template-file'
import { prepareSavedTemplate } from '../theme'
import type { BuiltInTheme, PortableThemeFile, ProjectTheme, ThemeFile, ThemeScheme, ThemeTemplate } from '../../../shared/themes'

const themeMarks = import.meta.glob<string>('../assets/theme-marks/*.{svg,png}', {
  eager: true, query: '?url', import: 'default',
})

type Appearance = NonNullable<Window['perkosTheme']>
type Form = { kind: 'import'; theme: PortableThemeFile }
  | { kind: 'duplicate'; theme: ThemeFile; original: ThemeFile }
  | { kind: 'rename'; id: string; name: string }

declare global {
  interface Window {
    perkosTheme?: {
      themes: Readonly<Record<string, BuiltInTheme>>
      colorTokens: readonly string[]
      maxBytes: number
      parseTheme: (text: string, bytes: number) => ThemeFile
      cssTokens: (theme: PortableThemeFile) => CSSProperties
      pickerColor: (value: string) => string
      serializeColor: (token: string, value: string) => string
      editColor: (value: string, hex: string) => string
      getRevision: () => number
      getSettingsRevision: () => number
      getCustomTheme: (id: string) => PortableThemeFile | undefined
      getActiveTemplate: () => ThemeTemplate | undefined
      preview: (theme?: ThemeFile) => void
      saveTheme: {
        (theme: ThemeFile): void
        (theme: ThemeTemplate, prepare: typeof prepareSavedTemplate): Promise<void>
      }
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

function subscribeToThemeSettings(listener: () => void): () => void {
  window.addEventListener('perkos:theme-settings-change', listener)
  return () => window.removeEventListener('perkos:theme-settings-change', listener)
}

function getThemeSettingsRevision(): number {
  return window.perkosTheme?.getSettingsRevision() ?? 0
}

export function GlobalThemeSetting() {
  useSyncExternalStore(subscribeToThemeSettings, getThemeSettingsRevision)
  const appearance = window.perkosTheme
  if (!appearance) return null

  return <SettingRow label="Global theme" help="Choose the theme to use across the app.">
    <SettingSelect label="Global theme" value={appearance.getPreference()} onChange={appearance.choose}
      options={[{ value: 'system', label: 'Match the system' },
        ...Object.entries(appearance.themes).map(([value, { label }]) => ({ value, label }))]} />
  </SettingRow>
}

function readPalette(appearance: Appearance, name: string, scheme: ThemeScheme, preview: Element): ThemeFile {
  const style = getComputedStyle(preview)
  const read = (token: string): string => style.getPropertyValue(token).trim()
    .replace(/var\((--[\w-]+)\)/g, (_, name: string) => read(name))
  const tokens: Record<string, string> = {}
  for (const token of [...appearance.colorTokens, ...styleTokens]) {
    const value = read(token)
    if (value && value !== 'initial') tokens[token] = appearance.serializeColor(token, value)
  }
  return { name, scheme, version: 1, tokens }
}

function downloadTheme(theme: PortableThemeFile) {
  const file = new Blob([JSON.stringify(theme, null, 2) + '\n'], { type: 'application/json' })
  const url = URL.createObjectURL(file)
  const link = document.createElement('a')
  link.href = url
  const slug = theme.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  link.download = `${slug || 'theme'}.perkos-theme.json`
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

function ThemeNotices({ notices }: { notices: readonly string[] }) {
  return <div className="theme-notices">{notices.map((notice, index) => <p key={index}>{notice}</p>)}</div>
}

export function ThemesSection() {
  const appearance = window.perkosTheme
  if (!appearance) return <section className="settings-section"><h3>Themes</h3><p>Theme controls are unavailable.</p></section>
  return <ThemeControls appearance={appearance} />
}

function ThemeControls({ appearance }: { appearance: Appearance }) {
  useSyncExternalStore(subscribeToThemeSettings, getThemeSettingsRevision)
  const [useProjectThemes, setUseProjectThemes] = useState(appearance.getUseProjectThemes)
  const [focusedTheme, setFocusedTheme] = useState<string>()
  const [filter, setFilter] = useState('')
  const groupId = useId()
  const [openMenu, setOpenMenu] = useState<string>()
  const moreButton = useRef<HTMLButtonElement>(null)
  const hasNativeAbout = navigator.userAgent.includes('Macintosh') && navigator.userAgent.includes('Electron/')
  const selected = appearance.getPreference()
  const choose = appearance.choose
  const [form, setForm] = useState<Form>()
  const [error, setError] = useState('')
  const [reading, setReading] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const editing = form?.kind === 'duplicate'

  useEffect(() => {
    if (editing) return () => appearance.preview()
  }, [appearance, editing])

  const reportError = (reason: unknown): void => {
    setError(reason instanceof Error ? reason.message : 'The theme could not be opened.')
  }

  const importFile = async (file: File): Promise<void> => {
    setError('')
    setReading(true)
    try {
      if (file.size > MAX_THEME_TEMPLATE_BYTES) throw new Error('Theme files must be 544 KiB or smaller.')
      const bytes = new Uint8Array(await file.arrayBuffer())
      const text = new TextDecoder().decode(bytes)
      let version: unknown
      try { version = JSON.parse(text)?.version } catch { /* The legacy parser reports the file error. */ }
      const theme = version === 2 ? await parseThemeTemplateFile(bytes) : appearance.parseTheme(text, file.size)
      setForm({ kind: 'import', theme })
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
      else if (form.theme.version === 2) {
        setReading(true)
        void appearance.saveTheme(form.theme, prepareSavedTemplate).then(cancel, reportError).finally(() => setReading(false))
        return
      } else appearance.saveTheme(form.theme)
      cancel()
    } catch (reason) {
      reportError(reason)
    }
  }

  const edit = (theme: ThemeFile, original: ThemeFile): void => {
    appearance.preview(theme)
    setForm({ kind: 'duplicate', theme, original })
  }

  const groups: Record<'PerkOS' | 'Dark' | 'Light' | 'Networks' | 'Your themes', [string, BuiltInTheme][]> = {
    PerkOS: [], Dark: [], Light: [], Networks: [], 'Your themes': [],
  }
  const query = filter.toLowerCase()
  let shown = 0
  for (const entry of Object.entries(appearance.themes)) {
    const [id, { label, scheme, caption }] = entry
    const group = appearance.getCustomTheme(id) ? 'Your themes'
      : id === 'perkos' || id === 'perkos-light' ? 'PerkOS'
      : caption ? 'Networks'
      : scheme === 'dark' ? 'Dark' : 'Light'
    if (!label.toLowerCase().includes(query) && !group.toLowerCase().includes(query) && !scheme.includes(query)) continue
    shown += 1
    groups[group].push(entry)
  }

  const closeMenu = (): void => {
    moreButton.current?.focus()
    setOpenMenu(undefined)
  }

  const renderTheme = ([id, { label, scheme, caption, mark }]: [string, BuiltInTheme]) => {
    const theme = appearance.getCustomTheme(id)
    const markUrl = mark && themeMarks[`../assets/theme-marks/${mark}`]
    const notices = Object.hasOwn(themeNotices, id) ? themeNotices[id] : undefined
    return (
      <div className="theme-entry" key={id} role="group" aria-label={label}>
        <button type="button" className="theme-card" aria-pressed={selected === id} onClick={() => choose(id)}
          aria-label={mark ? `${label} theme` : undefined}
          onFocus={() => setFocusedTheme(id)}
          onBlur={() => setFocusedTheme(undefined)}>
          <ThemePreview id={id} theme={theme}
            mark={markUrl ? <img className="theme-preview-mark" src={markUrl} alt="" /> : undefined} />
          <span className="theme-card-label">{label}{selected === id && <Check size={16} aria-hidden="true" />}</span>
        </button>
        {notices?.length && (selected === id || focusedTheme === id) ? <ThemeNotices notices={notices} /> : null}
        {caption && <small className="theme-caption">{caption}</small>}
        <div className="theme-more" onBlur={event => {
          if (!event.currentTarget.contains(event.relatedTarget)) setOpenMenu(current => current === id ? undefined : current)
        }} onKeyDown={event => {
          if (event.key !== 'Escape' || openMenu !== id) return
          event.stopPropagation()
          closeMenu()
        }}>
          <button ref={openMenu === id ? moreButton : undefined} type="button" className="ghost theme-more-toggle"
            aria-label={`More actions for ${label}`} aria-expanded={openMenu === id}
            onClick={event => {
              event.currentTarget.focus()
              setOpenMenu(openMenu === id ? undefined : id)
            }}>More</button>
          {openMenu === id && (
            <div className="theme-more-actions">
              {(['Export', 'Duplicate'] as const).map(action => (
                <button key={action} type="button" className="ghost" disabled={reading} onClick={event => {
                  closeMenu()
                  setError('')
                  try {
                    const preview = event.currentTarget.closest('.theme-entry')!.querySelector('.theme-preview')!
                    if (action === 'Export') downloadTheme(theme ?? readPalette(appearance, label, scheme, preview))
                    else if (theme?.version === 2) setForm({
                      kind: 'import', theme: { ...theme, name: `${theme.name.slice(0, 75)} copy` },
                    })
                    else {
                      const source = readPalette(appearance, label, scheme, preview)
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
                  closeMenu()
                  setError('')
                  setForm({ kind: 'rename', id, name: theme.name })
                }}>Rename</button>
                <button type="button" className="ghost" onClick={() => {
                  closeMenu()
                  setError('')
                  try {
                    appearance.deleteTheme(id)
                  } catch (reason) {
                    reportError(reason)
                  }
                }}>Delete</button>
              </>}
            </div>
          )}
        </div>
      </div>
    )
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
              <ThemePreview theme={form.theme} />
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
            <button type="submit" className="primary" disabled={reading}>{form.kind === 'import' ? 'Use' : 'Save'}</button>
            {form.kind === 'duplicate' && <button type="button" className="ghost" onClick={() => {
              const theme = { ...form.theme, tokens: form.original.tokens }
              appearance.preview({ ...theme, name: form.original.name })
              setForm({ ...form, theme })
            }}>Reset</button>}
            <button type="button" className="ghost" disabled={reading} onClick={cancel}>Cancel</button>
          </div>
        </form>
      ) : (
        <>
          <div className="setting-stack theme-system-settings">
            <SettingRow label="Use project themes" help="Apply each project’s theme while viewing it.">
              <SettingSwitch label="Use project themes" checked={useProjectThemes} onChange={on => {
                setUseProjectThemes(on)
                appearance.setUseProjectThemes(on)
              }} />
            </SettingRow>
            <SettingRow label="Match the system" help="Switch between your dark and light themes when your computer’s appearance changes.">
              <SettingSwitch label="Match the system" checked={selected === 'system'}
                onChange={on => choose(on ? 'system' : document.documentElement.dataset.theme ?? 'ember-night')} />
            </SettingRow>
            {(['dark', 'light'] as const).map(scheme => {
              const label = scheme === 'dark' ? 'Dark theme' : 'Light theme'
              return <SettingRow key={scheme} label={label} help={`Use this theme in ${scheme} mode when matching the system.`}>
                <SettingSelect label={label} value={appearance.getSystemTheme(scheme)} onChange={id => appearance.chooseSystemTheme(scheme, id)}
                  options={Object.entries(appearance.themes).filter(([, theme]) => theme.scheme === scheme)
                  .map(([value, theme]) => ({ value, label: theme.label }))} />
              </SettingRow>
            })}
          </div>
          <div className="field">
            <input type="search" aria-label="Filter themes" placeholder="Filter themes" value={filter}
              onChange={event => {
                setFilter(event.target.value)
                setOpenMenu(undefined)
              }} />
            <small role="status">Showing {shown} themes</small>
          </div>
          {Object.entries(groups).map(([label, themes], index) => themes.length > 0 && (
            <section className="theme-group" key={label} aria-labelledby={`${groupId}-${index}`}>
              <h4 id={`${groupId}-${index}`}>{label}</h4>
              <div className="theme-grid">{themes.map(renderTheme)}</div>
            </section>
          ))}
        </>
      )}
      {!hasNativeAbout && (
        <section className="theme-trademarks" aria-labelledby="theme-trademarks-title">
          <h4 id="theme-trademarks-title">Trademarks</h4>
          <ThemeNotices notices={Object.values(themeNotices).flat()} />
        </section>
      )}
    </section>
  )
}
