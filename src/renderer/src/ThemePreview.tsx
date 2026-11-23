import { builtInThemes, cssTokens } from '../public/theme-palette.js'
import type { ReactElement } from 'react'
import type { PortableThemeFile } from '../../shared/themes'
import { useActiveThemeTemplate, useThemeImage } from './theme'

const columns = [['done', null], ['waiting', null, null], ['failed', null]]

export function ThemePreview({ id, theme, mark }: { id?: string; theme?: PortableThemeFile; mark?: ReactElement }) {
  theme ??= id ? builtInThemes[id]?.palette : undefined
  const logo = useThemeImage(theme?.version === 2 ? theme.logo : undefined)
  return (
    <span className="theme-preview" data-theme={id} data-theme-scheme={theme?.scheme}
      style={theme && cssTokens(theme)} aria-hidden="true">
      <span className="theme-preview-rail"><span /><span /><span /></span>
      <span className="theme-preview-topbar"><span className="theme-preview-logo" /></span>
      {logo ? <img className="theme-preview-mark" src={logo} alt="" /> : mark}
      <span className="theme-preview-columns">
        {columns.map((cards, index) => (
          <span className="theme-preview-column" key={index}>
            <span className="theme-preview-heading" />
            {cards.map((state, card) => (
              <span className="theme-preview-task" key={card}>
                {state && <span className="theme-preview-status" data-state={state} />}
                <span className="theme-preview-task-line" />
              </span>
            ))}
          </span>
        ))}
      </span>
      <span className="theme-preview-chat">
        <span className="theme-preview-bubble"><span /></span>
        <span className="theme-preview-button" />
      </span>
    </span>
  )
}

export function NetworkThemeHeader() {
  const header = useActiveThemeTemplate()?.networkHeader
  const logo = useThemeImage(header?.logo)
  if (!header) return null
  return (
    <aside className="network-theme-header" aria-label={header.name}>
      {logo && <img src={logo} alt="" />}
      <div>
        <strong>{header.name}</strong>
        {header.notices.map((notice, index) => <div key={index}>{notice}</div>)}
      </div>
    </aside>
  )
}
