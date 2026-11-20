// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { RouterTakesSetting } from '../src/renderer/src/settings/RouterTakesSetting'
import { OnDevice } from '../src/renderer/src/remote/device'

let root, container, router
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div')
  root = createRoot(container)
  router = { takes: vi.fn().mockResolvedValue(false), setTakes: vi.fn(async takes => takes) }
  vi.stubGlobal('perkos', { router })
})
afterEach(() => {
  act(() => root.unmount())
  vi.unstubAllGlobals()
})

it('reads and saves whether this computer takes tasks', async () => {
  await act(async () => root.render(<RouterTakesSetting />))
  const control = container.querySelector('[role="switch"]')
  expect(control.getAttribute('aria-label')).toBe('Take tasks from other computers')
  expect(router.takes).toHaveBeenCalledOnce()
  expect(control.getAttribute('aria-checked')).toBe('false')
  expect(control.textContent).toBe('Off')
  await act(async () => control.click())
  expect(router.setTakes).toHaveBeenLastCalledWith(true)
  expect(control.getAttribute('aria-checked')).toBe('true')
  expect(control.textContent).toBe('On')
  await act(async () => control.click())
  expect(router.setTakes).toHaveBeenLastCalledWith(false)
  expect(control.getAttribute('aria-checked')).toBe('false')
  expect(control.textContent).toBe('Off')
})

it('hides the switch on paired devices without reading the setting', async () => {
  await act(async () => root.render(<OnDevice.Provider value><RouterTakesSetting /></OnDevice.Provider>))
  expect(container.querySelector('[role="switch"]')).toBeNull()
  expect(router.takes).not.toHaveBeenCalled()
})
