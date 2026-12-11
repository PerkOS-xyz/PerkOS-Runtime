// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { LocalInferenceControls } from '../src/renderer/src/settings/LocalInferenceControls'

it('shows the observed receipt after restart while the local API remains off', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const sha256 = '0'.repeat(64)
  const reservationUsage = vi.fn(async () => ({ sha256, receipt: {
    version: 1, pendingRequests: 1, usage: {
      id: 'receipt', model: 'fixture-model', state: 'restarted', admitted: 2, completed: 1, cancelled: 0, failed: 0,
      upstreamRequests: 2, upstreamElapsedMs: 30, tokenUsage: { counted: 1, unreported: 0, input: 9, output: 4 },
    },
  } }))
  const exportReservationUsage = vi.fn(async () => true)
  window.runtimeInference = { status: async () => null, reservation: async () => null, reservationUsage, exportReservationUsage }
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => { root.render(<LocalInferenceControls />) })
    const data = [...container.querySelectorAll('dl dt')].map(term => [term.textContent, term.nextElementSibling.textContent])
    expect(Object.fromEntries(data)).toMatchObject({
      Reservation: 'receipt', Model: 'fixture-model', State: 'Ended when Runtime restarted', 'SHA-256': sha256,
      'Requests without a recorded outcome': '1', 'Reported input tokens': '9', 'Reported output tokens': '4',
    })
    const exportButton = [...container.querySelectorAll('button')].find(button => button.textContent === 'Export receipt')
    await act(async () => { exportButton.click() })
    expect(exportReservationUsage).toHaveBeenCalledExactlyOnceWith(sha256)
    expect(reservationUsage).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('Some requests still have no recorded outcome.')
    expect(container.querySelector('output')).toBeNull()
    expect(container.textContent).not.toContain('Copy reservation key')
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.runtimeInference
    vi.unstubAllGlobals()
  }
})

it('stops the API when the bridge has reservation controls and no usage method', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const stop = vi.fn(async () => null)
  window.runtimeInference = {
    status: async () => ({ origin: 'http://127.0.0.1:3171', key: 'ordinary-key' }),
    reservation: async () => null,
    stop,
  }
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => { root.render(<LocalInferenceControls model="fixture-model" />) })
    const button = label => [...container.querySelectorAll('button')].find(button => button.textContent === label)
    expect(button('Refresh reservation usage')).toBeUndefined()
    await act(async () => { button('Stop API').click() })
    expect(stop).toHaveBeenCalledOnce()
    expect(button('Start API')).toBeDefined()
    expect(container.querySelector('[role="status"]').textContent).toBe('Local API stopped.')
    expect(container.querySelector('[role="alert"]')).toBeNull()
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.runtimeInference
    vi.unstubAllGlobals()
  }
})

it('shows usage from an older bridge without offering a receipt export', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const exportReservationUsage = vi.fn()
  window.runtimeInference = {
    status: async () => null, reservation: async () => null, exportReservationUsage,
    reservationUsage: async () => ({
      id: 'older-usage', model: 'fixture-model', state: 'ended', admitted: 2, completed: 1,
      cancelled: 0, failed: 0, upstreamRequests: 2, upstreamElapsedMs: 30,
    }),
  }
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => { root.render(<LocalInferenceControls />) })
    const data = [...container.querySelectorAll('dl dt')].map(term => [term.textContent, term.nextElementSibling.textContent])
    expect(Object.fromEntries(data)).toMatchObject({ Reservation: 'older-usage', 'Requests without a recorded outcome': '1' })
    expect(container.textContent).not.toContain('Export receipt')
    expect(container.textContent).not.toContain('SHA-256')
    expect(container.textContent).toContain('A closed reservation receipt is required.')
    expect(exportReservationUsage).not.toHaveBeenCalled()
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.runtimeInference
    vi.unstubAllGlobals()
  }
})
