// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { CrashBoundary, ReloadPage, windowStart } from '../src/renderer/src/CrashBoundary'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
afterEach(() => { vi.restoreAllMocks(); history.replaceState(null, '', '/') })

function Broken() { throw new Error('drawing failed') }

it('shows the Reload page instead of an empty window when the app fails while drawing', () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const host = document.createElement('div')
  const root = createRoot(host)
  act(() => root.render(<CrashBoundary><Broken /></CrashBoundary>))
  expect(host.textContent).toContain('The window stopped')
  expect(host.querySelector('button')?.textContent).toBe('Reload')
  act(() => root.unmount())
})

it('reads how the window was opened and takes the hash off, so Reload opens the app', () => {
  history.replaceState(null, '', '/index.html?x=1#crashed')
  expect(windowStart()).toBe('crashed')
  expect(location.hash).toBe('')
  expect(location.search).toBe('?x=1')
  history.replaceState(null, '', '/index.html#reloaded')
  expect(windowStart()).toBe('reloaded')
  expect(windowStart()).toBe('normal')
  expect(renderToStaticMarkup(<ReloadPage text="It stopped." />)).toContain('<button type="button" class="primary">Reload</button>')
})
