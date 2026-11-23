// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => {
  window.perkosTheme.choose('perkos')
  localStorage.removeItem('perkos.theme')
  delete window.perkosTheme
  vi.unstubAllGlobals()
})

it('applies the Robinhood Chain colors to the renderer', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} }))
  await import('../src/renderer/public/theme-start.js')
  window.perkosTheme.choose('robinhood-chain')

  const root = document.documentElement
  expect(root.dataset.theme).toBe('robinhood-chain')
  expect(root.dataset.themeScheme).toBe('dark')
  const expected = {
    '--bg-rgb': '0, 0, 0',
    '--surface-rgb': '17, 17, 17',
    '--bg-raised-rgb': '17, 17, 17',
    '--surface-hover-rgb': '28, 28, 28',
    '--text': '#FFFFFF',
    '--text-strong': '#FFFFFF',
    '--text-muted': '#A6A6A6',
    '--text-faint': '#A6A6A6',
    '--text-muted-surface-2': '#FFFFFF',
    '--line': '#333333',
    '--accent-fill': '#CCFF00',
    '--accent-fill-ink': '#000000',
    '--primary-ink': '#000000',
    '--ember-rgb': '204, 255, 0',
    '--ember-soft-rgb': '204, 255, 0',
    '--ok-rgb': '74, 222, 128',
    '--warn-rgb': '255, 193, 69',
    '--danger-rgb': '255, 107, 91',
    '--bar-fill': '#000000',
    '--logo-start-rgb': '204, 255, 0',
    '--logo-end-rgb': '204, 255, 0',
    '--brand-gradient': 'linear-gradient(90deg, #CCFF00, #CCFF00)',
  }
  for (const [token, value] of Object.entries(expected)) {
    expect(root.style.getPropertyValue(token), token).toBe(value)
  }
})
