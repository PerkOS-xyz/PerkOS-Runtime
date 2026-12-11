// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { KernelCloudTaskAction } from '../src/renderer/src/work/KernelCloudTaskAction'

it('shows the Cloud hold, retries its exact binding and displays its receipt and attempt', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  let view = { state: 'ready', revision: 'enrolled-revision' }
  const cloudBoard = vi.fn(async () => view)
  const startCloudBoard = vi.fn(async () => {
    view = view.state === 'ready'
      ? { state: 'pending', revision: 'enrolled-revision' }
      : { state: 'committed', revision: 'enrolled-revision', receiptId: 'receipt-1',
        run: { state: 'succeeded', runId: 'run-1', attemptId: 'attempt-1' } }
    return view
  })
  window.perkos = { kernelExecution: { cloudBoard, startCloudBoard } }
  try {
    await act(async () => root.render(<KernelCloudTaskAction projectId="desk" taskId="task" held={false} />))
    const button = () => host.querySelector('button')
    expect(button()?.textContent).toBe('Start Cloud')
    await act(async () => button().click())
    expect(host.textContent).toContain('Held for Cloud admission. Receipt pending.')
    expect(button()?.textContent).toBe('Retry Cloud start')
    await act(async () => button().click())
    expect(startCloudBoard.mock.calls).toEqual([
      ['desk', 'task', 'enrolled-revision'], ['desk', 'task', 'enrolled-revision'],
    ])
    expect(host.textContent).toContain('Cloud run succeeded · run-1 · Attempt attempt-1')
    expect(host.textContent).toContain('Cloud receipt receipt-1')
    expect(button()).toBeNull()
  } finally {
    await act(async () => root.unmount())
    host.remove()
    delete window.perkos
    vi.unstubAllGlobals()
  }
})

it('rechecks an idle Cloud card while visible and labels recovered state as historical', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const run = { state: 'running', runId: 'run-1', attemptId: 'attempt-1' }
  const committed = { state: 'committed', revision: 'enrolled-revision', receiptId: 'receipt-1', run }
  let view = committed
  const cloudBoard = vi.fn(async () => view)
  const startCloudBoard = vi.fn(async () => {
    view = { ...committed, run: { ...run, problem: 'connection' } }
    return view
  })
  window.perkos = { kernelExecution: { cloudBoard, startCloudBoard } }
  const tick = () => act(async () => vi.advanceTimersByTimeAsync(5000))
  try {
    await act(async () => root.render(<KernelCloudTaskAction projectId="desk" taskId="task" held />))
    expect(host.textContent).toContain('Cloud run running')
    view = { state: 'unavailable' }
    await tick()
    expect(host.textContent).toContain('Cloud binding unavailable.')
    expect(host.textContent).not.toContain('Cloud run running')

    await act(async () => {
      visibility.mockReturnValue('hidden')
      document.dispatchEvent(new Event('visibilitychange'))
    })
    const before = cloudBoard.mock.calls.length
    view = { ...committed, run: { ...run, problem: 'connection' } }
    await tick()
    expect(cloudBoard).toHaveBeenCalledTimes(before)
    await act(async () => {
      visibility.mockReturnValue('visible')
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(host.textContent).toContain('Last confirmed Cloud run state running')
    expect(host.textContent).toContain('Waiting for a current Cloud update.')
    expect(host.textContent).toContain('Cloud receipt receipt-1')
    expect(host.textContent).not.toContain('Cloud run running')

    view = { ...committed, run: { ...run, problem: 'access' } }
    await tick()
    const retry = host.querySelector('button')
    expect(retry?.textContent).toBe('Retry Cloud history')
    await act(async () => retry.click())
    expect(startCloudBoard).toHaveBeenCalledExactlyOnceWith('desk', 'task', 'enrolled-revision')
    expect(host.textContent).toContain('Last confirmed Cloud run state running')
    expect(host.textContent).toContain('Cloud receipt receipt-1')
    expect(host.textContent).not.toContain('Receipt pending')

    view = { ...committed, run: { ...run, state: 'succeeded' } }
    await tick()
    expect(host.textContent).toContain('Cloud run succeeded')
    expect(host.textContent).not.toContain('Waiting for a current Cloud update.')
  } finally {
    await act(async () => root.unmount())
    host.remove()
    delete window.perkos
    visibility.mockRestore()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
