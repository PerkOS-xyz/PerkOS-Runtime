export type ThemeScheme = 'dark' | 'light'
export type ThemeFile = { name: string; scheme: ThemeScheme; version: 1; tokens: Record<string, string> }
export type ThemeTemplateColors = {
  background: string
  surface: string
  text: string
  primary: string
  secondary: string
  success: string
  warning: string
  danger: string
  bar?: string
  gradient?: [string, string] | [string, string, string]
}
export type ThemeTemplateImage = { mime: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/svg+xml'; base64: string }
export type ThemeTemplate = {
  version: 2
  name: string
  scheme: ThemeScheme
  colors: ThemeTemplateColors
  logo?: ThemeTemplateImage
  sparky?: ThemeTemplateImage
  networkHeader?: {
    name: string
    logo: ThemeTemplateImage
    notices: string[]
    source: string
    terms: string
    reviewedAt: string
  }
}
export type PortableThemeFile = ThemeFile | ThemeTemplate
export type BuiltInTheme = { label: string; scheme: ThemeScheme; palette?: ThemeFile; caption?: string; mark?: string }
export type StoredThemeTemplate = Omit<ThemeTemplate, 'logo' | 'sparky' | 'networkHeader'> & {
  logo?: string
  sparky?: string
  networkHeader?: Omit<NonNullable<ThemeTemplate['networkHeader']>, 'logo'> & { logo: string }
}
export type ProjectTheme = string | PortableThemeFile
