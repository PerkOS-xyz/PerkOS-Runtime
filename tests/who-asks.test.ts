/**
 * A linked computer says who is behind each call it makes, and the computer that is asked keeps the call under
 * what that someone could do at it: a phone that may only look only looks, a phone never does what a computer
 * does, an agent's run does not decide what a person decides, and a call is never carried on to a third computer.
 */
import { legacyComputer } from './link-fixture'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { type ApiHost, COMPUTER_ONLY, createApi, type Handler, NO_CHAINS, NOT_FOR_AN_AGENT, NOT_FROM_A_DEVICE, VIEW_CALLS, VIEW_ONLY, WINDOW_DECIDES } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { Chats, transcript } from '../src/main/core/chats'
import { Knowledge } from '../src/main/core/knowledge'
import { LiveTurns } from '../src/main/core/live'
import { Orgs } from '../src/main/core/orgs'
import { Log } from '../src/main/core/log'
import { ProjectChat } from '../src/main/core/project-chat'
import { Projects } from '../src/main/core/projects'
import type { RuntimeChatRequest } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { SparkyDesk } from '../src/main/core/sparky-desk'
import { readJson, writeJson } from '../src/main/core/store'
import { Terminals } from '../src/main/core/terminals'
import { Work } from '../src/main/core/work'
import { NOT_SAID, RemoteAccess } from '../src/main/remote'
import { ASKING_NAME, AT_THE_WINDOW, type Asking, askingOf, BY_ITSELF, initiatorText, sayable } from '../src/shared/initiator'
import { LINK_ACTIONS, type ChatMessage, type CoreEvent, type LinkAction } from '../src/shared/contract'
import { projectChatId, sparkyChatId } from '../src/shared/chats'
import { sparkyOf } from '../src/shared/setup'
import { freePort } from './free-port'
import { sharedData } from './shared-data'

const PHONE: Asking = { for: { kind: 'person', device: 'Phone' }, scope: 'act' }
const LOOKING: Asking = { for: { kind: 'person', device: 'Tablet' }, scope: 'view' }
const AGENT: Asking = { for: { kind: 'agent', agentId: 'builder-1' } }
const REVIEWER: Asking = { for: { kind: 'reviewer' } }

describe('what a computer says of who asks', () => {
  it('reads a statement field by field, and takes nothing that is not one', () => {
    for (const said of [AT_THE_WINDOW, PHONE, LOOKING, AGENT, REVIEWER, BY_ITSELF]) expect(askingOf(JSON.parse(JSON.stringify(said)))).toEqual(said)
    // Fields it does not know are dropped, never passed on.
    expect(askingOf({ for: { kind: 'person', extra: true }, more: 1 })).toEqual(AT_THE_WINDOW)

    const not: unknown[] = [
      undefined, null, 'person', 7, [], {}, { for: null }, { for: 'person' }, { for: [] }, { for: {} }, { for: { kind: 'computer', nodeId: 'x' } }, { for: { kind: 'owner' } },
      // A device always says what it may do, and only a device does.
      { for: { kind: 'person', device: 'Phone' } },
      { for: { kind: 'person', device: 'Phone' }, scope: 'all' },
      { for: { kind: 'person' }, scope: 'act' },
      { for: { kind: 'agent', agentId: 'a' }, scope: 'act' },
      { for: { kind: 'sparky' }, scope: 'view' },
      // Names: text, not empty, not longer than a name is.
      { for: { kind: 'person', device: '' }, scope: 'act' },
      { for: { kind: 'person', device: 7 }, scope: 'act' },
      { for: { kind: 'person', device: 'x'.repeat(ASKING_NAME + 1) }, scope: 'act' },
      { for: { kind: 'agent' } },
      { for: { kind: 'agent', agentId: '' } },
      { for: { kind: 'agent', agentId: 'x'.repeat(ASKING_NAME + 1) } },
      // A name is one line, with no space around it: it is written in the journal as it is.
      { for: { kind: 'person', device: 'Phone\nsparky' }, scope: 'act' },
      { for: { kind: 'person', device: ' Phone' }, scope: 'act' },
      { for: { kind: 'person', device: `Phone${String.fromCharCode(0x2028)}` }, scope: 'act' },
      { for: { kind: 'agent', agentId: 'builder\t1' } },
    ]
    for (const value of not) expect(askingOf(value), JSON.stringify(value)).toBeUndefined()
    expect(askingOf({ for: { kind: 'person', device: 'x'.repeat(ASKING_NAME) }, scope: 'view' })).toBeDefined()
    // A slash is a person's to use in a name: it is kept, and the name is the last thing the journal writes.
    expect(askingOf({ for: { kind: 'person', device: "Julio's iPhone/iPad" }, scope: 'act' })).toBeDefined()
  })

  it('makes a name one line before saying it, so the computer that reads it never refuses a call for a name', () => {
    expect(sayable('Kitchen tablet')).toBe('Kitchen tablet')
    expect(sayable(' Kitchen\r\ntablet\t')).toBe('Kitchen tablet')
    expect(sayable(`Kitchen${String.fromCharCode(0x2028)}tablet${String.fromCharCode(0x85)}`)).toBe('Kitchen tablet')
    expect(sayable('x'.repeat(200))).toHaveLength(ASKING_NAME)
    expect(sayable(`${'x'.repeat(ASKING_NAME - 1)} tail`)).toBe('x'.repeat(ASKING_NAME - 1))
    expect(sayable('\n \t')).toBe('')
    for (const name of ['Kitchen tablet', ' Kitchen\ntablet ', 'x'.repeat(200), "Julio's iPhone/iPad"]) {
      expect(askingOf({ for: { kind: 'person', device: sayable(name) }, scope: 'act' }), name).toBeDefined()
    }
  })

  it('writes a linked computer in the journal with who was behind it there, when that is known', () => {
    expect(initiatorText({ kind: 'computer', nodeId: 'studio' })).toBe('computer:studio')
    expect(initiatorText({ kind: 'computer', nodeId: 'studio', for: { kind: 'person' } })).toBe('computer:studio/person:window')
    expect(initiatorText({ kind: 'computer', nodeId: 'studio', for: { kind: 'person', device: 'Phone' } })).toBe('computer:studio/person:Phone')
    expect(initiatorText({ kind: 'computer', nodeId: 'studio', for: { kind: 'agent', agentId: 'builder-1' } })).toBe('computer:studio/agent:builder-1')
    expect(initiatorText({ kind: 'computer', nodeId: 'studio', for: { kind: 'sparky' } })).toBe('computer:studio/sparky')
  })
})

describe('the computer that is asked', () => {
  let dataDir: string
  let ctx: Context

  /** A linked computer, as `remote.ts` builds it. */
  const linked: ApiHost = {
    local: false,
    peer: 'linked-node',
    pickFolder: async () => {
      throw new Error('Choose a folder on the computer itself.')
    },
    openExternal: async () => undefined,
  }
  const asked = (asking?: Asking): Record<string, Handler> => createApi(ctx, asking === undefined ? linked : { ...linked, asking }).handlers
  const call = async (handlers: Record<string, Handler>, name: string, ...args: unknown[]): Promise<unknown> => {
    const handler = handlers[name]
    if (handler === undefined) throw new Error(`No handler ${name}`)
    return await handler(...args)
  }
  const agentDraft = { name: 'Cook', role: '', runtime: 'ollama', model: '', instructions: 'Cook well.' }

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'perkos-who-asks-'))
    ctx = new Context()
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    await ctx.plugin(Chats, { dataDir })
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    await ctx.plugin(Terminals)
  })

  afterEach(async () => {
    await ctx.fiber.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  })

  it('does for the person at a linked computer\'s window what a computer does, as it does when nothing is said', async () => {
    for (const asking of [AT_THE_WINDOW, BY_ITSELF, undefined]) {
      const before = ctx.bots.list().length
      await call(asked(asking), 'bots.create', agentDraft)
      expect(ctx.bots.list().length, JSON.stringify(asking)).toBe(before + 1)
    }
  })

  it('refuses a paired phone at a linked computer what a phone is refused here', async () => {
    const handlers = asked(PHONE)
    for (const name of COMPUTER_ONLY) await expect(call(handlers, name), name).rejects.toThrow(NOT_FROM_A_DEVICE)
    expect(ctx.bots.list().map(bot => bot.name)).not.toContain('Cook')
    // What a phone that may act does here, it does through that computer too.
    const project = await call(handlers, 'projects.create', { orgId: ctx.orgs.defaultOrg().id, name: 'Cafe site' }) as { id: string }
    expect(ctx.projects.list().map(each => each.id)).toContain(project.id)
    // It syncs nothing: that is between the computers themselves.
    await expect(call(handlers, 'knowledge.sync.hello')).rejects.toThrow('Only linked computers sync knowledge.')
    await expect(call(handlers, 'oplog.vector', 'global')).rejects.toThrow('Only linked computers sync shared data.')
    // The computers themselves do.
    expect(await call(asked(BY_ITSELF), 'oplog.vector', 'global')).toBeDefined()
  })

  it('lets a phone that may only look only look, through a linked computer too', async () => {
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Cafe site' })
    const handlers = asked(LOOKING)
    expect((await call(handlers, 'projects.list') as Array<{ id: string }>).map(each => each.id)).toContain(project.id)
    // Every call that is not a look is closed, whatever it is.
    for (const name of Object.keys(handlers)) {
      if (!VIEW_CALLS.has(name)) await expect(call(handlers, name), name).rejects.toThrow(VIEW_ONLY)
    }
    expect(ctx.projects.list()).toHaveLength(1)
  })

  it('lets an agent\'s run at a linked computer look, and nothing else', async () => {
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Cafe site' })
    for (const asking of [AGENT, REVIEWER]) {
      const handlers = asked(asking)
      expect((await call(handlers, 'projects.list') as Array<{ id: string }>).map(each => each.id)).toContain(project.id)
      expect(await call(handlers, 'tasks.list', project.id)).toEqual([])
      // Every call that is not a look is closed: a new one too, until someone opens it to agents.
      for (const name of Object.keys(handlers)) {
        if (!VIEW_CALLS.has(name)) await expect(call(handlers, name), name).rejects.toThrow(NOT_FOR_AN_AGENT)
      }
      // Nor the two a person who is looking may make: where they look is not an agent's to change.
      await expect(call(handlers, 'orgs.setActive', ctx.orgs.defaultOrg().id)).rejects.toThrow(NOT_FOR_AN_AGENT)
      await expect(call(handlers, 'runtimes.refresh')).rejects.toThrow(NOT_FOR_AN_AGENT)
    }
    expect(ctx.bots.list().map(bot => bot.name)).not.toContain('Cook')
    expect(ctx.projects.list()).toHaveLength(1)
  })

  it('takes a forwarded merge decision only when the linked computer says its own window made it', async () => {
    for (const asking of [PHONE, LOOKING, AGENT, REVIEWER, BY_ITSELF, undefined]) {
      await expect(call(asked(asking), 'tasks.windowMergeDecision', 'task', 'request', true), JSON.stringify(asking)).rejects.toThrow(asking === LOOKING ? VIEW_ONLY : asking === AGENT || asking === REVIEWER ? NOT_FOR_AN_AGENT : WINDOW_DECIDES)
    }
    // The window gets past that, as far as the task itself, which this test does not have.
    const answer = await call(asked(AT_THE_WINDOW), 'tasks.windowMergeDecision', 'task', 'request', true).then(() => 'done', (error: unknown) => (error as Error).message)
    expect(answer).not.toBe(WINDOW_DECIDES)
    expect(answer).not.toBe(VIEW_ONLY)
    expect(answer).not.toBe(NOT_FOR_AN_AGENT)
  })

  it('never carries a linked computer\'s call on to a third computer, whoever is behind it', async () => {
    for (const asking of [AT_THE_WINDOW, PHONE, BY_ITSELF, undefined]) {
      const handlers = asked(asking)
      await expect(call(handlers, 'nodes.call', 'third', 'bots.list', [])).rejects.toThrow(NO_CHAINS)
      await expect(call(handlers, 'nodes.send', 'third', 'agent', 'hello')).rejects.toThrow(NO_CHAINS)
      await expect(call(handlers, 'nodes.cancel', 'third', 'message')).rejects.toThrow(NO_CHAINS)
      // Nor has this computer sync with every computer linked to it on a linked computer's word.
      await expect(call(handlers, 'knowledge.sync.now')).rejects.toThrow(asking === PHONE ? 'Only linked computers sync knowledge.' : NO_CHAINS)
    }
    // Not even a look, for the ones that may only look.
    for (const asking of [LOOKING, AGENT]) await expect(call(asked(asking), 'nodes.call', 'third', 'bots.list', [])).rejects.toThrow(NO_CHAINS)
  })

  it('keeps who was behind a step with the step', async () => {
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Cafe site' })
    const made = async (asking: Asking | undefined, name: string): Promise<string | undefined> => (await call(asked(asking), 'tasks.create', { projectId: project.id, name }) as { createdBy?: string }).createdBy
    expect(await made(undefined, 'One')).toBe('computer:linked-node')
    expect(await made(AT_THE_WINDOW, 'Two')).toBe('computer:linked-node/person:window')
    expect(await made(PHONE, 'Three')).toBe('computer:linked-node/person:Phone')
    expect(await made(BY_ITSELF, 'Four')).toBe('computer:linked-node/sparky')
  })

  it('tells a linked computer it is no paired device, whoever it says is behind the call', async () => {
    expect(await call(asked(PHONE), 'remote.me')).toBeUndefined()
    expect(await call(asked(LOOKING), 'remote.me')).toBeUndefined()
  })

  it('pays no mind to a statement on a host that is not a linked computer', async () => {
    // A phone paired to this computer is what this computer made it, and a window is a window.
    const phone: ApiHost = { ...linked, scope: 'view', device: 'Phone', asking: AT_THE_WINDOW }
    delete phone.peer
    await expect(call(createApi(ctx, phone).handlers, 'bots.create', agentDraft)).rejects.toThrow(VIEW_ONLY)
    expect(await call(createApi(ctx, phone).handlers, 'remote.me')).toEqual({ scope: 'view' })
  })
})

describe('the computer that carries a call', () => {
  const base = { pickFolder: async () => undefined, openExternal: async () => undefined }
  const windowHost: ApiHost = { ...base, local: true }
  const tablet = (scope: 'view' | 'act'): ApiHost => ({ ...base, local: false, scope, device: 'Kitchen tablet' })
  const TABLET: Asking = { for: { kind: 'person', device: 'Kitchen tablet' }, scope: 'act' }
  /** A core that has one task, done by another computer that also merges its project. */
  const stand = (): { ctx: Context; call: ReturnType<typeof vi.fn>; draft: ReturnType<typeof vi.fn> } => {
    const call = vi.fn(async () => 'done there')
    const draft = vi.fn(async () => ({}))
    const ctx = {
      projects: { task: () => ({ id: 'task', projectId: 'project', ownerNode: 'studio' }), owns: () => false, project: () => ({ merger: { nodeId: 'studio' } }) },
      nodes: { call, self: () => ({ id: 'laptop' }), list: () => [{ id: 'studio', name: 'Studio', state: 'online' }] },
      plans: { draft },
      get: () => undefined,
    } as unknown as Context
    return { ctx, call, draft }
  }

  it('says who asked when a task\'s owner is asked to act on it', async () => {
    const { ctx, call } = stand()
    await createApi(ctx, windowHost).handlers['tasks.reviewAgain']?.('task')
    expect(call).toHaveBeenLastCalledWith('studio', 'tasks.reviewAgain', ['task'], AT_THE_WINDOW)
    await createApi(ctx, tablet('act')).handlers['tasks.reviewAgain']?.('task')
    expect(call).toHaveBeenLastCalledWith('studio', 'tasks.reviewAgain', ['task'], TABLET)
    // One that may only look is refused here, and nothing goes out.
    call.mockClear()
    expect(() => createApi(ctx, tablet('view')).handlers['tasks.reviewAgain']?.('task')).toThrow(VIEW_ONLY)
    expect(call).not.toHaveBeenCalled()
  })

  it('says its own window made a merge decision it forwards, and forwards no other', async () => {
    const { ctx, call } = stand()
    await createApi(ctx, windowHost).handlers['tasks.mergeDecision']?.('task', 'request', true)
    expect(call).toHaveBeenLastCalledWith('studio', 'tasks.windowMergeDecision', ['task', 'request', true], AT_THE_WINDOW)
    call.mockClear()
    expect(() => createApi(ctx, tablet('act')).handlers['tasks.mergeDecision']?.('task', 'request', true)).toThrow('computer itself')
    expect(call).not.toHaveBeenCalled()
  })

  it('says who asked for a plan, for when the lead drafts it', async () => {
    const { ctx, draft } = stand()
    await createApi(ctx, windowHost).handlers['plans.draft']?.('project', 'A menu site')
    expect(draft).toHaveBeenLastCalledWith('project', { forwarded: false, asking: AT_THE_WINDOW, brief: 'A menu site' })
    await createApi(ctx, tablet('act')).handlers['plans.draft']?.('project')
    expect(draft).toHaveBeenLastCalledWith('project', { forwarded: false, asking: TABLET })
    // Asked by a linked computer, it is drafted here and goes no further: there is nobody to name to a third.
    await createApi(ctx, { ...base, local: false, peer: 'studio', asking: TABLET }).handlers['plans.draft']?.('project')
    expect(draft).toHaveBeenLastCalledWith('project', { forwarded: true })
  })
})

describe('over the link itself', () => {
  let ctx: Context
  let dataDir: string
  let remote: RemoteAccess
  let base: string

  beforeEach(async () => {
    const port = await freePort()
    base = `http://127.0.0.1:${port}`
    dataDir = mkdtempSync(join(tmpdir(), 'perkos-who-asks-link-'))
    ctx = new Context()
    await ctx.plugin(Log, { dataDir })
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    await ctx.plugin(Chats, { dataDir })
    remote = new RemoteAccess(ctx, { dataDir, webRoot: join(dataDir, 'web'), port })
    await remote.enable()
  })

  afterEach(async () => {
    await remote.dispose()
    await ctx.fiber.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  })

  type Answer = { result?: unknown; error?: string }

  /** Pair, connect and ask, saying with each call whatever the test wants said. */
  const connect = async (body: Record<string, unknown>, scope?: 'act' | 'coordinate') => {
    if (body.node !== undefined) {
      const { deviceId, token } = legacyComputer(dataDir, String(body.name), (body.node as { id: string }).id)
      return { deviceId, token, ...await reconnect(token) }
    }
    const paired = await fetch(`${base}/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: remote.pair().pairing?.code, ...body }) })
    expect(paired.status).toBe(200)
    const { token, deviceId } = await paired.json() as { token: string; deviceId: string }
    if (scope !== undefined) remote.setScope(deviceId, scope)
    return { deviceId, token, ...await reconnect(token) }
  }

  const reconnect = async (token: string) => {
    const ticket = await fetch(`${base}/ticket`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })
    const socket = new WebSocket(`${base.replace('http', 'ws')}/ws?ticket=${(await ticket.json() as { ticket: string }).ticket}`)
    await new Promise(resolve => socket.once('open', resolve))
    let last = 0
    const ask = async (as: unknown, method: string, ...args: unknown[]): Promise<Answer> => {
      const id = ++last
      const answer = new Promise<Answer>(resolve => {
        const heard = (raw: unknown): void => {
          const message = JSON.parse(String(raw)) as Answer & { id?: number }
          if (message.id !== id) return
          socket.off('message', heard)
          resolve(message)
        }
        socket.on('message', heard)
      })
      socket.send(JSON.stringify({ id, method, args, ...(as === undefined ? {} : { as }) }))
      return answer
    }
    return { socket, ask }
  }

  const guestChat = async (may: LinkAction[] = ['see state', 'talk to agents']) => {
    const bot = ctx.bots.create({ name: 'Cook', role: '', runtime: 'echo', model: '', instructions: '' })
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Shared board' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Set the table', prompt: 'Explain rollback.', agentId: bot.id })
    const laptop = await connect({ name: 'Laptop', node: { id: 'laptop-node' } })
    remote.setLinkPermission(laptop.deviceId, { agents: [bot.id], projects: [project.id], may })
    return { bot, project, task, taskChat: `task-${task.id}`, laptop }
  }

  it.each(['history', 'send', 'stop', 'clear'])('refuses own-chat %s from a guest and allows it in a granted task', async action => {
    const { bot, taskChat, laptop } = await guestChat()
    try {
      const method = 'chats.' + action
      const args = action === 'send' ? ['Hello'] : []
      ctx.chats.recordUserMessage(bot.id, 'Private discussion')
      ctx.chats.recordUserMessage(taskChat, 'Shared discussion')
      expect.soft((await laptop.ask(AT_THE_WINDOW, method, bot.id, ...args)).error).toMatch(/^This computer is not allowed/)
      const allowed = await laptop.ask(AT_THE_WINDOW, method, taskChat, ...args)
      expect(allowed.error).toBeUndefined()
      if (action === 'history') expect(allowed.result).toMatchObject([{ content: 'Shared discussion' }])
      if (action === 'clear') expect(ctx.chats.history(taskChat)).toEqual([])
      expect(ctx.chats.history(bot.id)).toMatchObject([{ content: 'Private discussion' }])
      expect((await laptop.ask(AT_THE_WINDOW, method, 'task-missing', ...args)).error).toContain('not allowed')
    } finally { laptop.socket.close() }
  })

  it('filters own live turns and still shares them with a full-grant link', async () => {
    await ctx.plugin(LiveTurns)
    const { bot, taskChat, laptop } = await guestChat()
    try {
      const turns: string[] = []
      laptop.socket.on('message', raw => {
        const event = (JSON.parse(String(raw)) as { event?: CoreEvent }).event
        if (event?.type === 'turn/start') turns.push(event.chatId)
      })
      const start = (chatId: string) => ctx.emit('turn/event', { type: 'turn/start', botId: bot.id, chatId, turnId: chatId, source: 'Echo' })
      start(bot.id)
      start(taskChat)
      expect.soft((await laptop.ask(AT_THE_WINDOW, 'chats.live')).result).toMatchObject([{ chatId: taskChat }])
      expect.soft(turns).toEqual([taskChat])

      remote.setLinkPermission(laptop.deviceId, { agents: 'all', projects: 'all', may: ['see state', 'talk to agents'] })
      turns.length = 0
      start(bot.id)
      start(taskChat)
      expect.soft((await laptop.ask(AT_THE_WINDOW, 'chats.live')).result).toMatchObject([{ chatId: taskChat }])
      expect.soft(turns).toEqual([taskChat])

      remote.setLinkPermission(laptop.deviceId, { agents: 'all', projects: 'all', may: [...LINK_ACTIONS] })
      ctx.chats.recordUserMessage(bot.id, 'Private discussion')
      expect((await laptop.ask(AT_THE_WINDOW, 'chats.history', bot.id)).result).toMatchObject([{ content: 'Private discussion' }])
      expect((await laptop.ask(AT_THE_WINDOW, 'chats.live')).result).toMatchObject([{ chatId: bot.id }, { chatId: taskChat }])
      expect((await laptop.ask(AT_THE_WINDOW, 'chats.send', bot.id, 'Continue here.')).result).toMatchObject({ turnId: expect.any(String) })
      expect((await laptop.ask(AT_THE_WINDOW, 'chats.stop', bot.id)).error).toBeUndefined()
      expect((await laptop.ask(AT_THE_WINDOW, 'chats.clear', bot.id)).error).toBeUndefined()
    } finally { laptop.socket.close() }
  })

  it('accepts guest approval answers only for asking turns in granted task chats', async () => {
    await ctx.plugin(LiveTurns)
    const { bot, project, taskChat, laptop } = await guestChat(['see state', 'talk to agents', 'approve and merge'])
    const other = ctx.projects.create({ orgId: project.orgId, name: 'Private board' })
    const otherTask = ctx.projects.createTask({ projectId: other.id, name: 'Private task', agentId: bot.id })
    const answer = vi.spyOn(ctx.chats, 'answer')
    try {
      for (const chatId of [bot.id, projectChatId(project.id, bot.id), `task-${otherTask.id}`, taskChat]) {
        const turn = { botId: bot.id, chatId, turnId: chatId }
        ctx.emit('turn/event', { type: 'turn/start', ...turn, source: 'Echo' })
        ctx.emit('turn/event', { type: 'turn/approval', ...turn, approval: { id: chatId, state: 'asking', tool: 'read', reason: 'Read a file' } })
      }
      for (const id of [bot.id, projectChatId(project.id, bot.id), `task-${otherTask.id}`, 'missing']) {
        expect.soft((await laptop.ask(AT_THE_WINDOW, 'chats.answer', id, true)).error).toMatch(/^This computer is not allowed/)
      }
      expect((await laptop.ask(AT_THE_WINDOW, 'chats.answer', taskChat, false)).error).toBeUndefined()
      expect(answer.mock.calls).toEqual([[taskChat, false]])
      remote.setLinkPermission(laptop.deviceId, { agents: 'all', projects: 'all', may: [...LINK_ACTIONS] })
      expect((await laptop.ask(AT_THE_WINDOW, 'chats.answer', bot.id, true)).error).toBeUndefined()
      expect(answer).toHaveBeenLastCalledWith(bot.id, true)
    } finally { laptop.socket.close() }
  })

  it.each(['task', 'project', 'Sparky', 'build'] as const)('loads only project notes for a guest-started %s turn', async chat => {
    await ctx.plugin(Knowledge, { dir: join(dataDir, 'Knowledge') })
    await ctx.plugin(ProjectChat)
    await ctx.plugin(SparkyDesk, { dataDir })
    const { bot, project, task, taskChat, laptop } = await guestChat(['see state', 'talk to agents', 'assign tasks'])
    const sparky = sparkyOf(ctx.bots.list())!
    ctx.bots.update(sparky.id, { runtime: 'echo' })
    const requests: RuntimeChatRequest[] = []
    ctx.effect(() => ctx.runtimes.add({
      id: 'echo',
      worksInFolders: true,
      status: async () => ({ id: 'echo', label: 'Echo', where: 'In the test', local: true, state: 'ready', detail: '', models: ['m'], defaultModel: 'm', actions: [] }),
      async *chat(request) {
        requests.push(request)
        yield { type: 'text', delta: 'Done.' }
      },
    }))
    const other = ctx.projects.create({ orgId: project.orgId, name: 'Private board' })
    for (const [scope, body] of [['global', 'Global rollback instructions.'], [`project:${project.id}`, 'Shared rollback instructions.'], [`project:${other.id}`, 'Other rollback instructions.']] as const) {
      ctx.knowledge.write(scope, { title: 'Procedure', body })
    }
    const search = vi.spyOn(ctx.knowledge, 'search')
    const prompt = 'Explain rollback.'
    try {
      const ask = (method: string, ...args: unknown[]) => laptop.ask(AT_THE_WINDOW, method, ...args)
      if (chat === 'Sparky') {
        remote.setLinkPermission(laptop.deviceId, { agents: 'all', projects: [project.id], may: ['see state', 'talk to agents'] })
      }
      if (chat === 'build') {
        await ctx.plugin(Work, { dataDir, builderSpacingMs: 0 })
        ctx.projects.setFolder(project.id, dataDir)
      }
      const reply = chat === 'build' ? await ask('tasks.start', task.id)
        : chat === 'task' ? await ask('chats.send', taskChat, prompt)
        : chat === 'project' ? await ask('projects.chat.send', project.id, prompt, bot.id)
          : await ask('projects.sparky.send', project.id, prompt)
      expect(reply.error).toBeUndefined()
      if (chat === 'build') {
        await vi.waitFor(() => expect(ctx.projects.task(task.id)?.status).toBe('Review'))
      } else {
        const chatId = chat === 'task' ? taskChat : chat === 'project' ? projectChatId(project.id, bot.id) : sparkyChatId(project.id)
        await vi.waitFor(() => expect(ctx.chats.history(chatId).at(-1)?.role).toBe('assistant'))
      }
      const context = [requests[0]?.bot.instructions, ...requests[0]!.messages.map(message => message.content)].join('\n')
      expect.soft(context).toContain('Shared rollback instructions.')
      expect.soft(context).not.toContain('Global rollback instructions.')
      expect.soft(context).not.toContain('Other rollback instructions.')
      expect(search.mock.calls).toEqual([[`project:${project.id}`, chat === 'build' ? `${task.name}\n${prompt}` : prompt]])
      if (chat === 'build') {
        expect(ctx.projects.task(task.id)?.projectOnlyKnowledge).toBe(true)
        await vi.waitFor(() => expect(ctx.work.states()).toEqual([]))
        remote.setLinkPermission(laptop.deviceId, { agents: 'all', projects: 'all', may: [...LINK_ACTIONS] })
        expect((await ask('tasks.start', task.id)).error).toBeUndefined()
        await vi.waitFor(() => expect(ctx.projects.task(task.id)?.status).toBe('Review'))
        expect(requests[1]?.messages[0]?.content).toContain('Global rollback instructions.')
      }
    } finally { laptop.socket.close() }
  })

  it('keeps two task chat receipts on the owner and removes the titles after privacy or ownership changes', async () => {
    await ctx.plugin(Knowledge, { dir: join(dataDir, 'knowledge') })
    const { project, task, taskChat, laptop } = await guestChat()
    const requests: RuntimeChatRequest[] = []
    ctx.effect(() => ctx.runtimes.add({
      id: 'echo',
      status: async () => ({ id: 'echo', label: 'Echo', where: 'In the test', local: true, state: 'ready', detail: '', models: ['m'], defaultModel: 'm', actions: [] }),
      async *chat(request) {
        requests.push(request)
        yield { type: 'text', delta: 'Checked the steps.' }
      },
    }))
    const scope = `project:${project.id}`
    const source = ctx.knowledge.write(scope, { title: 'Task rollback checklist', body: 'Restore the copper tray.' })
    ctx.knowledge.write('global', { title: 'Global rollback checklist', body: 'Restore the global tray.' })
    const audit = vi.fn(async (_name: string, _json: string) => true)
    const host = { pickFolder: async () => undefined, openExternal: async () => undefined }
    const window = createApi(ctx, { ...host, local: true, saveAudit: audit })
    const coordinator = createApi(ctx, { ...host, local: false, scope: 'coordinate', buildTasks: true })
    try {
      const ask = async (words: string) => {
        const reply = await laptop.ask(AT_THE_WINDOW, 'chats.send', taskChat, words)
        expect(reply.error).toBeUndefined()
        const { turnId } = reply.result as { turnId: string }
        await expect.poll(() => ctx.chats.history(taskChat).at(-1)?.id).toBe(turnId)
        return turnId
      }
      const first = await ask('Which rollback checklist should I use?')
      ctx.knowledge.write(scope, { id: source.id, title: source.title, body: 'Restore the silver tray.' })
      const second = await ask('Which rollback checklist should I use now?')
      expect(requests[0]?.bot.instructions).toContain('Restore the copper tray.')
      expect(requests[1]?.bot.instructions).toContain('Restore the silver tray.')
      expect(requests.every(request => !request.bot.instructions.includes('Global rollback checklist'))).toBe(true)
      const read = () => window.handlers['chats.knowledgeEvidence']!(taskChat, [first, second])
      expect(read()).toEqual({
        [first]: [{ title: source.title, kind: 'match', state: 'changed' }],
        [second]: [{ title: source.title, kind: 'match', state: 'available' }],
      })
      expect(() => coordinator.handlers['chats.knowledgeEvidence']!(taskChat, [first, second])).toThrow()
      expect((await laptop.ask(AT_THE_WINDOW, 'chats.knowledgeEvidence', taskChat, [first])).error).toBeTruthy()
      const history = (await laptop.ask(AT_THE_WINDOW, 'chats.history', taskChat)).result as ChatMessage[]
      expect(history.at(-1)).toMatchObject({ id: second, content: 'Checked the steps.' })
      expect(JSON.stringify(history)).not.toContain('knowledgeReceipt')
      expect(transcript(history, () => 'Agent', 'Agent')).not.toContain(source.title)
      await window.handlers['projects.exportAudit']!(project.id)
      expect(audit).toHaveBeenCalledOnce()
      expect(audit.mock.calls[0]?.[1]).not.toContain(source.id)
      expect(audit.mock.calls[0]?.[1]).not.toContain('knowledgeReceipt')
      ctx.knowledge.setPrivacy({ kind: 'note', id: source.id }, 'private')
      expect(read()).toEqual({ [first]: [{ kind: 'match', state: 'restricted' }], [second]: [{ kind: 'match', state: 'restricted' }] })
      ctx.projects.reassign(task.id, { ownerNode: 'different-owner', ownerName: 'Different computer' })
      expect(read()).toEqual({})
    } finally {
      laptop.socket.close()
      window.dispose()
      coordinator.dispose()
    }
  })

  it('reads decisions only for an authenticated linked desktop window with project access', async () => {
    await ctx.plugin(SparkyDesk, { dataDir })
    const laptop = await connect({ name: 'Laptop', node: { id: 'laptop-node' } })
    const browser = await connect({ name: 'Browser' })
    const coordinator = await connect({ name: 'MCP', mcp: true }, 'coordinate')
    try {
      const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Shared board' })
      const other = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Private board' })
      remote.setLinkPermission(laptop.deviceId, { agents: 'all', projects: [project.id], may: ['see state'] })
      const method = 'projects.sparky.decisions'
      const desktopOnly = 'Open project decisions in a PerkOS Runtime desktop window.'
      expect(await laptop.ask(AT_THE_WINDOW, method, project.id)).toEqual({ id: expect.any(Number), result: { at: expect.any(Number), items: [] } })
      expect((await laptop.ask(AT_THE_WINDOW, method, other.id)).error).toContain('not allowed to see state')
      for (const asking of [PHONE, LOOKING, BY_ITSELF, undefined, { for: { kind: 'coordinator', name: 'MCP' }, scope: 'coordinate' }]) {
        expect((await laptop.ask(asking, method, project.id)).error).toBe(desktopOnly)
      }
      for (const asking of [AGENT, REVIEWER]) {
        expect((await laptop.ask(asking, method, project.id)).error).toBe(NOT_FOR_AN_AGENT)
      }
      for (const device of [browser, coordinator]) {
        expect((await device.ask(AT_THE_WINDOW, method, project.id)).error).toBe(desktopOnly)
        expect((await device.ask(AT_THE_WINDOW, 'nodes.call', 'laptop-node', method, [project.id])).error).toBe(desktopOnly)
      }
    } finally {
      laptop.socket.close()
      browser.socket.close()
      coordinator.socket.close()
    }
  })

  it('checks every action group against the current grant on the same connection', async () => {
    const laptop = await connect({ name: 'Laptop', node: { id: 'laptop-node' } })
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Shared board' })
    const draft = { name: 'Cook', role: '', runtime: 'ollama', model: '', instructions: '' }
    const bot = ctx.bots.create(draft)
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Approve a tool', agentId: bot.id })
    const chatId = `task-${task.id}`
    await ctx.plugin(LiveTurns)
    ctx.emit('turn/event', { type: 'turn/start', botId: bot.id, chatId, turnId: chatId, source: 'Echo' })
    ctx.emit('turn/event', { type: 'turn/approval', botId: bot.id, chatId, turnId: chatId, approval: { id: 'approval', tool: 'read', reason: 'Read a file', state: 'asking' } })
    const calls: [LinkAction, string, unknown[]][] = [
      ['see state', 'bots.list', []],
      ['assign tasks', 'tasks.create', [{ projectId: project.id, name: 'Set the table' }]],
      ['talk to agents', 'chats.clear', [chatId]],
      ['approve and merge', 'chats.answer', ['approval', true]],
      ['create and edit agents', 'bots.create', [draft]],
      ['change folders and settings', 'orgs.create', ['Kitchen']],
    ]
    for (const [action, method, args] of calls) {
      const set = (may: LinkAction[]) => remote.setLinkPermission(laptop.deviceId, { agents: 'all', projects: 'all', may })
      set([action])
      expect((await laptop.ask(AT_THE_WINDOW, method, ...args)).error, method).toBeUndefined()
      set([])
      for (const as of [undefined, AT_THE_WINDOW]) {
        expect((await laptop.ask(as, method, ...args)).error).toBe(`This computer is not allowed to ${action} here.`)
      }
    }
    remote.setLinkPermission(laptop.deviceId, { agents: 'all', projects: 'all', may: ['create and edit agents'] })
    expect((await laptop.ask(LOOKING, 'bots.create', draft)).error).toBe(VIEW_ONLY)
    const { entries } = await ctx.log.query({ eventPrefix: 'link.refused' })
    expect(entries).toHaveLength(12)
    expect(entries.every(entry => Object.keys(entry.data as object).sort().join(',') === 'action,peerNodeId')).toBe(true)
    remote.setLinkPermission(laptop.deviceId, { agents: 'all', projects: 'all', may: [...LINK_ACTIONS] })
    expect((await laptop.ask(AT_THE_WINDOW, 'remote.endLinkPermission', laptop.deviceId)).error).toContain('on the computer itself')
  })

  it('scopes lists and task updates to both the project and the agent', async () => {
    const laptop = await connect({ name: 'Laptop', node: { id: 'laptop-node' } })
    const makeProject = (name: string) => ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name })
    const shared = makeProject('Shared')
    const privateProject = makeProject('Private')
    const draft = { role: '', runtime: 'ollama', model: '', instructions: '' }
    const allowed = ctx.bots.create({ ...draft, name: 'Cook' })
    const other = ctx.bots.create({ ...draft, name: 'Baker' })
    const task = ctx.projects.createTask({ projectId: shared.id, name: 'Shared task', agentId: allowed.id })
    ctx.projects.createTask({ projectId: shared.id, name: 'Private task', agentId: other.id })
    remote.setLinkPermission(laptop.deviceId, { agents: [allowed.id], projects: [shared.id], may: ['see state', 'assign tasks'] })
    const ask = (method: string, ...args: unknown[]) => laptop.ask(undefined, method, ...args)
    expect((await ask('bots.list')).result).toMatchObject([{ id: allowed.id }])
    expect((await ask('projects.list')).result).toMatchObject([{ id: shared.id }])
    expect((await ask('tasks.list', shared.id)).result).toMatchObject([{ id: task.id }])
    expect((await ask('tasks.list', privateProject.id)).error).toContain('not allowed')
    expect((await ask('tasks.update', task.code, { agentId: other.id }, shared.id)).error).toContain('not allowed')
    expect((await ask('tasks.update', task.code, { status: 'Done' }, shared.id)).error).toContain('approve and merge')
    expect((await ask('tasks.update', 'missing', { name: 'Changed' }, shared.id)).error).toContain('not allowed')
    expect((await ask('tasks.update', task.code, { name: 'Changed' }, shared.id)).error).toBeUndefined()
  })

  it('migrates an old link once and ends open links by date, completed tasks, or End now', async () => {
    const laptop = await connect({ name: 'Laptop', node: { id: 'laptop-node' } })
    const file = join(dataDir, 'devices.json')
    const { permission: _permission, ...legacy } = (readJson(file, []) as { permission?: unknown }[])[0]!
    writeJson(file, [legacy])
    expect(remote.status().devices[0]?.permission).toMatchObject({ agents: 'all', projects: 'all', may: LINK_ACTIONS })
    expect(remote.status().devices[0]?.permission?.until).toBeUndefined()
    expect((await ctx.log.query({ eventPrefix: 'link.permission_migrated' })).entries).toHaveLength(1)

    const full = { agents: 'all', projects: 'all', may: [...LINK_ACTIONS] } as const
    const ask = () => laptop.ask(undefined, 'bots.list')
    const deadline = Date.now() + 50
    const endedFrame = new Promise<number>(resolve => laptop.socket.on('message', raw => {
      const message = JSON.parse(String(raw)) as { permissionEnded?: number }
      if (message.permissionEnded === deadline) resolve(deadline)
    }))
    remote.setLinkPermission(laptop.deviceId, { ...full, until: deadline })
    await endedFrame
    expect((await ask()).error).toContain("This link's permission ended on")

    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    try {
      const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Board' })
      ctx.projects.createTask({ projectId: project.id, name: 'Already complete', status: 'Done' })
      const task = ctx.projects.createTask({ projectId: project.id, name: 'New task' })
      const excluded = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Other board' })
      remote.setLinkPermission(laptop.deviceId, { ...full, projects: [project.id], taskLimit: 1 })
      ctx.projects.createTask({ projectId: excluded.id, name: 'Outside the grant', status: 'Done' })
      ctx.projects.updateTask(task.id, { status: 'Review' })
      expect(remote.status().devices[0]?.permission?.completed).toBe(0)
      expect((await ask()).error).toBeUndefined()
      ctx.projects.updateTask(task.id, { status: 'Done' })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(remote.status().devices[0]?.permission).toMatchObject({ completed: 1, endedAt: expect.any(Number) })
      expect((await ask()).error).toContain("This link's permission ended on")
    } finally { vi.useRealTimers() }

    remote.setLinkPermission(laptop.deviceId, full)
    const closed = new Promise(resolve => laptop.socket.once('close', resolve))
    remote.endLinkPermission(laptop.deviceId)
    await closed
    const connection = await reconnect(laptop.token)
    expect((await connection.ask(AT_THE_WINDOW, 'bots.list')).error).toContain("This link's permission ended on")
  })

  it('holds each call of a linked computer to who it says is behind that call', async () => {
    const laptop = await connect({ name: 'Laptop', node: { id: 'laptop-node' } })
    const names = (): string[] => ctx.orgs.list().map(org => org.name)

    expect((await laptop.ask(AT_THE_WINDOW, 'orgs.create', 'Two-Table Cafe')).error).toBeUndefined()
    expect((await laptop.ask(PHONE, 'orgs.create', 'Corner Bakery')).error).toBeUndefined()
    expect((await laptop.ask(LOOKING, 'orgs.create', 'Night Kitchen')).error).toBe(VIEW_ONLY)
    // The same connection, the next call: the limit is the call's, not the connection's.
    expect((await laptop.ask(undefined, 'orgs.create', 'Harbor Grill')).error).toBeUndefined()
    expect(Array.isArray(((await laptop.ask(LOOKING, 'orgs.list')).result as { orgs: unknown[] }).orgs)).toBe(true)
    expect((await laptop.ask(LOOKING, 'orgs.create', 'Night Kitchen')).error).toBe(VIEW_ONLY)
    expect(names()).toEqual(expect.arrayContaining(['Two-Table Cafe', 'Corner Bakery', 'Harbor Grill']))
    expect(names()).not.toContain('Night Kitchen')

    const draft = { name: 'Cook', role: '', runtime: 'ollama', model: '', instructions: 'Cook well.' }
    expect((await laptop.ask(PHONE, 'bots.create', draft)).error).toBe(NOT_FROM_A_DEVICE)
    expect((await laptop.ask(AGENT, 'bots.create', draft)).error).toBe(NOT_FOR_AN_AGENT)
    expect(ctx.bots.list().map(bot => bot.name)).not.toContain('Cook')

    // The same device, named the same, first acting, then only looking, then acting again: each call is held to
    // what that call says, not to what the device could do the first time it was named.
    const SAME = (scope: 'view' | 'act'): Asking => ({ for: { kind: 'person', device: 'Kitchen tablet' }, scope })
    expect((await laptop.ask(SAME('act'), 'orgs.create', 'Morning Bakery')).error).toBeUndefined()
    expect((await laptop.ask(SAME('view'), 'orgs.create', 'Night Kitchen')).error).toBe(VIEW_ONLY)
    expect((await laptop.ask(SAME('act'), 'orgs.create', 'Evening Bistro')).error).toBeUndefined()
    expect(names()).toEqual(expect.arrayContaining(['Morning Bakery', 'Evening Bistro']))
    expect(names()).not.toContain('Night Kitchen')
    laptop.socket.terminate()
  })

  it('takes a forwarded merge decision over the link only with the window\'s word', async () => {
    const laptop = await connect({ name: 'Laptop', node: { id: 'laptop-node' } })
    for (const as of [undefined, BY_ITSELF, PHONE]) {
      expect((await laptop.ask(as, 'tasks.windowMergeDecision', 'task', 'request', true)).error, JSON.stringify(as)).toBe(WINDOW_DECIDES)
    }
    // The window's goes on to the task itself, which this test does not have: another answer, and not that one.
    const answer = await laptop.ask(AT_THE_WINDOW, 'tasks.windowMergeDecision', 'task', 'request', true)
    expect(answer.error).toBeDefined()
    expect(answer.error).not.toBe(WINDOW_DECIDES)
    laptop.socket.terminate()
  })

  it('takes text that is JSON and no message for no call, from a phone and from a linked computer', async () => {
    for (const body of [{ name: 'Phone' }, { name: 'Laptop', node: { id: 'laptop-node' } }]) {
      const client = await connect(body)
      for (const text of ['null', '7', 'true', '"call"', '[]', '[{"id":1,"method":"orgs.list"}]', 'not json']) client.socket.send(text)
      // It is still there, and answers the next call.
      expect((await client.ask(undefined, 'orgs.list')).error, JSON.stringify(body)).toBeUndefined()
      client.socket.terminate()
    }
  })

  it('answers nothing for a statement it cannot read, and does not take it for none', async () => {
    const laptop = await connect({ name: 'Laptop', node: { id: 'laptop-node' } })
    for (const as of [null, 'person', {}, { for: { kind: 'owner' } }, { for: { kind: 'person', device: 'Phone' } }, { for: { kind: 'person', device: 'Phone' }, scope: 'all' }]) {
      expect((await laptop.ask(as, 'orgs.create', 'Night Kitchen')).error, JSON.stringify(as)).toBe(NOT_SAID)
    }
    expect(ctx.orgs.list().map(org => org.name)).not.toContain('Night Kitchen')
    laptop.socket.terminate()
  })

  it('gives a paired phone nothing for saying it is someone else', async () => {
    const phone = await connect({ name: 'Phone' }, 'act')
    const draft = { name: 'Cook', role: '', runtime: 'ollama', model: '', instructions: 'Cook well.' }
    // It makes no agent by saying a window asks: what it may do is what this computer gave it.
    expect((await phone.ask(AT_THE_WINDOW, 'bots.create', draft)).error).toBe(NOT_FROM_A_DEVICE)
    expect((await phone.ask(BY_ITSELF, 'bots.create', draft)).error).toBe(NOT_FROM_A_DEVICE)
    expect(ctx.bots.list().map(bot => bot.name)).not.toContain('Cook')
    // Nor is it read at all: a statement that is none is no error for a phone, and it is still a paired device.
    expect((await phone.ask({ for: { kind: 'owner' } }, 'remote.me')).result).toEqual({ scope: 'act' })
    expect((await phone.ask(LOOKING, 'orgs.create', 'Two-Table Cafe')).error).toBeUndefined()
    phone.socket.terminate()
  })
})
