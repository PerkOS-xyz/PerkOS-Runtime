/* Run in the head before the body can paint, including in a linked browser. */
(() => {
  const themes = {
    'ember-night': { label: 'Ember night', scheme: 'dark' },
    'ember-day': { label: 'Ember day', scheme: 'light' },
    'high-contrast': { label: 'High contrast', scheme: 'dark' },
    copper: { label: 'Copper', scheme: 'dark' },
    rosewood: { label: 'Rosewood', scheme: 'dark' },
    'golden-hour': { label: 'Golden hour', scheme: 'light' },
  }
  const defaultTheme = 'ember-night'
  const storageKey = 'perkos.theme'
  const appearance = window.matchMedia('(prefers-color-scheme: dark)')
  const normalize = value => value === 'system' || Object.hasOwn(themes, value) ? value : defaultTheme
  const systemDefaults = { dark: defaultTheme, light: 'ember-day' }
  const systemThemes = {}
  const systemKey = scheme => `${storageKey}.${scheme}`
  const matchesScheme = (scheme, id) => Object.hasOwn(themes, id) && themes[id].scheme === scheme
  let preference = defaultTheme
  try {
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

  function apply() {
    const active = preference === 'system' ? getSystemTheme(appearance.matches ? 'dark' : 'light') : preference
    if (document.documentElement.dataset.theme === active) return
    document.documentElement.dataset.theme = active
    window.dispatchEvent(new Event('perkos:theme-change'))
  }

  function syncNative() {
    window.runtimeAppearance?.setSource(preference === 'system' ? 'system' : themes[preference].scheme)
  }

  window.perkosTheme = {
    themes,
    getPreference: () => preference,
    getSystemTheme,
    chooseSystemTheme(scheme, id) {
      if (!matchesScheme(scheme, id)) return
      saveSystemTheme(scheme, id)
      apply()
    },
    choose(value) {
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
