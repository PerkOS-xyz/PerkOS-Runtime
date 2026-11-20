export const builtInThemes = {
  perkos: { label: 'PerkOS', scheme: 'dark' },
  'ember-night': { label: 'Ember', scheme: 'dark' },
  matrix: { label: 'Matrix', scheme: 'dark' },
  'ember-day': { label: 'Ember day', scheme: 'light' },
  'high-contrast': { label: 'High contrast', scheme: 'dark' },
  copper: { label: 'Copper', scheme: 'dark' },
  rosewood: { label: 'Rosewood', scheme: 'dark' },
  'golden-hour': { label: 'Golden hour', scheme: 'light' },
}
export const maxBytes = 32 * 1024
// Palette inputs. CSS derives the other aliases and opacity variants.
export const colorTokens = `
  --bg-rgb --bg-raised-rgb --surface-rgb --surface-hover-rgb --text --text-muted --text-faint
  --ember-rgb --ember-soft-rgb --ok-rgb --warn-rgb --off --danger-rgb --priority-high
  --logo-start-rgb --logo-end-rgb
  --black-rgb --white-rgb --line-ink-rgb --sparky-rgb --info-rgb --waiting-rgb --terminal-bg
  --popover-bg --primary-ink --team-picker-ink --stop-ink --changes-selection --waiting-text
  --blue-rgb --diff-add-text --info-soft --dictation-error --ember-light-rgb --sparky-light
  --usage-warm --danger-soft --welcome-button-hover --code-text --learned-rgb --text-strong
  --lavender --welcome-glow-rgb --voice-glow-rgb --voice-ember --ember-rose-rgb --scrim-rgb
  --graph-ink-rgb --task-done-border-rgb --graph-text --graph-business-text --graph-brain-text
  --graph-tooltip-text --terminal-magenta --terminal-cyan --terminal-bright-red --terminal-bright-green
  --terminal-bright-yellow --terminal-bright-blue --terminal-bright-magenta --terminal-bright-cyan
  --code-keyword --code-string --code-number --code-name --code-type --code-search-match --line --line-strong
`.trim().split(/\s+/)
const allowedTokens = new Set([...colorTokens, '--radius', '--font-display', '--font-mono'])
export function parseColor(value) {
  if (/^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(value)) {
    const digits = value.slice(1)
    const channels = digits.length === 3 ? [...digits].map(digit => digit.repeat(2)) : digits.match(/../g)
    return { channels: channels.map(digits => parseInt(digits, 16)) }
  }
  const match = /^(rgb|rgba)\( *(\d{1,3}) *, *(\d{1,3}) *, *(\d{1,3})(?: *, *(0(?:\.\d+)?|\.\d+|1(?:\.0+)?))? *\)$/i.exec(value)
  if (!match || (match[1].toLowerCase() === 'rgba') !== (match[5] !== undefined)) return
  const channels = match.slice(2, 5).map(Number)
  if (channels.some(channel => channel > 255)) return
  return { channels, alpha: match[5] }
}

export function cssTokens(theme) {
  return Object.fromEntries(Object.entries(theme.tokens).map(([token, value]) => [
    token, token.endsWith('-rgb') ? parseColor(value).channels.join(', ') : value,
  ]))
}

function validValue(token, value) {
  if (typeof value !== 'string' || value.length > 160 || value !== value.trim()) return false
  if (token === '--radius') return /^(?:0|\d{1,3}(?:\.\d{1,3})?(?:px|rem|em))$/.test(value)
  if (token.startsWith('--font-')) {
    const family = /^[a-zA-Z][a-zA-Z0-9-]*(?: [a-zA-Z0-9-]+)*$/
    return value.split(',').every(part => {
      const name = part.trim()
      const quoted = (name.startsWith("'") && name.endsWith("'")) || (name.startsWith('"') && name.endsWith('"'))
      return family.test(quoted ? name.slice(1, -1) : name)
    }) && !/[\r\n\t]/.test(value)
  }
  const color = parseColor(value)
  return Boolean(color && (!token.endsWith('-rgb') || color.alpha === undefined))
}

export function themeName(name) {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 80 || /[\x00-\x1f\x7f]/.test(name)) {
    throw new Error('Enter a theme name of 1 to 80 characters.')
  }
  return name.trim()
}

export function validateTheme(value) {
  if (!value || value.version !== 1) throw new Error('Unsupported theme format version.')
  const name = themeName(value.name)
  const { scheme, tokens } = value
  if (scheme !== 'dark' && scheme !== 'light') throw new Error('Choose a dark or light color scheme.')
  if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) throw new Error('The file needs a token object.')
  for (const [token, color] of Object.entries(tokens)) {
    if (!allowedTokens.has(token)) throw new Error(`Unknown theme token: ${token.slice(0, 80)}.`)
    if (!validValue(token, color)) throw new Error(`Invalid value for ${token}.`)
  }
  return { name, version: 1, scheme, tokens }
}

export function parseTheme(text, bytes) {
  if (bytes > maxBytes) throw new Error('Theme files must be 32 KB or smaller.')
  let data
  try {
    data = JSON.parse(text)
  } catch {
    throw new Error('The theme file is not valid JSON.')
  }
  return validateTheme(data)
}

export function validateProjectTheme(value) {
  if (value == null) return value
  if (typeof value === 'string') {
    if (Object.hasOwn(builtInThemes, value)) return value
    throw new Error('Choose a built-in theme or a custom palette.')
  }
  return validateTheme(value)
}
