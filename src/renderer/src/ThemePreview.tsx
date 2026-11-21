import { builtInThemes, cssTokens } from '../public/theme-palette.js'
import type { ReactElement } from 'react'
import type { ThemeFile } from '../../shared/themes'

export function ThemePreview({ id, theme, mark }: { id?: string; theme?: ThemeFile; mark?: ReactElement }) {
  theme ??= id ? builtInThemes[id]?.palette : undefined
  return (
    <span className="theme-preview" data-theme={id} data-theme-scheme={theme?.scheme}
      style={theme && cssTokens(theme)} aria-hidden="true">
      <span className="theme-preview-title" />
      {mark ?? <span className="theme-preview-action" />}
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
