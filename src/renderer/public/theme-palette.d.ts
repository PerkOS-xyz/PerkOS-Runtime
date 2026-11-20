import type { ProjectTheme, ThemeFile, ThemeScheme } from '../../shared/themes'

export const builtInThemes: Readonly<Record<string, { label: string; scheme: ThemeScheme }>>
export function validateProjectTheme(value: unknown): ProjectTheme | null | undefined
export function validateTheme(value: unknown): ThemeFile
export function cssTokens(theme: ThemeFile): Record<string, string>
