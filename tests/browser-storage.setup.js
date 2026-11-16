// Vitest runs setup files in each test file's isolated environment.
export function ensureBrowserStorage(target, name) {
  try {
    const storage = target[name]
    const probe = '__perkos_storage_probe__'
    const previous = storage.getItem(probe)
    storage.setItem(probe, probe)
    if (storage.getItem(probe) !== probe) throw new Error('Storage is unavailable')
    if (previous === null) storage.removeItem(probe)
    else storage.setItem(probe, previous)
    if (typeof storage.clear === 'function' && typeof storage.key === 'function') return
  } catch {
    // Node's global storage can shadow jsdom's storage or throw on access.
  }

  const values = new Map()
  Object.defineProperty(target, name, {
    configurable: true,
    value: {
      get length() { return values.size },
      key(index) { return [...values.keys()][Number(index) >>> 0] ?? null },
      getItem(key) { return values.get(String(key)) ?? null },
      setItem(key, value) { values.set(String(key), String(value)) },
      removeItem(key) { values.delete(String(key)) },
      clear() { values.clear() },
    },
  })
}

if (typeof window !== 'undefined') {
  ensureBrowserStorage(window, 'localStorage')
  ensureBrowserStorage(window, 'sessionStorage')
}
