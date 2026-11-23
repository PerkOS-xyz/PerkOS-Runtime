import type { BuiltInTheme, PortableThemeFile, ProjectTheme, ThemeFile, ThemeTemplate, ThemeTemplateImage, StoredThemeTemplate } from '../../shared/themes'

export const builtInThemes: Readonly<Record<string, BuiltInTheme>>
export function validateProjectTheme(value: unknown): Exclude<ProjectTheme, ThemeTemplate> | null | undefined
export function mapThemeImages(theme: ThemeTemplate, map: (image: ThemeTemplateImage) => string): StoredThemeTemplate
export function mapThemeImages(theme: StoredThemeTemplate, map: (hash: string) => ThemeTemplateImage): ThemeTemplate
export function validateTheme(value: unknown): ThemeFile
export function compileThemeTemplate(template: ThemeTemplate): ThemeFile
export const colorTokens: readonly string[]
export const optionalColorTokens: readonly string[]
export const styleTokens: readonly string[]
export function cssTokens(theme: PortableThemeFile): Record<string, string>
