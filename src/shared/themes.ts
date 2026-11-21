export type ThemeScheme = 'dark' | 'light'
export type ThemeFile = { name: string; scheme: ThemeScheme; version: 1; tokens: Record<string, string> }
export type BuiltInTheme = { label: string; scheme: ThemeScheme; palette?: ThemeFile; caption?: string; mark?: string }
export type ProjectTheme = string | ThemeFile
