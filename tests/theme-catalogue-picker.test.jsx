// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GlobalThemeSetting, ThemesSection } from '../src/renderer/src/settings/ThemesSection'
import { ProjectSettings } from '../src/renderer/src/work/ProjectSettings'

const palette = readFileSync('src/renderer/public/theme-palette.js', 'utf8').replace(/^export /gm, '')
const startup = readFileSync('src/renderer/public/theme-start.js', 'utf8').replace(/^import .*\n/, '')
const theme = {
  version: 2, name: 'Meridian Midnight', scheme: 'dark',
  colors: {
    background: '#111111', surface: '#222222', text: '#FFFFFF', primary: '#FD8F50',
    secondary: '#FAB46C', success: '#7FD6A3', warning: '#F2C063', danger: '#FF7A6B',
  },
}
// A catalogue ID may also be used by a built-in.
const publication = { id: 'stellar', version: 1, theme }
const project = { id: 'p', name: 'Project' }
let host, root, stylesheet, list, update

const group = name => [...host.querySelectorAll('.theme-group')].find(section => section.querySelector('h4').textContent === name)
const entry = (section, name) => [...(group(section)?.querySelectorAll('.theme-entry') ?? [])]
  .find(card => card.getAttribute('aria-label') === name)
const button = (scope, name) => [...scope.querySelectorAll('button')].find(node => node.textContent.trim() === name)
async function pickerOptions(name) {
  const trigger = host.querySelector(`button[aria-label="${name}"]`)
  await act(async () => trigger.click())
  const labels = [...host.querySelectorAll(`[role="listbox"][aria-label="${name}"] [role="option"]`)]
    .map(option => option.textContent)
  await act(async () => trigger.click())
  return labels
}

async function mount(projectKey = 'initial') {
  await act(async () => root.render(<>
    <GlobalThemeSetting />
    <ThemesSection />
    <ProjectSettings key={projectKey} project={project} crews={[]} readOnly={false} onCloseCycle={() => {}} />
  </>))
  await act(async () => button(host, 'Appearance').click())
}

function filter(value) {
  const input = host.querySelector('input[type="search"]')
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} }))
  list = vi.fn().mockResolvedValue({ themes: [publication] })
  update = vi.fn().mockResolvedValue(project)
  vi.stubGlobal('runtimeThemeCatalogue', { list })
  vi.stubGlobal('perkos', { projects: { update } })
  localStorage.clear()
  window.eval(`(() => { ${palette}\n${startup} })()`)
  stylesheet = document.head.appendChild(document.createElement('style'))
  stylesheet.textContent = readFileSync('src/renderer/src/styles.css', 'utf8')
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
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
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('filters published network cards and offers the saved copy in all three pickers', async () => {
  await mount()
  const original = window.perkosTheme.getPreference()
  const card = entry('Networks', theme.name)
  expect(card.querySelector('.theme-caption').textContent).toBe('Published')
  expect(card.querySelector('.theme-preview').style.getPropertyValue('--text')).toBeTruthy()
  expect(group('Networks').textContent).toContain(window.perkosTheme.themes.stellar.label)
  const projectOptions = () => [...host.querySelector('.project-theme-picker').options].map(option => option.text)
  expect(await pickerOptions('Global theme')).not.toContain(theme.name)
  expect(await pickerOptions('Dark theme')).not.toContain(theme.name)
  expect(projectOptions()).not.toContain(theme.name)

  filter('published')
  expect(group('Networks').querySelectorAll('.theme-entry')).toHaveLength(1)
  filter('missing')
  expect(group('Networks')).toBeUndefined()
  filter('mIdNiGhT')
  expect(host.querySelector('[role="status"]').textContent).toBe('Showing 1 themes')
  expect(window.perkosTheme.getPreference()).toBe(original)

  await act(async () => button(entry('Networks', theme.name), 'Save').click())
  const savedId = window.perkosTheme.getPreference()
  expect(savedId).toMatch(/^custom-/)
  expect(window.perkosTheme.getCustomTheme(savedId)).toEqual(theme)
  const saved = entry('Your themes', theme.name).querySelector('button.theme-card')
  expect(saved.getAttribute('aria-pressed')).toBe('true')
  expect(await pickerOptions('Global theme')).toContain(theme.name)
  expect(await pickerOptions('Dark theme')).toContain(theme.name)
  await mount('reopened')
  expect(projectOptions()).toContain(theme.name)
  act(() => window.perkosTheme.choose(original))
  act(() => saved.click())
  expect(window.perkosTheme.getPreference()).toBe(savedId)
})

it('opens a published duplicate in Studio before saving it as a local copy', async () => {
  await mount()
  const original = window.perkosTheme.getPreference()
  await act(async () => button(entry('Networks', theme.name), 'Duplicate').click())
  expect(window.perkosTheme.getPreference()).toBe(original)
  expect(entry('Your themes', theme.name + ' copy')).toBeUndefined()
  const editor = host.querySelector('.theme-studio-editor')
  expect(editor.querySelector('input[maxlength="80"]').value).toBe(theme.name + ' copy')
  await act(async () => button(editor, 'Save as local theme').click())
  expect(entry('Your themes', theme.name + ' copy')).toBeDefined()
})

it('keeps the saved copy through a catalogue refresh and an offline restart', async () => {
  vi.useFakeTimers()
  await mount()
  await act(async () => button(entry('Networks', theme.name), 'Save').click())
  const savedId = window.perkosTheme.getPreference()
  const newer = { ...theme, name: 'Meridian Revised', colors: { ...theme.colors, primary: '#ABCDEF' } }
  list.mockResolvedValue({ themes: [{ ...publication, version: 2, theme: newer }] })
  await act(async () => vi.advanceTimersByTimeAsync(300_000))
  expect(entry('Networks', newer.name)).toBeDefined()
  expect(entry('Networks', theme.name)).toBeUndefined()
  expect(window.perkosTheme.getCustomTheme(savedId)).toEqual(theme)

  act(() => root.unmount())
  root = createRoot(host)
  window.eval(`(() => { ${palette}\n${startup} })()`)
  list.mockResolvedValue({ themes: [], offlineSince: Date.UTC(2026, 10, 23) })
  await mount()
  expect(host.textContent).toContain('Catalogue offline')
  expect(entry('Networks', newer.name)).toBeUndefined()
  expect(entry('Your themes', theme.name).querySelector('button.theme-card').getAttribute('aria-pressed')).toBe('true')
  expect(window.perkosTheme.getPreference()).toBe(savedId)
  expect(window.perkosTheme.getCustomTheme(savedId)).toEqual(theme)
})
