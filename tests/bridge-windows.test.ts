import { EventEmitter } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import type { BrowserWindow } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'
import { NOT_FROM_A_DEVICE } from '../src/main/api'
import { AppWindows } from '../src/main/app-windows'
import { connectBridge, EVENT_CHANNEL } from '../src/main/bridge'

type Sender = { sender: unknown; senderFrame?: unknown }
const { handlers, save, open } = vi.hoisted(() => ({
  handlers: new Map<string, (event: Sender) => Promise<unknown>>(),
  save: vi.fn(async () => ({ canceled: true })),
  open: vi.fn(async () => ({ canceled: true })),
}))
vi.mock('electron', () => ({
  dialog: { showSaveDialog: save, showOpenDialog: open },
  ipcMain: {
    handle: (name: string, handler: (event: Sender) => Promise<unknown>) => handlers.set(name, handler),
    removeHandler: (name: string) => handlers.delete(name),
  },
}))

function makeWindow() {
  const sender = { send: vi.fn(), mainFrame: {} }
  const window = Object.assign(new EventEmitter(), { webContents: sender, isDestroyed: () => false })
  return { window: window as unknown as BrowserWindow, event: { sender, senderFrame: sender.mainFrame } }
}

let cleanup: () => Promise<void>
function setup(registered: boolean) {
  const ctx = new Context()
  const first = makeWindow()
  const second = makeWindow()
  const windows = registered ? new AppWindows() : undefined
  windows?.add(first.window)
  windows?.add(second.window)
  const disconnect = connectBridge(ctx, first.window, undefined, windows)
  cleanup = async () => {
    disconnect()
    await ctx.fiber.dispose()
  }
  return { ctx, first, second }
}

afterEach(async () => {
  await cleanup()
  vi.clearAllMocks()
})

it.each([true, false])('delivers core events with a window registry present: %s', registered => {
  const { ctx, first, second } = setup(registered)
  ctx.emit('nodes/renamed', 'Test computer')
  const event = { type: 'computer-name', name: 'Test computer' }
  expect(first.event.sender.send).toHaveBeenCalledExactlyOnceWith(EVENT_CHANNEL, event)
  if (registered) {
    expect(second.event.sender.send).toHaveBeenCalledExactlyOnceWith(EVENT_CHANNEL, event)
  } else {
    expect(second.event.sender.send).not.toHaveBeenCalled()
  }
})

it.each([true, false])('checks log export senders and parents save dialogs with a window registry present: %s', async registered => {
  const { first, second } = setup(registered)
  const exportLogs = handlers.get('perkos:logs.export')!
  await expect(exportLogs(first.event)).resolves.toBe(false)
  expect(save).toHaveBeenLastCalledWith(first.window, expect.anything())
  if (registered) {
    await expect(exportLogs(second.event)).resolves.toBe(false)
    expect(save).toHaveBeenLastCalledWith(second.window, expect.anything())
  } else {
    await expect(exportLogs(second.event)).rejects.toThrow(NOT_FROM_A_DEVICE)
  }
  await expect(exportLogs(makeWindow().event)).rejects.toThrow(NOT_FROM_A_DEVICE)
  await expect(exportLogs({ ...first.event, senderFrame: {} })).rejects.toThrow(NOT_FROM_A_DEVICE)
  await expect(exportLogs({ ...first.event, senderFrame: null })).rejects.toThrow(NOT_FROM_A_DEVICE)
  expect(save).toHaveBeenCalledTimes(registered ? 2 : 1)
})

it('parents open dialogs to the calling window and falls back to the first window', async () => {
  const { first, second } = setup(true)
  const pickFolder = handlers.get('perkos:desks.pickFolder')!
  await expect(pickFolder(second.event)).resolves.toBeUndefined()
  expect(open).toHaveBeenLastCalledWith(second.window, expect.anything())
  await expect(pickFolder(makeWindow().event)).resolves.toBeUndefined()
  expect(open).toHaveBeenLastCalledWith(first.window, expect.anything())
})
