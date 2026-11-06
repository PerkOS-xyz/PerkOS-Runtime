/**
 * Exposes the contract in `src/shared/contract.ts` as `window.perkos`.
 * Nothing else from Node or Electron reaches the window.
 */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { CoreEvent, PerkosApi } from '../shared/contract'

const call = <T>(name: string, ...args: unknown[]): Promise<T> => ipcRenderer.invoke(`perkos:${name}`, ...args) as Promise<T>

const api: PerkosApi = {
  bots: {
    list: () => call('bots.list'),
    create: draft => call('bots.create', draft),
    update: (id, patch) => call('bots.update', id, patch),
    remove: id => call('bots.remove', id),
  },
  runtimes: {
    list: () => call('runtimes.list'),
    act: (runtimeId, actionId) => call('runtimes.act', runtimeId, actionId),
    refresh: () => call('runtimes.refresh'),
  },
  chats: {
    history: botId => call('chats.history', botId),
    send: (botId, text) => call('chats.send', botId, text),
    stop: botId => call('chats.stop', botId),
    clear: botId => call('chats.clear', botId),
  },
  openExternal: url => call('openExternal', url),
  onEvent: listener => {
    const handler = (_event: IpcRendererEvent, payload: CoreEvent): void => listener(payload)
    ipcRenderer.on('perkos:event', handler)
    return () => ipcRenderer.removeListener('perkos:event', handler)
  },
}

contextBridge.exposeInMainWorld('perkos', api)
