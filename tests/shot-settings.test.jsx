// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'

it.each([
  ['general', 'General', '[aria-labelledby="notifications-title"] [aria-live]', '4 of 5 on'],
  ['models', 'Models', '.models li', 'qwen2.5:7b'],
  ['voice', 'Voice', '.speech-models [aria-checked="true"]', 'Large, 620 MB'],
  ['profile', 'Account', '#computer-name[value]:not([value=""])', 'Studio Mac'],
])('renders the %s settings fixture', async (view, label, selector, sample) => {
  history.replaceState({}, '', `/?shot=${view === 'general' ? 'settings' : 'settings-' + view}`)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('perkos', undefined)
  vi.stubGlobal('runtimeSpeech', undefined)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    vi.resetModules()
    const { ShotSettings, shotSettingsTab } = await import('../src/renderer/src/ShotSettings')
    expect(shotSettingsTab).toBe(view)
    await act(async () => { root.render(<ShotSettings tab={shotSettingsTab} />) })
    expect(host.querySelector('.settings-tab[aria-current="true"]').textContent).toBe(label)
    const field = host.querySelector(`[data-shot-ready] ${selector}`)
    expect(field instanceof HTMLInputElement ? field.value : field.textContent).toBe(sample)
    if (view === 'profile') expect(host.querySelector('#profile-name').value).toBe('Alex Rivera')
  } finally {
    act(() => root.unmount())
    host.remove()
    history.replaceState({}, '', '/')
    vi.unstubAllGlobals()
  }
})
