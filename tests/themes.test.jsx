// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ThemesSection } from '../src/renderer/src/settings/ThemesSection'

const html = readFileSync('src/renderer/index.html', 'utf8')
// jsdom runs classic scripts in its window. Inline the two modules in dependency order.
const palette = readFileSync('src/renderer/public/theme-palette.js', 'utf8').replace(/^export /gm, '')
const startup = readFileSync('src/renderer/public/theme-start.js', 'utf8').replace(/^import .*\n/, '')
const boot = `(() => {
${palette}
${startup}
})()`
const css = readFileSync('src/renderer/src/styles.css', 'utf8')
let media
let reducedMotion
let native
let root

function mockAppearance(target, dark) {
  const query = new target.EventTarget()
  query.matches = dark
  target.matchMedia = vi.fn(name => name === '(prefers-color-scheme: dark)' ? query : (target === window ? reducedMotion : { matches: false }))
  return query
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.localStorage.clear()
  reducedMotion = { matches: false }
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
  delete document.startViewTransition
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
  ['system', false, 'golden-hour', { dark: 'copper', light: 'golden-hour' }],
  ['system', true, 'copper', { dark: 'copper', light: 'golden-hour' }],
  ['system', true, 'ember-night', { dark: 'golden-hour', light: 'missing' }],
  ['missing', false, 'ember-night'],
])('applies saved %s before rendering with dark appearance %s (%s)', (saved, dark, expected, pair) => {
  const script = '<script type="module" src="/theme-start.js" blocking="render"></script>'
  expect(html.slice(0, html.indexOf('</head>'))).toContain(script)
  // Inline the external script into the test fixture to exercise parser order without a web server.
  const fixture = html
    .replace(script, () => `<script>${boot}</script>`)
    .replace('<script type="module" src="./src/main.tsx"></script>', '<script>window.firstRenderTheme = document.documentElement.dataset.theme;</script>')
  let query
  const { window: page } = new JSDOM(fixture, {
    url: 'https://perkos.test',
    runScripts: 'dangerously',
    beforeParse(target) {
      query = mockAppearance(target, dark)
      target.localStorage.setItem('perkos.theme', saved)
      for (const [scheme, id] of Object.entries(pair ?? {})) target.localStorage.setItem(`perkos.theme.${scheme}`, id)
    },
  })
  try {
    expect(page.firstRenderTheme).toBe(expected)
    if (pair?.dark === 'copper') {
      for (const matches of [!dark, dark]) {
        query.matches = matches
        query.dispatchEvent(new page.Event('change'))
        expect(page.document.documentElement.dataset.theme).toBe(matches ? pair.dark : pair.light)
      }
    }
  } finally {
    page.close()
  }
})

it('updates both ways when matching the system and stops following when a card is chosen', () => {
  openThemes()
  const checkbox = document.querySelector('.theme-system input:not([role])')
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

  const [darkPicker, lightPicker] = document.querySelectorAll('.theme-system-pickers select')
  expect([...darkPicker.options].map(option => option.value)).toEqual(['ember-night', 'high-contrast', 'copper', 'rosewood'])
  expect([...lightPicker.options].map(option => option.value)).toEqual(['ember-day', 'golden-hour'])
  for (const [picker, id] of [[darkPicker, 'copper'], [lightPicker, 'golden-hour']]) {
    act(() => {
      picker.value = id
      picker.dispatchEvent(new Event('change', { bubbles: true }))
    })
  }
  expect(localStorage.getItem('perkos.theme.dark')).toBe('copper')
  expect(localStorage.getItem('perkos.theme.light')).toBe('golden-hour')
  expect(document.documentElement.dataset.theme).toBe('copper')
  setDark(false)
  expect(document.documentElement.dataset.theme).toBe('golden-hour')
  setDark(true)
  expect(document.documentElement.dataset.theme).toBe('copper')

  act(() => document.querySelector('.theme-preview[data-theme="copper"]').closest('button').click())
  expect(checkbox.checked).toBe(false)
  setDark(false)
  expect(document.documentElement.dataset.theme).toBe('copper')
})

it('uses the current theme for its scheme when enabling system matching for the first time', () => {
  window.perkosTheme.choose('rosewood')
  openThemes()
  act(() => document.querySelector('.theme-system input:not([role])').click())
  expect(document.documentElement.dataset.theme).toBe('rosewood')
  expect(localStorage.getItem('perkos.theme.dark')).toBe('rosewood')
})

it('shows a fallback when the startup script is unavailable', () => {
  delete window.perkosTheme
  openThemes()
  expect(document.body.textContent).toContain('Theme controls are unavailable.')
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

function themeData(tokens = { '--text': '#123456' }) {
  return { version: 1, name: 'Shared theme', scheme: 'dark', tokens }
}

function action(label, scope = document) {
  return [...scope.querySelectorAll('button')].find(button => button.textContent === label)
}

async function importFile(text) {
  const input = document.querySelector('input[type=file]')
  const file = new File([text], 'shared.perkos-theme.json', { type: 'application/json' })
  Object.defineProperty(input, 'files', { configurable: true, value: [file] })
  await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })))
}

it.each([
  [JSON.stringify(themeData({ '--unknown': '#000' })), 'Unknown theme token: --unknown.'],
  [JSON.stringify(themeData({ '--text': 'url(https://example.com/image)' })), 'Invalid value for --text.'],
  [JSON.stringify(themeData({ '--font-display': 'expression(alert(1))' })), 'Invalid value for --font-display.'],
  ['é'.repeat(16385), 'Theme files must be 32 KB or smaller.'],
])('refuses an invalid file and leaves the window unchanged (%#)', async (text, reason) => {
  openThemes()
  await importFile(text)
  expect(document.querySelector('[role=alert]').textContent).toBe(reason)
  expect(action('Use')).toBeUndefined()
  expect(document.documentElement.dataset.theme).toBe('ember-night')
})

it('exports every built-in palette and round-trips one through the import preview', async () => {
  const stylesheet = document.head.appendChild(document.createElement('style'))
  stylesheet.textContent = css
  const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:theme')
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  try {
    openThemes()
    const exports = [...document.querySelectorAll('.theme-entry')].map(entry => action('Export', entry))
    for (const button of exports) act(() => button.click())
    expect(createUrl).toHaveBeenCalledTimes(6)
    const palettes = await Promise.all(createUrl.mock.calls.map(async ([blob]) => {
      const text = await blob.text()
      return window.perkosTheme.parseTheme(text, blob.size)
    }))
    const day = palettes[1]
    expect(day).toMatchObject({ name: 'Ember day', version: 1, scheme: 'light', tokens: { '--bg-rgb': '#fff8ef' } })
    expect(click.mock.contexts[1].download).toBe('ember-day.perkos-theme.json')
    const file = await createUrl.mock.calls[1][0].text()
    await importFile(file)
    expect(document.querySelector('.theme-form .theme-preview').dataset.themeScheme).toBe('light')
    expect(document.documentElement.dataset.theme).toBe('ember-night')
    act(() => action('Cancel').click())
    expect(Object.keys(window.perkosTheme.themes)).toHaveLength(6)
    await importFile(file)
    act(() => action('Use').click())
    const id = window.perkosTheme.getPreference()
    expect(window.perkosTheme.getCustomTheme(id)).toEqual(day)
    expect(document.documentElement.style.getPropertyValue('--bg-rgb')).toBe('255, 248, 239')
    expect(document.documentElement.dataset.themeScheme).toBe('light')
    expect(native.setSource).toHaveBeenLastCalledWith('light')
    await new Promise(resolve => setTimeout(resolve, 0))
  } finally {
    stylesheet.remove()
    createUrl.mockRestore()
    revokeUrl.mockRestore()
    click.mockRestore()
  }
})

function changeInput(input, value) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

it('previews color edits, resets them, and restores a saved copy before rendering', () => {
  const stylesheet = document.head.appendChild(document.createElement('style'))
  stylesheet.textContent = css
  try {
    openThemes()
    const night = document.querySelector('.theme-entry')
    expect(action('Delete', night)).toBeUndefined()
    act(() => action('Duplicate', night).click())
    const documentRoot = document.documentElement
    const picker = () => [...document.querySelectorAll('.theme-color')].find(label => label.textContent === 'bg-rgb').querySelector('input')
    const initial = picker().value
    changeInput(picker(), '#224466')
    expect(documentRoot.style.getPropertyValue('--bg-rgb')).toBe('34, 68, 102')
    act(() => action('Reset').click())
    expect(picker().value).toBe(initial)
    act(() => action('Cancel').click())
    expect(documentRoot.style.getPropertyValue('--bg-rgb')).toBe('')
    act(() => action('Duplicate').click())
    changeInput(picker(), '#336699')
    act(() => action('Save').click())
    const id = window.perkosTheme.getPreference()
    const copy = document.querySelector('[aria-label="Ember night copy"]')
    act(() => action('Rename', copy).click())
    changeInput(document.querySelector('.theme-form input'), 'My palette')
    act(() => action('Save').click())
    const { window: page } = new JSDOM(`<head><script>${boot}</script></head>`, {
      url: 'https://perkos.test',
      runScripts: 'dangerously',
      beforeParse(target) {
        mockAppearance(target, true)
        for (const key of ['perkos.theme', 'perkos.theme.custom']) {
          target.localStorage.setItem(key, localStorage.getItem(key))
        }
      },
    })
    try {
      expect(page.document.documentElement.dataset.theme).toBe(id)
      expect(page.document.documentElement.style.getPropertyValue('--bg-rgb')).toBe('51, 102, 153')
      expect(page.perkosTheme.themes[id].label).toBe('My palette')
    } finally {
      page.close()
    }
    act(() => action('Delete', document.querySelector('[aria-label="My palette"]')).click())
    expect(window.perkosTheme.getCustomTheme(id)).toBeUndefined()
    expect(documentRoot.dataset.theme).toBe('ember-night')
    expect(documentRoot.style.getPropertyValue('--bg-rgb')).toBe('')
  } finally {
    stylesheet.remove()
  }
})


it('transitions the whole window for 200 ms and applies immediately under reduced motion', async () => {
  document.startViewTransition = vi.fn(update => ({
    finished: Promise.resolve().then(update),
    skipTransition: vi.fn(),
  }))
  const theme = window.perkosTheme
  const root = document.documentElement
  theme.setProjectTheme('copper')
  expect(root.dataset.theme).toBe('ember-night')
  expect(document.startViewTransition).toHaveBeenCalledOnce()
  await document.startViewTransition.mock.results[0].value.finished
  expect(root.dataset.theme).toBe('copper')
  expect(css).toMatch(/::view-transition-new\(root\)\s*\{\s*animation-duration: 200ms/)
  reducedMotion.matches = true
  theme.setProjectTheme('golden-hour')
  expect(root.dataset.theme).toBe('golden-hour')
  expect(document.startViewTransition).toHaveBeenCalledOnce()
})

it('gives High contrast and both Match the system choices priority over the project', () => {
  const theme = window.perkosTheme
  const root = document.documentElement
  theme.setProjectTheme('rosewood')
  expect(root.dataset.theme).toBe('rosewood')
  theme.choose('high-contrast')
  expect(root.dataset.theme).toBe('high-contrast')

  theme.chooseSystemTheme('dark', 'copper')
  theme.chooseSystemTheme('light', 'golden-hour')
  theme.choose('system')
  expect(root.dataset.theme).toBe('copper')
  media.matches = false
  media.dispatchEvent(new Event('change'))
  expect(root.dataset.theme).toBe('golden-hour')
  theme.choose('ember-day')
  expect(root.dataset.theme).toBe('rosewood')
})

it('uses the Settings switch to disable project palettes and keeps that choice after restart', () => {
  openThemes()
  const toggle = document.querySelector('[role="switch"]')
  const theme = window.perkosTheme
  const root = document.documentElement
  const custom = { name: 'Project colors', version: 1, scheme: 'light', tokens: { '--text': '#123456' } }
  expect(toggle.checked).toBe(true)
  theme.setProjectTheme(custom)
  expect(root.dataset.themeScheme).toBe('light')
  expect(root.style.getPropertyValue('--text')).toBe('#123456')
  act(() => toggle.click())
  expect(toggle.checked).toBe(false)
  expect(root.dataset.theme).toBe('ember-night')
  expect(root.style.getPropertyValue('--text')).toBe('')
  theme.setProjectTheme('copper')
  expect(root.dataset.theme).toBe('ember-night')
  act(() => toggle.click())
  expect(root.dataset.theme).toBe('copper')
  act(() => toggle.click())

  window.eval(boot)
  window.perkosTheme.setProjectTheme(custom)
  expect(window.perkosTheme.getUseProjectThemes()).toBe(false)
  expect(root.dataset.theme).toBe('ember-night')
})
