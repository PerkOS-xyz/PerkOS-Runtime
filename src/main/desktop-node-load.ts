import type { BrowserWindow } from 'electron'
import type { CoreEvent } from '../shared/contract'
import { nativeWindowVisible } from './app-windows'
import type { nodeLoadEvents } from './plugins/node-load/events'

type LoadStream = ReturnType<typeof nodeLoadEvents>

/** A single telemetry stream shared by the desktop windows that display it. */
export function desktopNodeLoad(
  createStream: (receive: (event: CoreEvent) => void) => LoadStream,
  send: (window: BrowserWindow, event: CoreEvent) => void,
) {
  const subscribers = new Map<BrowserWindow, () => void>()
  let disposed = false
  const stream = createStream(event => {
    for (const target of subscribers.keys()) {
      if (nativeWindowVisible(target) && !target.webContents.isDestroyed()) send(target, event)
    }
  })

  function watch(window: BrowserWindow, open: unknown): false | undefined {
    if (disposed || open !== true || !nativeWindowVisible(window)) {
      subscribers.get(window)?.()
      return open === true ? false : undefined
    }
    if (subscribers.has(window)) return
    const contents = window.webContents
    if (contents.isDestroyed()) return false
    const stop = () => {
      if (!subscribers.delete(window)) return
      window.removeListener('hide', stop)
      window.removeListener('minimize', stop)
      window.removeListener('closed', stop)
      contents.removeListener('did-start-loading', stop)
      contents.removeListener('render-process-gone', stop)
      if (subscribers.size === 0) stream.dispose()
    }
    subscribers.set(window, stop)
    window.on('hide', stop)
    window.on('minimize', stop)
    window.on('closed', stop)
    contents.on('did-start-loading', stop)
    contents.on('render-process-gone', stop)
    if (subscribers.size === 1) stream.watch(true)
    else stream.refreshHistory()
  }

  return {
    watch,
    dispose() {
      disposed = true
      for (const stop of subscribers.values()) stop()
    },
  }
}
