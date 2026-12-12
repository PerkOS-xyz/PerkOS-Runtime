// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useRouterOverview } from '../src/renderer/src/nodes/RouterOverview'
import { useBuilderIdle } from '../src/renderer/src/nodes/useBuilderIdle'

const routing = name => ({ computer: { id: 'peer', name }, projects: [], statuses: {} })
const workload = idleReason => ({ idleReason, computers: [] })

let root, host, readRouter, readWorkload, visibilityListeners, initialVisibility, nativeVisible

function Routing({ projectId }) {
  const overview = useRouterOverview()
  const builder = useBuilderIdle(projectId)
  return <>
    <output aria-label="Router status">{overview?.computer.name ?? 'Unavailable'}</output>
    <output aria-label="Builder status">{builder?.idleReason ?? 'Unavailable'}</output>
  </>
}

const render = projectId => act(async () => root.render(<Routing projectId={projectId} />))
const advance = duration => act(async () => vi.advanceTimersByTimeAsync(duration))
const show = visible => act(async () => {
  nativeVisible = visible
  for (const listener of visibilityListeners) listener(visible)
})
const displayed = () => [...host.querySelectorAll('output')].map(node => node.textContent)

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  visibilityListeners = new Set()
  initialVisibility = Promise.withResolvers()
  nativeVisible = undefined
  vi.stubGlobal('runtimeLifecycle', {
    windowVisible: () => nativeVisible === undefined ? initialVisibility.promise : Promise.resolve(nativeVisible),
    onWindowVisible(listener) {
      visibilityListeners.add(listener)
      return () => visibilityListeners.delete(listener)
    },
  })
  readRouter = vi.fn(async () => routing('Original Router'))
  readWorkload = vi.fn(async () => workload('Original capacity'))
  vi.stubGlobal('perkos', { router: { overview: readRouter }, home: { workload: readWorkload } })
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('waits for native visibility, preserves both readings while hidden and refreshes after showing', async () => {
  expect(document.visibilityState).toBe('visible')
  await render('desk')
  await advance(15_000)
  expect(readRouter).not.toHaveBeenCalled()
  expect(readWorkload).not.toHaveBeenCalled()

  await act(async () => initialVisibility.resolve(false))
  await advance(45_000)
  expect(readRouter).not.toHaveBeenCalled()
  expect(readWorkload).not.toHaveBeenCalled()

  await show(true)
  expect(readRouter).toHaveBeenCalledOnce()
  expect(readWorkload).toHaveBeenCalledExactlyOnceWith('desk')
  expect(displayed()).toEqual(['Original Router', 'Original capacity'])

  await show(false)
  await advance(45_000)
  expect(readRouter).toHaveBeenCalledOnce()
  expect(readWorkload).toHaveBeenCalledOnce()
  expect(displayed()).toEqual(['Original Router', 'Original capacity'])

  const nextRouter = Promise.withResolvers()
  const nextWorkload = Promise.withResolvers()
  readRouter.mockReturnValueOnce(nextRouter.promise)
  readWorkload.mockReturnValueOnce(nextWorkload.promise)
  await show(true)
  expect(readRouter).toHaveBeenCalledTimes(2)
  expect(readWorkload).toHaveBeenCalledTimes(2)
  expect(displayed()).toEqual(['Original Router', 'Original capacity'])

  await act(async () => {
    nextRouter.resolve(routing('Updated Router'))
    nextWorkload.resolve(workload('Updated capacity'))
  })
  expect(displayed()).toEqual(['Updated Router', 'Updated capacity'])
})

it('reads the newest Desk after changing scopes while the window is hidden', async () => {
  readWorkload.mockImplementation(async projectId => workload(`Capacity for ${projectId}`))
  await act(async () => initialVisibility.resolve(true))
  await render('original')
  expect(readWorkload).toHaveBeenCalledExactlyOnceWith('original')
  expect(displayed()).toEqual(['Original Router', 'Capacity for original'])

  await show(false)
  await render('intermediate')
  await render('latest')
  await advance(45_000)
  expect(readRouter).toHaveBeenCalledOnce()
  expect(readWorkload).toHaveBeenCalledOnce()
  expect(displayed()).toEqual(['Original Router', 'Unavailable'])

  await show(true)
  expect(readRouter).toHaveBeenCalledTimes(2)
  expect(readWorkload.mock.calls).toEqual([['original'], ['latest']])
  expect(displayed()).toEqual(['Original Router', 'Capacity for latest'])
})

it('defers reads until an in-flight request settles on quick hide and show, then drops the late reply', async () => {
  await act(async () => initialVisibility.resolve(true))
  await render('desk')
  expect(displayed()).toEqual(['Original Router', 'Original capacity'])

  const previousRouter = Promise.withResolvers()
  const previousWorkload = Promise.withResolvers()
  const newRouter = Promise.withResolvers()
  const newWorkload = Promise.withResolvers()
  readRouter.mockReturnValueOnce(previousRouter.promise).mockReturnValueOnce(newRouter.promise)
  readWorkload.mockReturnValueOnce(previousWorkload.promise).mockReturnValueOnce(newWorkload.promise)
  await advance(15_000)
  await show(false)
  await show(true)
  await advance(15_000)
  expect(readRouter).toHaveBeenCalledTimes(2)
  expect(readWorkload).toHaveBeenCalledTimes(2)

  await act(async () => previousRouter.resolve(routing('Stale Router')))
  expect(readRouter).toHaveBeenCalledTimes(3)
  expect(readWorkload).toHaveBeenCalledTimes(2)
  expect(displayed()).toEqual(['Original Router', 'Original capacity'])

  await act(async () => previousWorkload.resolve(workload('Stale capacity')))
  expect(readWorkload).toHaveBeenCalledTimes(3)
  expect(readWorkload).toHaveBeenLastCalledWith('desk')
  expect(displayed()).toEqual(['Original Router', 'Original capacity'])

  await act(async () => {
    newRouter.resolve(routing('Current Router'))
    newWorkload.resolve(workload('Current capacity'))
  })
  expect(displayed()).toEqual(['Current Router', 'Current capacity'])
})
