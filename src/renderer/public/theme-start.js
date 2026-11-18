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
  let preference = defaultTheme
  try {
    preference = normalize(localStorage.getItem(storageKey))
  } catch {
    // Storage may be unavailable in a browser.
  }

  function apply() {
    const active = preference === 'system' ? (appearance.matches ? defaultTheme : 'ember-day') : preference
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
    choose(value) {
      preference = normalize(value)
      try {
        localStorage.setItem(storageKey, preference)
      } catch {
        // Apply the change for this session even when storage is unavailable.
      }
      apply()
      syncNative()
    },
  }
  appearance.addEventListener('change', apply)
  apply()
  syncNative()
})()
