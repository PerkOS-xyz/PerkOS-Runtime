/**
 * Exposes the contract in `src/shared/contract.ts` as `window.perkos`.
 * Nothing else from Node or Electron reaches the window.
 */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { buildApi } from '../shared/client'
import { LOCAL_INFERENCE_RESERVATION_CHANGED, type CoreEvent, type LocalInferenceApi, type RuntimeThemeCatalogue } from '../shared/contract'
import type { AgentConnection } from '../shared/agent-setup'

/** Electron prefixes an error that crosses IPC with the channel name; the window only needs the core's sentence. */
const IPC_PREFIX = /^Error invoking remote method '[^']+': (Error: )?/

const call = async <T>(name: string, ...args: unknown[]): Promise<T> => {
  try {
    return await (ipcRenderer.invoke(`perkos:${name}`, ...args) as Promise<T>)
  } catch (error) {
    throw new Error((error instanceof Error ? error.message : String(error)).replace(IPC_PREFIX, ''))
  }
}

const api = buildApi(call, listener => {
  const handler = (_event: IpcRendererEvent, payload: CoreEvent): void => listener(payload)
  ipcRenderer.on('perkos:event', handler)
  return () => ipcRenderer.removeListener('perkos:event', handler)
})

contextBridge.exposeInMainWorld('perkos', api)

contextBridge.exposeInMainWorld('runtimeInference', {
  status: () => call('inference.status'),
  start: () => call('inference.start'),
  stop: () => call('inference.stop'),
  test: protocol => call('inference.test', protocol),
  reservation: () => call('inference.reservation'),
  onReservationChanged: listener => {
    const handler = () => listener()
    ipcRenderer.on(LOCAL_INFERENCE_RESERVATION_CHANGED, handler)
    return () => ipcRenderer.removeListener(LOCAL_INFERENCE_RESERVATION_CHANGED, handler)
  },
  reservationUsage: () => call('inference.reservationUsage'),
  exportReservationUsage: sha256 => call('inference.exportReservationUsage', sha256),
  reserve: () => call('inference.reserve'),
  revokeReservation: id => call('inference.revokeReservation', id),
  linkedDesk: id => call('inference.linkedDesk', id),
  requestLinkedDesk: (id, seat, node) => call('inference.requestLinkedDesk', id, seat, node),
  checkLinkedDesk: id => call('inference.checkLinkedDesk', id),
  releaseLinkedDesk: id => call('inference.releaseLinkedDesk', id),
  startLinkedDeskTask: (projectId, taskId, selection) => call('inference.startLinkedDeskTask', projectId, taskId, selection),
} satisfies LocalInferenceApi)

contextBridge.exposeInMainWorld('runtimeThemeCatalogue', {
  list: () => call('themes.list'),
} satisfies RuntimeThemeCatalogue)

contextBridge.exposeInMainWorld('runtimeAgentConnection', {
  copyInvitation: (client, permission, projectId) => call('mcp.copyInvitation', client, permission, projectId),
  list: () => call('mcp.list'),
} satisfies AgentConnection)

// Desktop lifecycle stays separate from the API exposed to linked computers.
contextBridge.exposeInMainWorld('runtimeLifecycle', {
  confirmStartup: (interactive: boolean) => ipcRenderer.send('perkos:startup-rendered', interactive),
  windowVisible: () => call<boolean>('windows.visible'),
  onWindowVisible: (listener: (visible: boolean) => void) => {
    const handler = (_event: IpcRendererEvent, visible: unknown): void => {
      if (typeof visible === 'boolean') listener(visible)
    }
    ipcRenderer.on('perkos:window-visible', handler)
    return () => ipcRenderer.removeListener('perkos:window-visible', handler)
  },
  onQuit: (listener: (count: number | null) => void) => {
    const handler = (_event: IpcRendererEvent, count: number | null): void => listener(count)
    ipcRenderer.on('perkos:quit-request', handler)
    return () => ipcRenderer.removeListener('perkos:quit-request', handler)
  },
  answer: (accepted: boolean) => ipcRenderer.send('perkos:quit-answer', accepted),
  /** A menu of the app asked for a place in the window. */
  onGo: (listener: (place: string) => void) => {
    const handler = (_event: IpcRendererEvent, place: string): void => listener(place)
    ipcRenderer.on('perkos:go', handler)
    return () => ipcRenderer.removeListener('perkos:go', handler)
  },
})

// Save each edit before the renderer can be restarted.
contextBridge.exposeInMainWorld('runtimeSparkyDrafts', {
  read: (key: string) => ipcRenderer.sendSync('perkos:sparky-draft', key),
  write: (key: string, text: string) => ipcRenderer.sendSync('perkos:sparky-draft', key, text),
})

// Speech deliberately has no remote transport.
contextBridge.exposeInMainWorld('runtimeSpeech', {
  ready: () => call('speech.ready'),
  pause: () => call('speech.pause'),
  start: () => call('speech.start'),
  pcm: (id: string, samples: Float32Array) => call('speech.pcm', id, samples),
  stop: (id: string) => call('speech.stop', id),
  cancel: (id: string) => call('speech.cancel', id),
  status: () => call('speech.status'),
  microphonePermission: () => call('speech.microphonePermission'),
  choose: (model: string) => call('speech.choose', model),
  remove: () => call('speech.remove'),
  note: (step: string, detail?: Record<string, string | number | boolean>) => call('speech.note', step, detail),
})

contextBridge.exposeInMainWorld('runtimeAppearance', {
  setSource: (source: 'light' | 'dark' | 'system') => ipcRenderer.send('perkos:appearance', source),
})

contextBridge.exposeInMainWorld('runtimePower', {
  keepAwake: (enabled?: boolean) => call<boolean>('power.keepAwake', enabled),
})
