import { app, type BrowserWindow, ipcMain, Menu, type MenuItemConstructorOptions, nativeImage, Tray } from 'electron'
import { timed } from './core/perf'
import { publishWindowVisibility } from './app-windows'

/** Window visibility never owns the core's lifetime. Only an accepted quit does. */
export function keepRunning(window: BrowserWindow, options: {
  icon: string
  count: () => number
  subscribe: (update: () => void) => () => void
  stopping?: () => void
  stopServer: () => Promise<void>
  dispose: () => Promise<void>
  /** Both parts of an accepted Quit completed. */
  stopped?: () => void
  /** Told when the stop failed, so it reaches the journal: the console is lost in the packaged app. */
  failed?: (error: unknown) => void
  /** More entries for the icon's menu, between Open and Quit. */
  places?: MenuItemConstructorOptions[]
}): void {
  let quitting = false
  let asking = false
  let tray: Tray
  const open = (): void => {
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
    publishWindowVisibility(window)
  }
  const update = (): void => {
    const count = options.count()
    const label = `PerkOS Runtime · ${count === 0 ? 'idle' : `${count} tasks running`}`
    tray.setToolTip(label)
    tray.setContextMenu(Menu.buildFromTemplate([
      { label, enabled: false },
      { label: 'Open', click: open },
      ...(options.places ?? []),
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() },
    ]))
    if (asking) window.webContents.send('perkos:quit-request', count)
  }
  tray = new Tray(nativeImage.createFromPath(options.icon).resize({ width: 18, height: 18 }))
  tray.on('click', open)
  update()
  const unsubscribe = options.subscribe(update)
  window.on('close', event => {
    if (quitting) return
    event.preventDefault()
    window.hide()
    // The intercepted close can hide the window without a separate native event.
    publishWindowVisibility(window)
    if (asking) { asking = false; window.webContents.send('perkos:quit-request', null) }
  })
  app.on('activate', open)
  app.on('window-all-closed', () => { /* The node stays online without visible windows. */ })
  ipcMain.on('perkos:quit-answer', (event, accepted: unknown) => timed('window.call.quit-answer', () => {
    if (event.sender !== window.webContents || !asking) return
    asking = false
    window.webContents.send('perkos:quit-request', null)
    if (accepted === true) finish()
  }))
  const finish = (): void => {
    if (quitting) return
    options.stopping?.()
    quitting = true
    unsubscribe()
    tray.destroy()
    let clean = true
    const failed = (error: unknown) => { clean = false; options.failed?.(error); console.error('[quit]', error) }
    void options.stopServer()
      .catch(failed)
      .then(options.dispose)
      .then(() => { if (clean) options.stopped?.() })
      .catch(failed)
      .finally(() => {
        // Retry outside the close event if Electron leaves the process running.
        app.once('window-all-closed', () => setImmediate(() => app.quit()))
        app.quit()
      })
  }
  app.on('before-quit', event => {
    if (quitting) return
    event.preventDefault()
    if (options.count() === 0) { finish(); return }
    asking = true
    open()
    window.webContents.send('perkos:quit-request', options.count())
  })
}
