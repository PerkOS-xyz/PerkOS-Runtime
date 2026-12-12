// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { AgentsView } from '../src/renderer/src/agents/AgentsView'
import { NodesView } from '../src/renderer/src/nodes/NodesView'

const studio = { id: 'studio', name: 'Mac Studio', url: 'https://studio.example.test', state: 'online', linkedAt: 0, queued: [] }
const bot = { id: 'codex', name: 'Codex', role: 'Builder', runtime: 'codex', model: '', instructions: '', createdAt: 0 }
const runtime = { id: 'codex', state: 'ready', label: 'Codex' }
const teams = { [studio.id]: { bots: [bot], runtimes: [runtime] } }
const facts = done => ({ activity: { at: Date.now(), today: { done, reviews: 0, failures: [] }, week: { [bot.id]: { done, firstApproved: 1 } } } })
const noop = () => {}

it.each(['Agents', 'Nodes'])('reads weekly activity in %s only while visible and drops responses that finish after hiding', async page => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const local = vi.fn(async () => facts(3))
  const linked = vi.fn(async () => facts(4))
  const other = vi.fn(async () => [])
  const listeners = new Set()
  vi.stubGlobal('runtimeLifecycle', {
    windowVisible: async () => false,
    onWindowVisible: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  })
  vi.stubGlobal('perkos', {
    stats: { get: local },
    runtimes: { trustedRoutes: async () => ['local'] },
    nodes: {
      call: (id, method, ...args) => method === 'stats.get' ? linked(id, ...args) : other(id, method, ...args),
      self: async () => ({ id: 'here', name: 'This computer' }),
    },
    onEvent: () => noop,
  })
  const container = document.createElement('div')
  const root = createRoot(container)
  const previousMode = localStorage.getItem('perkos.nodes.mode')
  localStorage.setItem('perkos.nodes.mode', 'list')
  const props = { nodes: [studio], teams, activity: {}, onChat: noop }
  const native = visible => act(async () => { for (const listener of listeners) listener(visible) })
  const advance = ms => act(async () => vi.advanceTimersByTimeAsync(ms))
  const week = () => container.querySelector('section[aria-label="Mac Studio"]').textContent
  const reads = () => [local.mock.calls.length, linked.mock.calls.length]
  try {
    expect(document.visibilityState).toBe('visible')
    await act(async () => root.render(page === 'Agents'
      ? <AgentsView {...props} local={{ agents: [bot], runtimes: [runtime], activity: { work: [], live: new Set(), loads: [] } }} onEdit={noop} onNew={noop} />
      : <NodesView {...props} local={{ id: 'here', name: 'This computer', bots: [bot], runtimes: [runtime] }} onEditLocal={noop} />))
    await advance(60_000)
    expect(reads()).toEqual([0, 0])

    await native(true)
    expect(reads()).toEqual([1, 1])
    expect(week()).toContain('4 Done this week')
    await advance(29_999)
    expect(reads()).toEqual([1, 1])
    const stale = Promise.withResolvers()
    const restored = Promise.withResolvers()
    linked.mockReturnValueOnce(stale.promise).mockReturnValueOnce(restored.promise)
    await advance(1)
    expect(reads()).toEqual([2, 2])

    await native(false)
    await advance(60_000)
    expect(reads()).toEqual([2, 2])
    expect(week()).toContain('4 Done this week')
    await native(true)
    expect(reads()).toEqual([2, 2])
    await act(async () => stale.resolve(facts(99)))
    expect(reads()).toEqual([3, 3])
    expect(week()).toContain('4 Done this week')
    await act(async () => restored.resolve(facts(8)))
    expect(week()).toContain('8 Done this week')
  } finally {
    act(() => root.unmount())
    if (previousMode === null) localStorage.removeItem('perkos.nodes.mode')
    else localStorage.setItem('perkos.nodes.mode', previousMode)
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
