// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'

it('renders the screenshot board without console errors', async () => {
  history.replaceState({}, '', '/?shot=board')
  const previousApi = window.perkos
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('matchMedia', vi.fn(query => ({
    matches: false, media: query, onchange: null,
    addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(() => true),
  })))
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    const { ShotBoard } = await import('../src/renderer/src/ShotBoard')
    await act(async () => { root.render(<ShotBoard />) })
    expect(host.querySelector('.app[data-shot-ready]').dataset.railExpanded).toBe('false')
    expect(host.querySelector('.app > .frame')).toBeTruthy()
    expect(host.querySelector('.rail-toggle').getAttribute('aria-expanded')).toBe('false')
    expect(host.querySelector('.rail-tab[aria-current="page"]').textContent).toContain('Projects')
    expect(host.textContent).toContain('PerkOS Runtime')
    expect(host.querySelector('.project-computers').closest('.rail')).toBeTruthy()
    expect(host.querySelector('.room .project-computers')).toBeNull()
    // Use the real Conversation: its fragment must leave these as direct siblings.
    const conversation = host.querySelector('.room-conversation')
    const transcript = conversation.querySelector(':scope > .transcript')
    const composer = conversation.querySelector(':scope > .composer')
    expect(transcript.querySelectorAll('.board-card-live')).toHaveLength(24)
    expect(transcript.querySelectorAll('.msg')).toHaveLength(12)
    expect(composer.querySelector('textarea')).toBeTruthy()
    expect(transcript.contains(composer)).toBe(false)
    expect(transcript.nextElementSibling).toBe(composer)
  } finally {
    await act(async () => root.unmount())
    const consoleErrors = [...errors.mock.calls]
    host.remove()
    errors.mockRestore()
    vi.unstubAllGlobals()
    window.perkos = previousApi
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    history.replaceState({}, '', '/')
    expect(consoleErrors).toEqual([])
  }
})
