import { builtInThemes, colorTokens, compileThemeTemplate, cssTokens, mapThemeImages, maxBytes, optionalColorTokens, parseColor, parseTheme, themeName, validateTheme, validateProjectTheme } from './theme-palette.js'

/* Run in the head before the body can paint, including in a linked browser. */
(() => {
  const themes = { ...builtInThemes }
  const defaultTheme = 'perkos'
  const storageKey = 'perkos.theme'
  const projectThemesKey = `${storageKey}.projects`
  const customKey = `${storageKey}.custom`
  const customThemes = Object.create(null)
  const imageHashes = new WeakMap()
  const libraryLimit = 2 * 1024 * 1024
  let hasTemplateLibrary = false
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
      const raw = localStorage.getItem(customKey)
      if (raw !== null) {
        stored = JSON.parse(raw)
        if (stored?.version === 2 && raw.length > libraryLimit) stored = undefined
      }
    } catch {
      // An unreadable custom library does not affect built-in preferences.
    }
    hasTemplateLibrary = stored?.version === 2
    for (const [id, theme] of Object.entries((hasTemplateLibrary ? stored.themes : stored) ?? {})) {
      if (!/^custom-[\da-f]{32}$/.test(id)) continue
      try {
        const validated = theme?.version === 2 && hasTemplateLibrary
          ? mapThemeImages(theme, hash => {
            if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid theme image reference.')
            const image = stored.images?.[hash]
            if (!image || typeof image.base64 !== 'string') throw new Error('Theme image is unavailable.')
            imageHashes.set(image, hash)
            return image
          })
          : validateTheme(theme)
        if (validated.version === 2) compileThemeTemplate(validated)
        customThemes[id] = validated
        themes[id] = { label: validated.name, scheme: validated.scheme }
      } catch {
        // Skip invalid saved entries while restoring the other themes.
      }
    }
    preference = normalize((hasTemplateLibrary ? stored.preference : undefined) ?? localStorage.getItem(storageKey))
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

  function storeTheme(theme, id, selected = preference) {
    writeCustomThemes({ ...customThemes, [id]: theme }, selected)
    customThemes[id] = theme
    themes[id] = { label: theme.name, scheme: theme.scheme }
  }

  function writeCustomThemes(next, selected = preference) {
    const useLibrary = hasTemplateLibrary || Object.values(next).some(theme => theme.version === 2)
    const images = Object.create(null)
    const entries = Object.entries(next).map(([id, theme]) => [id, theme.version === 2 ? mapThemeImages(theme, image => {
      const hash = imageHashes.get(image)
      if (!hash) throw new Error('Theme image was not prepared for storage.')
      images[hash] = image
      return hash
    }) : theme])
    const saved = Object.fromEntries(entries)
    const data = JSON.stringify(useLibrary ? { version: 2, preference: selected, themes: saved, images } : saved)
    if (useLibrary && data.length > libraryLimit) throw new Error('Theme storage is full.')
    try {
      localStorage.setItem(customKey, data)
    } catch {
      throw new Error('Theme storage is unavailable or full.')
    }
    hasTemplateLibrary = useLibrary
  }

  async function saveTemplate(theme, id, prepare) {
    const { template, hashes } = await prepare(theme)
    for (const [image, hash] of hashes) imageHashes.set(image, hash)
    storeTheme(template, id, id)
    choose(id, true)
  }

  function choose(value, alreadySaved = false) {
    const next = normalize(value)
    if (hasTemplateLibrary && !alreadySaved && next !== preference) {
      try {
        writeCustomThemes(customThemes, next)
      } catch {
        // As with legacy preference writes, apply the choice for this session.
      }
    }
    draft = undefined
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
    getActiveTemplate: () => appliedTheme?.version === 2 ? appliedTheme : undefined,
    preview(theme) {
      draft = theme && validateTheme(theme)
      apply()
      syncNative()
    },
    saveTheme(theme, prepare) {
      const id = 'custom-' + Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
      if (theme?.version === 2) return saveTemplate(theme, id, prepare)
      storeTheme(validateTheme(theme), id, id)
      choose(id, true)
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
      writeCustomThemes(next, preference === id ? defaultTheme : preference)
      delete customThemes[id]
      delete themes[id]
      for (const scheme of Object.keys(systemDefaults)) {
        if (systemThemes[scheme] === id) saveSystemTheme(scheme, systemDefaults[scheme])
      }
      choose(preference, true)
    },
    getPreference: () => preference,
    getUseProjectThemes: () => useProjectThemes,
    setUseProjectThemes(enabled) {
      useProjectThemes = enabled
      save(projectThemesKey, String(enabled))
      applyProjectTheme(false)
    },
    setProjectTheme(value, animate = true) {
      let theme
      if (value?.version === 2) {
        try {
          compileThemeTemplate(value)
          theme = value
        } catch {
          // Ignore a template with an invalid palette.
        }
      } else {
        theme = validateProjectTheme(value) ?? undefined
      }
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
    choose,
  }
  appearance.addEventListener('change', apply)
  apply()
  syncNative()
})()
