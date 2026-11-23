export function networkTheme(name, {
  bg, surface, surface2, text, muted, muted2, border, primary, secondary, success, warning, danger, ink = bg, fillOnly = false, mark,
  scheme = 'dark', gradient, bar,
}) {
  return {
    label: name,
    scheme,
    ...(mark && { mark }),
    caption: `Based on the official colors of ${name}. Not affiliated with or endorsed by it.`,
    palette: {
      name, scheme, version: 1,
      tokens: {
        '--bg-rgb': bg, '--surface-rgb': surface, '--bg-raised-rgb': surface, '--surface-hover-rgb': surface2,
        '--text': text, '--text-strong': text, '--text-muted': muted, '--text-faint': muted,
        '--text-muted-surface-2': muted2,
        '--line': border, '--line-strong': border, '--line-ink-rgb': border,
        '--ember-rgb': fillOnly ? secondary : primary, '--ember-soft-rgb': secondary,
        '--accent-fill': primary, '--accent-fill-ink': ink,
        '--primary-ink': ink, '--team-picker-ink': bg, '--stop-ink': bg,
        '--logo-start-rgb': gradient?.[0] ?? primary, '--logo-end-rgb': gradient?.at(-1) ?? primary,
        ...(gradient && { '--brand-gradient': `linear-gradient(90deg, ${gradient.join(', ')})` }),
        ...(bar && { '--bar-fill': bar }),
        '--ok-rgb': success, '--warn-rgb': warning, '--danger-rgb': danger,
        '--priority-high': danger, '--danger-soft': danger, '--dictation-error': danger, '--ember-rose-rgb': danger,
        '--info-rgb': secondary, '--waiting-rgb': secondary, '--blue-rgb': secondary, '--sparky-rgb': secondary,
        '--ember-light-rgb': secondary, '--voice-glow-rgb': secondary, '--welcome-glow-rgb': fillOnly ? secondary : primary,
        '--info-soft': secondary, '--waiting-text': secondary, '--lavender': secondary,
        '--sparky-light': secondary, '--voice-ember': secondary, '--welcome-button-hover': text,
        '--usage-warm': warning, '--learned-rgb': warning, '--off': muted,
        '--diff-add-text': success, '--task-done-border-rgb': success,
        '--terminal-bg': bg, '--popover-bg': surface, '--changes-selection': surface,
        '--scrim-rgb': bg, '--graph-ink-rgb': bg,
        '--code-text': text, '--code-keyword': secondary, '--code-string': success, '--code-number': warning,
        '--code-name': text, '--code-type': secondary, '--code-search-match': warning,
        '--graph-text': text, '--graph-business-text': text, '--graph-brain-text': text, '--graph-tooltip-text': text,
        '--terminal-magenta': secondary, '--terminal-cyan': secondary, '--terminal-bright-red': danger,
        '--terminal-bright-green': success, '--terminal-bright-yellow': warning, '--terminal-bright-blue': secondary,
        '--terminal-bright-magenta': secondary, '--terminal-bright-cyan': secondary,
      },
    },
  }
}

export const builtInThemes = {
  perkos: { label: 'PerkOS', scheme: 'dark' },
  'perkos-light': { label: 'PerkOS Light', scheme: 'light' },
  'ember-night': { label: 'Ember', scheme: 'dark' },
  matrix: { label: 'Matrix', scheme: 'dark' },
  'retro-pop': { label: 'Retro Pop', scheme: 'light' },
  'ember-day': { label: 'Ember day', scheme: 'light' },
  'high-contrast': { label: 'High contrast', scheme: 'dark' },
  copper: { label: 'Copper', scheme: 'dark' },
  rosewood: { label: 'Rosewood', scheme: 'dark' },
  'golden-hour': { label: 'Golden hour', scheme: 'light' },
  ethereum: networkTheme('Ethereum', {
    bg: '#0B0B12', surface: '#16161F', surface2: '#22222E', text: '#EDEDF3', muted: '#8A92B2',
    muted2: '#EDEDF3', // Use main text for the lighter muted role on surface 2.
    border: '#454A75', primary: '#B38DF0', secondary: '#8A92B2', success: '#16A34A', warning: '#FCD34D', danger: '#FCA5A5',
    gradient: ['#62688F', '#B38DF0'], bar: '#0B0B12',
  }),
  base: networkTheme('Base', {
    bg: '#0A0B0D', surface: '#32353D', surface2: '#5B616E', text: '#FFFFFF', muted: '#B1B7C3',
    muted2: '#FFFFFF', border: '#717886', primary: '#0000FF', ink: '#FFFFFF', fillOnly: true,
    secondary: '#3C8AFF', success: '#66C800', warning: '#FFD12F', danger: '#FF8A70',
  }),
  'base-light': networkTheme('Base Light', {
    scheme: 'light',
    bg: '#FFFFFF', surface: '#EEF0F3', surface2: '#DEE1E7', text: '#0A0B0D', muted: '#5B616E',
    muted2: '#0A0B0D', border: '#B1B7C3', primary: '#0000FF', ink: '#FFFFFF', fillOnly: true,
    secondary: '#0000FF', success: '#3B7A00', warning: '#7A5E00', danger: '#C0300F', bar: '#FFFFFF',
  }),
  solana: networkTheme('Solana', {
    // From black and the neutral white endpoint: derived surface #141414, surface 2 #202020,
    // text and surface 2 muted #FFFFFF, muted #A6A6A6, and border #404040.
    bg: '#000000', surface: '#141414', surface2: '#202020', text: '#FFFFFF', muted: '#A6A6A6', muted2: '#FFFFFF',
    border: '#404040', primary: '#9945FF', secondary: '#14F195', success: '#14F195', warning: '#FFC145', danger: '#FF6B6B',
  }),
  'robinhood-chain': networkTheme('Robinhood Chain', {
    bg: '#000000', surface: '#111111', surface2: '#1C1C1C', text: '#FFFFFF', muted: '#A6A6A6', muted2: '#FFFFFF',
    border: '#333333', primary: '#CCFF00', ink: '#000000', secondary: '#CCFF00',
    success: '#4ADE80', warning: '#FFC145', danger: '#FF6B5B', bar: '#000000',
    gradient: ['#CCFF00', '#CCFF00'],
  }),
  stellar: networkTheme('Stellar', {
    mark: 'stellar-logo-white.png',
    bg: '#0F0F0F', surface: '#002E5D', surface2: '#0D3F73', text: '#F6F7F8', muted: '#D6D2C4',
    muted2: '#F6F7F8', // Use main text for the lighter muted role on surface 2.
    border: '#3A6595', primary: '#FDDA24', secondary: '#B7ACE8', success: '#00C2D1', warning: '#FFB020', danger: '#FF7A6B',
  }),
  'stellar-light': networkTheme('Stellar Light', {
    scheme: 'light',
    bg: '#FFFFFF', surface: '#F6F7F8', surface2: '#ECEDEF', text: '#0F0F0F', muted: '#5A5A5A',
    muted2: '#0F0F0F', border: '#C9CACC', primary: '#FDDA24', ink: '#0F0F0F', fillOnly: true,
    secondary: '#5B4BB0', success: '#00707A', warning: '#7A5E00', danger: '#C0392B', bar: '#FFFFFF',
  }),
  stacks: networkTheme('Stacks', {
    bg: '#141414', surface: '#303030', surface2: '#484747', text: '#F3F2F0', muted: '#B7B4B0',
    muted2: '#F3F2F0', border: '#605D5D', primary: '#FC6432', secondary: '#9985FF',
    success: '#5CCB8F', warning: '#FFC145', danger: '#FF7090',
  }),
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
export const optionalColorTokens = ['--text-muted-surface-2', '--accent-fill', '--accent-fill-ink', '--bar-fill', '--bar-button-line', '--canvas-overlay']
export const styleTokens = ['--radius', '--font-display', '--font-mono', '--outline-weight', '--shadow-style']
const allowedTokens = new Set([...colorTokens, ...optionalColorTokens, ...styleTokens, '--brand-gradient'])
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
  const palette = theme.version === 2 ? compileThemeTemplate(theme) : theme
  const tokens = Object.fromEntries(Object.entries(palette.tokens).map(([token, value]) => [
    token, token.endsWith('-rgb') ? parseColor(value).channels.join(', ') : value,
  ]))
  // Legacy radius values applied only where a component used --radius directly.
  if (tokens['--radius'] !== undefined && (tokens['--outline-weight'] !== undefined || tokens['--shadow-style'] !== undefined)) {
    tokens['--control-radius'] = 'var(--radius)'
  }
  return tokens
}

const templateColors = ['background', 'surface', 'text', 'primary', 'secondary', 'success', 'warning', 'danger']
const black = '#000000'
const white = '#FFFFFF'

function hexColor(channels) {
  return '#' + channels.map(channel => Math.round(channel).toString(16).padStart(2, '0')).join('').toUpperCase()
}

function templateColor(value, role) {
  const parsed = typeof value === 'string' && parseColor(value.trim())
  if (!parsed || parsed.alpha !== undefined) throw new Error(`Choose an opaque color for ${role}.`)
  return hexColor(parsed.channels)
}

function mixColor(from, to, percent) {
  const end = parseColor(to).channels
  return hexColor(parseColor(from).channels.map((start, i) => (start * (100 - percent) + end[i] * percent) / 100))
}

function luminance(color) {
  const [r, g, b] = parseColor(color).channels.map(channel => {
    const srgb = channel / 255
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrast(ink, fill) {
  const a = luminance(ink)
  const b = luminance(fill)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

function requireContrast(ink, fills, role, minimum = 4.5) {
  const failures = Object.entries(fills).flatMap(([fillRole, fill]) => {
    const ratio = contrast(ink, fill)
    return ratio < minimum ? [`${fillRole} (${ratio.toFixed(3)}:1)`] : []
  })
  if (failures.length) throw new Error(`${role} needs ${minimum}:1 contrast on ${failures.join(', ')}.`)
}

function fillInk(fill) {
  return contrast(black, fill) >= contrast(white, fill) ? black : white
}

export function compileThemeTemplate(template) {
  if (template?.version !== 2) throw new Error('Unsupported theme format version.')
  const name = themeName(template.name)
  const { colors, scheme } = template
  if (scheme !== 'dark' && scheme !== 'light') throw new Error('Choose a dark or light color scheme.')
  if (!colors || typeof colors !== 'object' || Array.isArray(colors)) throw new Error('The template needs a colors object.')
  const { background: bg, surface, text, primary, secondary, success, warning, danger } = Object.fromEntries(
    templateColors.map(role => [role, templateColor(colors[role], role)]),
  )
  const bar = colors.bar === undefined ? surface : templateColor(colors.bar, 'bar')
  const stops = colors.gradient === undefined ? [primary, primary] : colors.gradient
  if (!Array.isArray(stops) || (stops.length !== 2 && stops.length !== 3)) {
    throw new Error('Choose two or three gradient stops.')
  }
  const gradient = Array.from(stops, (stop, i) => templateColor(stop, `gradient stop ${i + 1}`))

  requireContrast(text, { background: bg, surface, bar }, 'Text')
  let surface2 = mixColor(surface, text, 8)
  for (let percent = 7; contrast(text, surface2) < 4.5; percent--) {
    surface2 = mixColor(surface, text, percent)
  }

  const fills = { background: bg, surface, hover: surface2, bar }
  function readable(swatch, role, backgrounds = fills, tint = 0) {
    const compositeFills = candidate => tint ? {
      ...backgrounds,
      ...Object.fromEntries(Object.entries({ background: bg, surface }).map(([key, fill]) => [
        `${key} with ${role} tint`, mixColor(fill, candidate, tint),
      ])),
    } : backgrounds
    for (let percent = 0; percent <= 100; percent++) {
      const candidate = mixColor(swatch, text, percent)
      if (Object.values(compositeFills(candidate)).every(fill => contrast(candidate, fill) >= 4.5)) return candidate
    }
    requireContrast(text, compositeFills(text), role)
  }

  // These roles supply both foregrounds and translucent variants in CSS.
  const accent = readable(primary, 'Primary', fills, 12)
  const soft = readable(secondary, 'Secondary', fills, 10)
  const ok = readable(success, 'Success', fills, 12)
  const warn = readable(warning, 'Warning', fills, 26)
  const error = readable(danger, 'Danger', fills, 12)
  const tinted = {
    'approval panel': mixColor(bg, accent, 12),
    'selected room': mixColor(surface, accent, 12),
    'selected room secondary': mixColor(surface, soft, 10),
    'bar button': mixColor(bar, accent, 8),
    'bar button secondary': mixColor(bar, soft, 8),
  }
  requireContrast(text, tinted, 'Text')
  const muted = readable(mixColor(text, surface, 25), 'Muted text', { ...fills, ...tinted })
  const muted2 = readable(mixColor(text, surface2, 25), 'Muted hover text', { hover: surface2 })
  const border = mixColor(surface, text, 25)
  const strong = mixColor(surface, text, 40)
  const ink = fillInk(primary)
  requireContrast(ink, {
    'primary button hover': hexColor(parseColor(primary).channels.map(channel => Math.min(255, channel * 1.07))),
  }, 'Primary ink')
  requireContrast(soft, fills, 'Focus outline', 3)
  // Both team-picker gradient endpoints use the same secondary role.
  const { palette } = networkTheme(name, {
    bg, surface, surface2, text, muted, muted2, border, primary: accent, secondary: soft,
    success: ok, warning: warn, danger: error, ink, scheme, gradient, bar,
  })
  Object.assign(palette.tokens, {
    '--accent-fill': primary,
    '--team-picker-ink': fillInk(soft),
    '--stop-ink': fillInk(error),
    '--line-strong': strong,
    '--line-ink-rgb': text,
    '--bar-button-line': strong,
    '--black-rgb': black,
    '--white-rgb': white,
    // These roles are decorative and do not share the adjusted foregrounds.
    '--task-done-border-rgb': success,
    '--welcome-glow-rgb': primary,
    '--voice-glow-rgb': secondary,
  })
  return palette
}

function validValue(token, value) {
  if (typeof value !== 'string' || value.length > 160 || value !== value.trim()) return false
  if (token === '--brand-gradient') {
    return /^linear-gradient\(90deg(?:, *#(?:[\da-f]{3}|[\da-f]{6})){2,3}\)$/i.test(value)
  }
  if (token === '--outline-weight') return /^(?:0|[0-8]px)$/.test(value)
  if (token === '--shadow-style') return /^(?:none|[0-8]px [0-8]px #[\da-f]{6})$/i.test(value)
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

export function mapThemeImages(theme, map) {
  const { logo, sparky, networkHeader, ...colors } = theme
  return {
    ...colors,
    ...(logo === undefined ? {} : { logo: map(logo) }),
    ...(sparky === undefined ? {} : { sparky: map(sparky) }),
    ...(networkHeader === undefined ? {} : { networkHeader: { ...networkHeader, logo: map(networkHeader.logo) } }),
  }
}

export function validateProjectTheme(value) {
  if (value == null) return value
  if (typeof value === 'string') {
    if (Object.hasOwn(builtInThemes, value)) return value
    throw new Error('Choose a built-in theme or a custom palette.')
  }
  return validateTheme(value)
}
