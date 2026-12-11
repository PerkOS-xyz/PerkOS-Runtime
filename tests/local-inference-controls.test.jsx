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
    expect(container.textContent).not.toContain('Copy reservation key')
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.runtimeInference
    vi.unstubAllGlobals()
  }
})
