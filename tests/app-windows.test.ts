import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { AppWindows } from '../src/main/app-windows'

function makeWindow() {
  const send = vi.fn()
  const isDestroyed = vi.fn(() => false)
  const emitter = Object.assign(new EventEmitter(), {
    webContents: { mainFrame: {}, send },
    isDestroyed,
  })
  return { window: emitter as unknown as BrowserWindow, emitter, send, isDestroyed }
}

describe('AppWindows', () => {
  it('lists open windows in the order they were added', () => {
    const windows = new AppWindows()
    const first = makeWindow()
    const destroyed = makeWindow()
    const last = makeWindow()
    expect(windows.all()).toEqual([])
    windows.add(first.window)
    windows.add(destroyed.window)
    windows.add(last.window)
    destroyed.isDestroyed.mockReturnValue(true)
    expect(windows.all()).toEqual([first.window, last.window])
  })

  it('forgets a window when it emits closed', () => {
    const windows = new AppWindows()
    const { window, emitter } = makeWindow()
    windows.add(window)
    emitter.emit('closed')
    expect(windows.all()).toEqual([])
    expect(windows.of(window.webContents)).toBeUndefined()
  })

  it('finds a kept sender and accepts its main frame when a frame is given', () => {
    const windows = new AppWindows()
    const { window, isDestroyed } = makeWindow()
    const sender = window.webContents
    const other = makeWindow().window.webContents
    windows.add(window)

    expect(windows.of(sender)).toBe(window)
    expect(windows.of(other)).toBeUndefined()
    expect(windows.owns(sender)).toBe(true)
    expect(windows.owns(sender, sender.mainFrame)).toBe(true)
    expect(windows.owns(sender, other.mainFrame)).toBe(false)
    expect(windows.owns(other)).toBe(false)

    isDestroyed.mockReturnValue(true)
    expect(windows.of(sender)).toBeUndefined()
    expect(windows.owns(sender, sender.mainFrame)).toBe(false)
  })

  it('sends each event to all open windows and skips destroyed windows', () => {
    const windows = new AppWindows()
    const first = makeWindow()
    const second = makeWindow()
    const destroyed = makeWindow()
    windows.add(first.window)
    windows.add(second.window)
    windows.add(destroyed.window)
    destroyed.isDestroyed.mockReturnValue(true)

    const payload = { project: 'example' }
    windows.send('perkos:event', payload)

    expect(first.send).toHaveBeenCalledExactlyOnceWith('perkos:event', payload)
    expect(second.send).toHaveBeenCalledExactlyOnceWith('perkos:event', payload)
    expect(destroyed.send).not.toHaveBeenCalled()
  })
})
