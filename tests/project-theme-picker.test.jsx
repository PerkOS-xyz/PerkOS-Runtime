// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { builtInThemes } from '../src/renderer/public/theme-palette.js'
import stellarLogo from '../src/renderer/src/assets/theme-marks/stellar-logo-white.png'
import { ProjectSettings } from '../src/renderer/src/work/ProjectSettings'

const project = { id: 'p', name: 'Project' }
const custom = { name: 'Studio', scheme: 'dark', version: 1, tokens: { '--text': '#abcdef' } }
let container, root, update

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  update = vi.fn().mockResolvedValue(project)
  vi.stubGlobal('perkos', { projects: { update } })
  vi.stubGlobal('perkosTheme', {
    themes: { ...builtInThemes, studio: { label: custom.name } },
    getCustomTheme: id => id === 'studio' ? custom : undefined,
  })
  container = document.createElement('div')
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  vi.unstubAllGlobals()
})

async function click(label) {
  const button = [...container.querySelectorAll('button')].find(button => button.textContent === label)
  await act(async () => button.click())
}

async function openPicker() {
  await act(async () => root.render(<ProjectSettings project={project} crews={[]} readOnly={false} onCloseCycle={() => {}} />))
  await click('Appearance')
  const label = [...container.querySelectorAll('label')].find(label => label.textContent === 'Project theme')
  return container.querySelector(`[id="${label.htmlFor}"]`)
}

it('lists each theme with its palette preview and shows the registered Stellar mark', async () => {
  const picker = await openPicker()
  const [none, ...themes] = picker.options
  expect(none.text).toBe('None')
  expect(none.value).toBe('null')
  expect(none.querySelector('.theme-preview')).toBeNull()

  const expected = [...Object.entries(builtInThemes).map(([id, theme]) => [id, theme.label]), [custom, custom.name]]
  expect(themes.map(option => [JSON.parse(option.value), option.text])).toEqual(expected)
  for (const option of themes) {
    const value = JSON.parse(option.value)
    const preview = option.querySelector('.theme-preview')
    const id = typeof value === 'string' ? value : undefined
    const palette = id ? builtInThemes[id].palette : custom
    expect(preview.dataset.theme).toBe(id)
    expect(preview.dataset.themeScheme).toBe(palette?.scheme)
    if (!id) expect(preview.style.getPropertyValue('--text')).toBe(custom.tokens['--text'])
    expect(preview.querySelector('.theme-preview-columns')).not.toBeNull()
    expect(preview.querySelector('.theme-preview-mark')?.getAttribute('src')).toBe(value === 'stellar' ? stellarLogo : undefined)
  }
})

it('saves the built-in ID and custom theme object and clears the theme with None', async () => {
  const picker = await openPicker()
  for (const theme of ['stellar', custom, null]) {
    await act(async () => {
      picker.value = JSON.stringify(theme)
      picker.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await click('Save')
    expect(picker.value).toBe(JSON.stringify(theme))
  }
  expect(update.mock.calls).toEqual(['stellar', custom, null].map(theme => ['p', { theme }]))
})
