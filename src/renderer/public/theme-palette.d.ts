import type { BuiltInTheme, ProjectTheme, ThemeFile } from '../../shared/themes'

export const builtInThemes: Readonly<Record<string, BuiltInTheme>>
export function validateProjectTheme(value: unknown): ProjectTheme | null | undefined
export function validateTheme(value: unknown): ThemeFile
export const styleTokens: readonly string[]
export function cssTokens(theme: ThemeFile): Record<string, string>
