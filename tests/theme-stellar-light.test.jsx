// @vitest-environment jsdom
import { beforeAll, expect, it, vi } from 'vitest'
import { builtInThemes, parseColor } from '../src/renderer/public/theme-palette.js'

beforeAll(async () => {
  window.matchMedia = vi.fn(() => Object.assign(new EventTarget(), { matches: false }))
  await import('../src/renderer/public/theme-start.js')
  window.perkosTheme.choose('stellar-light')
})

const token = name => document.documentElement.style.getPropertyValue(name)

it('applies the Stellar Light palette and its yellow gradient endpoints', () => {
  const root = document.documentElement
  expect(root.dataset.theme).toBe('stellar-light')
  expect(root.dataset.themeScheme).toBe('light')
  expect(builtInThemes['stellar-light'].mark).toBeUndefined()
  const expected = {
    '--bg-rgb': '255, 255, 255',
    '--surface-rgb': '246, 247, 248',
    '--bg-raised-rgb': '246, 247, 248',
    '--surface-hover-rgb': '236, 237, 239',
    '--text': '#0F0F0F',
    '--text-muted': '#5A5A5A',
    '--text-muted-surface-2': '#0F0F0F',
    '--line': '#C9CACC',
    '--ember-rgb': '91, 75, 176',
    '--ember-soft-rgb': '91, 75, 176',
    '--accent-fill': '#FDDA24',
    '--accent-fill-ink': '#0F0F0F',
    '--primary-ink': '#0F0F0F',
    '--ok-rgb': '0, 112, 122',
    '--warn-rgb': '122, 94, 0',
    '--danger-rgb': '192, 57, 43',
    '--bar-fill': '#FFFFFF',
    '--logo-start-rgb': '253, 218, 36',
    '--logo-end-rgb': '253, 218, 36',
    '--brand-gradient': '',
  }
  for (const [name, value] of Object.entries(expected)) {
    expect(token(name), name).toBe(value)
  }
})

function luminance(name) {
  const color = token(name)
  const channels = parseColor(name.endsWith('-rgb') ? `rgb(${color})` : color).channels
  const [red, green, blue] = channels.map(channel => {
    const srgb = channel / 255
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

it.each([
  ...['--bg-rgb', '--surface-rgb', '--bg-raised-rgb', '--bar-fill'].flatMap(fill =>
    ['--text', '--text-muted'].map(ink => [ink, fill]),
  ),
  ...['--ok-rgb', '--warn-rgb', '--danger-rgb'].flatMap(ink =>
    ['--bg-rgb', '--surface-rgb'].map(fill => [ink, fill]),
  ),
  ['--text', '--surface-hover-rgb'],
  ['--text-muted-surface-2', '--surface-hover-rgb'],
  ['--primary-ink', '--accent-fill'],
  ['--accent-fill-ink', '--accent-fill'],
  ['--team-picker-ink', '--ember-soft-rgb'],
  ['--stop-ink', '--danger-rgb'],
  ['--stop-ink', '--warn-rgb'],
])('keeps %s on %s at 4.5:1 or more', (ink, fill) => {
  const values = [luminance(ink), luminance(fill)]
  expect((Math.max(...values) + 0.05) / (Math.min(...values) + 0.05)).toBeGreaterThanOrEqual(4.5)
})
