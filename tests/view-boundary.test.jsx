// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { componentNames, listenToWindowErrors, setCurrentView, ViewBoundary } from '../src/renderer/src/ViewBoundary'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

let report
beforeEach(() => {
  report = vi.fn(async () => undefined)
  window.perkos = { diagnostics: { report } }
})
afterEach(() => { vi.restoreAllMocks(); delete window.perkos })

function Broken() { throw new Error('view failed while drawing') }

it('shows the reload message when a view throws while rendering, and sends one report', () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const host = document.createElement('div')
  const root = createRoot(host)
  act(() => root.render(<ViewBoundary view="board"><Broken /></ViewBoundary>))
  expect(host.textContent).toContain('This view stopped. Reload it.')
  expect(host.querySelector('button')?.textContent).toBe('Reload')
  expect(report).toHaveBeenCalledTimes(1)
  expect(report).toHaveBeenCalledWith(expect.objectContaining({ code: 'window.render', view: 'board', message: 'view failed while drawing', components: expect.arrayContaining(['Broken']) }))
  // Component names only: nothing like a prop value is in the report.
  expect(JSON.stringify(report.mock.calls[0][0])).not.toContain('props')
  act(() => root.unmount())
})

it('reads component names from a React component stack, without paths or props', () => {
  expect(componentNames('\n    at Card (http://localhost/src/Card.tsx:10:5)\n    at Board (http://localhost/src/Board.tsx:3:1)\n    at Card (x)')).toEqual(['Card', 'Board'])
  expect(componentNames(undefined)).toEqual([])
})

it('reports the errors and rejections nothing caught in the window', () => {
  setCurrentView('home')
  const stop = listenToWindowErrors(window)
  window.dispatchEvent(Object.assign(new Event('error'), { error: new Error('uncaught one'), message: 'uncaught one' }))
  const rejection = new Event('unhandledrejection')
  rejection.reason = new Error('rejected one')
  window.dispatchEvent(rejection)
  expect(report.mock.calls.map(call => [call[0].code, call[0].view, call[0].message])).toEqual([
    ['window.uncaught', 'home', 'uncaught one'], ['window.rejection', 'home', 'rejected one'],
  ])
  stop()
  // Stopped: nothing listens any more.
  const target = { addEventListener: vi.fn(), removeEventListener: vi.fn() }
  listenToWindowErrors(target)()
  expect(target.removeEventListener.mock.calls.map(call => call[0])).toEqual(['error', 'unhandledrejection'])
  expect(report).toHaveBeenCalledTimes(2)
})
