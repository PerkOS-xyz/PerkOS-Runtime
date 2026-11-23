// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import sparkyHead from '../src/renderer/src/avatars/sparky-head.webp'
import { ThemeStudio } from '../src/renderer/src/settings/ThemeStudio'
import { ThemesSection } from '../src/renderer/src/settings/ThemesSection'
import { ProjectBoard } from '../src/renderer/src/work/ProjectBoard'
import { SparkyOrb } from '../src/renderer/src/work/SparkyPanel'
import { stellarNotices } from '../src/shared/trademarks'

vi.mock('../src/renderer/src/work/BoardMotion', () => ({
  BoardMotion: ({ children }) => children,
  BoardCardMotion: ({ children }) => <li>{children}</li>,
}))

const logo = {
  mime: 'image/png',
  base64: 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEElEQVR4nGP8wwACLGCSAQANBAECv1AVswAAAABJRU5ErkJggg==',
}
const bitmapUrl = 'data:image/png;base64,' + logo.base64
const theme = {
  version: 2, name: 'Custom', scheme: 'dark',
  colors: {
    background: '#111111', surface: '#222222', text: '#FFFFFF', primary: '#FD8F50',
    secondary: '#FAB46C', success: '#7FD6A3', warning: '#F2C063', danger: '#FF7A6B',
  },
}
const network = {
  name: 'Stellar', logo, source: 'Official source', terms: 'Brand terms', reviewedAt: '2026-11-23',
  notices: ['Additional notice'],
}
const branded = { ...theme, logo, sparky: logo, networkHeader: network }
const noop = () => {}
let root, host
const button = label => [...host.querySelectorAll('button')].find(node => node.textContent === label)
const control = label => [...host.querySelectorAll('label')].find(node => node.textContent.trim() === label)
  .querySelector('input, textarea')

function change(label, value) {
  const node = control(label)
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, value)
    node.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function pick(label, bytes = Uint8Array.from(atob(logo.base64), char => char.charCodeAt(0))) {
  const node = control(label)
  Object.defineProperty(node, 'files', {
    configurable: true,
    value: [{ size: bytes.length, name: 'logo.png', type: logo.mime, arrayBuffer: async () => bytes.buffer }],
  })
  await act(async () => node.dispatchEvent(new Event('change', { bubbles: true })))
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 2, height: 2, close: noop })))
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: noop })
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(bitmapUrl)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('validates image replacements, renders the preview and restores default artwork on Remove', async () => {
  const onExport = vi.fn()
  act(() => root.render(<ThemeStudio initial={theme} onExport={onExport} />))
  await pick('Logo image')
  await pick('Sparky image')
  expect(host.querySelector('.theme-brand-logo').src).toBe(bitmapUrl)
  expect(host.querySelector('.theme-studio-message img').src).toBe(bitmapUrl)
  await pick('Logo image', new Uint8Array(2))
  expect(host.querySelector('[role="alert"]').textContent).toMatch(/PNG/)
  expect(host.querySelector('.theme-brand-logo').src).toBe(bitmapUrl)
  act(() => host.querySelector('[aria-label="Remove logo image"]').click())
  act(() => host.querySelector('[aria-label="Remove sparky image"]').click())
  expect(host.querySelector('.theme-studio-mark')).toBeTruthy()
  expect(host.querySelector('.theme-studio-message img').getAttribute('src')).toBe(sparkyHead)
  act(() => button('Export theme').click())
  expect(onExport).toHaveBeenCalledWith(theme)
})

it('requires all network fields and preserves hidden draft values while omitting them from export', async () => {
  const onExport = vi.fn()
  const onSave = vi.fn().mockResolvedValue(undefined)
  act(() => root.render(<ThemeStudio initial={theme} onSave={onSave} onExport={onExport} />))
  act(() => control('Show network header').click())
  expect(button('Save as local theme').disabled).toBe(true)
  for (const [label, value] of [
    ['Network name', network.name], ['Logo source', network.source],
    ['Logo terms', network.terms], ['Review date', network.reviewedAt],
  ]) change(label, value)
  await pick('Network logo')
  expect(button('Export theme').disabled).toBe(true)
  change('Trademark notices', '  Additional notice  ')
  expect(host.querySelector('.theme-network-name img').src).toBe(bitmapUrl)
  expect(host.querySelector('.theme-network-header').textContent).toContain(stellarNotices[1])
  act(() => control('Show network header').click())
  expect(host.querySelector('.theme-network-header')).toBeNull()
  act(() => button('Export theme').click())
  expect(onExport).toHaveBeenCalledWith(theme)
  act(() => control('Show network header').click())
  await act(async () => button('Save as local theme').click())
  expect(onSave).toHaveBeenCalledWith({
    ...theme, networkHeader: { ...network, notices: [...network.notices, ...stellarNotices] },
  })
})

it('updates the board and Sparky artwork when the effective template changes', async () => {
  let active = branded
  vi.stubGlobal('perkosTheme', { getActiveTemplate: () => active })
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: noop, removeEventListener: noop }))
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('perkos', { brakes: { get: async () => ({ stopped: false }) }, coordination: { get: async () => ({ messages: [] }) }, onEvent: () => noop })
  await act(async () => root.render(<>
    <ProjectBoard project={{ id: 'branding', name: 'Board', goal: '' }} tasks={[]} agents={[]} crews={[]} work={[]} onEdit={noop} />
    <SparkyOrb phase="idle" ripple={0} />
  </>))
  expect(host.querySelector('.board .theme-brand-logo').src).toBe(bitmapUrl)
  expect(host.querySelector('.board .theme-network-header').textContent).toContain('Additional notice')
  expect(host.querySelector('.sparky-orb-head').src).toBe(bitmapUrl)
  act(() => {
    active = undefined
    window.dispatchEvent(new Event('perkos:theme-change'))
  })
  expect(host.querySelector('.board .theme-network-header')).toBeNull()
  expect(host.querySelector('.board .theme-brand-logo')).toBeNull()
  expect(host.querySelector('.sparky-orb-head').getAttribute('src')).toBe(sparkyHead)
})

it('shows saved tile notices on focus or selection and active notices in credits', async () => {
  let selected = 'perkos'
  let revision = 0
  vi.stubGlobal('perkosTheme', {
    themes: { perkos: { label: 'PerkOS', scheme: 'dark' }, custom: { label: 'Custom', scheme: 'dark' } },
    getCustomTheme: id => id === 'custom' ? branded : undefined,
    getActiveTemplate: () => selected === 'custom' ? branded : undefined,
    getPreference: () => selected,
    getSystemTheme: () => 'perkos',
    getUseProjectThemes: () => true,
    getSettingsRevision: () => revision,
    choose: id => {
      selected = id
      revision += 1
      window.dispatchEvent(new Event('perkos:theme-change'))
      window.dispatchEvent(new Event('perkos:theme-settings-change'))
    },
  })
  await act(async () => root.render(<ThemesSection />))
  const card = button('Custom')
  const tile = card.closest('.theme-entry')
  expect(tile.querySelector('.theme-notices')).toBeNull()
  act(() => card.focus())
  expect(tile.querySelector('.theme-notices').textContent).toContain('Additional notice')
  act(() => card.blur())
  expect(tile.querySelector('.theme-notices')).toBeNull()
  act(() => card.click())
  expect(tile.querySelector('.theme-notices').textContent).toContain('Additional notice')
  expect(host.querySelector('.theme-trademarks').textContent).toContain('Additional notice')
})
