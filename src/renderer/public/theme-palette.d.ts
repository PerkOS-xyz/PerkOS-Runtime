import type { ProjectTheme, ThemeFile } from '../../shared/themes'

export function validateProjectTheme(value: unknown): ProjectTheme | null | undefined
export function validateTheme(value: unknown): ThemeFile
export function cssTokens(theme: ThemeFile): Record<string, string>
