import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CoreEvent } from '../src/shared/contract'
import { Bots } from '../src/main/core/bots'
import { Orgs } from '../src/main/core/orgs'
import { Chats } from '../src/main/core/chats'
import type { BotRuntime } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'

let dataDir: string
let ctx: Context

async function boot(): Promise<Context> {
  const root = new Context()
  await root.plugin(Runtimes)
  await root.plugin(Orgs, { dataDir })
  await root.plugin(Bots, { dataDir })
  await root.plugin(Chats, { dataDir })
  return root
}

function echoRuntime(delayMs = 0): BotRuntime {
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

function collect(root: Context): CoreEvent[] {
  const events: CoreEvent[] = []
  root.on('turn/event', event => {
    events.push(event)
  })
  return events
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5))
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-runtime-'))
  ctx = await boot()
})

afterEach(async () => {
  await ctx.fiber.dispose()
  rmSync(dataDir, { recursive: true, force: true })
})

describe('bots', () => {
  it('starts with Sparky on the built-in model and keeps changes across restarts', async () => {
    const [sparky] = ctx.bots.list()
    expect(sparky?.name).toBe('Sparky')
    expect(sparky?.runtime).toBe('builtin')

    const writer = ctx.bots.create({ name: '  Writer ', role: ' marketing ', runtime: 'echo', model: '', instructions: 'Write.' })
    expect(writer.name).toBe('Writer')
    expect(writer.role).toBe('marketing')
    ctx.bots.update(writer.id, { name: 'Editor' })

    await ctx.fiber.dispose()
    ctx = await boot()
    expect(ctx.bots.list().map(bot => bot.name)).toEqual(['Sparky', 'Editor'])
  })

  it('gives bots saved before roles existed a role, so none is lost', async () => {
    await ctx.fiber.dispose()
    writeFileSync(join(dataDir, 'bots.json'), JSON.stringify([
      { id: 'a', name: 'Sparky', hue: 24, runtime: 'ollama', model: '', instructions: '', createdAt: 1 },
      { id: 'b', name: 'Researcher', hue: 205, runtime: 'ollama', model: '', instructions: '', createdAt: 2 },
    ]))
    ctx = await boot()
    expect(ctx.bots.list().map(bot => [bot.name, bot.role])).toEqual([['Sparky', 'assistant'], ['Researcher', '']])
  })

  it('refuses a bot without a name', () => {
    expect(() => ctx.bots.create({ name: ' ', role: '', runtime: 'echo', model: '', instructions: '' })).toThrow('An agent needs a name.')
  })
})

describe('turns', () => {
  it('streams the runtime answer, names the source and stores both messages', async () => {
    const dispose = ctx.effect(() => ctx.runtimes.add(echoRuntime()))
    const bot = ctx.bots.create({ name: 'Echo', role: '', runtime: 'echo', model: '', instructions: '' })
    const events = collect(ctx)

    ctx.chats.send(bot.id, 'hello')
    await until(() => events.some(event => event.type === 'turn/done'))

    expect(events[0]).toMatchObject({ type: 'turn/start', source: 'Echo · echo-1' })
    expect(events.filter(event => event.type === 'turn/text').map(event => event.type === 'turn/text' ? event.delta : '').join('')).toBe('you said hello ')
    expect(ctx.chats.history(bot.id).map(message => message.role)).toEqual(['user', 'assistant'])
    await dispose()
  })

  it('reports a missing runtime instead of failing silently', async () => {
    const bot = ctx.bots.create({ name: 'Orphan', role: '', runtime: 'gone', model: '', instructions: '' })
    const events = collect(ctx)
    ctx.chats.send(bot.id, 'hello')
    await until(() => events.length > 0)
    expect(events[0]?.type).toBe('turn/error')
  })

  it('stops a running turn and keeps the partial answer marked as stopped', async () => {
    ctx.effect(() => ctx.runtimes.add(echoRuntime(20)))
    const bot = ctx.bots.create({ name: 'Slow', role: '', runtime: 'echo', model: '', instructions: '' })
    const events = collect(ctx)
    ctx.chats.send(bot.id, 'a long message here')
    await until(() => events.some(event => event.type === 'turn/text'))
    ctx.chats.stop(bot.id)
    await until(() => events.some(event => event.type === 'turn/done' || event.type === 'turn/error'))
    const done = events.find(event => event.type === 'turn/done')
    expect(done?.type === 'turn/done' && done.message.partial).toBe(true)
  })

  it('removes a runtime when its plugin effect is disposed', async () => {
    const dispose = ctx.effect(() => ctx.runtimes.add(echoRuntime()))
    expect(ctx.runtimes.get('echo')).toBeDefined()
    await dispose()
    expect(ctx.runtimes.get('echo')).toBeUndefined()
  })
})
