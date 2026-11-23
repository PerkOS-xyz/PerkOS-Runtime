import { useId, useMemo, useState } from 'react'
import { compileThemeTemplate } from '../../public/theme-palette.js'
import type { PortableThemeFile, ThemeScheme, ThemeTemplate, ThemeTemplateColors } from '../../../shared/themes'
import { ThemeStudioPreview } from './ThemeStudioPreview'

const roles = {
  background: ['Background', '--bg-rgb'],
  surface: ['Surface', '--surface-rgb'],
  text: ['Text', '--text'],
  primary: ['Primary', '--ember-rgb'],
  secondary: ['Secondary', '--ember-soft-rgb'],
  success: ['Success', '--ok-rgb'],
  warning: ['Warning', '--warn-rgb'],
  danger: ['Danger', '--danger-rgb'],
} as const
type ColorRole = keyof typeof roles
const colorRoles = Object.keys(roles) as ColorRole[]

export function themeDraft(source: PortableThemeFile, name: string, pickerColor: (value: string) => string): ThemeTemplate {
  const hex = (value: string) => pickerColor(value).toUpperCase()
  if (source.version === 2) {
    const colors = { ...source.colors }
    for (const role of colorRoles) colors[role] = hex(colors[role])
    if (colors.bar) colors.bar = hex(colors.bar)
    const stops = colors.gradient
    if (stops) colors.gradient = stops.length === 2
      ? [hex(stops[0]), hex(stops[1])]
      : [hex(stops[0]), hex(stops[1]), hex(stops[2])]
    return { ...source, colors, name }
  }

  const { scheme, tokens } = source
  const readColor = (role: ColorRole) => {
    const value = (role === 'primary' ? tokens['--accent-fill'] : undefined) ?? tokens[roles[role][1]]
    if (!value) throw new Error('The palette is missing ' + roles[role][0] + '.')
    return hex(value)
  }
  const colors: ThemeTemplateColors = {
    background: readColor('background'), surface: readColor('surface'), text: readColor('text'),
    primary: readColor('primary'), secondary: readColor('secondary'),
    success: readColor('success'), warning: readColor('warning'), danger: readColor('danger'),
  }
  const bar = tokens['--bar-fill']
  if (bar) colors.bar = hex(bar)
  const stops = tokens['--brand-gradient']?.match(/#[\da-f]+/gi)?.map(hex)
  const [first, middle, last] = stops ?? []
  if (first && middle) colors.gradient = last ? [first, middle, last] : [first, middle]
  const start = tokens['--logo-start-rgb']
  const end = tokens['--logo-end-rgb']
  if (!colors.gradient && start && end && (start !== end || hex(start) !== colors.primary)) {
    colors.gradient = [hex(start), hex(end)]
  }
  return { version: 2, name, scheme, colors }
}

function Swatch({ label, color, onChange, issue }: {
  label: string; color: string; onChange: (color: string) => void; issue?: string
}) {
  const issueId = useId()
  return <div className="theme-studio-swatch">
    <label className="field">
      {label}
      <span>
        <input type="color" value={color} onChange={event => onChange(event.target.value.toUpperCase())}
          aria-invalid={issue ? true : undefined} aria-describedby={issue ? issueId : undefined} />
        <code aria-hidden="true">{color}</code>
      </span>
    </label>
    {issue && <small id={issueId} className="theme-studio-issue">{issue}</small>}
  </div>
}

function contrastIssue(message: string, role: ColorRole | 'bar'): string | undefined {
  const textPair = /^Text needs 4\.5:1 contrast on (.*)\.$/.exec(message)
  const pair = textPair?.[1]?.split(', ').find(fill => fill.startsWith(role + ' ('))
  if (pair) return 'Text on ' + pair + '. Use at least 4.5:1.'
  if (textPair) return role === 'text' ? message : undefined
  const prefix = role === 'secondary' ? /^(Secondary|Focus outline)\b/
    : role === 'text' ? /^(Text|Muted text|Muted hover text)\b/
      : new RegExp('^' + role + '\\b', 'i')
  return prefix.test(message) ? message : undefined
}

export function ThemeStudio({ initial, defaults, fresh, focusName, onSave, onExport, onCancel }: {
  initial: ThemeTemplate
  defaults: Record<ThemeScheme, ThemeTemplate>
  fresh: boolean
  focusName: boolean
  onSave: (theme: ThemeTemplate) => Promise<void>
  onExport: (theme: ThemeTemplate) => void
  onCancel: () => void
}) {
  const [draft, setDraft] = useState(initial)
  const [edited, setEdited] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const headingId = useId()
  const { colors, scheme } = draft
  const result = useMemo(() => {
    try {
      // Palette validation is independent of the editable name.
      return { palette: compileThemeTemplate({ version: 2, name: 'Preview', scheme, colors }), issue: '' }
    } catch (error) {
      return { issue: error instanceof Error ? error.message : String(error) }
    }
  }, [colors, scheme])
  const name = draft.name.trim()
  const valid = Boolean(result.palette && name)
  const stops = colors.gradient
  const changeColors = (patch: Partial<ThemeTemplateColors>) => {
    setEdited(true)
    setSaveError('')
    setDraft({ ...draft, colors: { ...colors, ...patch } })
  }
  const changeStop = (index: number, color: string) => {
    if (!stops) return
    const gradient = [...stops] as typeof stops
    gradient[index] = color
    changeColors({ gradient })
  }
  return <>
    <form className="theme-studio-panel theme-studio-editor" aria-labelledby={headingId} onSubmit={async event => {
      event.preventDefault()
      if (!valid || saving) return
      setSaving(true)
      setSaveError('')
      try {
        await onSave({ ...draft, name })
      } catch (error) {
        setSaveError(error instanceof Error ? error.message : 'The theme could not be saved.')
        setSaving(false)
      }
    }}>
      <h4 id={headingId}>Theme Studio</h4>
      <fieldset disabled={saving}>
        <div className="theme-studio-fields">
          <label className="field">Theme name
            <input required maxLength={80} autoFocus={focusName} value={draft.name}
              onChange={event => setDraft({ ...draft, name: event.target.value })} />
          </label>
          <label className="field">Scheme
            <select value={scheme} onChange={event => {
              const scheme = event.target.value as ThemeScheme
              setDraft({ ...draft, scheme, colors: fresh && !edited ? defaults[scheme].colors : colors })
            }}>
              <option value="dark">Dark</option>
              <option value="light">Light</option>
            </select>
          </label>
        </div>
      </fieldset>
      <fieldset disabled={saving}>
        <legend>Colors</legend>
        <div className="theme-studio-fields">
          {colorRoles.map(role => <Swatch key={role} label={roles[role][0]} color={colors[role]}
            onChange={color => changeColors({ [role]: color })}
            issue={contrastIssue(result.issue, role)} />)}
        </div>
      </fieldset>
      <fieldset disabled={saving}>
        <legend>Branding</legend>
        <label className="theme-studio-toggle">
          <input type="checkbox" checked={!!colors.bar}
            onChange={event => changeColors({ bar: event.target.checked ? colors.surface : undefined })} /> Custom bar color
        </label>
        {colors.bar && <Swatch label="Bar color" color={colors.bar} onChange={bar => changeColors({ bar })}
          issue={contrastIssue(result.issue, 'bar')} />}
        <label className="theme-studio-toggle">
          <input type="checkbox" checked={!!stops}
            onChange={event => changeColors({ gradient: event.target.checked ? [colors.primary, colors.secondary] : undefined })} /> Brand gradient
        </label>
        {stops && <>
          <div className="theme-studio-fields">
            <Swatch label="Gradient start" color={stops[0]} onChange={color => changeStop(0, color)} />
            <Swatch label="Gradient end" color={stops[stops.length - 1]!} onChange={color => changeStop(stops.length - 1, color)} />
          </div>
          <label className="theme-studio-toggle">
            <input type="checkbox" checked={stops.length === 3} onChange={event => {
              const end = stops[stops.length - 1]!
              changeColors({ gradient: event.target.checked ? [stops[0], colors.secondary, end] : [stops[0], end] })
            }} /> Third stop
          </label>
          {stops.length === 3 && <Swatch label="Gradient middle" color={stops[1]} onChange={color => changeStop(1, color)} />}
        </>}
      </fieldset>
      <p aria-live="polite" className={result.issue ? 'theme-studio-issue' : undefined}>
        {result.issue || 'Preview contrast passes.'}
      </p>
      {saveError && <p role="alert">{saveError}</p>}
      <div className="theme-actions">
        <button type="submit" className="primary" disabled={!valid || saving}>Save as local theme</button>
        <button type="button" className="ghost" disabled={!valid || saving}
          onClick={() => onExport({ ...draft, name })}>Export theme</button>
        <button type="button" className="ghost" disabled={saving} onClick={() => {
          setDraft(initial)
          setEdited(false)
          setSaveError('')
        }}>Reset</button>
        <button type="button" className="ghost" disabled={saving} onClick={onCancel}>Cancel</button>
      </div>
    </form>
    <ThemeStudioPreview draft={draft} palette={result.palette} />
  </>
}
