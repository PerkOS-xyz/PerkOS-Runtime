/** @vitest-environment jsdom */
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { LinkedInferenceProject } from '../src/renderer/src/work/LinkedInferenceProject'

it('requests a chosen linked model from Workspace and lets the operator release it', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const expiresAt = Date.now() + 60_000
  const view = { enabled: true,
    seats: [{ id: 'triage', name: 'Triage lead', agentName: 'Anne' }, { id: 'escalate', name: 'Escalation', agentName: 'Jo' }],
    providers: [{ id: 'provider', name: 'Provider Mac' }] }
  const ready = { ...view, reservation: {
    nodeId: 'provider', seatId: 'escalate', model: 'model-4b', expiresAt, requestsLeft: 8, contextWindow: 32768,
  } }
  const linkedDesk = vi.fn().mockResolvedValueOnce(view).mockResolvedValue(ready)
  const requestLinkedDesk = vi.fn().mockResolvedValue(ready)
  const checkLinkedDesk = vi.fn().mockResolvedValue(ready)
  const releaseLinkedDesk = vi.fn(async () => { linkedDesk.mockResolvedValue(view); return view })
    .mockResolvedValueOnce({ ...ready, reservation: { ...ready.reservation, releasePending: true } })
  const dispose = vi.fn()
  vi.stubGlobal('runtimeInference', { linkedDesk, requestLinkedDesk, checkLinkedDesk, releaseLinkedDesk })
  vi.stubGlobal('perkos', { onEvent: () => dispose })
  const button = label => [...host.querySelectorAll('button')].find(node => node.textContent.trim() === label)
  try {
    await act(async () => root.render(<LinkedInferenceProject projectId="desk-a" disabled={false} />))
    const [seat] = host.querySelectorAll('select')
    await act(async () => {
      seat.value = 'escalate'
      seat.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await act(async () => button('Request reservation').click())
    expect(requestLinkedDesk).toHaveBeenCalledExactlyOnceWith('desk-a', 'escalate', 'provider')
    expect(host.textContent).toContain('model-4b')
    expect(host.textContent).toContain('Escalation · Provider Mac')
    await act(async () => button('Check reservation').click())
    expect(checkLinkedDesk).toHaveBeenCalledExactlyOnceWith('desk-a')
    await act(async () => button('Release reservation').click())
    expect(releaseLinkedDesk).toHaveBeenCalledExactlyOnceWith('desk-a')
    expect(host.querySelector('[role="status"]')?.textContent).toContain('yet to confirm')
    await act(async () => button('Retry release').click())
    expect(releaseLinkedDesk).toHaveBeenNthCalledWith(2, 'desk-a')
    expect(host.textContent).not.toContain('model-4b')
  } finally {
    await act(async () => root.unmount())
    expect(dispose).toHaveBeenCalled()
    host.remove()
    vi.unstubAllGlobals()
  }
})
