import type { BuiltInTheme, PortableThemeFile, ProjectTheme, ThemeFile, ThemeTemplate } from '../../shared/themes'

export const builtInThemes: Readonly<Record<string, BuiltInTheme>>
export function validateProjectTheme(value: unknown): ProjectTheme | null | undefined
export function validateTheme(value: unknown): ThemeFile
export function compileThemeTemplate(template: ThemeTemplate): ThemeFile
export const colorTokens: readonly string[]
export const optionalColorTokens: readonly string[]
export const styleTokens: readonly string[]
export function cssTokens(theme: PortableThemeFile): Record<string, string>
