/**
 * The IPC side of the contract in `src/shared/contract.ts`. Every call from
 * the window lands here; core events go back on one channel.
 */
import type { Context } from '@deepseek-ai/cordis'
import { type BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { isAgentAvatar } from '../shared/avatars'
import { field } from './core/json'
import type { BotDraft, CoreEvent, Project, TaskDraft, TaskPriority, TaskStatus } from '../shared/contract'
import { TASK_PRIORITIES, TASK_STATUSES } from './core/projects'

export const EVENT_CHANNEL = 'perkos:event'

function text(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} must be text.`)
  return value
}

function optionalText(value: unknown, label: string): string | undefined {
  return value === undefined || value === null ? undefined : text(value, label)
}

function draft(value: unknown): BotDraft {
  if (typeof value !== 'object' || value === null) throw new Error('An agent needs its fields.')
  const fields = value as Record<string, unknown>
  return {
    name: text(fields['name'], 'name'),
    role: typeof fields['role'] === 'string' ? fields['role'] : '',
    ...(typeof fields['orgId'] === 'string' ? { orgId: fields['orgId'] } : {}),
    // Anything but a catalog id or a small JPEG is dropped, and the agent gets its role's default.
    ...(isAgentAvatar(fields['avatar']) ? { avatar: fields['avatar'] } : {}),
    runtime: text(fields['runtime'], 'runtime'),
    model: typeof fields['model'] === 'string' ? fields['model'] : '',
    instructions: typeof fields['instructions'] === 'string' ? fields['instructions'] : '',
  }
}

function projectPatch(value: unknown): Partial<Pick<Project, 'name' | 'goal'>> {
  const name = field(value, 'name')
  const goal = field(value, 'goal')
  return { ...(typeof name === 'string' ? { name } : {}), ...(typeof goal === 'string' ? { goal } : {}) }
}

/** The task fields a window may set; anything else is dropped. */
function taskPatch(value: unknown): Partial<Omit<TaskDraft, 'projectId'>> {
  const name = field(value, 'name')
  const prompt = field(value, 'prompt')
  const status = field(value, 'status')
  const priority = field(value, 'priority')
  const agentId = field(value, 'agentId')
  return {
    ...(typeof name === 'string' ? { name } : {}),
    ...(typeof prompt === 'string' ? { prompt } : {}),
    ...(TASK_STATUSES.includes(status as TaskStatus) ? { status: status as TaskStatus } : {}),
    ...(TASK_PRIORITIES.includes(priority as TaskPriority) ? { priority: priority as TaskPriority } : {}),
    ...(typeof agentId === 'string' ? { agentId } : {}),
  }
}

/**
 * Wire the IPC handlers and the event channel for one window.
 * @param ctx - the core context.
 * @param window - the window that receives events.
 * @returns a disposer that removes the handlers.
 */
export function connectBridge(ctx: Context, window: BrowserWindow): () => void {
  const opened = new Set<string>()
  const handlers: Record<string, (...args: unknown[]) => unknown> = {
    'bots.list': () => ctx.bots.list(),
    'bots.create': value => ctx.bots.create(draft(value)),
    'bots.update': (id, patch) => ctx.bots.update(text(id, 'id'), { ...draft({ ...ctx.bots.get(text(id, 'id')), ...(patch as object) }) }),
    'bots.remove': id => ctx.bots.remove(text(id, 'id')),
    'runtimes.list': () => ctx.runtimes.statuses(),
    'runtimes.act': (runtimeId, actionId) => ctx.runtimes.act(text(runtimeId, 'runtime'), text(actionId, 'action')),
    'runtimes.refresh': () => ctx.runtimes.refresh(),
    'orgs.list': () => ({ orgs: ctx.orgs.list(), activeOrgId: ctx.orgs.active() }),
    'orgs.create': name => ctx.orgs.create(text(name, 'name')),
    'orgs.rename': (id, name) => ctx.orgs.rename(text(id, 'business'), text(name, 'name')),
    'orgs.setActive': id => ctx.orgs.setActive(text(id, 'business')),
    'projects.list': () => ctx.projects.list(),
    'projects.create': value => ctx.projects.create({
      orgId: text(field(value, 'orgId'), 'business'),
      name: text(field(value, 'name'), 'name'),
      ...(typeof field(value, 'goal') === 'string' ? { goal: field(value, 'goal') as string } : {}),
    }),
    'projects.update': (id, patch) => ctx.projects.update(text(id, 'project'), projectPatch(patch)),
    'projects.remove': id => {
      for (const task of ctx.projects.board(text(id, 'project'))) ctx.work.stop(task.id)
      ctx.projectChat.remove(text(id, 'project'))
      ctx.projects.remove(text(id, 'project'))
    },
    'projects.plan': id => ctx.work.plan(text(id, 'project')),
    'projects.chat.history': (id, botId) => ctx.projectChat.history(text(id, 'project'), optionalText(botId, 'agent')),
    'projects.chat.send': (id, message, botId) => ctx.projectChat.send(text(id, 'project'), text(message, 'message'), optionalText(botId, 'agent')),
    'projects.chat.stop': (id, botId) => ctx.projectChat.stop(text(id, 'project'), optionalText(botId, 'agent')),
    'projects.chat.clear': (id, botId) => ctx.projectChat.clear(text(id, 'project'), optionalText(botId, 'agent')),
    'tasks.list': projectId => ctx.projects.board(text(projectId, 'project')),
    'tasks.create': value => ctx.projects.createTask({ projectId: text(field(value, 'projectId'), 'project'), name: text(field(value, 'name'), 'name'), ...taskPatch(value) }),
    'tasks.update': (id, patch) => ctx.projects.updateTask(text(id, 'task'), taskPatch(patch)),
    'tasks.remove': id => {
      ctx.work.stop(text(id, 'task'))
      ctx.projects.removeTask(text(id, 'task'))
    },
    'tasks.work': () => ctx.work.states(),
    'tasks.start': id => ctx.work.start(text(id, 'task')),
    'tasks.stop': id => ctx.work.stop(text(id, 'task')),
    'tasks.approve': id => ctx.work.approve(text(id, 'task')),
    'tasks.sendBack': (id, note) => ctx.work.sendBack(text(id, 'task'), text(note, 'note')),
    'checks.list': () => ctx.checks.list(),
    'home.summary': () => ctx.home.summary(),
    'profile.get': () => ctx.profile.get(),
    'profile.update': patch => ctx.profile.update({ name: text(field(patch, 'name'), 'name') }),
    'connections.list': () => ctx.connections.views(),
    'connections.connect': (providerId, key) => ctx.connections.connect(text(providerId, 'provider'), key === undefined ? undefined : text(key, 'key')),
    'connections.disconnect': providerId => ctx.connections.disconnect(text(providerId, 'provider')),
    'chats.history': botId => ctx.chats.history(text(botId, 'agent')),
    'chats.send': (botId, message) => ctx.chats.send(text(botId, 'agent'), text(message, 'message')),
    'chats.stop': botId => ctx.chats.stop(text(botId, 'agent')),
    'chats.clear': botId => ctx.chats.clear(text(botId, 'agent')),
    'chats.folder': botId => ctx.chats.folder(text(botId, 'agent')),
    'chats.pickFolder': async botId => {
      const chatId = text(botId, 'agent')
      const current = ctx.chats.folder(chatId)
      const picked = await dialog.showOpenDialog(window, {
        title: 'Choose the folder this agent works in',
        buttonLabel: 'Work here',
        properties: ['openDirectory', 'createDirectory'],
        ...(current === undefined ? {} : { defaultPath: current }),
      })
      const folder = picked.canceled ? undefined : picked.filePaths[0]
      if (folder === undefined) return undefined
      await ctx.chats.setFolder(chatId, folder)
      return folder
    },
    'chats.clearFolder': botId => ctx.chats.setFolder(text(botId, 'agent'), undefined),
    'chats.answer': (approvalId, allow) => ctx.engine.answer(text(approvalId, 'approval'), allow === true),
    'chats.access': botId => ctx.chats.access(text(botId, 'agent')),
    'chats.setAccess': (botId, access) => ctx.chats.setAccess(text(botId, 'agent'), access === 'full' ? 'full' : 'ask'),
    'terminal.open': (botId, cols, rows) => {
      const id = ctx.terminals.open(ctx.chats.folder(text(botId, 'agent')), Number(cols), Number(rows))
      opened.add(id)
      return id
    },
    'terminal.write': (id, data) => ctx.terminals.write(text(id, 'terminal'), typeof data === 'string' ? data : ''),
    'terminal.resize': (id, cols, rows) => ctx.terminals.resize(text(id, 'terminal'), Number(cols), Number(rows)),
    'terminal.close': id => {
      opened.delete(text(id, 'terminal'))
      ctx.terminals.close(text(id, 'terminal'))
    },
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
    ctx.on('orgs/changed', (orgs, activeOrgId) => send({ type: 'orgs', orgs, activeOrgId })),
    ctx.on('projects/changed', projects => send({ type: 'projects', projects })),
    ctx.on('tasks/changed', (projectId, tasks) => send({ type: 'tasks', projectId, tasks })),
    ctx.on('work/changed', work => send({ type: 'work', work })),
    ctx.on('checks/changed', checks => send({ type: 'checks', checks })),
    ctx.on('turn/event', event => send(event)),
    ctx.on('terminal/data', (terminalId, data) => send({ type: 'terminal/data', terminalId, data })),
    ctx.on('terminal/exit', (terminalId, code) => send({ type: 'terminal/exit', terminalId, code })),
  ]
  return () => {
    for (const name of Object.keys(handlers)) ipcMain.removeHandler(`perkos:${name}`)
    // Terminals belong to the window that opened them.
    for (const id of opened) ctx.terminals.close(id)
    for (const dispose of disposers) dispose()
  }
}
