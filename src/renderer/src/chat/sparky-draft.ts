declare global {
  interface Window {
    runtimeSparkyDrafts?: {
      read: (key: string) => string | null
      write: (key: string, text: string) => boolean
    }
  }
}

export function readSparkyDraft(key: string): string {
  try {
    return window.runtimeSparkyDrafts?.read(key) ?? window.localStorage.getItem('perkos.sparky-draft.' + key) ?? ''
  } catch {
    return ''
  }
}

export function saveSparkyDraft(key: string, text: string): boolean {
  try {
    if (window.runtimeSparkyDrafts !== undefined) return window.runtimeSparkyDrafts.write(key, text) === true
    const storageKey = 'perkos.sparky-draft.' + key
    if (text === '') window.localStorage.removeItem(storageKey)
    else window.localStorage.setItem(storageKey, text)
    return true
  } catch {
    return false
  }
}
