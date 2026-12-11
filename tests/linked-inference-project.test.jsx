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

it('starts only the selected candidate with the active model and computer', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const ready = { enabled: true,
    seats: [{ id: 'triage', name: 'Triage lead', agentName: 'Anne' }],
    providers: [{ id: 'provider', name: 'Provider Mac' }],
    reservation: { nodeId: 'provider', seatId: 'triage', model: 'model-4b', expiresAt: Date.now() + 60_000,
      requestsLeft: 8, contextWindow: 32768 },
    tasks: [
      { id: 'first', name: 'Investigate export', code: 'OPS-7', selection: 'a'.repeat(64) },
      { id: 'second', name: 'Review supporting files', selection: 'b'.repeat(64) },
    ],
  }
  const current = { ...ready, tasks: [ready.tasks[1]] }
  const linkedDesk = vi.fn().mockResolvedValue(ready)
  const startLinkedDeskTask = vi.fn().mockResolvedValue(current)
  let notify
  vi.stubGlobal('runtimeInference', { linkedDesk, startLinkedDeskTask })
  vi.stubGlobal('perkos', { onEvent: listener => { notify = listener; return () => {} } })
  const render = disabled => act(async () => root.render(<LinkedInferenceProject projectId="desk-a" disabled={disabled} />))
  const start = () => [...host.querySelectorAll('button')].find(node => node.textContent.trim() === 'Start selected task')
  const candidates = () => [...host.querySelector('select').options].map(option => [option.value, option.textContent])
  try {
    await render(false)
    expect(host.textContent).toContain('model-4b')
    expect(host.textContent).toContain('Provider Mac')
    expect(candidates()).toEqual([['', 'Choose a task'], ['first', 'OPS-7 · Investigate export'], ['second', 'Review supporting files']])
    expect(start().disabled).toBe(true)
    await act(async () => {
      const select = host.querySelector('select')
      select.value = 'first'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await render(true)
    expect(start().disabled).toBe(true)
    await render(false)
    expect(start().disabled).toBe(false)

    const replacementToken = 'c'.repeat(64)
    linkedDesk.mockResolvedValue({ ...ready, tasks: [{ ...ready.tasks[0], selection: replacementToken }, ready.tasks[1]] })
    await act(async () => notify({ type: 'tasks/delta', projectId: 'desk-a' }))
    expect(host.querySelector('select').value).toBe('')
    expect(start().disabled).toBe(true)
    await act(async () => start().click())
    expect(startLinkedDeskTask).not.toHaveBeenCalled()
    await act(async () => {
      const select = host.querySelector('select')
      select.value = 'first'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await act(async () => start().click())
    expect(startLinkedDeskTask).toHaveBeenCalledExactlyOnceWith('desk-a', 'first', replacementToken)
    expect(candidates()).toEqual([['', 'Choose a task'], ['second', 'Review supporting files']])
    expect(start().disabled).toBe(true)
    await act(async () => {
      const select = host.querySelector('select')
      select.value = 'second'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(start().disabled).toBe(false)
    linkedDesk.mockResolvedValue({ ...current, reservation: { ...ready.reservation, model: 'next-model' } })
    await act(async () => notify({ type: 'nodes' }))
    expect(host.textContent).toContain('next-model')
    expect(start().disabled).toBe(true)

    linkedDesk.mockResolvedValue({ ...ready, tasks: [] })
    const reads = linkedDesk.mock.calls.length
    await act(async () => notify({ type: 'tasks/delta', projectId: 'other' }))
    expect(linkedDesk).toHaveBeenCalledTimes(reads)
    await act(async () => notify({ type: 'tasks/delta', projectId: 'desk-a' }))
    expect(linkedDesk).toHaveBeenCalledTimes(reads + 1)
    expect(start()).toBeUndefined()
    expect(host.textContent).toContain('Release reservation')
  } finally {
    await act(async () => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
