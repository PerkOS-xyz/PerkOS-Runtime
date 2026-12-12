import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ app: new (class extends Object {})(), ipc: {}, tray: {}, menu: [] as unknown[] }))
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  mocks.app = Object.assign(new EventEmitter(), { quit: vi.fn() })
  mocks.ipc = new EventEmitter()
  mocks.tray = Object.assign(new EventEmitter(), { setToolTip: vi.fn(), setContextMenu: vi.fn(), destroy: vi.fn() })
  return {
    app: mocks.app, ipcMain: mocks.ipc,
    Tray: class { constructor() { return mocks.tray } },
    Menu: { buildFromTemplate: (items: unknown[]) => { mocks.menu = items; return items } },
    nativeImage: { createFromPath: () => ({ resize: () => ({}) }) },
  }
})
import { app, ipcMain, type BrowserWindow } from 'electron'
import { keepRunning } from '../src/main/lifecycle'

function setup(count = 1, places?: Array<{ label: string }>) {
  let visible = true
  const window = Object.assign(new EventEmitter(), {
    webContents: { send: vi.fn(), isDestroyed: () => false }, focus: vi.fn(),
    hide: vi.fn(() => { visible = false }), show: vi.fn(() => { visible = true }),
    isDestroyed: () => false, isVisible: () => visible, isMinimized: () => false, restore: vi.fn(),
  })
  const dispose = vi.fn(async () => {})
  const stopServer = vi.fn(async () => {})
  const finished = vi.fn()
  keepRunning(window as unknown as BrowserWindow, { icon: '', count: () => count, subscribe: () => () => {},
    stopServer, dispose, stopped: finished, ...(places === undefined ? {} : { places }) })
  return { window, dispose, stopServer, finished }
}
function emitQuit() {
  const event = { preventDefault: vi.fn() }
  app.emit('before-quit', event)
  return event
}
beforeEach(() => {
  app.removeAllListeners()
  ipcMain.removeAllListeners()
  vi.clearAllMocks()
})
describe('desktop background lifecycle', () => {
  it('lists the places it is given in the icon\'s menu, between Open and Quit', () => {
    setup(0, [{ label: 'Settings' }, { label: 'Help' }])
    expect((mocks.menu as Array<{ label?: string; type?: string }>).map(item => item.label ?? item.type)).toEqual(['PerkOS Runtime · idle', 'Open', 'Settings', 'Help', 'separator', 'Quit'])
    setup(0)
    expect((mocks.menu as Array<{ label?: string; type?: string }>).map(item => item.label ?? item.type)).toEqual(['PerkOS Runtime · idle', 'Open', 'separator', 'Quit'])
  })
  it('hides on close without disposing the core or quitting and opens on Dock activation', () => {
    const { window, dispose } = setup()
    const event = { preventDefault: vi.fn() }
    window.emit('close', event)
    app.emit('window-all-closed')
    expect(event.preventDefault).toHaveBeenCalled()
    expect(window.hide).toHaveBeenCalled()
    expect(window.webContents.send).toHaveBeenLastCalledWith('perkos:window-visible', false)
    expect(dispose).not.toHaveBeenCalled()
    expect(app.quit).not.toHaveBeenCalled()
    app.emit('activate')
    expect(window.show).toHaveBeenCalled()
    expect(window.webContents.send).toHaveBeenLastCalledWith('perkos:window-visible', true)
  })
  it('asks for local work, ignores foreign replies, and Cancel leaves the core alive', () => {
    const { window, dispose } = setup(2)
    expect(emitQuit().preventDefault).toHaveBeenCalled()
    expect(window.webContents.send).toHaveBeenCalledWith('perkos:quit-request', 2)
    ipcMain.emit('perkos:quit-answer', { sender: {} }, true)
    expect(dispose).not.toHaveBeenCalled()
    ipcMain.emit('perkos:quit-answer', { sender: window.webContents }, false)
    expect(dispose).not.toHaveBeenCalled()
    expect(app.quit).not.toHaveBeenCalled()
  })
  it('quits after acceptance and disposes only once', async () => {
    const { window, dispose, finished } = setup()
    emitQuit()
    ipcMain.emit('perkos:quit-answer', { sender: window.webContents }, true)
    ipcMain.emit('perkos:quit-answer', { sender: window.webContents }, true)
    await vi.waitFor(() => expect(app.quit).toHaveBeenCalledOnce())
    expect(dispose).toHaveBeenCalledOnce()
    expect(finished).toHaveBeenCalledOnce()
    expect(finished.mock.invocationCallOrder[0]).toBeGreaterThan(dispose.mock.invocationCallOrder[0]!)
  })
  it.each(['stopServer', 'dispose'] as const)('does not confirm a clean Quit when %s fails', async step => {
    const handles = setup(0)
    handles[step].mockRejectedValueOnce(new Error('fixture failure'))
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      emitQuit()
      await vi.waitFor(() => expect(app.quit).toHaveBeenCalledOnce())
      expect(handles.dispose).toHaveBeenCalledOnce()
      expect(handles.finished).not.toHaveBeenCalled()
    } finally { stderr.mockRestore() }
  })
  it('quits without asking when idle and retries if Electron remains resident', async () => {
    const { window, dispose, stopServer } = setup(0)
    let stopped!: () => void
    stopServer.mockImplementation(() => new Promise<void>(resolve => { stopped = resolve }))
    emitQuit()
    expect(window.webContents.send).not.toHaveBeenCalled()
    app.emit('window-all-closed')
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(app.quit).not.toHaveBeenCalled()
    stopped()
    await vi.waitFor(() => expect(app.quit).toHaveBeenCalledOnce())
    app.emit('window-all-closed')
    expect(app.quit).toHaveBeenCalledOnce()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(app.quit).toHaveBeenCalledTimes(2)
    app.emit('window-all-closed')
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(app.quit).toHaveBeenCalledTimes(2)
    expect(dispose).toHaveBeenCalledOnce()
  })
})
