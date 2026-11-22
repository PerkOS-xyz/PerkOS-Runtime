const key = 'perkos.toasts'
const listeners = new Set<() => void>()
let enabled = true
let sessionOnly = false

export function readToastPref(): boolean {
  if (!sessionOnly) {
    try {
      enabled = window.localStorage.getItem(key) !== 'off'
    } catch { /* Keep the choice for this session. */ }
  }
  return enabled
}

export function writeToastPref(on: boolean): void {
  enabled = on
  try {
    if (on) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, 'off')
    sessionOnly = false
  } catch {
    sessionOnly = true
  }
  for (const listener of listeners) listener()
}

export function subscribeToastPref(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
