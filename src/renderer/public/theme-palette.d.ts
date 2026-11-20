import type { ProjectTheme, ThemeScheme } from '../../shared/themes'

export const builtInThemes: Readonly<Record<string, { label: string; scheme: ThemeScheme }>>
export function validateProjectTheme(value: unknown): ProjectTheme | null | undefined
