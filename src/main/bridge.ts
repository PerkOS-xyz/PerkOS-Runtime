/**
 * The window's transport: the API in `api.ts` over Electron IPC, and core
 * events on one channel.
 */
import { constants } from 'node:fs'
import { open, writeFile } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import { app, type BrowserWindow, dialog, ipcMain, shell } from 'electron'
import type { CoreEvent } from '../shared/contract'
import { createApi, NOT_FROM_A_DEVICE, type Handler } from './api'
import { countWindowEvent, timed } from './core/perf'
import { forwardEvents } from './events'
import { showNotice } from './notify'
import type { RemoteAccess } from './remote'
import { agentLaunch } from './agent-launch'

export const EVENT_CHANNEL = 'perkos:event'

/**
 * Wire the IPC handlers and the event channel for one window.
 * @param ctx - the core context.
 * @param window - the window that receives events.
 * @param remote - remote access, which this computer's window manages.
 * @returns a disposer that removes the handlers.
 */
export function connectBridge(ctx: Context, window: BrowserWindow, remote?: RemoteAccess): () => void {
  const api = createApi(ctx, {
    local: true,
    saveAudit: async (name, json) => {
      const picked = await dialog.showSaveDialog(window, { title: 'Export audit trail', defaultPath: name, filters: [{ name: 'JSON', extensions: ['json'] }] })
      if (picked.canceled || !picked.filePath) return false
      await writeFile(picked.filePath, json, { mode: 0o600 })
      return true
    },
    saveLogs: async jsonl => {
      const picked = await dialog.showSaveDialog(window, {
        title: 'Export logs', defaultPath: 'perkos-logs.jsonl', filters: [{ name: 'JSON Lines', extensions: ['jsonl'] }],
      })
      if (picked.canceled || !picked.filePath) return false
      const file = await open(picked.filePath, constants.O_WRONLY | constants.O_CREAT, 0o600)
      try {
        await file.chmod(0o600)
        await file.truncate()
        await file.writeFile(jsonl)
      } finally {
        await file.close()
      }
      return true
    },
    saveReport: async (name, json) => {
      const picked = await dialog.showSaveDialog(window, { title: 'Save a report', defaultPath: name, filters: [{ name: 'JSON', extensions: ['json'] }] })
      if (picked.canceled || !picked.filePath) return false
      await writeFile(picked.filePath, json, { mode: 0o600 })
      return true
    },
    testNotice: () => showNotice(window, 'PerkOS Bot test notice', 'System notices are working. Click to return to PerkOS Bot.'),
    ...(remote === undefined ? {} : { remote }),
    pickFolder: async current => {
      const picked = await dialog.showOpenDialog(window, {
        title: 'Choose the folder this agent works in',
        buttonLabel: 'Work here',
        properties: ['openDirectory', 'createDirectory'],
        ...(current === undefined ? {} : { defaultPath: current }),
      })
      return picked.canceled ? undefined : picked.filePaths[0]
    },
    openExternal: async url => shell.openExternal(url),
    // The file manager only: an editor that syncs the folder by itself would fight the app's own sync.
    openFolder: async path => {
      const problem = await shell.openPath(path)
      if (problem !== '') throw new Error(problem)
    },
  })
  const send = (event: CoreEvent): void => {
    if (window.isDestroyed()) return
    window.webContents.send(EVENT_CHANNEL, event)
    countWindowEvent(event)
  }
  const load = ctx.get('nodeLoad')?.stream(api.handlers['nodes.call']!, send)
  const handlers: Record<string, Handler> = {
    ...api.handlers,
    'nodes.watchLoad': load?.watch ?? (() => false),
    'mcp.launch': () => remote && agentLaunch(process.execPath, app.getAppPath(), remote.port),
    'mcp.pair': () => remote?.pairAgent(),
    'mcp.test': (id: unknown) => remote?.testAgent(id) ?? false,
  }
  const linkDecisions = new Set(['remote.approveLink', 'remote.denyLink', 'remote.linkRequests', 'remote.invite', 'remote.currentInvitation', 'remote.cancelInvitation'])
  for (const [name, handler] of Object.entries(handlers)) {
    ipcMain.handle(`perkos:${name}`, async (event, ...args: unknown[]) => timed(`window.call.${name}`, () => {
      if ((name === 'logs.export' || name === 'diagnostics.report' || name.startsWith('mcp.') || linkDecisions.has(name)) && (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)) {
        throw new Error(NOT_FROM_A_DEVICE)
      }
      return handler(...args)
    }))
  }
  const stop = forwardEvents(ctx, send)
  if (load !== undefined) {
    window.webContents.on('did-start-loading', load.dispose)
    window.webContents.on('render-process-gone', load.dispose)
    window.once('closed', load.dispose)
  }
  return () => {
    load?.dispose()
    for (const name of Object.keys(handlers)) ipcMain.removeHandler(`perkos:${name}`)
    // Terminals belong to the window that opened them.
    api.dispose()
    stop()
  }
}
