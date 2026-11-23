// @vitest-environment jsdom
import { beforeAll, expect, it, vi } from 'vitest'
import { parseColor } from '../src/renderer/public/theme-palette.js'

beforeAll(async () => {
  window.matchMedia = vi.fn(() => Object.assign(new EventTarget(), { matches: false }))
  await import('../src/renderer/public/theme-start.js')
  window.perkosTheme.choose('base-light')
})

const token = name => document.documentElement.style.getPropertyValue(name)

it('applies the Base Light palette and the blue logo stops', () => {
  expect(document.documentElement.dataset.theme).toBe('base-light')
  expect(document.documentElement.dataset.themeScheme).toBe('light')
  const expected = {
    '--bg-rgb': '255, 255, 255',
    '--surface-rgb': '238, 240, 243',
    '--bg-raised-rgb': '238, 240, 243',
    '--surface-hover-rgb': '222, 225, 231',
    '--text': '#0A0B0D',
    '--text-muted': '#5B616E',
    '--text-muted-surface-2': '#0A0B0D',
    '--line': '#B1B7C3',
    '--ember-rgb': '0, 0, 255',
    '--ember-soft-rgb': '0, 0, 255',
    '--accent-fill': '#0000FF',
    '--accent-fill-ink': '#FFFFFF',
    '--logo-start-rgb': '0, 0, 255',
    '--logo-end-rgb': '0, 0, 255',
    '--bar-fill': '#FFFFFF',
    '--ok-rgb': '59, 122, 0',
    '--warn-rgb': '122, 94, 0',
    '--danger-rgb': '192, 48, 15',
  }
  for (const [name, value] of Object.entries(expected)) {
    expect(token(name), name).toBe(value)
  }
  expect(token('--brand-gradient')).toBe('')
})

function luminance(name) {
  const value = token(name)
  const { channels } = parseColor(name.endsWith('-rgb') ? `rgb(${value})` : value)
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
