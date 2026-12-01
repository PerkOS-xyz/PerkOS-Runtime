// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'

it.each([
  ['updates-waiting', 'General', '.settings-update-status .hint', '59 builds behind main'],
  ['updates-current', 'General', '.settings-update-status .hint', 'Up to date'],
  ['general', 'General', '[aria-labelledby="notifications-title"] [aria-live]', '5 of 6 on'],
  ['themes', 'Themes', '.theme-entry[aria-label="Matrix"] .theme-card-label', 'Matrix'],
  ['models', 'Models', '.models li', 'qwen2.5:7b'],
  ['voice-listening', 'Voice', '.voice-listening', 'Listening on Studio Display Microphone  2.4 s'],
  ['voice-silent', 'Voice', '.voice-silence', 'Nothing was heard. Used Studio Display Microphone. Microphone access is allowed.'],
  ['voice', 'Voice', '.speech-models [aria-checked="true"]', 'Large, 620 MB'],
  ['profile', 'Account', '#profile-name[value]:not([value=""])', 'Alex Rivera'],
  ['computer', 'This computer', '.computer-load-card dd', '38% free'],
  ['computer-held', 'This computer', '.computer-pressure-notice', 'New builder runs are held at zero. Memory pressure · 7% memory free, 89% swap used.'],
])('renders the %s settings fixture', async (view, label, selector, sample) => {
  const shot = view === 'general' ? 'settings' : view === 'themes' ? 'themes' : 'settings-' + view
  const usesTheme = view === 'general' || view === 'themes'
  history.replaceState({}, '', `/?shot=${shot}`)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('perkos', undefined)
  vi.stubGlobal('runtimeSpeech', undefined)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    vi.resetModules()
    if (usesTheme) {
      vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }))
      await import('../src/renderer/public/theme-start.js')
    }
    const { ShotSettings, shotSettingsTab } = await import('../src/renderer/src/ShotSettings')
    expect(shotSettingsTab).toBe(view.startsWith('updates-') ? 'general' : view.startsWith('voice-') ? 'voice' : view === 'computer-held' ? 'computer' : view)
    await act(async () => { root.render(<ShotSettings tab={shotSettingsTab} />) })
    if (view === 'themes') {
      expect(host.querySelector('main h1').textContent).toBe(label)
      expect(host.querySelector('nav[aria-label="Settings sections"]')).toBeNull()
    } else {
      expect(host.querySelector('.settings-tab[aria-current="true"]').textContent).toBe(label)
    }
    const field = host.querySelector(`[data-shot-ready] ${selector}`)
    expect(field instanceof HTMLInputElement ? field.value : field.textContent).toBe(sample)
    if (view === 'general') {
      expect(host.querySelector('[data-shot-ready] button[aria-label="Global theme"]').textContent).toBe('PerkOS')
    }
    if (view === 'voice-listening') expect(field.querySelector('meter').value).toBe(0.58)
    if (view === 'models') {
      const [local, online] = host.querySelector('.models-layout').children
      expect([...local.querySelectorAll('h3')].map(heading => heading.textContent)).toEqual(['On this computer'])
      expect(local.textContent).toContain('GPT-OSS 20B')
      expect(local.textContent).toContain('Ollama')
      expect([...online.querySelectorAll('h3')].map(heading => heading.textContent)).toEqual(['Your subscriptions', 'Free online'])
      expect(online.textContent).toContain('Codex')
      expect(online.textContent).toContain('Groq')
      expect(host.querySelector('select, input[type="checkbox"]')).toBeNull()
    }
    if (view === 'profile') expect(host.querySelector('#profile-name').value).toBe('Alex Rivera')
    if (shotSettingsTab === 'computer') {
      expect(host.querySelector('#computer-name').value).toBe('Studio Mac')
      const trigger = host.querySelector('button[aria-label="Work folder disk"]')
      await act(async () => { trigger.click() })
      const disks = [...host.querySelectorAll('[role="listbox"][aria-label="Work folder disk"] [role="option"]')]
      expect(disks.map(disk => disk.textContent)).toContain('HD · 1600.0 GB free')
      const choose = vi.fn(async () => ({ path: '/Volumes/HD/Work', defaultPath: '/data', available: false, disks: [] }))
      window.perkos.nodes.chooseWorkFolder = choose
      await act(async () => { disks.find(disk => disk.textContent.startsWith('HD')).click() })
      const button = [...host.querySelectorAll('button')].find(each => each.textContent === 'Choose folder')
      await act(async () => { button.click() })
      expect(choose).toHaveBeenCalledWith('/Volumes/HD')
      expect(host.textContent).toContain('/Volumes/HD/Work')
      expect(host.textContent).toContain('Work folder unavailable')
    }
  } finally {
    act(() => root.unmount())
    host.remove()
    history.replaceState({}, '', '/')
    if (usesTheme) {
      delete window.perkosTheme
      delete document.documentElement.dataset.theme
      delete document.documentElement.dataset.themeScheme
      document.documentElement.removeAttribute('style')
    }
    vi.unstubAllGlobals()
  }
})
