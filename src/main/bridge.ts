/**
 * The IPC side of the contract in `src/shared/contract.ts`. Every call from
 * the window lands here; core events go back on one channel.
 */
import type { Context } from '@deepseek-ai/cordis'
import { type BrowserWindow, ipcMain, shell } from 'electron'
import { isAgentAvatar } from '../shared/avatars'
import { field } from './core/json'
import type { BotDraft, CoreEvent } from '../shared/contract'

export const EVENT_CHANNEL = 'perkos:event'

function text(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} must be text.`)
  return value
}

function draft(value: unknown): BotDraft {
  if (typeof value !== 'object' || value === null) throw new Error('An agent needs its fields.')
  const fields = value as Record<string, unknown>
  return {
    name: text(fields['name'], 'name'),
    role: typeof fields['role'] === 'string' ? fields['role'] : '',
    // Anything but a catalog id or a small JPEG is dropped, and the agent gets its role's default.
    ...(isAgentAvatar(fields['avatar']) ? { avatar: fields['avatar'] } : {}),
    runtime: text(fields['runtime'], 'runtime'),
    model: typeof fields['model'] === 'string' ? fields['model'] : '',
    instructions: typeof fields['instructions'] === 'string' ? fields['instructions'] : '',
  }
}

/**
 * Wire the IPC handlers and the event channel for one window.
 * @param ctx - the core context.
 * @param window - the window that receives events.
 * @returns a disposer that removes the handlers.
 */
export function connectBridge(ctx: Context, window: BrowserWindow): () => void {
  const handlers: Record<string, (...args: unknown[]) => unknown> = {
    'bots.list': () => ctx.bots.list(),
    'bots.create': value => ctx.bots.create(draft(value)),
    'bots.update': (id, patch) => ctx.bots.update(text(id, 'id'), { ...draft({ ...ctx.bots.get(text(id, 'id')), ...(patch as object) }) }),
    'bots.remove': id => ctx.bots.remove(text(id, 'id')),
    'runtimes.list': () => ctx.runtimes.statuses(),
    'runtimes.act': (runtimeId, actionId) => ctx.runtimes.act(text(runtimeId, 'runtime'), text(actionId, 'action')),
    'runtimes.refresh': () => ctx.runtimes.refresh(),
    'profile.get': () => ctx.profile.get(),
    'profile.update': patch => ctx.profile.update({ name: text(field(patch, 'name'), 'name') }),
    'connections.list': () => ctx.connections.views(),
    'connections.connect': (providerId, key) => ctx.connections.connect(text(providerId, 'provider'), key === undefined ? undefined : text(key, 'key')),
    'connections.disconnect': providerId => ctx.connections.disconnect(text(providerId, 'provider')),
    'chats.history': botId => ctx.chats.history(text(botId, 'agent')),
    'chats.send': (botId, message) => ctx.chats.send(text(botId, 'agent'), text(message, 'message')),
    'chats.stop': botId => ctx.chats.stop(text(botId, 'agent')),
    'chats.clear': botId => ctx.chats.clear(text(botId, 'agent')),
    openExternal: url => {
      const target = new URL(text(url, 'url'))
      if (target.protocol !== 'https:' && target.protocol !== 'http:') throw new Error('Only web links can be opened.')
      return shell.openExternal(target.toString())
    },
  }
  for (const [name, handler] of Object.entries(handlers)) {
    ipcMain.handle(`perkos:${name}`, async (_event, ...args: unknown[]) => handler(...args))
  }

  const send = (event: CoreEvent): void => {
    if (!window.isDestroyed()) window.webContents.send(EVENT_CHANNEL, event)
  }
  const disposers = [
    ctx.on('bots/changed', bots => send({ type: 'bots', bots })),
    ctx.on('runtimes/changed', runtimes => send({ type: 'runtimes', runtimes })),
    ctx.on('connections/changed', connections => send({ type: 'connections', connections })),
    ctx.on('turn/event', event => send(event)),
  ]
  return () => {
    for (const name of Object.keys(handlers)) ipcMain.removeHandler(`perkos:${name}`)
    for (const dispose of disposers) dispose()
  }
}
