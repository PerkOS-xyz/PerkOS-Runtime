import { compileThemeTemplate, validateTheme } from '../renderer/public/theme-palette.js'
import { prepareThemeTemplateImage, validateThemeTemplateImage } from './theme-template-images'
import type { ThemeImageDecoder } from './theme-template-images'
import type { PortableThemeFile, ThemeTemplate, ThemeTemplateImage } from './themes'

export const MAX_THEME_TEMPLATE_BYTES = 544 * 1024
const MAX_LEGACY_THEME_BYTES = 32 * 1024

function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(field + ' must be an object.')
  }
  return value as Record<string, unknown>
}

function requiredText(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(field + ' must be non-empty text.')
  return value.trim()
}

export async function parseThemeTemplateFile(
  input: string | Uint8Array,
  decode?: ThemeImageDecoder,
): Promise<PortableThemeFile> {
  const tooLarge = 'Theme files must be 544 KiB or smaller.'
  if (input.length > MAX_THEME_TEMPLATE_BYTES) throw new Error(tooLarge)
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input
  if (bytes.byteLength > MAX_THEME_TEMPLATE_BYTES) throw new Error(tooLarge)
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new Error('The theme file must be UTF-8.')
  }
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw new Error('The theme file is not valid JSON.')
  }
  const file = record(data, 'Theme file')
  if (file.version === 1) {
    if (bytes.byteLength > MAX_LEGACY_THEME_BYTES) throw new Error('Version 1 theme files must be 32 KiB or smaller.')
    return validateTheme(file)
  }
  const template = readThemeTemplate(file)
  const images = [['Logo', template.logo], ['Sparky', template.sparky], ['Network header logo', template.networkHeader?.logo]] as const
  for (const [field, image] of images) {
    if (image === undefined) continue
    try {
      await validateThemeTemplateImage(image, decode)
    } catch (error) {
      throw new Error(field + ': ' + (error instanceof Error ? error.message : String(error)), { cause: error })
    }
  }
  return template
}

/** Read a portable theme in runtimes without a bitmap decoder. */
export function readThemeTemplate(value: unknown): ThemeTemplate {
  const file = record(value, 'Theme file')
  const text = JSON.stringify(file)
  if (text.length > MAX_THEME_TEMPLATE_BYTES || new TextEncoder().encode(text).length > MAX_THEME_TEMPLATE_BYTES) {
    throw new Error('Theme files must be 544 KiB or smaller.')
  }
  if (file.version !== 2) throw new Error('Unsupported theme format version.')

  // The compiler owns the color, contrast, scheme and theme-name rules.
  const { name, scheme } = compileThemeTemplate(file as ThemeTemplate)
  const { background, surface, text: foreground, primary, secondary, success, warning, danger, bar, gradient } =
    file.colors as ThemeTemplate['colors']
  const template: ThemeTemplate = {
    version: 2, name, scheme,
    colors: { background, surface, text: foreground, primary, secondary, success, warning, danger },
  }
  if (bar !== undefined) template.colors.bar = bar
  if (gradient !== undefined) template.colors.gradient = gradient

  function image(value: unknown, field: string): ThemeTemplateImage {
    try {
      return prepareThemeTemplateImage(value).image
    } catch (error) {
      throw new Error(field + ': ' + (error instanceof Error ? error.message : String(error)), { cause: error })
    }
  }

  if (file.logo !== undefined) template.logo = image(file.logo, 'Logo')
  if (file.sparky !== undefined) template.sparky = image(file.sparky, 'Sparky')
  if (file.networkHeader !== undefined) {
    const header = record(file.networkHeader, 'Network header')
    const name = requiredText(header.name, 'Network header name')
    const source = requiredText(header.source, 'Network header source')
    const terms = requiredText(header.terms, 'Network header terms')
    const reviewedAt = requiredText(header.reviewedAt, 'Network header review date')
    if (!Array.isArray(header.notices)) throw new Error('Network header notices must be an array.')
    const notices = header.notices.map(notice => requiredText(notice, 'Network header notice'))
    template.networkHeader = { name, source, terms, reviewedAt, notices, logo: image(header.logo, 'Network header logo') }
  }
  return template
}
