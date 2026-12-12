// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { LocalInferenceControls } from '../src/renderer/src/settings/LocalInferenceControls'

it('shows a newly granted slot in an open Models panel and revokes only that reservation', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const linked = { id: 'linked-reservation', model: 'fixture-model', requestsLeft: 5, expiresAt: Date.now() + 60_000 }
  let changed
  let current = null
  const initial = Promise.withResolvers()
  const reservation = vi.fn(async () => current).mockReturnValueOnce(initial.promise)
  const unsubscribe = vi.fn()
  const stop = vi.fn()
  const revokeReservation = vi.fn(async () => {
    current = null
    changed()
    return true
  })
  window.runtimeInference = {
    status: async () => ({ origin: 'http://127.0.0.1:3171', key: 'ordinary-key' }),
    reservation, revokeReservation, stop,
    onReservationChanged: listener => { changed = listener; return unsubscribe },
  }
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const button = label => [...container.querySelectorAll('button')].find(each => each.textContent === label)
  try {
    await act(async () => root.render(<LocalInferenceControls model="fixture-model" />))
    expect(button('Revoke reservation')).toBeUndefined()

    current = linked
    await act(async () => changed?.())
    expect(button('Revoke reservation')).toBeDefined()
    expect(container.querySelector('details summary').textContent).toBe('Inference reservations · Active')
    expect(button('Reserve local capacity')).toBeUndefined()
    expect(button('Copy reservation key')).toBeUndefined()
    await act(async () => initial.resolve(null))
    expect(button('Revoke reservation')).toBeDefined()

    reservation.mockRejectedValueOnce(new Error('Could not read the reservation.'))
    await act(async () => changed())
    expect(button('Revoke reservation')).toBeDefined()
    expect(container.querySelector('[role="alert"]')).toBeNull()

    const manual = Promise.withResolvers()
    reservation.mockReturnValueOnce(manual.promise)
    await act(async () => button('Check reservation').click())
    await act(async () => changed())
    await act(async () => manual.reject(new Error('The superseded read failed.')))
    expect(container.querySelector('[role="status"]').textContent).toBe('A newer reservation check superseded this one.')
    expect(container.querySelector('[role="alert"]')).toBeNull()

    const late = Promise.withResolvers()
    reservation.mockReturnValueOnce(late.promise)
    await act(async () => changed())
    await act(async () => button('Revoke reservation').click())
    await act(async () => late.resolve(linked))
    expect(revokeReservation).toHaveBeenCalledExactlyOnceWith(linked.id)
    expect(button('Revoke reservation')).toBeUndefined()
    expect(button('Reserve local capacity')).toBeDefined()
    expect(button('Check reservation')).toBeDefined()
    expect(container.querySelector('details summary').textContent).toBe('Inference reservations')
    expect(button('Test connection').disabled).toBe(false)
    expect(button('Copy address')).toBeDefined()
    expect(stop).not.toHaveBeenCalled()
    expect(container.querySelector('[role="status"]').textContent).toBe('Reservation revoked.')
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.runtimeInference
    vi.unstubAllGlobals()
  }
  expect(unsubscribe).toHaveBeenCalledOnce()
})

it('checks the provider again when its slot was granted before a stale reserve click', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  let current = null
  const reserve = vi.fn(async () => {
    current = { id: 'linked-reservation', model: 'fixture-model', requestsLeft: 5, expiresAt: Date.now() + 60_000 }
    throw new Error('End the active reservation before creating another.')
  })
  window.runtimeInference = {
    status: async () => ({ origin: 'http://127.0.0.1:3171', key: 'ordinary-key' }),
    reservation: async () => current,
    reserve,
  }
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const button = label => [...container.querySelectorAll('button')].find(each => each.textContent === label)
  try {
    await act(async () => root.render(<LocalInferenceControls model="fixture-model" />))
    await act(async () => button('Reserve local capacity').click())
    expect(reserve).toHaveBeenCalledOnce()
    expect(button('Revoke reservation')).toBeDefined()
    expect(button('Copy reservation key')).toBeUndefined()
    expect(container.querySelector('[role="alert"]').textContent).toBe('End the active reservation before creating another.')
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.runtimeInference
    vi.unstubAllGlobals()
  }
})

it('keeps a late local key off the controls for a newer linked reservation', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  let changed
  let current = null
  const pending = Promise.withResolvers()
  window.runtimeInference = {
    status: async () => ({ origin: 'http://127.0.0.1:3171', key: 'ordinary-key' }),
    reservation: async () => current,
    reserve: () => pending.promise,
    onReservationChanged: listener => { changed = listener; return () => {} },
  }
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const button = label => [...container.querySelectorAll('button')].find(each => each.textContent === label)
  try {
    await act(async () => root.render(<LocalInferenceControls model="fixture-model" />))
    await act(async () => button('Reserve local capacity').click())
    const expiresAt = Date.now() + 60_000
    current = { id: 'linked-reservation', model: 'linked-model', requestsLeft: 0, expiresAt,
      linkedClient: { name: 'Verified holder', fingerprint: 'aa-bb-cc', requestLimit: 1 } }
    await act(async () => changed())
    await act(async () => pending.resolve({ id: 'old-reservation', model: 'old-model', requestsLeft: 5, expiresAt, key: 'old-key' }))
    expect(button('Copy reservation key')).toBeUndefined()
    expect(button('Revoke reservation')).toBeDefined()
    expect(container.textContent).toContain('linked-model')
    expect(container.textContent).toContain('Verified holder · aa-bb-cc · 1 request approved')
    expect(container.textContent).toContain('0 requests left')
    expect(container.textContent).not.toContain('old-model')
  } finally {
    act(() => root.unmount())
    container.remove()
    delete window.runtimeInference
    vi.unstubAllGlobals()
  }
})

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
