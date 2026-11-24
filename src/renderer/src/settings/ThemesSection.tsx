import { compileThemeTemplate, styleTokens } from '../../public/theme-palette.js'
import { SettingRow, SettingSelect, SettingSwitch } from './SettingControls'
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { CSSProperties } from 'react'
import { Check } from 'lucide-react'
import { ThemeNotices, useActiveTemplate } from '../ThemeBranding'
import { ThemePreview } from '../ThemePreview'
import { themeDraft, ThemeStudio } from './ThemeStudio'
import { ThemeStudioPreview } from './ThemeStudioPreview'
import { networkNotices, themeNotices } from '../../../shared/trademarks'

import { MAX_THEME_TEMPLATE_BYTES, parseThemeTemplateFile } from '../../../shared/theme-template-file'
import { prepareSavedTemplate, useThemeImage } from '../theme'
import type { BuiltInTheme, PortableThemeFile, ProjectTheme, ThemeFile, ThemeScheme, ThemeTemplate } from '../../../shared/themes'
import type { ThemeCatalogueResult } from '../../../shared/contract'

const CATALOGUE_POLL_MS = 300_000

function useThemeCatalogue() {
  const [catalogue, setCatalogue] = useState<ThemeCatalogueResult>()
  const [unavailable, setUnavailable] = useState(false)
  useEffect(() => {
    const bridge = window.runtimeThemeCatalogue
    if (!bridge) return
    let mounted = true
    let timer: ReturnType<typeof setTimeout>
    const refresh = async () => {
      try {
        const result = await bridge.list()
        if (mounted) {
          setCatalogue(result)
          setUnavailable(false)
        }
      } catch {
        if (mounted) setUnavailable(true)
      } finally {
        if (mounted) timer = setTimeout(refresh, CATALOGUE_POLL_MS)
      }
    }
    void refresh()
    return () => {
      mounted = false
      clearTimeout(timer)
    }
  }, [])
  return { catalogue, unavailable }
}

const themeMarks = import.meta.glob<string>('../assets/theme-marks/*.{svg,png}', {
  eager: true, query: '?url', import: 'default',
})

type Appearance = NonNullable<Window['perkosTheme']>
type Form = { kind: 'import'; theme: PortableThemeFile }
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

function readPalette(appearance: Appearance, name: string, scheme: ThemeScheme, preview: Element, fallback?: ThemeFile): ThemeFile {
  const style = getComputedStyle(preview)
  const read = (token: string): string => style.getPropertyValue(token).trim()
    .replace(/var\((--[\w-]+)\)/g, (_, name: string) => read(name))
  const tokens: Record<string, string> = { ...fallback?.tokens }
  for (const token of [...appearance.colorTokens, ...styleTokens]) {
    const value = read(token)
    if (value && value !== 'initial') tokens[token] = appearance.serializeColor(token, value)
  }
  return { name, scheme, version: 1, tokens }
}

function downloadTheme(theme: PortableThemeFile) {
  const text = theme.version === 2 ? JSON.stringify(theme) : JSON.stringify(theme, null, 2) + '\n'
  const file = new Blob([text], { type: 'application/json' })
  const url = URL.createObjectURL(file)
  const link = document.createElement('a')
  link.href = url
  const slug = theme.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  link.download = `${slug || 'theme'}.perkos-theme.json`
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

function NetworkTileLogo({ theme }: { theme: PortableThemeFile | undefined }) {
  const mark = useThemeImage(theme?.version === 2 ? theme.networkHeader?.logo : undefined)
  return mark ? <img className="theme-tile-network-logo" src={mark} alt="" /> : null
}

export function ThemesSection() {
  const appearance = window.perkosTheme
  if (!appearance) return <section className="settings-section"><h3>Themes</h3><p>Theme controls are unavailable.</p></section>
  return <ThemeControls appearance={appearance} />
}

function ThemeControls({ appearance }: { appearance: Appearance }) {
  useSyncExternalStore(subscribeToThemeSettings, getThemeSettingsRevision)
  const { catalogue, unavailable } = useThemeCatalogue()
  const [useProjectThemes, setUseProjectThemes] = useState(appearance.getUseProjectThemes)
  const [focusedTheme, setFocusedTheme] = useState<string>()
  const [filter, setFilter] = useState('')
  const groupId = useId()
  const [openMenu, setOpenMenu] = useState<string>()
  const moreButton = useRef<HTMLButtonElement>(null)
  const activeTemplate = useActiveTemplate()
  const hasNativeAbout = navigator.userAgent.includes('Macintosh') && navigator.userAgent.includes('Electron/')
  const selected = appearance.getPreference()
  const choose = appearance.choose
  const [form, setForm] = useState<Form>()
  const [error, setError] = useState('')
  const [reading, setReading] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const darkDefaults = useRef<HTMLSpanElement>(null)
  const lightDefaults = useRef<HTMLSpanElement>(null)
  const [defaults, setDefaults] = useState<Record<ThemeScheme, ThemeTemplate>>()
  const [studio, setStudio] = useState<{ theme: ThemeTemplate; revision: number; fresh: boolean }>()
  const [studioOpen, setStudioOpen] = useState(true)

  useLayoutEffect(() => {
    if (!appearance.colorTokens?.length) return
    const readDefault = (scheme: ThemeScheme, preview: Element) => {
      const name = 'Untitled theme'
      return themeDraft(readPalette(appearance, name, scheme, preview), name, appearance.pickerColor)
    }
    try {
      setDefaults({
        dark: readDefault('dark', darkDefaults.current!),
        light: readDefault('light', lightDefaults.current!),
      })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'The PerkOS defaults could not be read.')
    }
  }, [appearance])

  const openStudio = (theme: ThemeTemplate, fresh = false): void => {
    setError('')
    setStudio(current => ({ theme, revision: (current?.revision ?? 0) + 1, fresh }))
    setStudioOpen(true)
  }

  const reportError = (reason: unknown): void => {
    setError(reason instanceof Error ? reason.message : 'The theme could not be opened.')
  }

  const importFile = async (file: File): Promise<void> => {
    setError('')
    setReading(true)
    try {
      if (file.size > MAX_THEME_TEMPLATE_BYTES) throw new Error('Theme files must be 544 KiB or smaller.')
      const bytes = new Uint8Array(await file.arrayBuffer())
      let text: string
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      } catch {
        throw new Error('The theme file must be UTF-8.')
      }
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

  const savePublished = async (theme: ThemeTemplate): Promise<void> => {
    setError('')
    setReading(true)
    try {
      await appearance.saveTheme(theme, prepareSavedTemplate)
      setFilter('')
    } catch (reason) {
      reportError(reason)
    } finally {
      setReading(false)
    }
  }

  const submit = (): void => {
    if (!form || reading) return
    try {
      if (form.kind === 'rename') appearance.renameTheme(form.id, form.name)
      else if (form.theme.version === 2) {
        setReading(true)
        setError('')
        void appearance.saveTheme(form.theme, prepareSavedTemplate).then(() => {
          setFilter('')
          cancel()
        }, reportError).finally(() => setReading(false))
        return
      } else appearance.saveTheme(form.theme)
      cancel()
    } catch (reason) {
      reportError(reason)
    }
  }

  const groups: Record<'PerkOS' | 'Dark' | 'Light' | 'Networks' | 'Your themes', [string, BuiltInTheme][]> = {
    PerkOS: [], Dark: [], Light: [], Networks: [], 'Your themes': [],
  }
  const query = filter.toLowerCase()
  const matches = (...terms: string[]) => terms.some(term => term.toLowerCase().includes(query))
  const published = catalogue?.themes.filter(({ theme }) =>
    matches(theme.name, theme.scheme, theme.networkHeader?.name ?? '', 'Networks', 'Published')) ?? []
  let shown = published.length
  for (const entry of Object.entries(appearance.themes)) {
    const [id, { label, scheme, caption }] = entry
    const group = appearance.getCustomTheme(id) ? 'Your themes'
      : id === 'perkos' || id === 'perkos-light' ? 'PerkOS'
      : caption ? 'Networks'
      : scheme === 'dark' ? 'Dark' : 'Light'
    if (!matches(label, group, scheme)) continue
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
    const notices = theme?.version === 2 ? networkNotices(theme.networkHeader)
      : Object.hasOwn(themeNotices, id) ? themeNotices[id] : undefined
    return (
      <div className="theme-entry" key={id} role="group" aria-label={label}>
        <button type="button" className="theme-card" aria-pressed={selected === id} onClick={() => choose(id)}
          aria-label={mark ? `${label} theme` : undefined}
          onFocus={() => setFocusedTheme(id)}
          onBlur={() => setFocusedTheme(undefined)}>
          <ThemePreview id={id} theme={theme}
            mark={markUrl ? <img className="theme-preview-mark" src={markUrl} alt="" /> : undefined} />
          <span className="theme-card-label"><NetworkTileLogo theme={theme} />{label}{selected === id && <Check size={16} aria-hidden="true" />}</span>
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
                    else {
                      const source = theme?.version === 2 ? theme
                        : readPalette(appearance, label, scheme, preview, theme ?? appearance.themes[id]?.palette)
                      openStudio(themeDraft(source, source.name.slice(0, 75) + ' copy', appearance.pickerColor))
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
        {!form && <div className="theme-actions">
          <button type="button" className="ghost" disabled={reading || !defaults} onClick={() => defaults && openStudio(defaults.dark, true)}>New theme</button>
          <button type="button" className="ghost" disabled={reading} onClick={() => fileInput.current?.click()}>Import theme</button>
        </div>}
        <input hidden ref={fileInput} type="file" accept=".perkos-theme.json,application/json" onChange={event => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ''
          if (file) void importFile(file)
        }} />
      </div>
      {error && <p role="alert">{error}</p>}
      {form && (
        <form className="theme-form" onSubmit={event => { event.preventDefault(); submit() }}>
          {form.kind === 'import' ? (
            <>
              <strong>{form.theme.name}</strong>
              {form.theme.version === 2
                ? <ThemeStudioPreview draft={form.theme} network={form.theme.networkHeader}
                    palette={compileThemeTemplate(form.theme)} />
                : <ThemePreview theme={form.theme} />}
            </>
          ) : (
            <label className="field">
              Theme name
              <input required maxLength={80} value={form.name} onChange={event => {
                setForm({ ...form, name: event.target.value })
              }} />
            </label>
          )}
          <div className="theme-actions">
            <button type="submit" className="primary" disabled={reading}>
              {form.kind === 'import' && form.theme.version === 1 ? 'Use' : 'Save'}
            </button>
            <button type="button" className="ghost" disabled={reading} onClick={cancel}>Cancel</button>
          </div>
        </form>
      )}
      <div hidden={Boolean(form)}>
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
        <div className="theme-studio-workspace">
          <div className="theme-studio-panel theme-studio-templates">
            <div className="field">
              <input type="search" aria-label="Filter themes" placeholder="Filter themes" value={filter}
                onChange={event => {
                  setFilter(event.target.value)
                  setOpenMenu(undefined)
                }} />
              <small role="status">Showing {shown} themes</small>
            </div>
            {catalogue?.offlineSince !== undefined && <p role="status">
              Catalogue offline. Showing templates from {new Date(catalogue.offlineSince).toLocaleString()}.
            </p>}
            {unavailable && <p role="status">Could not reach the theme catalogue.</p>}
            {Object.entries(groups).map(([label, themes], index) => (themes.length > 0 || (label === 'Networks' && published.length > 0)) && (
              <section className="theme-group" key={label} aria-labelledby={`${groupId}-${index}`}>
                <h4 id={`${groupId}-${index}`}>{label}</h4>
                <div className="theme-grid">
                  {themes.map(renderTheme)}
                  {label === 'Networks' && published.map(({ id, theme }) => (
                    <div className="theme-entry" key={`published:${id}`} role="group" aria-label={theme.name}>
                      <div className="theme-card">
                        <ThemePreview theme={theme} />
                        <span className="theme-card-label"><NetworkTileLogo theme={theme} />{theme.name}</span>
                      </div>
                      <small className="theme-caption">Published</small>
                      <ThemeNotices notices={networkNotices(theme.networkHeader)} />
                      <div className="theme-actions">
                        <button type="button" className="ghost" disabled={reading}
                          onClick={() => void savePublished(theme)}>Save</button>
                        <button type="button" className="ghost" disabled={reading} onClick={() => {
                          try {
                            openStudio(themeDraft(theme, theme.name.slice(0, 75) + ' copy', appearance.pickerColor))
                          } catch (reason) {
                            reportError(reason)
                          }
                        }}>Duplicate</button>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            ))}
          </div>
          {studioOpen && defaults && <ThemeStudio key={studio?.revision ?? 0} initial={studio?.theme ?? defaults.dark}
            defaults={defaults} fresh={studio?.fresh ?? true} focusName={Boolean(studio)}
            onSave={async theme => {
              setReading(true)
              try {
                await appearance.saveTheme(theme, prepareSavedTemplate)
                setFilter('')
                setStudioOpen(false)
              } finally {
                setReading(false)
              }
            }} onExport={downloadTheme} onCancel={() => setStudioOpen(false)} />}
        </div>
      </div>
      {!hasNativeAbout && (
        <section className="theme-trademarks" aria-labelledby="theme-trademarks-title">
          <h4 id="theme-trademarks-title">Trademarks</h4>
          <ThemeNotices notices={[...new Set([...Object.values(themeNotices).flat(), ...networkNotices(activeTemplate?.networkHeader)])]} />
        </section>
      )}
      <div hidden>
        <span ref={darkDefaults} className="theme-preview" data-theme="perkos" />
        <span ref={lightDefaults} className="theme-preview" data-theme="perkos-light" />
      </div>
    </section>
  )
}
