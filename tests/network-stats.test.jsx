// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useNetworkStats } from '../src/renderer/src/nodes/useNetworkStats'

const now = new Date(2026, 10, 18, 14, 32).getTime()
const day = 86_400_000
const online = [{ id: 'peer', state: 'online' }]
const offline = [{ id: 'peer', state: 'offline' }]
const answer = (nodeId, range) => ({ nodeId, nodeName: nodeId, ...range, projects: [], agents: [], steps: [], reviews: [], tasks: [] })
let root, result, get, call

function Probe({ range, nodes, enabled }) {
  result = useNetworkStats(range, nodes, enabled)
  return null
}

const render = (range = '7d', nodes = online, enabled = true) =>
  act(async () => root.render(<Probe range={range} nodes={nodes} enabled={enabled} />))
const advance = ms => act(async () => vi.advanceTimersByTimeAsync(ms))

function nativeWindow(visible = true) {
  let update
  vi.stubGlobal('runtimeLifecycle', {
    windowVisible: async () => visible,
    onWindowVisible: listener => {
      update = listener
      return () => { update = undefined }
    },
  })
  return value => act(async () => {
    visible = value
    update?.(value)
  })
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  vi.setSystemTime(now)
  root = createRoot(document.createElement('div'))
  get = vi.fn(async range => answer('here', range))
  call = vi.fn(async (id, _method, [range]) => answer(id, range))
  window.perkos = { stats: { get }, nodes: { call } }
})

afterEach(() => {
  act(() => root.unmount())
  vi.useRealTimers()
  vi.unstubAllGlobals()
  delete window.perkos
})

it('keeps answers by range, including an offline peer’s saved time, across map mounts', async () => {
  await render()
  expect(call).toHaveBeenCalledWith('peer', 'stats.get', [{ from: now - 7 * day, to: now }])
  const peer = result.facts.find(fact => fact.nodeId === 'peer')
  expect(result.saved.size).toBe(0)

  await act(async () => root.render(null))
  await advance(60_000)
  await render('today', offline)
  expect(get).toHaveBeenLastCalledWith({ from: new Date(2026, 10, 18).getTime(), to: now + 60_000 })
  expect(result.facts.map(fact => fact.nodeId)).toEqual(['here'])
  expect(result.saved.size).toBe(0)
  expect(result.unavailable).toEqual(['peer'])

  await render('7d', offline)
  expect(call).toHaveBeenCalledTimes(1)
  expect(result.facts).toContain(peer)
  expect(result.saved.get('peer')).toBe(now)
})

it('retains the last successful answer when refresh fails', async () => {
  await render()
  const before = result.facts
  get.mockRejectedValue(new Error('read failed'))
  call.mockRejectedValue(new Error('disconnected'))
  await advance(60_000)
  expect(result.facts).toEqual(before)
  expect(result.unavailable).toEqual([])
  expect(result.loading).toBe(false)

  await render('30d')
  expect(result.facts).toEqual([])
  expect(result.unavailable).toEqual(['', 'peer'])
})

it('reads on open and refreshes every 60 seconds while enabled', async () => {
  await render('30d', online, false)
  expect(get).not.toHaveBeenCalled()
  expect(call).not.toHaveBeenCalled()
  await render('30d')
  expect(get).toHaveBeenCalledExactlyOnceWith({ from: now - 30 * day, to: now })
  await advance(59_999)
  expect(get).toHaveBeenCalledTimes(1)
  await advance(1)
  expect(get).toHaveBeenCalledTimes(2)
  expect(call).toHaveBeenLastCalledWith('peer', 'stats.get', [{ from: now + 60_000 - 30 * day, to: now + 60_000 }])
  await render('30d', online, false)
  await advance(60_000)
  expect(get).toHaveBeenCalledTimes(2)
  expect(call).toHaveBeenCalledTimes(2)
})

it('only reads in a visible window and resumes with the range and peers selected while hidden', async () => {
  const show = nativeWindow(false)
  const otherPeer = [{ id: 'other', state: 'online' }]
  expect(document.visibilityState).toBe('visible')
  await render()
  await advance(60_000)
  await render('30d', otherPeer)
  await advance(60_000)
  expect(get).not.toHaveBeenCalled()
  expect(call).not.toHaveBeenCalled()

  await show(true)
  const request = { from: now + 120_000 - 30 * day, to: now + 120_000 }
  expect(get).toHaveBeenCalledExactlyOnceWith(request)
  expect(call).toHaveBeenCalledExactlyOnceWith('other', 'stats.get', [request])
  const other = result.facts.find(fact => fact.nodeId === 'other')

  await show(false)
  await render('30d', [{ id: 'other', state: 'offline' }])
  await advance(60_000)
  expect(result.facts).toContain(other)
  expect(result.saved.get('other')).toBe(now + 120_000)
  expect(result.loading).toBe(false)
  expect(get).toHaveBeenCalledTimes(1)
  expect(call).toHaveBeenCalledTimes(1)
})

it('waits for a read started before hiding and replaces it after reopening', async () => {
  const show = nativeWindow()
  const previous = Promise.withResolvers()
  const current = Promise.withResolvers()
  call.mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise)
  await render()
  expect(call).toHaveBeenCalledTimes(1)
  expect(result.loading).toBe(true)

  await show(false)
  await advance(60_000)
  expect(result.loading).toBe(false)
  await show(true)
  expect(get).toHaveBeenCalledTimes(2)
  expect(call).toHaveBeenCalledTimes(1)
  expect(result.loading).toBe(true)

  await act(async () => previous.resolve(answer('peer', { from: now - 7 * day, to: now })))
  expect(result.unavailable).toContain('peer')
  const request = { from: now + 60_000 - 7 * day, to: now + 60_000 }
  expect(call).toHaveBeenCalledTimes(2)
  expect(call).toHaveBeenLastCalledWith('peer', 'stats.get', [request])
  await act(async () => current.resolve(answer('peer', request)))
  expect(result.facts).toContainEqual(answer('peer', request))
  expect(result.loading).toBe(false)
})

it('ignores unseen results when the range changes and is revisited before the old request finishes', async () => {
  const show = nativeWindow()
  const previous = Promise.withResolvers()
  call.mockReturnValueOnce(previous.promise)
  await render()
  await show(false)
  await render('30d', [{ id: 'other', state: 'online' }])
  expect(call).toHaveBeenCalledTimes(1)
  await show(true)
  expect(call).toHaveBeenCalledTimes(2)
  expect(result.facts.map(fact => fact.nodeId)).toEqual(['here', 'other'])
  await show(false)
  await render('7d')
  await act(async () => previous.resolve(answer('peer', { from: now - 7 * day, to: now })))
  expect(result.unavailable).toContain('peer')
  expect(call).toHaveBeenCalledTimes(2)
})
