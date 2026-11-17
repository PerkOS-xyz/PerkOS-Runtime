// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { buildApi } from '../src/shared/client'
import { DevicesSection } from '../src/renderer/src/settings/DevicesSection'

it('saves Coordinate (no approvals) for a paired device', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const status = { enabled: false, urls: [], devices: [{ id: 'helper', name: 'Helper', scope: 'act', pairedAt: 1, online: false }] }
  const setScope = vi.fn(async (id, scope) => ({ ...status, devices: [{ ...status.devices[0], scope }] }))
  window.perkos = { remote: { status: async () => status, setScope }, onEvent: () => () => {} }
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => { root.render(<DevicesSection />) })
    const choice = [...container.querySelectorAll('[role="radio"]')].find(button => button.textContent === 'Coordinate (no approvals)')
    expect(choice.getAttribute('aria-checked')).toBe('false')
    await act(async () => { choice.click() })
    expect(setScope).toHaveBeenCalledExactlyOnceWith('helper', 'coordinate')
    expect(choice.getAttribute('aria-checked')).toBe('true')
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.perkos
    vi.unstubAllGlobals()
  }
})

it('defaults reachability to the network and saves Only this computer', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const status = { enabled: false, urls: [], devices: [] }
  const setReach = vi.fn(async reach => ({ ...status, reach }))
  const call = vi.fn(async (method, reach) => method === 'remote.status' ? status : setReach(reach))
  window.perkos = buildApi(call, () => () => {})
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => { root.render(<DevicesSection />) })
    const select = container.querySelector('select[aria-label="Who can reach it"]')
    expect(select.value).toBe('network')
    await act(async () => {
      select.value = 'local'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(call).toHaveBeenCalledWith('remote.setReach', 'local')
    expect(setReach).toHaveBeenCalledExactlyOnceWith('local')
    expect(select.value).toBe('local')
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.perkos
    vi.unstubAllGlobals()
  }
})
