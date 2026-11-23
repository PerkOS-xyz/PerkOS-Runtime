// @vitest-environment jsdom
import { webcrypto } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ThemesSection } from '../src/renderer/src/settings/ThemesSection'
import { MAX_THEME_TEMPLATE_BYTES } from '../src/shared/theme-template-file'

const palette = readFileSync('src/renderer/public/theme-palette.js', 'utf8').replace(/^export /gm, '')
const startup = readFileSync('src/renderer/public/theme-start.js', 'utf8').replace(/^import .*\n/, '')
const logo = {
  mime: 'image/png',
  base64: 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEElEQVR4nGP8wwACLGCSAQANBAECv1AVswAAAABJRU5ErkJggg==',
}
const bitmapUrl = 'data:image/png;base64,' + logo.base64
const template = {
  version: 2, name: 'Studio roundtrip', scheme: 'dark', logo, sparky: logo,
  colors: {
    background: '#111111', surface: '#222222', text: '#FFFFFF', primary: '#FD8F50',
    secondary: '#FAB46C', success: '#7FD6A3', warning: '#F2C063', danger: '#FF7A6B',
  },
  networkHeader: {
    name: 'Example network', logo, notices: ['Attribution'], source: 'Source',
    terms: 'Terms', reviewedAt: '2026-11-23',
  },
}

let root, host, stylesheet
const editor = () => host.querySelector('.theme-studio-editor')
const importForm = () => host.querySelector('.theme-form')
const button = (scope, label) => [...scope.querySelectorAll('button')].find(node => node.textContent.trim() === label)
const nameInput = () => editor().querySelector('input[maxlength="80"]')
const encoder = new TextEncoder()

async function importBytes(bytes) {
  const input = host.querySelector('input[accept=".perkos-theme.json,application/json"]')
  Object.defineProperty(input, 'files', {
    configurable: true, value: [{ size: bytes.byteLength, arrayBuffer: async () => bytes.buffer }],
  })
  await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })))
}

function changeName(name) {
  act(() => {
    const input = nameInput()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, name)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function savedCard(name) {
  const group = [...host.querySelectorAll('.theme-group')].find(node => node.querySelector('h4').textContent === 'Your themes')
  return [...group.querySelectorAll('.theme-entry')].find(entry => entry.getAttribute('aria-label') === name)
}

async function saveImport() {
  const appearance = window.perkosTheme
  const previous = appearance.getPreference()
  await act(async () => {
    button(importForm(), 'Save').click()
    await vi.waitFor(() => expect(appearance.getPreference()).not.toBe(previous))
  })
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} }))
  vi.stubGlobal('crypto', webcrypto)
  vi.stubGlobal('createImageBitmap', async () => ({ width: 2, height: 2, close() {} }))
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage() {} })
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(bitmapUrl)
  localStorage.clear()
  window.eval(`(() => { ${palette}\n${startup} })()`)
  stylesheet = document.head.appendChild(document.createElement('style'))
  stylesheet.textContent = readFileSync('src/renderer/src/styles.css', 'utf8')
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  act(() => root.render(<ThemesSection />))
})

afterEach(() => {
  act(() => root.unmount())
  stylesheet.remove()
  host.remove()
  delete window.perkosTheme
  document.documentElement.removeAttribute('style')
  delete document.documentElement.dataset.theme
  delete document.documentElement.dataset.themeScheme
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('previews and saves a v2 file, then exports and imports the same template with all image slots at the file limit', async () => {
  const appearance = window.perkosTheme
  const startingTheme = appearance.getPreference()
  // Pretty printing or appending a newline would push this past the import limit.
  const extra = MAX_THEME_TEMPLATE_BYTES - encoder.encode(JSON.stringify(template)).length
  const original = { ...template, networkHeader: { ...template.networkHeader, terms: 'Terms' + 'x'.repeat(extra) } }
  await importBytes(encoder.encode(JSON.stringify(original)))
  expect(appearance.getPreference()).toBe(startingTheme)
  expect(appearance.getActiveTemplate()).toBeUndefined()
  for (const selector of ['.theme-brand-logo', '.theme-studio-message img', '.theme-network-name img']) {
    expect(importForm().querySelector(selector).src).toBe(bitmapUrl)
  }
  await saveImport()
  expect(importForm()).toBeNull()
  expect(appearance.getActiveTemplate()).toEqual(original)
  const entry = savedCard(original.name)
  expect(entry.querySelector('.theme-card').getAttribute('aria-pressed')).toBe('true')
  act(() => button(entry, 'More').click())
  act(() => button(entry, 'Duplicate').click())
  changeName(original.name)

  const download = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:roundtrip')
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  act(() => button(editor(), 'Export theme').click())
  expect(click.mock.contexts[0].download).toBe('studio-roundtrip.perkos-theme.json')
  const file = download.mock.calls[0][0]
  expect(file.size).toBe(MAX_THEME_TEMPLATE_BYTES)
  expect(JSON.parse(await file.text())).toEqual(original)

  const previous = appearance.getPreference()
  await importBytes(new Uint8Array(await file.arrayBuffer()))
  expect(appearance.getPreference()).toBe(previous)
  await saveImport()
  expect(appearance.getPreference()).not.toBe(previous)
  expect(appearance.getActiveTemplate()).toEqual(original)
})

it('refuses a bad image with its reason and keeps the current draft and theme', async () => {
  const selected = window.perkosTheme.getPreference()
  changeName('Work in progress')
  const invalid = { ...template, logo: { ...logo, base64: 'AAAA' } }
  await importBytes(encoder.encode(JSON.stringify(invalid)))
  expect(host.querySelector('[role="alert"]').textContent).toMatch(/^Logo: .*PNG/)
  expect(importForm()).toBeNull()
  expect(nameInput().value).toBe('Work in progress')
  expect(window.perkosTheme.getPreference()).toBe(selected)
})

it('resets the starting draft and discards edits on Cancel', async () => {
  const appearance = window.perkosTheme
  const selected = appearance.getPreference()
  const startingThemes = Object.keys(appearance.themes)
  const startingName = nameInput().value
  changeName('Work in progress')
  await importBytes(encoder.encode(JSON.stringify(template)))
  act(() => button(importForm(), 'Cancel').click())
  expect(nameInput().value).toBe('Work in progress')
  const barToggle = [...editor().querySelectorAll('label')]
    .find(label => label.textContent.includes('Custom bar color')).querySelector('input')
  const startingBar = barToggle.checked
  act(() => barToggle.click())
  expect(barToggle.checked).toBe(!startingBar)
  act(() => button(editor(), 'Reset').click())
  expect(nameInput().value).toBe(startingName)
  expect(barToggle.checked).toBe(startingBar)
  changeName('Discard me')
  act(() => button(editor(), 'Cancel').click())
  expect(editor()).toBeNull()
  expect(appearance.getPreference()).toBe(selected)
  expect(Object.keys(appearance.themes)).toEqual(startingThemes)
  act(() => button(host, 'New theme').click())
  expect(nameInput().value).toBe(startingName)
  await act(async () => button(editor(), 'Save as local theme').click())
  expect(editor()).toBeNull()
  expect(savedCard(startingName).querySelector('.theme-card').getAttribute('aria-pressed')).toBe('true')
})
