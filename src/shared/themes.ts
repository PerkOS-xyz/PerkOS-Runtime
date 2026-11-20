export type ThemeScheme = 'dark' | 'light'
export type ThemeFile = { name: string; scheme: ThemeScheme; version: 1; tokens: Record<string, string> }
export type ProjectTheme = string | ThemeFile
