// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { builtInThemes } from '../src/renderer/public/theme-palette.js'
import { ThemesSection } from '../src/renderer/src/settings/ThemesSection'

let root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('perkosTheme', {
    themes: builtInThemes,
    getSettingsRevision: () => 0,
    getPreference: () => 'perkos',
    getUseProjectThemes: () => true,
    getSystemTheme: scheme => scheme === 'dark' ? 'perkos' : 'perkos-light',
    getCustomTheme: () => undefined,
  })
  root = createRoot(document.body.appendChild(document.createElement('div')))
  act(() => root.render(<ThemesSection />))
})

afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

it.each([
  ['NeTwOrK', ['Ethereum', 'Base', 'Base Light', 'Solana', 'Robinhood Chain', 'Stellar', 'Stellar Light', 'Stacks']],
  ['LiGhT', ['PerkOS Light', 'Retro Pop', 'Ember day', 'Golden hour', 'Base Light', 'Stellar Light']],
  ['DaRk', ['PerkOS', 'Ember', 'Matrix', 'High contrast', 'Copper', 'Rosewood',
    'Ethereum', 'Base', 'Solana', 'Robinhood Chain', 'Stellar', 'Stacks']],
  ['mBeR', ['Ember', 'Ember day']],
  ['no matching theme', []],
])('shows the matching cards and count for %s', (query, names) => {
  const input = document.querySelector('[aria-label="Filter themes"]')
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, query)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })

  const visibleNames = [...document.querySelectorAll('.theme-entry')].map(entry => entry.getAttribute('aria-label'))
  expect(visibleNames).toEqual(names)
  expect(document.querySelector('[role="status"]').textContent).toBe(`Showing ${names.length} themes`)
})
