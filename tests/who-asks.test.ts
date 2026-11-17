/**
 * A linked computer says who is behind each call it makes, and the computer that is asked keeps the call under
 * what that someone could do at it: a phone that may only look only looks, a phone never does what a computer
 * does, an agent's run does not decide what a person decides, and a call is never carried on to a third computer.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { type ApiHost, COMPUTER_ONLY, createApi, type Handler, NO_CHAINS, NOT_FOR_AN_AGENT, NOT_FROM_A_DEVICE, VIEW_CALLS, VIEW_ONLY, WINDOW_DECIDES } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { Terminals } from '../src/main/core/terminals'
import { NOT_SAID, RemoteAccess } from '../src/main/remote'
import { ASKING_NAME, AT_THE_WINDOW, type Asking, askingOf, BY_ITSELF, initiatorText, sayable } from '../src/shared/initiator'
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
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    remote = new RemoteAccess(ctx, { dataDir, webRoot: join(dataDir, 'web'), port })
    await remote.enable()
  })

  afterEach(async () => {
    await remote.stop()
    await ctx.fiber.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  })

  type Answer = { result?: unknown; error?: string }

  /** Pair, connect and ask, saying with each call whatever the test wants said. */
  const connect = async (body: Record<string, unknown>): Promise<{ socket: WebSocket; ask(as: unknown, method: string, ...args: unknown[]): Promise<Answer> }> => {
    const paired = await fetch(`${base}/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: remote.pair().pairing?.code, ...body }) })
    expect(paired.status).toBe(200)
    const { token } = await paired.json() as { token: string }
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
    const phone = await connect({ name: 'Phone' })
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
