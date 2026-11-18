import { useCallback, useSyncExternalStore } from 'react'

/** IPC snapshots contain plain records and arrays. Compare their values across clones. */
export function sameSnapshot(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right, key) && sameSnapshot(left[key], right[key]))
}

export class KeyedStore<T> {
  private entries = new Map<string, T>()
  private listeners = new Map<string, Set<() => void>>()
  get = (id: string): T | undefined => this.entries.get(id)

  set(id: string, value: T | undefined): void {
    if (Object.is(this.get(id), value)) return
    if (value === undefined) this.entries.delete(id)
    else this.entries.set(id, value)
    for (const listener of this.listeners.get(id) ?? []) listener()
  }

  subscribe(id: string, listener: () => void): () => void {
    const listeners = this.listeners.get(id) ?? new Set()
    listeners.add(listener)
    this.listeners.set(id, listeners)
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0) this.listeners.delete(id)
    }
  }
}

export function useEntry<T>(store: KeyedStore<T>, id: string | undefined): T | undefined {
  const read = useCallback(() => id === undefined ? undefined : store.get(id), [store, id])
  const subscribe = useCallback((listener: () => void) =>
    id === undefined ? () => {} : store.subscribe(id, listener), [store, id])
  return useSyncExternalStore(subscribe, read, read)
}
