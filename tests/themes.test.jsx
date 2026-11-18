// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ThemesSection } from '../src/renderer/src/settings/ThemesSection'

const html = readFileSync('src/renderer/index.html', 'utf8')
const boot = readFileSync('src/renderer/public/theme-start.js', 'utf8')
const css = readFileSync('src/renderer/src/styles.css', 'utf8')
let media
let native
let root

function mockAppearance(target, dark) {
  const query = new target.EventTarget()
  query.matches = dark
  target.matchMedia = vi.fn(() => query)
  return query
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.localStorage.clear()
  media = mockAppearance(window, true)
  native = { setSource: vi.fn() }
  window.runtimeAppearance = native
  window.eval(boot)
})

afterEach(() => {
  if (root) act(() => root.unmount())
  root = undefined
  document.body.replaceChildren()
  delete document.documentElement.dataset.theme
  delete window.runtimeAppearance
  delete window.perkosTheme
  vi.unstubAllGlobals()
})

function openThemes() {
  root = createRoot(document.body.appendChild(document.createElement('div')))
  act(() => root.render(<ThemesSection />))
}

it('applies a theme from its card and saves it on this computer', () => {
  openThemes()
  const cards = [...document.querySelectorAll('.theme-card')]
  expect(cards.map(card => card.textContent)).toEqual(['Ember night', 'Ember day', 'High contrast', 'Copper', 'Rosewood', 'Golden hour'])
  const day = cards[1]
  act(() => day.click())
  expect(day.getAttribute('aria-pressed')).toBe('true')
  expect(document.documentElement.dataset.theme).toBe('ember-day')
  expect(localStorage.getItem('perkos.theme')).toBe('ember-day')
  expect(native.setSource).toHaveBeenLastCalledWith('light')
  media.dispatchEvent(new Event('change'))
  expect(document.documentElement.dataset.theme).toBe('ember-day')
})

it.each([
  ['rosewood', true, 'rosewood'],
  ['system', false, 'ember-day'],
  ['system', true, 'ember-night'],
  ['missing', false, 'ember-night'],
])('applies saved %s before rendering with dark appearance %s', (saved, dark, expected) => {
  const script = '<script src="/theme-start.js" blocking="render"></script>'
  expect(html.slice(0, html.indexOf('</head>'))).toContain(script)
  // Inline the external script into the test fixture to exercise parser order without a web server.
  const fixture = html
    .replace(script, () => `<script>${boot}\nwindow.bootBeforeBody = document.body === null;</script>`)
    .replace('<script type="module" src="./src/main.tsx"></script>', '<script>window.firstRenderTheme = document.documentElement.dataset.theme;</script>')
  const { window: page } = new JSDOM(fixture, {
    url: 'https://perkos.test',
    runScripts: 'dangerously',
    beforeParse(target) {
      mockAppearance(target, dark)
      target.localStorage.setItem('perkos.theme', saved)
    },
  })
  try {
    expect(page.bootBeforeBody).toBe(true)
    expect(page.firstRenderTheme).toBe(expected)
  } finally {
    page.close()
  }
})

it('updates both ways when matching the system and stops following when a card is chosen', () => {
  openThemes()
  const checkbox = document.querySelector('.theme-system input')
  act(() => checkbox.click())
  expect(document.documentElement.dataset.theme).toBe('ember-night')
  expect(localStorage.getItem('perkos.theme')).toBe('system')
  expect(native.setSource).toHaveBeenLastCalledWith('system')

  const setDark = matches => {
    media.matches = matches
    media.dispatchEvent(new Event('change'))
  }
  setDark(false)
  expect(document.documentElement.dataset.theme).toBe('ember-day')
  setDark(true)
  expect(document.documentElement.dataset.theme).toBe('ember-night')

  act(() => document.querySelector('.theme-card[aria-pressed="false"] .theme-preview[data-theme="copper"]').closest('button').click())
  expect(checkbox.checked).toBe(false)
  setDark(false)
  expect(document.documentElement.dataset.theme).toBe('copper')
})

function luminance(value) {
  const rgb = value.startsWith('#')
    ? value.slice(1).match(/../g).map(channel => parseInt(channel, 16))
    : value.split(',').map(Number)
  const linear = rgb.map(channel => {
    const srgb = channel / 255
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4
  })
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722
}

function contrast(foreground, background) {
  const values = [foreground, background].map(luminance)
  return (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05)
}

it('keeps all body text and the filled button gradient stops at 4.5:1 or more', () => {
  const style = document.head.appendChild(document.createElement('style'))
  style.textContent = css
  try {
    for (const [id, { scheme }] of Object.entries(window.perkosTheme.themes)) {
      const element = document.documentElement
      element.dataset.theme = id
      const rules = [...style.sheet.cssRules].filter(rule => rule.selectorText && element.matches(rule.selectorText))
      const token = name => rules.findLast(rule => rule.style.getPropertyValue(name))?.style.getPropertyValue(name).trim()
      expect(token('color-scheme'), id).toBe(scheme)
      for (const ink of ['--text', '--text-muted', '--text-faint']) {
        for (const surface of ['--bg-rgb', '--bg-raised-rgb', '--surface-rgb', '--surface-hover-rgb']) {
          expect(contrast(token(ink), token(surface)), `${id} ${ink} on ${surface}`).toBeGreaterThanOrEqual(4.5)
        }
      }
      for (const fill of ['--ember-rgb', '--ember-soft-rgb', '--sparky-rgb']) {
        expect(contrast(token('--primary-ink'), token(fill)), `${id} button ink on ${fill}`).toBeGreaterThanOrEqual(4.5)
      }
    }
  } finally {
    style.remove()
  }
})
