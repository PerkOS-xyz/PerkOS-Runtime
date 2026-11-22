import { builtInThemes, colorTokens, cssTokens, maxBytes, optionalColorTokens, parseColor, parseTheme, themeName, validateTheme, validateProjectTheme } from './theme-palette.js'

/* Run in the head before the body can paint, including in a linked browser. */
(() => {
  const themes = { ...builtInThemes }
  const defaultTheme = 'perkos'
  const storageKey = 'perkos.theme'
  const projectThemesKey = `${storageKey}.projects`
  const customKey = `${storageKey}.custom`
  const customThemes = Object.create(null)
  let draft
  let revision = 0
  let settingsRevision = 0

  function notifySettingsChanged() {
    settingsRevision += 1
    window.dispatchEvent(new Event('perkos:theme-settings-change'))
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
  let useProjectThemes = true
  let projectTheme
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
    useProjectThemes = localStorage.getItem(projectThemesKey) !== 'false'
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

  function projectOverride() {
    if (useProjectThemes && preference !== 'system' && preference !== 'high-contrast') return projectTheme
  }

  let appliedTheme
  let appliedTokens = []
  function apply() {
    const preferred = preference === 'system' ? getSystemTheme(appearance.matches ? 'dark' : 'light') : preference
    const active = projectOverride() ?? preferred
    const theme = draft ?? (typeof active === 'string' ? (customThemes[active] ?? builtInThemes[active]?.palette) : active)
    const id = draft ? 'preview' : typeof active === 'string' ? active : 'project-custom'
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
    const project = projectOverride()
    const scheme = typeof project === 'string' ? builtInThemes[project].scheme : project?.scheme
    window.runtimeAppearance?.setSource(draft?.scheme ?? scheme ?? (preference === 'system' ? 'system' : themes[preference].scheme))
  }

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
  let transition
  function applyProjectTheme(animate) {
    transition?.skipTransition()
    transition = undefined
    const update = () => {
      apply()
      syncNative()
    }
    if (!animate || reducedMotion.matches || !document.startViewTransition) {
      update()
      return
    }
    const next = document.startViewTransition(() => {
      if (transition === next) update()
    })
    transition = next
    const clear = () => { if (transition === next) transition = undefined }
    next.finished.then(clear, clear)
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
    colorTokens: [...colorTokens, ...optionalColorTokens],
    maxBytes,
    parseTheme,
    cssTokens,
    pickerColor,
    serializeColor: (token, value) => token.endsWith('-rgb') ? pickerColor(`rgb(${value})`) : value,
    editColor,
    getRevision: () => revision,
    getSettingsRevision: () => settingsRevision,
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
      if (!customThemes[id]) return
      storeTheme({ ...customThemes[id], name: themeName(name) }, id)
      notifySettingsChanged()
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
    getUseProjectThemes: () => useProjectThemes,
    setUseProjectThemes(enabled) {
      useProjectThemes = enabled
      save(projectThemesKey, String(enabled))
      applyProjectTheme(false)
    },
    setProjectTheme(value, animate = true) {
      const theme = validateProjectTheme(value) ?? undefined
      if (JSON.stringify(theme) === JSON.stringify(projectTheme)) return
      const previous = projectOverride()
      projectTheme = theme
      if (projectOverride() !== previous) applyProjectTheme(animate)
    },
    getSystemTheme,
    chooseSystemTheme(scheme, id) {
      if (!matchesScheme(scheme, id)) return
      saveSystemTheme(scheme, id)
      apply()
      notifySettingsChanged()
    },
    choose(value) {
      draft = undefined
      const next = normalize(value)
      if (next === 'system' && preference !== 'system') {
        const { scheme } = themes[preference]
        if (!systemThemes[scheme]) saveSystemTheme(scheme, preference)
        if (!systemThemes.light && systemThemes.dark === 'perkos') {
          saveSystemTheme('light', 'perkos-light')
        }
      }
      preference = next
      save(storageKey, preference)
      apply()
      syncNative()
      notifySettingsChanged()
    },
  }
  appearance.addEventListener('change', apply)
  apply()
  syncNative()
})()
