// @vitest-environment jsdom
import { beforeAll, expect, it, vi } from 'vitest'
import { parseColor } from '../src/renderer/public/theme-palette.js'

beforeAll(async () => {
  window.matchMedia = vi.fn(() => Object.assign(new EventTarget(), { matches: false }))
  await import('../src/renderer/public/theme-start.js')
  window.perkosTheme.choose('ethereum')
})

const token = name => document.documentElement.style.getPropertyValue(name)

it('applies the Ethereum diamond palette', () => {
  expect(document.documentElement.dataset.theme).toBe('ethereum')
  const expected = {
    '--bg-rgb': '11, 11, 18',
    '--surface-rgb': '22, 22, 31',
    '--bg-raised-rgb': '22, 22, 31',
    '--surface-hover-rgb': '34, 34, 46',
    '--text': '#EDEDF3',
    '--text-muted': '#8A92B2',
    '--text-muted-surface-2': '#EDEDF3',
    '--line': '#454A75',
    '--ember-rgb': '179, 141, 240',
    '--accent-fill': '#B38DF0',
    '--ember-soft-rgb': '138, 146, 178',
    '--ok-rgb': '22, 163, 74',
    '--warn-rgb': '252, 211, 77',
    '--danger-rgb': '252, 165, 165',
    '--logo-start-rgb': '98, 104, 143',
    '--logo-end-rgb': '179, 141, 240',
    '--brand-gradient': 'linear-gradient(90deg, #62688F, #B38DF0)',
    '--bar-fill': '#0B0B12',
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
