import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import { expect, it, vi } from 'vitest'
import { desktopNodeLoad } from '../src/main/desktop-node-load'
import type { CoreEvent } from '../src/shared/contract'

function makeWindow({ visible = true, minimized = false } = {}) {
  const webContents = Object.assign(new EventEmitter(), { isDestroyed: vi.fn(() => false) })
  const emitter = Object.assign(new EventEmitter(), {
    isVisible: vi.fn(() => visible),
    isMinimized: vi.fn(() => minimized),
    isDestroyed: vi.fn(() => false),
    webContents,
  })
  return { window: emitter as unknown as BrowserWindow, emitter, webContents }
}

const event: CoreEvent = { type: 'nodes/load', local: { latest: null, series: [] }, linked: {} }

function fixture() {
  const stream = { watch: vi.fn(), dispose: vi.fn(), refreshHistory: vi.fn() }
  let publish!: (event: CoreEvent) => void
  const createStream = vi.fn((listener: (event: CoreEvent) => void) => {
    publish = listener
    return stream
  })
  const send = vi.fn()
  const load = desktopNodeLoad(createStream, send)
  return { load, stream, createStream, send, publish: () => publish(event) }
}

it('starts one stream for visible subscribers, refreshes history for a second window, and routes only to subscribers', () => {
  const { load, stream, createStream, send, publish } = fixture()
  const first = makeWindow()
  const second = makeWindow()
  const unrelated = makeWindow()
  try {
    load.watch(makeWindow({ visible: false }).window, true)
    load.watch(makeWindow({ minimized: true }).window, true)
    expect(stream.watch).not.toHaveBeenCalled()
    expect(stream.refreshHistory).not.toHaveBeenCalled()

    load.watch(first.window, true)
    load.watch(first.window, true)
    expect(stream.watch).toHaveBeenCalledExactlyOnceWith(true)
    expect(stream.refreshHistory).not.toHaveBeenCalled()
    publish()
    expect(send.mock.calls).toEqual([[first.window, event]])

    load.watch(second.window, true)
    expect(createStream).toHaveBeenCalledOnce()
    expect(stream.watch).toHaveBeenCalledExactlyOnceWith(true)
    expect(stream.refreshHistory).toHaveBeenCalledOnce()
    send.mockClear()
    publish()
    expect(send.mock.calls).toEqual([[first.window, event], [second.window, event]])

    load.watch(unrelated.window, false)
    load.watch(first.window, false)
    expect(stream.dispose).not.toHaveBeenCalled()
    send.mockClear()
    publish()
    expect(send.mock.calls).toEqual([[second.window, event]])

    load.watch(second.window, false)
    expect(stream.dispose).toHaveBeenCalledOnce()
    send.mockClear()
    publish()
    expect(send).not.toHaveBeenCalled()

    load.watch(first.window, true)
    expect(createStream).toHaveBeenCalledOnce()
    expect(stream.watch.mock.calls).toEqual([[true], [true]])
    publish()
    expect(send.mock.calls).toEqual([[first.window, event]])
  } finally {
    load.dispose()
  }
})

it.each([
  ['window', 'hide'],
  ['window', 'minimize'],
  ['window', 'closed'],
  ['webContents', 'did-start-loading'],
  ['webContents', 'render-process-gone'],
] as const)('releases the affected subscriber on %s %s', (source, signal) => {
  const { load, stream, send, publish } = fixture()
  const first = makeWindow()
  const second = makeWindow()
  try {
    load.watch(first.window, true)
    load.watch(second.window, true)
    const target = source === 'window' ? first.emitter : first.webContents
    expect(target.emit(signal)).toBe(true)

    expect(stream.dispose).not.toHaveBeenCalled()
    expect(first.emitter.eventNames()).toEqual([])
    expect(first.webContents.eventNames()).toEqual([])
    publish()
    expect(send.mock.calls).toEqual([[second.window, event]])
    second.emitter.emit('hide')
    expect(stream.dispose).toHaveBeenCalledOnce()
  } finally {
    load.dispose()
  }
})

it('skips a queued load batch after native hide, before the lifecycle event arrives', () => {
  const { load, send, publish } = fixture()
  const first = makeWindow()
  const second = makeWindow()
  try {
    load.watch(first.window, true)
    load.watch(second.window, true)
    first.emitter.isVisible.mockReturnValue(false)
    publish()
    expect(send.mock.calls).toEqual([[second.window, event]])
  } finally {
    load.dispose()
  }
})

it('removes all watching listeners and drops subsequent events when disposed', () => {
  const { load, stream, send, publish } = fixture()
  const windows = [makeWindow(), makeWindow()]
  for (const { window } of windows) load.watch(window, true)

  load.dispose()

  expect(stream.dispose).toHaveBeenCalledOnce()
  for (const { emitter, webContents } of windows) {
    expect(emitter.eventNames()).toEqual([])
    expect(webContents.eventNames()).toEqual([])
  }
  publish()
  expect(send).not.toHaveBeenCalled()
})
