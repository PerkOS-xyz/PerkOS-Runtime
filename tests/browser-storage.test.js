import { expect, it } from 'vitest'
import { ensureBrowserStorage } from './browser-storage.setup.js'

it.each(['localStorage', 'sessionStorage'])('provides isolated in-memory %s when unavailable', name => {
  const first = {}
  const second = {}
  Object.defineProperty(second, name, { configurable: true, get() { throw new Error('Unavailable') } })
  ensureBrowserStorage(first, name)
  ensureBrowserStorage(second, name)
  const storage = first[name]
  expect(storage.getItem('missing')).toBeNull()
  storage.setItem(1, 42)
  expect(storage.getItem('1')).toBe('42')
  expect(storage.length).toBe(1)
  expect(storage.key(0)).toBe('1')
  expect(storage.key(1)).toBeNull()
  expect(second[name].length).toBe(0)
  storage.removeItem(1)
  expect(storage.length).toBe(0)
  storage.setItem('clear', 'me')
  storage.clear()
  expect(storage.length).toBe(0)
})

it('preserves working browser storage and its contents', () => {
  const target = {}
  ensureBrowserStorage(target, 'localStorage')
  const original = target.localStorage
  original.setItem('__perkos_storage_probe__', 'existing')
  ensureBrowserStorage(target, 'localStorage')
  expect(target.localStorage).toBe(original)
  expect(original.getItem('__perkos_storage_probe__')).toBe('existing')
})
