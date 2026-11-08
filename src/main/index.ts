/**
 * Electron entry: starts the core, opens the window, and connects the two.
 * The window is sandboxed with context isolation; it only reaches the core
 * through the preload bridge.
 */
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { app, BrowserWindow, safeStorage, screen, shell } from 'electron'
import icon from '../../resources/icon.png?asset'
import { connectBridge } from './bridge'
import { startCore } from './core/app'
import type { SecretBox } from './core/secrets'

/** Keys are encrypted with the system keychain. Linux without a keyring falls back to a fixed password, which does not count. */
const keychain: SecretBox = {
  available: async () => (await safeStorage.isAsyncEncryptionAvailable())
    && !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text'),
  encrypt: async plain => safeStorage.encryptStringAsync(plain),
  decrypt: async data => (await safeStorage.decryptStringAsync(data)).result,
}

/** The computer account's name, capitalized, as the person's name until they set one. */
function accountName(): string {
  try {
    const name = userInfo().username
    return name.charAt(0).toUpperCase() + name.slice(1)
  } catch {
    // Some sandboxes hide the account: the profile then starts as "You".
    return ''
  }
}

async function main(): Promise<void> {
  await app.whenReady()
  // Without this, macOS shows Electron's dock icon while the app runs from source.
  if (process.platform === 'darwin' && !app.isPackaged) app.dock?.setIcon(icon)
  const ctx = await startCore({ dataDir: join(app.getPath('userData'), 'data'), box: keychain, defaultName: accountName(), openUrl: url => void shell.openExternal(url) })
  // Spike: dsh's agent kernel beside the core, only when asked for.
  if (process.env['PERKOS_ENGINE_SPIKE'] === '1') {
    void import('./engine/spike-in-app').then(async spike => spike.runEngineSpike(join(app.getPath('userData'), 'data'))).catch((error: unknown) => {
      console.error('[engine-spike] failed:', error)
    })
  }

  // Room for a project's chat beside its four columns, on screens that have it.
  const area = screen.getPrimaryDisplay().workAreaSize
  const window = new BrowserWindow({
    width: Math.min(1440, area.width),
    height: Math.min(900, area.height),
    minWidth: 960,
    minHeight: 620,
    title: 'PerkOS Agent',
    icon,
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
