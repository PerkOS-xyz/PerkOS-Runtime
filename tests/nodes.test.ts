import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import type { ChatMessage, CoreEvent } from '../src/shared/contract'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { fileBox } from '../src/main/core/file-box'
import { nodeAddress, Nodes } from '../src/main/core/nodes'
import { Orgs } from '../src/main/core/orgs'
import type { BotRuntime } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { Secrets } from '../src/main/core/secrets'
import { RemoteAccess } from '../src/main/remote'

interface Computer {
  ctx: Context
  dataDir: string
  remote?: RemoteAccess
  port: number
}

let nextPort = 3620 + Math.floor(Math.random() * 300)
const running: Computer[] = []

function echoRuntime(delayMs: number): BotRuntime {
  return {
    id: 'echo',
    status: async () => ({ id: 'echo', label: 'Echo', where: 'In the test', local: true, state: 'ready', detail: 'Ready.', models: ['echo-1'], defaultModel: 'echo-1', actions: [] }),
    async *chat(request) {
      const last = request.messages.at(-1)?.content ?? ''
      for (const word of `you said ${last}`.split(' ')) {
        if (request.signal.aborted) return
        await new Promise(resolve => setTimeout(resolve, delayMs))
        yield { type: 'text', delta: `${word} ` }
      }
    },
  }
}

/** A computer with PerkOS Runtime's core, its agents answering through a slow echo, and remote access on its own port. */
async function computer(options: { delayMs?: number; serve?: boolean; dataDir?: string } = {}): Promise<Computer> {
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), 'perkos-node-'))
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
  await ctx.plugin(Nodes, { dataDir, link: { retryMinMs: 40, retryMaxMs: 150, silenceMs: 2000 } })
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  ctx.effect(() => ctx.runtimes.add(echoRuntime(options.delayMs ?? 5)))
  const port = nextPort++
  const machine: Computer = { ctx, dataDir, port }
  if (options.serve === true) {
    machine.remote = new RemoteAccess(ctx, { dataDir, webRoot: join(dataDir, 'web'), port })
    await machine.remote.enable()
  }
  running.push(machine)
  return machine
}

async function until(check: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

async function linkTo(laptop: Computer, home: Computer): Promise<string> {
  const code = home.remote?.pair().pairing?.code ?? ''
  const node = await laptop.ctx.nodes.link(`127.0.0.1:${home.port}`, code)
  await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
  return node.id
}

afterEach(async () => {
  for (const machine of running.splice(0)) {
    await machine.remote?.dispose()
    await machine.ctx.fiber.dispose()
    rmSync(machine.dataDir, { recursive: true, force: true })
  }
})

describe('nodeAddress', () => {
  it('reads a name or address the way the other computer shows it', () => {
    expect(nodeAddress('zknexuss-mac-studio')).toBe('http://zknexuss-mac-studio:3170')
    expect(nodeAddress(' 100.64.0.2 ')).toBe('http://100.64.0.2:3170')
    expect(nodeAddress('http://100.64.0.2:3999/some/path')).toBe('http://100.64.0.2:3999')
    expect(nodeAddress('https://studio.example.ts.net')).toBe('https://studio.example.ts.net')
    expect(() => nodeAddress('')).toThrow()
    expect(() => nodeAddress('ftp://studio')).toThrow()
  })
})

describe('linked computers', () => {
  it('shares the running version and clears update status after a failure or restart', async () => {
    const home = await computer({ serve: true })
    const laptop = await computer()
    home.ctx.nodes.version = { version: 'aaaaaaa' }
    await linkTo(laptop, home)
    await until(() => laptop.ctx.nodes.list()[0]?.version === 'aaaaaaa')
    home.ctx.nodes.version = { version: 'aaaaaaa', updatingTo: 'bbbbbbb' }
    home.ctx.nodes.publishVersion()
    await until(() => laptop.ctx.nodes.list()[0]?.updatingTo === 'bbbbbbb')
    home.ctx.nodes.version = { version: 'aaaaaaa', updateError: 'Update to bbbbbbb failed at npm run build\ncompiler failed' }
    home.ctx.nodes.publishVersion()
    await until(() => laptop.ctx.nodes.list()[0]?.updateError !== undefined)
    expect(laptop.ctx.nodes.list()[0]?.updatingTo).toBeUndefined()
    home.ctx.nodes.version = { version: 'bbbbbbb' }
    home.ctx.nodes.publishVersion()
    await until(() => laptop.ctx.nodes.list()[0]?.version === 'bbbbbbb')
    expect(laptop.ctx.nodes.list()[0]?.updateError).toBeUndefined()
  })

  it('links with the other computer\'s code and uses its agents from here', async () => {
    const home = await computer({ serve: true })
    const laptop = await computer()
    const builder = home.ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'echo', model: '', instructions: '' })
    const nodeId = await linkTo(laptop, home)

    const [linked] = laptop.ctx.nodes.list()
    expect(linked?.id).toBe(home.ctx.nodes.self().id)
    expect(home.remote?.status().devices[0]).toMatchObject({ name: laptop.ctx.nodes.self().name, computer: true })
    const bots = await laptop.ctx.nodes.call(nodeId, 'bots.list', []) as Array<{ name: string }>
    expect(bots.map(bot => bot.name)).toContain('Builder')
    // Managing the other computer's own links stays there.
    await expect(laptop.ctx.nodes.call(nodeId, 'remote.pair', [])).rejects.toThrow(/cannot be done through another computer/)

    const events: CoreEvent[] = []
    laptop.ctx.on('nodes/event', (_id, event) => {
      events.push(event)
    })
    laptop.ctx.nodes.send(nodeId, builder.id, 'hello there')
    await until(() => events.some(event => event.type === 'turn/done'))
    await until(() => laptop.ctx.nodes.list()[0]?.queued.length === 0)
    const history = home.ctx.chats.history(builder.id)
    expect(history.map(message => message.role)).toEqual(['user', 'assistant'])
    expect(history[0]?.id).toMatch(/^[\w-]+$/)
  })

  // Real git or two real cores against the clock: under a loaded run it can miss its time once, so it gets another try.
  it('keeps what is written while the other computer is away, and delivers it once when it is back', { retry: 2 }, async () => {
    const home = await computer({ serve: true })
    const laptop = await computer()
    const builder = home.ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'echo', model: '', instructions: '' })
    const nodeId = await linkTo(laptop, home)
    await laptop.ctx.nodes.call(nodeId, 'chats.history', [builder.id])

    // The trip starts: the other computer drops off.
    await home.remote?.stop()
    await until(() => laptop.ctx.nodes.list()[0]?.state === 'offline')
    // What was read before still shows.
    const bots = await laptop.ctx.nodes.call(nodeId, 'bots.list', []) as Array<{ name: string }>
    expect(bots.map(bot => bot.name)).toContain('Builder')
    expect(await laptop.ctx.nodes.call(nodeId, 'chats.history', [builder.id])).toEqual([])
    await expect(laptop.ctx.nodes.call(nodeId, 'chats.send', [builder.id, 'direct'])).rejects.toThrow(/not reachable/)

    const queued = laptop.ctx.nodes.send(nodeId, builder.id, 'written on the plane')
    expect(laptop.ctx.nodes.list()[0]?.queued).toEqual([queued])

    // Back on the network.
    await home.remote?.enable()
    await until(() => laptop.ctx.nodes.list()[0]?.queued.length === 0)
    await until(() => home.ctx.chats.history(builder.id).length === 2)
    const history = home.ctx.chats.history(builder.id)
    expect(history.filter(message => message.role === 'user').map(message => message.content)).toEqual(['written on the plane'])
    expect(history[0]?.id).toBe(queued.id)
  })

  it('answers a message sent again after a dropped link only once', async () => {
    const home = await computer({ serve: true })
    const builder = home.ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'echo', model: '', instructions: '' })
    const first = home.ctx.chats.send(builder.id, 'only once', 'msg-1')
    expect(first.duplicate).toBeUndefined()
    // It arrives again while the answer is still being written, and again after.
    expect(home.ctx.chats.send(builder.id, 'only once', 'msg-1')).toEqual({ turnId: '', duplicate: true })
    await until(() => home.ctx.chats.history(builder.id).length === 2)
    expect(home.ctx.chats.send(builder.id, 'only once', 'msg-1')).toEqual({ turnId: '', duplicate: true })
    expect(home.ctx.chats.history(builder.id).filter((message: ChatMessage) => message.role === 'user')).toHaveLength(1)
    expect(() => home.ctx.chats.send(builder.id, 'bad', 'not an id!')).toThrow(/Invalid message id/)
  })

  it('sends messages for a busy agent one at a time, in order, as each answer ends', async () => {
    const home = await computer({ serve: true, delayMs: 40 })
    const laptop = await computer()
    const builder = home.ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'echo', model: '', instructions: '' })
    const nodeId = await linkTo(laptop, home)
    laptop.ctx.nodes.send(nodeId, builder.id, 'first')
    laptop.ctx.nodes.send(nodeId, builder.id, 'second')
    await until(() => home.ctx.chats.history(builder.id).length === 4, 8000)
    const history = home.ctx.chats.history(builder.id)
    expect(history.map(message => `${message.role}:${message.content.trim()}`)).toEqual(['user:first', 'assistant:you said first', 'user:second', 'assistant:you said second'])
    await until(() => laptop.ctx.nodes.list()[0]?.queued.length === 0)
  })

  it('says so when the other computer unpairs this one, and keeps the queue for a new link', async () => {
    const home = await computer({ serve: true })
    const laptop = await computer()
    const nodeId = await linkTo(laptop, home)
    const deviceId = home.remote?.status().devices[0]?.id ?? ''
    home.remote?.revoke(deviceId)
    await until(() => laptop.ctx.nodes.list()[0]?.state === 'offline')
    await until(() => laptop.ctx.nodes.list()[0]?.problem !== undefined)
    expect(laptop.ctx.nodes.list()[0]?.problem).toMatch(/no longer knows this computer/)
    laptop.ctx.nodes.send(nodeId, 'some-agent', 'waits for the new link')
    laptop.ctx.nodes.unlink(nodeId)
    expect(laptop.ctx.nodes.list()).toEqual([])
  })

  it('closes a turn the app closed on, so nobody waits for an answer that will not come', async () => {
    const home = await computer()
    const builder = home.ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'echo', model: '', instructions: '' })
    mkdirSync(join(home.dataDir, 'chats'), { recursive: true })
    writeFileSync(join(home.dataDir, 'chats', `${builder.id}.json`), JSON.stringify([{ role: 'user', content: 'are you there?', at: 1 }]))
    writeFileSync(join(home.dataDir, 'running.json'), JSON.stringify({ [builder.id]: { botId: builder.id, shared: false, at: 1 } }))
    const restarted = await computer({ dataDir: home.dataDir })
    const history = restarted.ctx.chats.history(builder.id)
    expect(history).toHaveLength(2)
    expect(history[1]).toMatchObject({ role: 'assistant', partial: true })
    expect(history[1]?.content).toMatch(/Stopped before the answer finished/)
    // Only once.
    expect(restarted.ctx.chats.recover()).toBe(0)
  })
})
