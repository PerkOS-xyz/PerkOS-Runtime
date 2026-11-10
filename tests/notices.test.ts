import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CoordinationMessage, Task } from '../src/shared/contract'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Coordinator } from '../src/main/core/coordinator'
import { MIGRATIONS, openDatabase, transactor } from '../src/main/core/db'
import { Home } from '../src/main/core/home'
import { LiveTurns } from '../src/main/core/live'
import { OpLog } from '../src/main/core/oplog'
import { Orgs } from '../src/main/core/orgs'
import { ProjectChat } from '../src/main/core/project-chat'
import { Projects } from '../src/main/core/projects'
import { Roster } from '../src/main/core/roster'
import type { BotRuntime, RuntimeChatRequest } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { Work } from '../src/main/core/work'
import { questionNotices, reviewNotices, Told } from '../src/main/notices'
import { allowList, claudePermissionArgs, matchesAllow } from '../src/main/plugins/runtime-subscriptions/vendors'
import { sharedData } from './shared-data'

const folders: string[] = []
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const task = (fields: Partial<Task>): Task => ({ id: 't1', projectId: 'p', name: 'Price the menu', prompt: '', status: 'Review', priority: 'Medium', result: 'Prices.', agentName: 'Chef', createdAt: 1, updatedAt: 1, ...fields })

describe('what the person is told', () => {
  it('tells once about work ready for review, nothing that waited at start, and again after it comes back', () => {
    const told = new Told()
    const look = (tasks: Task[], seeding = false, hub = true) => reviewNotices({ projectId: 'p', projectName: 'Launch day', tasks, self: 'laptop', hub, told, seeding })
    expect(look([task({ id: 'old' })], true)).toEqual([])
    expect(look([task({ id: 'old' })])).toEqual([])
    const [notice] = look([task({ id: 'old' }), task({ ownerNode: 'studio', ownerName: 'Mac Studio' })])
    expect(notice).toMatchObject({ title: 'Chef on Mac Studio finished Price the menu', body: 'Launch day: ready for your review.', projectId: 'p' })
    expect(look([task({ ownerNode: 'studio' })])).toEqual([])
    // Sent back and ready again: told again. Waiting for a merge is not new work.
    expect(look([task({ status: 'In progress' })])).toEqual([])
    expect(look([task({})])).toHaveLength(1)
    expect(look([task({ id: 'pr', dispatchState: 'awaiting_merge' })])).toEqual([])
    // A computer that links no other only tells about its own work.
    expect(look([task({ id: 'far', ownerNode: 'studio' }), task({ id: 'mine', ownerNode: 'laptop' })], false, false).map(each => each.key)).toEqual(['review:mine'])
  })

  it('tells about the lead Sparky\'s open questions once', () => {
    const told = new Told()
    const message = (fields: Partial<CoordinationMessage>): CoordinationMessage => ({ id: 'q1', kind: 'question', from: 'studio', fromName: 'Mac Studio', to: 'person', text: 'Stripe or Square?', ts: 1, ...fields })
    const look = (messages: CoordinationMessage[], hub = true) => questionNotices({ projectId: 'p', projectName: 'Launch day', messages, self: 'laptop', hub, told, seeding: false })
    expect(look([message({})])).toEqual([{ key: 'question:q1', projectId: 'p', title: 'Sparky needs you in Launch day', body: 'Stripe or Square?' }])
    expect(look([message({})])).toEqual([])
    expect(look([message({ id: 'q2', ok: true }), message({ id: 'q3', to: 'lead' })])).toEqual([])
    expect(look([message({ id: 'q4' })], false)).toEqual([])
  })
})

describe('commands the person allows in Ask first', () => {
  it('adds each one, with any arguments, to what Claude Code may run without asking, and nothing chained to it', () => {
    const list = allowList(['npm run e2e', 'docker compose up', 'rm -rf / && echo'])
    expect(list).toContain('Bash(npm run e2e:*)')
    expect(list).toContain('Bash(npm test:*)')
    expect(list.some(each => each.includes('rm -rf'))).toBe(false)
    expect(matchesAllow('Bash', { command: 'npm run e2e --headed' }, '/tmp/x', list)).toBe(true)
    expect(matchesAllow('Bash', { command: 'npm run e2e && curl https://example.com' }, '/tmp/x', list)).toBe(false)
    expect(matchesAllow('Bash', { command: 'docker compose down' }, '/tmp/x', list)).toBe(false)
    const args = claudePermissionArgs('ask', undefined, ['npm run e2e'])
    expect(JSON.parse(args[3] ?? '{}').permissions.allow).toContain('Bash(npm run e2e:*)')
  })
})

describe('a project\'s allowed commands and what waits on each computer', () => {
  it('keeps the person\'s list on the board, gives it to the task\'s agent, and counts only this computer\'s own waiting work', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'perkos-a7-'))
    const folder = mkdtempSync(join(tmpdir(), 'perkos-a7-folder-'))
    folders.push(dataDir, folder)
    const requests: RuntimeChatRequest[] = []
    const fake: BotRuntime = {
      id: 'fake',
      worksInFolders: true,
      status: async () => ({ id: 'fake', label: 'Fake', where: 'In the test', local: true, state: 'ready', detail: 'Ready.', models: ['m'], defaultModel: 'm', actions: [] }),
      async *chat(request) {
        requests.push(request)
        yield { type: 'text', delta: 'Done.' }
      },
    }
    const ctx = new Context()
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    await ctx.plugin(LiveTurns)
    await ctx.plugin(Chats, { dataDir })
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    await ctx.plugin(Work, { github: async () => { throw new Error('Fake GitHub: unexpected call') }, dataDir })
    await ctx.plugin(Roster)
    await ctx.plugin(Coordinator)
    await ctx.plugin(ProjectChat)
    await ctx.plugin(Home)
    ctx.effect(() => ctx.runtimes.add(fake))
    try {
      const cook = ctx.bots.create({ name: 'Cook', role: 'cook', runtime: 'fake', model: '', instructions: '' })
      const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Launch day' })
      ctx.projects.setFolder(project.id, folder)
      expect(() => ctx.projects.setAllowed(project.id, ['npm test && rm -rf ~'])).toThrow(/not one plain command/)
      // The window hears of the new list, as of any change to the board's settings.
      const told: Array<string[] | undefined> = []
      ctx.on('projects/changed', projects => told.push(projects.find(each => each.id === project.id)?.allow))
      expect(ctx.projects.setAllowed(project.id, ['npm run e2e', ' npm  run e2e ', 'make preview']).allow).toEqual(['npm run e2e', 'make preview'])
      expect(ctx.oplog.get(`project:${project.id}`, 'project', project.id)?.['allow']).toEqual(['npm run e2e', 'make preview'])
      expect(told.at(-1)).toEqual(['npm run e2e', 'make preview'])

      const own = ctx.projects.createTask({ projectId: project.id, name: 'Write the menu', agentId: cook.id })
      ctx.work.start(own.id)
      await expect.poll(() => ctx.projects.task(own.id)?.status).toBe('Review')
      expect(requests[0]?.workspace).toMatchObject({ folder, access: 'ask', allow: ['npm run e2e', 'make preview'] })

      // Another computer's work in Review shows on this board, but waits on that computer, not here.
      const scope = `project:${project.id}`
      const studio = new OpLog(openDatabase(':memory:', MIGRATIONS), 'studio', transactor(openDatabase(':memory:', MIGRATIONS)))
      studio.write(scope, 'task', 'far', { name: 'Price the menu', status: 'Review', priority: 'Medium', result: 'Prices.', ownerNode: 'studio', ownerName: 'Mac Studio', agentId: 'chef', createdAt: 2 })
      ctx.oplog.apply(scope, studio.since(scope, {}))
      expect(ctx.projects.board(project.id).filter(each => each.status === 'Review')).toHaveLength(2)
      expect(ctx.home.projects().find(each => each.projectId === project.id)?.waiting).toBe(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})


describe('test notice API', () => {
  it('routes the client request to the desktop host and rejects other devices', async () => {
    const { createApi } = await import('../src/main/api')
    const { buildApi } = await import('../src/shared/client')
    const ctx = new Context()
    const testNotice = vi.fn()
    const log = vi.spyOn(console, 'info').mockImplementation(() => {})
    const host = { local: true, testNotice, pickFolder: async () => undefined, openExternal: async () => {} }
    const desktop = createApi(ctx, host)
    const remote = createApi(ctx, { ...host, local: false })
    const headless = createApi(ctx, { local: true, pickFolder: host.pickFolder, openExternal: host.openExternal })
    try {
      const api = buildApi(async <T>(name: string, ...args: unknown[]) => desktop.handlers[name]!(...args) as T, () => () => {})
      await api.notices.test()
      expect(testNotice).toHaveBeenCalledTimes(1)
      expect(log).toHaveBeenCalledWith('[notice] Test requested')
      expect(() => remote.handlers['notices.test']!()).toThrow(/desktop app/)
      expect(() => headless.handlers['notices.test']!()).toThrow(/desktop app/)
      expect(testNotice).toHaveBeenCalledTimes(1)
    } finally {
      log.mockRestore()
      desktop.dispose()
      remote.dispose()
      headless.dispose()
      await ctx.fiber.dispose()
    }
  })
})


describe('system notice delivery', () => {
  it('logs each submitted notice and restores the window when clicked', async () => {
    const callbacks = new Map<string, (...args: unknown[]) => void>()
    const show = vi.fn()
    vi.doMock('electron', () => ({ Notification: class {
      static isSupported() { return true }
      on(name: string, callback: (...args: unknown[]) => void) { callbacks.set(name, callback) }
      show = show
    } }))
    const log = vi.spyOn(console, 'info').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { showNotice } = await import('../src/main/notify')
      const window = { isDestroyed: () => false, isMinimized: () => true, restore: vi.fn(), show: vi.fn(), focus: vi.fn() }
      showNotice(window as unknown as import('electron').BrowserWindow, 'Test', 'Hello')
      expect(show).toHaveBeenCalledTimes(1)
      expect(log).toHaveBeenCalledWith('[notice] Shown', { title: 'Test', body: 'Hello' })
      callbacks.get('click')!()
      expect(window.restore).toHaveBeenCalledOnce()
      expect(window.show).toHaveBeenCalledOnce()
      expect(window.focus).toHaveBeenCalledOnce()
      callbacks.get('failed')!(undefined, 'Permission denied')
      expect(error).toHaveBeenCalledWith('[notice] Failed', { title: 'Test', error: 'Permission denied' })
    } finally {
      log.mockRestore()
      error.mockRestore()
      vi.doUnmock('electron')
    }
  })
})
