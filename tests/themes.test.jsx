// @vitest-environment jsdom
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { networkTheme } from '../src/renderer/public/theme-palette.js'
import { ThemesSection } from '../src/renderer/src/settings/ThemesSection'
import { ThemePreview } from '../src/renderer/src/ThemePreview'
import stellarLogo from '../src/renderer/src/assets/theme-marks/stellar-logo-white.png'
import { SettingsView } from '../src/renderer/src/settings/SettingsView'
import { stellarNotices, themeNotices } from '../src/shared/trademarks'

// Full Settings renders and stylesheet-based palette round trips can exceed five seconds under load.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

const html = readFileSync('src/renderer/index.html', 'utf8')
// jsdom runs classic scripts in its window. Inline the two modules in dependency order.
const palette = readFileSync('src/renderer/public/theme-palette.js', 'utf8').replace(/^export /gm, '')
const startup = readFileSync('src/renderer/public/theme-start.js', 'utf8').replace(/^import .*\n/, '')
const boot = `(() => {
${palette}
${startup}
})()`
const networks = [
  ['ethereum', 'Ethereum'], ['base', 'Base'], ['base-light', 'Base Light', 'light'], ['solana', 'Solana'],
  ['robinhood-chain', 'Robinhood Chain'], ['stellar', 'Stellar'],
  ['stellar-light', 'Stellar Light', 'light'], ['stacks', 'Stacks'],
]
const networkNames = networks.map(([, name]) => name)
const darkNetworkNames = networks.filter(([, , scheme]) => scheme !== 'light').map(([, name]) => name)

it.each([
  [['#112233', '#667788'], 'linear-gradient(90deg, #112233, #667788)'],
  [['#112233', '#445566', '#667788'], 'linear-gradient(90deg, #112233, #445566, #667788)'],
])('builds a light network palette with gradient %j and a bar fill', (gradient, brandGradient) => {
  const theme = networkTheme('Test network', {
    scheme: 'light', gradient, bar: '#ffffff',
    bg: '#ffffff', surface: '#eeeeee', surface2: '#dddddd', text: '#222222', muted: '#555555',
    muted2: '#444444', border: '#aaaaaa', primary: '#333333', secondary: '#444444',
    success: '#006600', warning: '#663300', danger: '#880000',
  })
  expect(theme.scheme).toBe('light')
  expect(theme.palette.scheme).toBe('light')
  expect(theme.palette.tokens).toMatchObject({
    '--logo-start-rgb': '#112233',
    '--logo-end-rgb': '#667788',
    '--brand-gradient': brandGradient,
    '--bar-fill': '#ffffff',
  })
  const json = JSON.stringify(theme.palette)
  expect(window.perkosTheme.parseTheme(json, json.length)).toEqual(theme.palette)
})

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
  delete document.documentElement.dataset.themeScheme
  document.documentElement.removeAttribute('style')
  delete document.startViewTransition
  delete window.runtimeAppearance
  delete window.perkosTheme
  vi.unstubAllGlobals()
})

function openThemes() {
  root = createRoot(document.body.appendChild(document.createElement('div')))
  act(() => root.render(<ThemesSection />))
}

async function openGeneralAndThemes() {
  vi.stubGlobal('perkos', {
    nodes: { self: async () => ({}) },
    onEvent: () => () => {},
  })
  const noop = () => {}
  const props = {
    runtimes: [], connections: [], profile: { name: 'Ana', introduced: true },
    onTab: noop, onProfile: noop, onRunSetup: noop,
  }
  root = createRoot(document.body.appendChild(document.createElement('div')))
  await act(async () => root.render(<>
    <SettingsView {...props} tab="general" />
    <SettingsView {...props} tab="themes" />
  </>))
}

const globalTheme = () => document.querySelector('button[aria-label="Global theme"]')
function chooseGlobalTheme(label) {
  act(() => globalTheme().click())
  const options = [...document.querySelectorAll('[role="listbox"][aria-label="Global theme"] [role="option"]')]
  act(() => options.find(option => option.textContent === label).click())
}

it('shares one live global preference between General and Themes and restores it on restart', async () => {
  window.perkosTheme.saveTheme(themeData())
  const custom = window.perkosTheme.getPreference()
  await openGeneralAndThemes()
  expect(globalTheme().textContent).toBe('Shared theme')

  const card = label => [...document.querySelectorAll('.theme-card')].find(button => button.textContent === label)
  // Change selection while the project keeps the same visible palette.
  act(() => window.perkosTheme.setProjectTheme('copper', false))
  chooseGlobalTheme('Ember day')
  expect(card('Ember day').getAttribute('aria-pressed')).toBe('true')
  expect(document.documentElement.dataset.theme).toBe('copper')
  expect(localStorage.getItem('perkos.theme')).toBe('ember-day')

  act(() => card('Matrix').click())
  expect(globalTheme().textContent).toBe('Matrix')
  chooseGlobalTheme('Shared theme')
  expect(card('Shared theme').getAttribute('aria-pressed')).toBe('true')
  expect(localStorage.getItem('perkos.theme')).toBe(custom)
  const storedKeys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))
  expect(storedKeys.sort()).toEqual(['perkos.theme', 'perkos.theme.custom'])

  act(() => root.unmount())
  window.eval(boot)
  await openGeneralAndThemes()
  expect(document.documentElement.dataset.theme).toBe(custom)
  expect(globalTheme().textContent).toBe('Shared theme')
  expect(card('Shared theme').getAttribute('aria-pressed')).toBe('true')
  chooseGlobalTheme('PerkOS')
})

it('shows system matching in General and keeps the saved dark and light pair', async () => {
  const appearance = window.perkosTheme
  appearance.chooseSystemTheme('dark', 'perkos')
  appearance.chooseSystemTheme('light', 'golden-hour')
  appearance.choose('system')
  await openGeneralAndThemes()
  expect(globalTheme().textContent).toBe('Match the system')
  expect(document.documentElement.dataset.theme).toBe('perkos')

  chooseGlobalTheme('Matrix')
  const system = document.querySelector('button[aria-label="Match the system"]')
  expect(system.getAttribute('aria-checked')).toBe('false')
  chooseGlobalTheme('Match the system')
  expect(system.getAttribute('aria-checked')).toBe('true')
  expect(localStorage.getItem('perkos.theme.dark')).toBe('perkos')
  expect(localStorage.getItem('perkos.theme.light')).toBe('golden-hour')
  media.matches = false
  act(() => media.dispatchEvent(new Event('change')))
  expect(document.documentElement.dataset.theme).toBe('golden-hour')
  expect(globalTheme().textContent).toBe('Match the system')

  act(() => system.click())
  expect(globalTheme().textContent).toBe('Golden hour')
  act(() => system.click())
  expect(globalTheme().textContent).toBe('Match the system')
  expect(localStorage.getItem('perkos.theme.dark')).toBe('perkos')
  expect(localStorage.getItem('perkos.theme.light')).toBe('golden-hour')
})

it('applies a theme from its card and saves it on this computer', () => {
  openThemes()
  const cards = [...document.querySelectorAll('.theme-card')]
  expect(cards[0].getAttribute('aria-pressed')).toBe('true')
  expect(localStorage.getItem('perkos.theme')).toBeNull()
  act(() => cards[1].click())
  expect(cards[1].getAttribute('aria-pressed')).toBe('true')
  expect(document.documentElement.dataset.theme).toBe('perkos-light')
  expect(localStorage.getItem('perkos.theme')).toBe('perkos-light')
  expect(native.setSource).toHaveBeenLastCalledWith('light')
  const retro = cards.find(card => card.textContent === 'Retro Pop')
  act(() => retro.click())
  expect(retro.getAttribute('aria-pressed')).toBe('true')
  expect(document.documentElement.dataset.theme).toBe('retro-pop')
  expect(localStorage.getItem('perkos.theme')).toBe('retro-pop')
  expect(native.setSource).toHaveBeenLastCalledWith('light')
  media.dispatchEvent(new Event('change'))
  expect(document.documentElement.dataset.theme).toBe('retro-pop')
})

it('shows only the original Stellar mark, inside the Stellar tile on its dark swatch', () => {
  openThemes()
  expect(Object.entries(window.perkosTheme.themes)
    .filter(([, theme]) => Object.hasOwn(theme, 'mark'))
    .map(([id, { mark }]) => [id, mark])).toEqual([['stellar', 'stellar-logo-white.png']])
  const card = document.querySelector('button[aria-label="Stellar theme"]')
  const image = card.querySelector('.theme-preview[data-theme="stellar"] > img')
  expect([...document.querySelectorAll('.theme-grid img')]).toEqual([image])
  expect(image.getAttribute('src')).toBe(stellarLogo)
  expect(image.getAttribute('alt')).toBe('')
  const style = document.head.appendChild(document.createElement('style'))
  style.textContent = css
  try {
    const rendered = getComputedStyle(image)
    expect(rendered.height).toBe('16px')
    expect(rendered.width).toBe('auto')
    expect(getComputedStyle(image.parentElement).getPropertyValue('--bg-rgb')).toBe('15, 15, 15')
    expect(parseFloat(getComputedStyle(image.parentElement).padding)).toBeGreaterThanOrEqual(4)
    for (const property of ['filter', 'mask', 'mask-image', 'transform', 'rotate', 'clip-path']) {
      expect(['', 'none'], property).toContain(rendered.getPropertyValue(property))
    }
    expect(['', 'none', 'currentcolor none']).toContain(rendered.boxShadow)
  } finally {
    style.remove()
  }

  act(() => card.click())
  act(() => root.render(<ThemePreview id="stellar" />))
  expect(document.documentElement.dataset.theme).toBe('stellar')
  expect(document.querySelector('.theme-preview[data-theme="stellar"]')).not.toBeNull()
  expect(document.querySelector('img')).toBeNull()
})

it('shows a miniature board and Sparky chat using the network theme’s state colors', () => {
  openThemes()
  const preview = document.querySelector('.theme-preview[data-theme="base"]')
  expect(preview.querySelector('.theme-preview-rail')).not.toBeNull()
  expect(preview.querySelector('.theme-preview-topbar .theme-preview-logo')).not.toBeNull()
  expect([...preview.querySelectorAll('.theme-preview-column')].map(column =>
    column.querySelectorAll('.theme-preview-task').length,
  )).toEqual([2, 3, 2])
  expect(preview.querySelector('.theme-preview-chat .theme-preview-bubble')).not.toBeNull()
  expect(preview.querySelector('.theme-preview-chat .theme-preview-button')).not.toBeNull()

  const style = document.head.appendChild(document.createElement('style'))
  style.textContent = css
  try {
    for (const [state, color] of [
      ['done', 'rgb(102, 200, 0)'],
      ['waiting', 'rgb(255, 209, 47)'],
      ['failed', 'rgb(255, 138, 112)'],
    ]) {
      const marks = preview.querySelectorAll(`.theme-preview-task .theme-preview-status[data-state="${state}"]`)
      expect(marks).toHaveLength(1)
      expect(getComputedStyle(marks[0]).backgroundColor).toBe(color)
    }
  } finally {
    style.remove()
  }
})

it('shows the verbatim notices under the focused or selected tile and keeps the fallback credits visible', () => {
  openThemes()
  const notices = [
    '"Stellar" is a trademark of the Stellar Development Foundation. All rights reserved.',
    'This is independent software, not affiliated with, sponsored or endorsed by the Stellar Development Foundation.',
  ]
  expect(stellarNotices).toBe(themeNotices.stellar)
  const card = document.querySelector('button[aria-label="Stellar theme"]')
  const tileNotices = () => [...card.parentElement.querySelectorAll('.theme-notices p')].map(p => p.textContent)
  const credits = document.querySelector('section[aria-labelledby="theme-trademarks-title"]')
  expect(credits.querySelector('h4').textContent).toBe('Trademarks')
  expect([...credits.querySelectorAll('p')].map(p => p.textContent)).toEqual(notices)
  expect(tileNotices()).toEqual([])
  act(() => card.focus())
  expect(tileNotices()).toEqual(notices)
  act(() => card.blur())
  expect(tileNotices()).toEqual([])
  act(() => card.click())
  expect(card.getAttribute('aria-pressed')).toBe('true')
  expect(tileNotices()).toEqual(notices)
  act(() => document.querySelector('.theme-card').click())
  expect(tileNotices()).toEqual([])
})

it('shows a data-defined network mark and its notices and includes all networks in the credits', () => {
  const id = 'test-network'
  const notices = ['Test network trademark.', 'Test network affiliation notice.']
  const themes = window.perkosTheme.themes
  themes[id] = { ...themes.stellar, label: 'Test Network', caption: 'A test network' }
  themeNotices[id] = notices
  try {
    openThemes()
    const card = document.querySelector('button[aria-label="Test Network theme"]')
    const stellar = document.querySelector('button[aria-label="Stellar theme"]')
    const readNotices = element => [...element.querySelectorAll('.theme-notices p')].map(p => p.textContent)
    expect(card.querySelector('.theme-preview-mark').getAttribute('src')).toBe(stellarLogo)
    expect(readNotices(card.parentElement)).toEqual([])
    act(() => card.focus())
    expect(readNotices(card.parentElement)).toEqual(notices)
    expect(readNotices(stellar.parentElement)).toEqual([])
    act(() => stellar.focus())
    expect(readNotices(card.parentElement)).toEqual([])
    expect(readNotices(stellar.parentElement)).toEqual(stellarNotices)
    act(() => card.click())
    expect(card.getAttribute('aria-pressed')).toBe('true')
    expect(readNotices(card.parentElement)).toEqual(notices)
    expect(readNotices(document.querySelector('.theme-trademarks'))).toEqual([...stellarNotices, ...notices])

    // Check the Electron entry point's wiring without starting the desktop app.
    const main = readFileSync('src/main/index.ts', 'utf8')
    expect(main).toContain("import { networkNotices, themeNotices } from '../shared/trademarks'")
    expect(main).toContain("credits: ['Trademarks', ...Object.values(themeNotices).flat()].join('\\n\\n')")
  } finally {
    delete themeNotices[id]
  }
})

it.each([
  [null, true, 'perkos'],
  [null, false, 'perkos'],
  ['ember-night', false, 'ember-night'],
  ['matrix', false, 'matrix'],
  ['retro-pop', true, 'retro-pop'],
  ['rosewood', true, 'rosewood'],
  ['system', false, 'ember-day'],
  ['system', true, 'ember-night'],
  ['system', false, 'ember-day', { dark: 'perkos' }],
  ['system', false, 'golden-hour', { dark: 'copper', light: 'golden-hour' }],
  ['system', true, 'copper', { dark: 'copper', light: 'golden-hour' }],
  ['system', true, 'ember-night', { dark: 'golden-hour', light: 'missing' }],
  ['missing', false, 'perkos'],
])('applies the preference %s before rendering with dark appearance %s (%s)', (saved, dark, expected, pair) => {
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
      if (saved !== null) target.localStorage.setItem('perkos.theme', saved)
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
  const checkbox = document.querySelector('button[aria-label="Match the system"]')
  act(() => checkbox.click())
  expect(document.documentElement.dataset.theme).toBe('perkos')
  expect(localStorage.getItem('perkos.theme')).toBe('system')
  expect(native.setSource).toHaveBeenLastCalledWith('system')

  const setDark = matches => {
    media.matches = matches
    media.dispatchEvent(new Event('change'))
  }
  setDark(false)
  expect(document.documentElement.dataset.theme).toBe('perkos-light')
  expect(localStorage.getItem('perkos.theme.light')).toBe('perkos-light')
  setDark(true)
  expect(document.documentElement.dataset.theme).toBe('perkos')

  for (const [label, names, chosen] of [
    ['Dark theme', ['PerkOS', 'Ember', 'Matrix', 'High contrast', 'Copper', 'Rosewood', ...darkNetworkNames], 'Copper'],
    ['Light theme', ['PerkOS Light', 'Retro Pop', 'Ember Day', 'Golden Hour', 'Base Light', 'Stellar Light'], 'Golden Hour'],
  ]) {
    act(() => document.querySelector(`button[aria-label="${label}"]`).click())
    const options = [...document.querySelectorAll('[role="option"]')]
    expect(options.map(option => option.textContent.toLowerCase())).toEqual(names.map(name => name.toLowerCase()))
    act(() => options.find(option => option.textContent.toLowerCase() === chosen.toLowerCase()).click())
  }
  expect(localStorage.getItem('perkos.theme.dark')).toBe('copper')
  expect(localStorage.getItem('perkos.theme.light')).toBe('golden-hour')
  expect(document.documentElement.dataset.theme).toBe('copper')
  setDark(false)
  expect(document.documentElement.dataset.theme).toBe('golden-hour')
  setDark(true)
  expect(document.documentElement.dataset.theme).toBe('copper')

  act(() => document.querySelector('.theme-preview[data-theme="copper"]').closest('button').click())
  expect(checkbox.getAttribute('aria-checked')).toBe('false')
  setDark(false)
  expect(document.documentElement.dataset.theme).toBe('copper')
})

it('keeps Ember Day as the light fallback when enabling system matching from Copper', () => {
  window.perkosTheme.choose('copper')
  openThemes()
  act(() => document.querySelector('button[aria-label="Match the system"]').click())
  expect(document.documentElement.dataset.theme).toBe('copper')
  expect(localStorage.getItem('perkos.theme.dark')).toBe('copper')
  media.matches = false
  act(() => media.dispatchEvent(new Event('change')))
  expect(document.documentElement.dataset.theme).toBe('ember-day')
})

it('shows a fallback when the startup script is unavailable', () => {
  delete window.perkosTheme
  openThemes()
  expect(document.body.textContent).toContain('Theme controls are unavailable.')
})

function rgbChannels(value) {
  const hex = /^#([\da-f]{3}|[\da-f]{6})$/i.exec(value)?.[1]
  const channels = hex?.length === 3 ? [...hex].map(digit => digit.repeat(2)) : hex?.match(/../g)
  return channels
    ? channels.map(channel => parseInt(channel, 16))
    : value.replace(/^rgb\((.*)\)$/, '$1').split(',').map(Number)
}

function luminance(value) {
  const linear = rgbChannels(value).map(channel => {
    const srgb = channel / 255
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4
  })
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722
}

function contrast(foreground, background) {
  const values = [foreground, background].map(luminance)
  return (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05)
}

let themeRules

beforeAll(() => {
  // Parse once and skip component rules that cannot provide palette tokens.
  const sheet = new CSSStyleSheet()
  sheet.replaceSync(css)
  themeRules = [...sheet.cssRules].filter(rule =>
    rule.selectorText && Array.from(rule.style).some(name => name.startsWith('--') || name === 'color-scheme'),
  )
})

function themeTokens(id) {
  const element = document.documentElement
  element.dataset.theme = id
  const rules = themeRules.filter(rule => element.matches(rule.selectorText))
  const token = name => rules.findLast(rule => rule.style.getPropertyValue(name))
    ?.style.getPropertyValue(name).trim().replace(/var\((--[\w-]+)\)/g, (_, alias) => token(alias))
  return token
}

it('keeps built-in bar text and muted text at 4.5:1 or more', () => {
  for (const [id, { palette }] of Object.entries(window.perkosTheme.themes)) {
    const token = palette ? name => palette.tokens[name] : themeTokens(id)
    const bar = token('--bar-fill')
    if (!bar) continue
    for (const ink of ['--text', '--text-muted']) {
      expect(contrast(token(ink), bar), `${id} ${ink} on --bar-fill`).toBeGreaterThanOrEqual(4.5)
    }
  }
})

it('keeps all body text and the filled button gradient stops at 4.5:1 or more', () => {
  for (const [id, { scheme }] of Object.entries(window.perkosTheme.themes)) {
    if (networks.some(([network]) => network === id)) continue
    const token = themeTokens(id)
    expect(token('color-scheme'), id).toBe(scheme)
    for (const ink of ['--text', '--text-muted', '--text-faint']) {
      for (const surface of ['--bg-rgb', '--bg-raised-rgb', '--surface-rgb', '--surface-hover-rgb']) {
        expect(contrast(token(ink), token(surface)), `${id} ${ink} on ${surface}`).toBeGreaterThanOrEqual(4.5)
      }
    }
    for (const fill of token('--accent-fill') ? ['--accent-fill'] : ['--ember-rgb', '--ember-soft-rgb', '--sparky-rgb', '--logo-start-rgb', '--logo-end-rgb']) {
      expect(contrast(token('--primary-ink'), token(fill)), `${id} gradient ink on ${fill}`).toBeGreaterThanOrEqual(4.5)
    }
    for (const ink of ['--ember-soft', '--danger-soft']) {
      for (const surface of ['--surface-rgb', '--surface-hover-rgb']) {
        expect(contrast(token(ink), token(surface)), `${id} card pill ${ink} on ${surface}`).toBeGreaterThanOrEqual(4.5)
      }
    }
  }
})

it('keeps both Sparky message tones distinct and readable across built-in themes', () => {
  for (const id of Object.keys(window.perkosTheme.themes)) {
    window.perkosTheme.choose(id)
    const cssToken = themeTokens(id)
    const token = name => document.documentElement.style.getPropertyValue(name) || cssToken(name)
    const userFill = token('--accent-fill') ?? token('--ember-rgb')
    const replyFill = token('--bg-raised-rgb')
    expect(luminance(userFill), id).not.toBe(luminance(replyFill))
    expect(contrast(token('--primary-ink'), userFill), id).toBeGreaterThanOrEqual(4.5)
    expect(contrast(token('--text'), replyFill), id).toBeGreaterThanOrEqual(4.5)
    expect(contrast(token('--text-strong'), replyFill), id).toBeGreaterThanOrEqual(4.5)
  }
})

function hueAndSaturation(value) {
  const [red, green, blue] = rgbChannels(value).map(channel => channel / 255)
  const max = Math.max(red, green, blue)
  const min = Math.min(red, green, blue)
  const chroma = max - min
  if (chroma === 0) return { hue: 0, saturation: 0 }

  const lightness = (max + min) / 2
  const saturation = chroma / (1 - Math.abs(2 * lightness - 1))
  let sector = (red - green) / chroma + 4
  if (max === red) sector = (green - blue) / chroma
  else if (max === green) sector = (blue - red) / chroma + 2
  return { hue: (sector * 60 + 360) % 360, saturation }
}

it('keeps network status colors readable, saturated, and distinct', () => {
  const themes = Object.entries(window.perkosTheme.themes).filter(([, theme]) => theme.palette)
  expect(themes.map(([id]) => id)).toEqual(networks.map(([id]) => id))
  for (const [id, { palette: { tokens } }] of themes) {
    const hues = []
    for (const status of ['--ok-rgb', '--warn-rgb', '--danger-rgb']) {
      const color = tokens[status]
      for (const surface of ['--bg-rgb', '--surface-rgb']) {
        expect(contrast(color, tokens[surface]), `${id} ${status} on ${surface}`).toBeGreaterThanOrEqual(4.5)
      }
      const { hue, saturation } = hueAndSaturation(color)
      expect(saturation, `${id} ${status} saturation`).toBeGreaterThanOrEqual(0.4)
      for (const [otherStatus, otherHue] of hues) {
        const distance = Math.abs(hue - otherHue)
        expect(Math.min(distance, 360 - distance), `${id} ${status} and ${otherStatus} hues`).toBeGreaterThanOrEqual(30)
      }
      hues.push([status, hue])
    }
  }
})

it.each(networks)('applies the %s colors and keeps text on each surface and accent fill at 4.5:1', (id, name, scheme = 'dark') => {
  openThemes()
  const entry = document.querySelector('.theme-entry[aria-label="' + name + '"]')
  expect(entry.querySelector('.theme-caption').textContent).toBe('Based on the official colors of ' + name + '. Not affiliated with or endorsed by it.')
  const preview = entry.querySelector('.theme-preview')
  expect(preview.dataset.themeScheme).toBe(scheme)
  act(() => entry.querySelector('.theme-card').click())
  const root = document.documentElement
  expect(root.dataset.theme).toBe(id)
  expect(root.dataset.themeScheme).toBe(scheme)
  const token = name => root.style.getPropertyValue(name)
  for (const [ink, fill] of [
    ['--text', '--bg-rgb'], ['--text-muted', '--bg-rgb'],
    ['--text', '--surface-rgb'], ['--text-muted', '--surface-rgb'],
    ['--text', '--bg-raised-rgb'], ['--text-muted', '--bg-raised-rgb'],
    ['--text', '--surface-hover-rgb'], ['--text-muted-surface-2', '--surface-hover-rgb'],
    ['--primary-ink', '--accent-fill'], ['--accent-fill-ink', '--accent-fill'], ['--team-picker-ink', '--ember-soft-rgb'],
    ['--stop-ink', '--danger-rgb'], ['--stop-ink', '--warn-rgb'],
  ]) {
    const foreground = token(ink)
    const background = token(fill)
    expect(foreground, ink).toBeTruthy()
    expect(background, fill).toBeTruthy()
    expect(contrast(foreground, background), id + ' ' + ink + ' (' + foreground + ') on ' + fill + ' (' + background + ')')
      .toBeGreaterThanOrEqual(4.5)
  }
  expect(preview.style.getPropertyValue('--accent-fill')).toBe(token('--accent-fill'))
  if (id === 'base') {
    expect(token('--accent-fill')).toBe('#0000FF')
    expect(token('--primary-ink')).toBe('#FFFFFF')
    expect(token('--ember-rgb')).toBe('60, 138, 255')
  }
})

it.each([
  ['base', '#B1B7C3', '#FFFFFF', '91, 97, 110'],
  ['stacks', '#B7B4B0', '#F3F2F0', '72, 71, 71'],
])('keeps %s muted labels on their official colors for each surface', (id, muted, muted2, surface2) => {
  window.perkosTheme.choose(id)
  const style = document.documentElement.style
  expect(style.getPropertyValue('--text-muted')).toBe(muted)
  expect(style.getPropertyValue('--text-muted-surface-2')).toBe(muted2)
  expect(style.getPropertyValue('--surface-hover-rgb')).toBe(surface2)
  const sheet = document.head.appendChild(document.createElement('style'))
  sheet.textContent = css
  try {
    const card = document.body.appendChild(document.createElement('div'))
    card.className = 'board-card'
    card.dataset.reviewing = 'true'
    const rules = [...sheet.sheet.cssRules].filter(rule => rule.selectorText && card.matches(rule.selectorText))
    const rule = rules.findLast(rule => rule.style.getPropertyValue('background'))
    expect(rule.style.getPropertyValue('background')).toBe('var(--surface-hover)')
    expect(rule.style.getPropertyValue('--text-muted')).toContain('var(--text-muted-surface-2,')
  } finally {
    sheet.remove()
  }
})

it.each(['perkos', 'perkos-light', 'matrix', 'retro-pop'])('keeps %s text and status colors at 4.5:1 or more on each base surface', id => {
  const token = themeTokens(id)
  const foregrounds = [
    '--text', '--text-strong', '--text-muted', '--text-faint',
    '--ok', '--warn', '--danger', '--danger-soft', '--info', '--info-soft',
    '--off', '--waiting', '--waiting-text', '--priority-high', '--dictation-error', '--learned',
    '--ember', '--ember-soft', '--ember-light', '--sparky', '--sparky-light',
    '--blue', '--lavender', '--usage-warm',
    '--diff-add-text', '--diff-remove-text', '--code-text', '--code-keyword',
    '--code-string', '--code-number', '--code-name', '--code-type',
    '--graph-text', '--graph-business-text', '--graph-brain-text', '--graph-tooltip-text',
    '--terminal-blue', '--terminal-magenta', '--terminal-cyan', '--terminal-bright-red',
    '--terminal-bright-green', '--terminal-bright-yellow', '--terminal-bright-blue',
    '--terminal-bright-magenta', '--terminal-bright-cyan', '--terminal-bright-white',
  ]
  if (['perkos', 'matrix'].includes(id)) foregrounds.push('--white')
  const surfaces = ['--bg', '--surface', '--bg-raised']
  if (id === 'retro-pop') surfaces.push('--bar-fill')
  for (const foreground of foregrounds) {
    for (const surface of surfaces) {
      expect(contrast(token(foreground), token(surface)), `${foreground} on ${surface}`).toBeGreaterThanOrEqual(4.5)
    }
  }
  // These foregrounds sit on filled controls.
  for (const [ink, fill] of [['--team-picker-ink', '--ember-soft'], ['--team-picker-ink', '--sparky'], ['--stop-ink', '--danger']]) {
    expect(contrast(token(ink), token(fill)), `${ink} on ${fill}`).toBeGreaterThanOrEqual(4.5)
  }
})

function themeData(tokens = { '--text': '#123456' }) {
  return { version: 1, name: 'Shared theme', scheme: 'dark', tokens }
}

function action(label, scope = document) {
  return [...scope.querySelectorAll('button')].find(button => button.textContent === label)
}

function openMore(entry = document.querySelector('.theme-entry')) {
  act(() => action('More', entry).click())
  return entry
}

async function importFile(text) {
  const input = document.querySelector('input[type=file]')
  const file = new File([text], 'shared.perkos-theme.json', { type: 'application/json' })
  Object.defineProperty(input, 'files', { configurable: true, value: [file] })
  await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })))
}

it('groups built-in themes in order and only shows Your themes after saving one', async () => {
  openThemes()
  const groups = () => [...document.querySelectorAll('.theme-group')].map(group => [
    group.querySelector('h4').textContent,
    [...group.querySelector('.theme-grid').children].map(entry => entry.getAttribute('aria-label')),
  ])
  const builtInGroups = [
    ['PerkOS', ['PerkOS', 'PerkOS Light']],
    ['Dark', ['Ember', 'Matrix', 'High contrast', 'Copper', 'Rosewood']],
    ['Light', ['Retro Pop', 'Ember day', 'Golden hour']],
    ['Networks', networkNames],
  ]
  expect(groups()).toEqual(builtInGroups)
  await importFile(JSON.stringify(themeData()))
  act(() => action('Use').click())
  expect(groups()).toEqual([...builtInGroups, ['Your themes', ['Shared theme']]])
})

it('filters all groups by theme name and counts the visible cards', async () => {
  openThemes()
  await importFile(JSON.stringify({ ...themeData(), name: 'Shared Ember palette' }))
  act(() => action('Use').click())
  const input = document.querySelector('input[placeholder="Filter themes"]')
  const count = document.querySelector('[role="status"]')
  const type = value => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const headings = () => [...document.querySelectorAll('.theme-group h4')].map(heading => heading.textContent)
  const names = () => [...document.querySelectorAll('.theme-entry')].map(entry => entry.getAttribute('aria-label'))

  expect(count.textContent).toBe(`Showing ${11 + networks.length} themes`)
  type('mBeR')
  expect(headings()).toEqual(['Dark', 'Light', 'Your themes'])
  expect(names()).toEqual(['Ember', 'Ember day', 'Shared Ember palette'])
  expect(count.textContent).toBe('Showing 3 themes')

  type('no matching name')
  expect(headings()).toEqual([])
  expect(count.textContent).toBe('Showing 0 themes')

  type('')
  expect(headings()).toEqual(['PerkOS', 'Dark', 'Light', 'Networks', 'Your themes'])
  expect(count.textContent).toBe(`Showing ${11 + networks.length} themes`)
})

it('opens More without applying the card and dismisses it with Escape', () => {
  openThemes()
  const matrix = document.querySelector('.theme-entry[aria-label="Matrix"]')
  expect(action('Export', matrix)).toBeUndefined()
  openMore(matrix)
  expect(window.perkosTheme.getPreference()).toBe('perkos')
  expect(action('More', matrix).getAttribute('aria-expanded')).toBe('true')
  const exportButton = action('Export', matrix)
  act(() => exportButton.focus())
  act(() => exportButton.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  expect(action('Export', matrix)).toBeUndefined()
  expect(document.activeElement).toBe(action('More', matrix))
  act(() => matrix.querySelector('.theme-card').click())
  expect(window.perkosTheme.getPreference()).toBe('matrix')
})

it.each([
  [JSON.stringify(themeData({ '--unknown': '#000' })), 'Unknown theme token: --unknown.'],
  [JSON.stringify(themeData({ '--text': 'url(https://example.com/image)' })), 'Invalid value for --text.'],
  [JSON.stringify(themeData({ '--font-display': 'expression(alert(1))' })), 'Invalid value for --font-display.'],
  [JSON.stringify(themeData({ '--outline-weight': '-3px' })), 'Invalid value for --outline-weight.'],
  [JSON.stringify(themeData({ '--shadow-style': '4px 4px 8px #000000' })), 'Invalid value for --shadow-style.'],
  ['é'.repeat(16385), 'Theme files must be 32 KB or smaller.'],
])('refuses an invalid file and leaves the window unchanged (%#)', async (text, reason) => {
  openThemes()
  await importFile(text)
  expect(document.querySelector('[role=alert]').textContent).toBe(reason)
  expect(action('Use')).toBeUndefined()
  expect(document.documentElement.dataset.theme).toBe('perkos')
})

it('exports every built-in palette and re-imports representative themes', async () => {
  const stylesheet = document.head.appendChild(document.createElement('style'))
  stylesheet.textContent = css
  const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:theme')
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  try {
    openThemes()
    for (const entry of document.querySelectorAll('.theme-entry')) {
      openMore(entry)
      act(() => action('Export', entry).click())
    }
    expect(createUrl).toHaveBeenCalledTimes(10 + networks.length)
    const palettes = await Promise.all(createUrl.mock.calls.map(async ([blob]) => {
      const text = await blob.text()
      return window.perkosTheme.parseTheme(text, blob.size)
    }))
    // Keep the previous snapshot as a regression check for the palettes it covers.
    expect(Object.fromEntries(palettes.filter(({ name }) => !['Retro Pop', 'PerkOS Light'].includes(name)).map(({ name, scheme, tokens }) => [
      name, createHash('sha256').update(JSON.stringify([scheme, Object.entries(tokens).sort()])).digest('hex'),
    ]))).toMatchSnapshot('existing built-in palette values')
    expect(palettes[0]).toMatchObject({
      name: 'PerkOS', version: 1, scheme: 'dark',
      tokens: {
        '--bg-rgb': '#0e0716', '--surface-rgb': '#1d1029', '--bg-raised-rgb': '#1b1833',
        '--logo-start-rgb': '#eb1b69', '--logo-end-rgb': '#ef5b57', '--line': '#45193c',
        '--changes-selection': '#76437b', '--welcome-glow-rgb': '#8e2051',
        '--ember-rgb': '#fd8f50', '--ember-soft-rgb': '#fab46c', '--text': '#ffffff',
      },
    })
    const ember = palettes.find(palette => palette.name === 'Ember')
    expect(ember.tokens).toMatchSnapshot('original Ember palette tokens')

    for (const [name, slug, scheme, background] of [
      ['Ember', 'ember', 'dark', '13, 10, 9'],
      ['Matrix', 'matrix', 'dark', '5, 10, 7'],
      ['PerkOS Light', 'perkos-light', 'light', '253, 249, 252'],
      ['Ember day', 'ember-day', 'light', '255, 248, 239'],
      ['Retro Pop', 'retro-pop', 'light', '228, 213, 250'],
      ['Base', 'base', 'dark', '10, 11, 13'],
      ['Base Light', 'base-light', 'light', '255, 255, 255'],
    ]) {
      const index = palettes.findIndex(palette => palette.name === name)
      expect(click.mock.contexts[index].download).toBe(slug + '.perkos-theme.json')
      const file = await createUrl.mock.calls[index][0].text()
      act(() => document.querySelector('.theme-preview[data-theme=perkos]').closest('button').click())
      const themeCount = Object.keys(window.perkosTheme.themes).length
      await importFile(file)
      expect(document.querySelector('.theme-form .theme-preview').dataset.themeScheme).toBe(scheme)
      expect(document.documentElement.dataset.theme).toBe('perkos')
      act(() => action('Cancel').click())
      expect(Object.keys(window.perkosTheme.themes)).toHaveLength(themeCount)
      await importFile(file)
      act(() => action('Use').click())
      const id = window.perkosTheme.getPreference()
      expect(window.perkosTheme.getCustomTheme(id)).toEqual(palettes[index])
      expect(document.documentElement.style.getPropertyValue('--bg-rgb')).toBe(background)
      expect(document.documentElement.dataset.themeScheme).toBe(scheme)
      if (name === 'Retro Pop') {
        const style = document.documentElement.style
        expect(style.getPropertyValue('--outline-weight')).toBe('3px')
        expect(style.getPropertyValue('--shadow-style')).toBe('4px 4px #000000')
        expect(style.getPropertyValue('--radius')).toBe('0')
        expect(style.getPropertyValue('--control-radius')).toBe('var(--radius)')
        expect(style.getPropertyValue('--bar-fill')).toBe('#fff4d6')
      }
      expect(native.setSource).toHaveBeenLastCalledWith(scheme)
    }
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

it('previews color edits, resets them, and restores a saved copy before rendering', async () => {
  const stylesheet = document.head.appendChild(document.createElement('style'))
  stylesheet.textContent = css
  try {
    openThemes()
    const perkos = openMore()
    expect(action('Delete', perkos)).toBeUndefined()
    act(() => action('Duplicate', perkos).click())
    const documentRoot = document.documentElement
    const picker = () => [...document.querySelectorAll('.theme-studio-swatch label')]
      .find(label => label.textContent.startsWith('Background')).querySelector('input')
    const initial = picker().value
    changeInput(picker(), '#224466')
    expect(document.querySelector('.theme-studio-sample').style.getPropertyValue('--bg-rgb')).toBe('34, 68, 102')
    expect(documentRoot.style.getPropertyValue('--bg-rgb')).toBe('')
    act(() => action('Reset').click())
    expect(picker().value).toBe(initial)
    act(() => action('Cancel').click())
    expect(documentRoot.style.getPropertyValue('--bg-rgb')).toBe('')
    const reopened = openMore()
    act(() => action('Duplicate', reopened).click())
    changeInput(picker(), '#224466')
    expect(action('Save as local theme').disabled).toBe(false)
    await act(async () => action('Save as local theme').click())
    const id = window.perkosTheme.getPreference()
    const copy = openMore(document.querySelector('[aria-label="PerkOS copy"]'))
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
      expect(page.document.documentElement.style.getPropertyValue('--bg-rgb')).toBe('34, 68, 102')
      expect(page.perkosTheme.themes[id].label).toBe('My palette')
    } finally {
      page.close()
    }
    const renamed = openMore(document.querySelector('[aria-label="My palette"]'))
    act(() => action('Delete', renamed).click())
    expect(window.perkosTheme.getCustomTheme(id)).toBeUndefined()
    expect(documentRoot.dataset.theme).toBe('perkos')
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
  expect(root.dataset.theme).toBe('perkos')
  expect(document.startViewTransition).toHaveBeenCalledOnce()
  await document.startViewTransition.mock.results[0].value.finished
  expect(root.dataset.theme).toBe('copper')
  expect(css).toMatch(/::view-transition-new\(root\)\s*\{\s*animation-duration: 200ms/)
  reducedMotion.matches = true
  theme.setProjectTheme('golden-hour')
  expect(root.dataset.theme).toBe('golden-hour')
  expect(document.startViewTransition).toHaveBeenCalledOnce()
})

it.each(['rosewood', 'matrix', 'perkos'])('gives High contrast and both Match the system choices priority over the %s project theme', projectTheme => {
  const theme = window.perkosTheme
  const root = document.documentElement
  theme.setProjectTheme(projectTheme)
  expect(root.dataset.theme).toBe(projectTheme)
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
  expect(root.dataset.theme).toBe(projectTheme)
})

it('uses the Settings switch to disable project palettes and keeps that choice after restart', () => {
  openThemes()
  const toggle = document.querySelector('[role="switch"]')
  const theme = window.perkosTheme
  const root = document.documentElement
  const custom = { name: 'Project colors', version: 1, scheme: 'light', tokens: { '--text': '#123456' } }
  expect(toggle.getAttribute('aria-checked')).toBe('true')
  theme.setProjectTheme(custom)
  expect(root.dataset.themeScheme).toBe('light')
  expect(root.style.getPropertyValue('--text')).toBe('#123456')
  act(() => toggle.click())
  expect(toggle.getAttribute('aria-checked')).toBe('false')
  expect(root.dataset.theme).toBe('perkos')
  expect(root.style.getPropertyValue('--text')).toBe('')
  theme.setProjectTheme('copper')
  expect(root.dataset.theme).toBe('perkos')
  act(() => toggle.click())
  expect(root.dataset.theme).toBe('copper')
  act(() => toggle.click())

  window.eval(boot)
  window.perkosTheme.setProjectTheme(custom)
  expect(window.perkosTheme.getUseProjectThemes()).toBe(false)
  expect(root.dataset.theme).toBe('perkos')
})
