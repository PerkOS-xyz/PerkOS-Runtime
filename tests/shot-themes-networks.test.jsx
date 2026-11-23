// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { discoverViews } from '../scripts/shot-views.cjs'

const views = discoverViews()

it.each([
  ['ethereum', 'Ethereum'],
  ['base', 'Base'],
  ['solana', 'Solana'],
  ['robinhood-chain', 'Robinhood Chain'],
  ['stellar', 'Stellar'],
  ['stacks', 'Stacks'],
])('renders the %s capture with its global theme selected', async (theme, label) => {
  const capture = views.get('themes-network-' + theme)
  expect(capture).toMatchObject({
    component: 'ShotSettings', query: { shot: 'themes' }, globalTheme: theme,
  })
  history.replaceState({}, '', '/?' + new URLSearchParams(capture.query))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('perkos', undefined)
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }))
  vi.stubGlobal('requestAnimationFrame', callback => setTimeout(callback, 0))
  const consoleError = vi.spyOn(console, 'error')
  const decode = vi.fn(async () => {})
  const scrollIntoView = vi.fn()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const contents = { executeJavaScript: source => new Function('return ' + source)() }
  try {
    vi.resetModules()
    await import('../src/renderer/public/theme-start.js')
    const { ShotSettings, shotSettingsTab } = await import('../src/renderer/src/ShotSettings')
    await act(async () => root.render(<ShotSettings tab={shotSettingsTab} />))
    expect(host.querySelector('main h1').textContent).toBe('Themes')
    const tile = host.querySelector('.theme-entry[aria-label="' + label + '"]')
    const group = tile.closest('.theme-group')
    group.scrollIntoView = scrollIntoView
    tile.scrollIntoView = scrollIntoView
    const images = [...group.querySelectorAll('img')]
    for (const image of images) image.decode = decode

    await capture.prepare({ contents })
    expect(decode).toHaveBeenCalledTimes(images.length)
    expect(scrollIntoView.mock.contexts).toEqual([group, tile])
    await expect(capture.check({ contents })).rejects.toThrow('theme tile must be selected')

    await act(async () => window.perkosTheme.choose(capture.globalTheme))
    expect(document.documentElement.dataset.theme).toBe(theme)
    await expect(capture.check({ contents })).resolves.toBeUndefined()
    expect(consoleError).not.toHaveBeenCalled()
  } finally {
    act(() => root.unmount())
    host.remove()
    history.replaceState({}, '', '/')
    localStorage.clear()
    delete window.perkosTheme
    delete document.documentElement.dataset.theme
    delete document.documentElement.dataset.themeScheme
    document.documentElement.removeAttribute('style')
    consoleError.mockRestore()
    vi.unstubAllGlobals()
  }
})
