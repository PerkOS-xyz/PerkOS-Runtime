// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { watchVisiblePolling } from '../src/renderer/src/visible-polling'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('pauses native-window polling even when the document remains visible', async () => {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  let visible!: (value: boolean) => void
  let initial!: (value: boolean) => void
  const unsubscribe = vi.fn()
  vi.stubGlobal('runtimeLifecycle', {
    windowVisible: () => new Promise<boolean>(resolve => { initial = resolve }),
    onWindowVisible: (listener: (value: boolean) => void) => {
      visible = listener
      return unsubscribe
    },
  })
  const stop = vi.fn()
  const start = vi.fn(() => stop)
  const hidden = vi.fn()
  const dispose = watchVisiblePolling(start, hidden)
  expect(start).not.toHaveBeenCalled()

  visible(false)
  initial(true)
  await Promise.resolve()
  expect(start).not.toHaveBeenCalled()
  expect(hidden).toHaveBeenCalledOnce()

  visible(true)
  visible(true)
  expect(start).toHaveBeenCalledOnce()
  visible(false)
  expect(stop).toHaveBeenCalledOnce()
  expect(hidden).toHaveBeenCalledTimes(2)
  visible(true)
  expect(start).toHaveBeenCalledTimes(2)
  dispose()
  expect(stop).toHaveBeenCalledTimes(2)
  expect(unsubscribe).toHaveBeenCalledOnce()
})

it('continues using document visibility in a browser', () => {
  let visible = true
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visible ? 'visible' : 'hidden')
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => !visible)
  const stop = vi.fn()
  const start = vi.fn(() => stop)
  const dispose = watchVisiblePolling(start)
  expect(start).toHaveBeenCalledOnce()
  visible = false
  document.dispatchEvent(new Event('visibilitychange'))
  expect(stop).toHaveBeenCalledOnce()
  visible = true
  document.dispatchEvent(new Event('visibilitychange'))
  expect(start).toHaveBeenCalledTimes(2)
  dispose()
  expect(stop).toHaveBeenCalledTimes(2)
})
