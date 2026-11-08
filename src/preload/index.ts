/**
 * Exposes the contract in `src/shared/contract.ts` as `window.perkos`.
 * Nothing else from Node or Electron reaches the window.
 */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { CoreEvent, PerkosApi } from '../shared/contract'

/** Electron prefixes an error that crosses IPC with the channel name; the window only needs the core's sentence. */
const IPC_PREFIX = /^Error invoking remote method '[^']+': (Error: )?/

const call = async <T>(name: string, ...args: unknown[]): Promise<T> => {
  try {
    return await (ipcRenderer.invoke(`perkos:${name}`, ...args) as Promise<T>)
  } catch (error) {
    throw new Error((error instanceof Error ? error.message : String(error)).replace(IPC_PREFIX, ''))
  }
}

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
  orgs: {
    list: () => call('orgs.list'),
    create: name => call('orgs.create', name),
    rename: (id, name) => call('orgs.rename', id, name),
    setActive: id => call('orgs.setActive', id),
  },
  projects: {
    list: () => call('projects.list'),
    create: draft => call('projects.create', draft),
    update: (id, patch) => call('projects.update', id, patch),
    remove: id => call('projects.remove', id),
    plan: id => call('projects.plan', id),
    chat: {
      history: (id, botId) => call('projects.chat.history', id, botId),
      send: (id, text, botId) => call('projects.chat.send', id, text, botId),
      stop: (id, botId) => call('projects.chat.stop', id, botId),
      clear: (id, botId) => call('projects.chat.clear', id, botId),
    },
  },
  tasks: {
    list: projectId => call('tasks.list', projectId),
    create: draft => call('tasks.create', draft),
    update: (id, patch) => call('tasks.update', id, patch),
    remove: id => call('tasks.remove', id),
    work: () => call('tasks.work'),
    start: id => call('tasks.start', id),
    stop: id => call('tasks.stop', id),
    approve: id => call('tasks.approve', id),
    sendBack: (id, note) => call('tasks.sendBack', id, note),
  },
  checks: {
    list: () => call('checks.list'),
  },
  home: {
    summary: () => call('home.summary'),
  },
  profile: {
    get: () => call('profile.get'),
    update: patch => call('profile.update', patch),
  },
  connections: {
    list: () => call('connections.list'),
    connect: (providerId, key) => call('connections.connect', providerId, key),
    disconnect: providerId => call('connections.disconnect', providerId),
  },
  chats: {
    history: botId => call('chats.history', botId),
    send: (botId, text) => call('chats.send', botId, text),
    stop: botId => call('chats.stop', botId),
    clear: botId => call('chats.clear', botId),
    folder: botId => call('chats.folder', botId),
    pickFolder: botId => call('chats.pickFolder', botId),
    clearFolder: botId => call('chats.clearFolder', botId),
    answer: (approvalId, allow) => call('chats.answer', approvalId, allow),
    access: botId => call('chats.access', botId),
    setAccess: (botId, access) => call('chats.setAccess', botId, access),
  },
  terminal: {
    open: (botId, cols, rows) => call('terminal.open', botId, cols, rows),
    write: (terminalId, data) => call('terminal.write', terminalId, data),
    resize: (terminalId, cols, rows) => call('terminal.resize', terminalId, cols, rows),
    close: terminalId => call('terminal.close', terminalId),
  },
  openExternal: url => call('openExternal', url),
  onEvent: listener => {
    const handler = (_event: IpcRendererEvent, payload: CoreEvent): void => listener(payload)
    ipcRenderer.on('perkos:event', handler)
    return () => ipcRenderer.removeListener('perkos:event', handler)
  },
}

contextBridge.exposeInMainWorld('perkos', api)
