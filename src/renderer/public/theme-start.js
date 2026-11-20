/* Run in the head before the body can paint, including in a linked browser. */
(() => {
  const themes = {
    perkos: { label: 'PerkOS', scheme: 'dark' },
    'ember-night': { label: 'Ember', scheme: 'dark' },
    matrix: { label: 'Matrix', scheme: 'dark' },
    'ember-day': { label: 'Ember day', scheme: 'light' },
    'high-contrast': { label: 'High contrast', scheme: 'dark' },
    copper: { label: 'Copper', scheme: 'dark' },
    rosewood: { label: 'Rosewood', scheme: 'dark' },
    'golden-hour': { label: 'Golden hour', scheme: 'light' },
  }
  const defaultTheme = 'perkos'
  const storageKey = 'perkos.theme'
  const customKey = `${storageKey}.custom`
  const maxBytes = 32 * 1024
  // Palette inputs. CSS derives the other aliases and opacity variants.
  const colorTokens = `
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
  const customThemes = Object.create(null)
  let draft
  let revision = 0

  function parseColor(value) {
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

  function themeName(name) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 80 || /[\x00-\x1f\x7f]/.test(name)) {
      throw new Error('Enter a theme name of 1 to 80 characters.')
    }
    return name.trim()
  }

  function validateTheme(value) {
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

  function parseTheme(text, bytes) {
    if (bytes > maxBytes) throw new Error('Theme files must be 32 KB or smaller.')
    let data
    try {
      data = JSON.parse(text)
    } catch {
      throw new Error('The theme file is not valid JSON.')
    }
    return validateTheme(data)
  }

  function cssTokens(theme) {
    return Object.fromEntries(Object.entries(theme.tokens).map(([token, value]) => [
      token, token.endsWith('-rgb') ? parseColor(value).channels.join(', ') : value,
    ]))
  }

  function pickerColor(value) {
    return '#' + parseColor(value).channels.map(channel => channel.toString(16).padStart(2, '0')).join('')
  }

  function editColor(original, hex) {
    const { alpha } = parseColor(original)
    return alpha === undefined ? hex : `rgba(${parseColor(hex).channels.join(', ')}, ${alpha})`
  }

  const appearance = window.matchMedia('(prefers-color-scheme: dark)')
  const normalize = value => value === 'system' || Object.hasOwn(themes, value) ? value : defaultTheme
  // Preserve the original appearance of saved system preferences without a palette pair.
  const systemDefaults = { dark: 'ember-night', light: 'ember-day' }
  const systemThemes = {}
  const systemKey = scheme => `${storageKey}.${scheme}`
  const matchesScheme = (scheme, id) => Object.hasOwn(themes, id) && themes[id].scheme === scheme
  let preference = defaultTheme
  try {
    let stored
    try {
      stored = JSON.parse(localStorage.getItem(customKey) ?? '{}')
    } catch {
      // An unreadable custom library does not affect built-in preferences.
    }
    for (const [id, theme] of Object.entries(stored ?? {})) {
      if (!/^custom-[\da-f]{32}$/.test(id)) continue
      try {
        const validated = validateTheme(theme)
        customThemes[id] = validated
        themes[id] = { label: validated.name, scheme: validated.scheme }
      } catch {
        // Skip invalid saved entries while restoring the other themes.
      }
    }
    preference = normalize(localStorage.getItem(storageKey))
    for (const scheme of Object.keys(systemDefaults)) {
      const id = localStorage.getItem(systemKey(scheme))
      if (matchesScheme(scheme, id)) systemThemes[scheme] = id
    }
  } catch {
    // Storage may be unavailable in a browser.
  }

  function getSystemTheme(scheme) {
    return systemThemes[scheme] ?? systemDefaults[scheme]
  }

  function save(key, value) {
    try {
      localStorage.setItem(key, value)
    } catch {
      // Apply the change for this session even when storage is unavailable.
    }
  }

  function saveSystemTheme(scheme, id) {
    systemThemes[scheme] = id
    save(systemKey(scheme), id)
  }

  let appliedTheme
  let appliedTokens = []
  function apply() {
    const active = preference === 'system' ? getSystemTheme(appearance.matches ? 'dark' : 'light') : preference
    const theme = draft ?? customThemes[active]
    const id = draft ? 'preview' : active
    const root = document.documentElement
    if (root.dataset.theme === id && appliedTheme === theme) return
    for (const token of appliedTokens) root.style.removeProperty(token)
    appliedTokens = []
    delete root.dataset.themeScheme
    if (theme) {
      root.dataset.themeScheme = theme.scheme
      for (const [token, value] of Object.entries(cssTokens(theme))) {
        root.style.setProperty(token, value)
        appliedTokens.push(token)
      }
    }
    appliedTheme = theme
    root.dataset.theme = id
    revision += 1
    window.dispatchEvent(new Event('perkos:theme-change'))
  }

  function syncNative() {
    window.runtimeAppearance?.setSource(draft?.scheme ?? (preference === 'system' ? 'system' : themes[preference].scheme))
  }

  function storeTheme(theme, id) {
    writeCustomThemes({ ...customThemes, [id]: theme })
    customThemes[id] = theme
    themes[id] = { label: theme.name, scheme: theme.scheme }
  }

  function writeCustomThemes(next) {
    try {
      localStorage.setItem(customKey, JSON.stringify(next))
    } catch {
      throw new Error('Theme storage is unavailable or full.')
    }
  }

  const api = window.perkosTheme = {
    themes,
    colorTokens,
    maxBytes,
    parseTheme,
    cssTokens,
    pickerColor,
    serializeColor: (token, value) => token.endsWith('-rgb') ? pickerColor(`rgb(${value})`) : value,
    editColor,
    getRevision: () => revision,
    getCustomTheme: id => customThemes[id],
    preview(theme) {
      draft = theme && validateTheme(theme)
      apply()
      syncNative()
    },
    saveTheme(theme) {
      const id = 'custom-' + Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
      storeTheme(validateTheme(theme), id)
      api.choose(id)
    },
    renameTheme(id, name) {
      if (customThemes[id]) storeTheme({ ...customThemes[id], name: themeName(name) }, id)
    },
    deleteTheme(id) {
      if (!customThemes[id]) return
      const next = { ...customThemes }
      delete next[id]
      writeCustomThemes(next)
      delete customThemes[id]
      delete themes[id]
      for (const scheme of Object.keys(systemDefaults)) {
        if (systemThemes[scheme] === id) saveSystemTheme(scheme, systemDefaults[scheme])
      }
      api.choose(preference)
    },
    getPreference: () => preference,
    getSystemTheme,
    chooseSystemTheme(scheme, id) {
      if (!matchesScheme(scheme, id)) return
      saveSystemTheme(scheme, id)
      apply()
    },
    choose(value) {
      draft = undefined
      const next = normalize(value)
      if (next === 'system' && preference !== 'system') {
        const { scheme } = themes[preference]
        if (!systemThemes[scheme]) saveSystemTheme(scheme, preference)
      }
      preference = next
      save(storageKey, preference)
      apply()
      syncNative()
    },
  }
  appearance.addEventListener('change', apply)
  apply()
  syncNative()
})()
