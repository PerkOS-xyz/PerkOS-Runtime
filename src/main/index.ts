/**
 * Electron entry: starts the core, opens the window, and connects the two.
 * The window is sandboxed with context isolation; it only reaches the core
 * through the preload bridge.
 */
import { join } from 'node:path'
import { app, BrowserWindow, shell } from 'electron'
import { connectBridge } from './bridge'
import { startCore } from './core/app'

async function main(): Promise<void> {
  await app.whenReady()
  const ctx = await startCore({ dataDir: join(app.getPath('userData'), 'data') })

  const window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 620,
    title: 'PerkOS Bot',
    backgroundColor: '#0d0a09',
    show: false,
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  })
  window.once('ready-to-show', () => window.show())
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) void shell.openExternal(url)
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', event => event.preventDefault())

  const disconnect = connectBridge(ctx, window)
  const rendererUrl = process.env['ELECTRON_RENDERER_URL']
  if (rendererUrl !== undefined) await window.loadURL(rendererUrl)
  else await window.loadFile(join(import.meta.dirname, '../renderer/index.html'))

  app.on('window-all-closed', () => {
    disconnect()
    void ctx.fiber.dispose()
    app.quit()
  })
}

void main()
