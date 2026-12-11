import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { BotDraft, CoreEvent } from '../src/shared/contract'
import { Bots } from '../src/main/core/bots'
import { Orgs } from '../src/main/core/orgs'
import { Chats, NOBODY_HERE } from '../src/main/core/chats'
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
    expect(sparky?.profileVersion).toBe(1)

    const writer = ctx.bots.create({ name: '  Writer ', role: ' marketing ', runtime: 'echo', model: '', instructions: 'Write.' })
    expect(writer.name).toBe('Writer')
    expect(writer.role).toBe('marketing')
    ctx.bots.update(writer.id, { name: 'Editor' })

    await ctx.fiber.dispose()
    ctx = await boot()
    expect(ctx.bots.list().map(bot => [bot.name, bot.profileVersion])).toEqual([['Sparky', 1], ['Editor', 2]])
  })

  it('gives bots saved before roles existed a role, so none is lost', async () => {
    await ctx.fiber.dispose()
    writeFileSync(join(dataDir, 'bots.json'), JSON.stringify([
      { id: 'a', name: 'Sparky', hue: 24, runtime: 'ollama', model: '', instructions: '', createdAt: 1 },
      { id: 'b', name: 'Researcher', hue: 205, runtime: 'ollama', model: '', instructions: '', createdAt: 2 },
    ]))
    ctx = await boot()
    expect(ctx.bots.list().map(bot => [bot.name, bot.role, bot.profileVersion]))
      .toEqual([['Sparky', 'assistant', 1], ['Researcher', '', 1]])
    expect(JSON.parse(readFileSync(join(dataDir, 'bots.json'), 'utf8')).map((bot: { profileVersion: number }) => bot.profileVersion))
      .toEqual([1, 1])
  })

  it('writes a missing version without changing an otherwise current profile', async () => {
    const { profileVersion: _version, ...stored } = ctx.bots.create({
      name: 'Writer', role: 'builder', runtime: 'echo', model: '', instructions: 'Write.',
    })
    await ctx.fiber.dispose()
    const file = join(dataDir, 'bots.json')
    writeFileSync(file, JSON.stringify([stored]))
    ctx = await boot()
    expect(ctx.bots.get(stored.id)).toEqual({ ...stored, profileVersion: 1 })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([{ ...stored, profileVersion: 1 }])
  })

  it('versions effective definition edits and starts copies at version one', () => {
    const bot = ctx.bots.create({ name: 'Writer', role: 'builder', runtime: 'echo', model: '', instructions: 'Write.' })
    const { id: orgId } = ctx.orgs.create('Other business')
    const edits: Partial<BotDraft>[] = [
      { name: 'Editor' }, { role: 'reviewer' }, { runtime: 'codex' }, { model: 'model-a' },
      { effort: 'high' }, { codexAutoEffort: false }, { instructions: 'Review.' },
      { dailyTokens: 10_000 }, { orgId },
    ]
    for (const [index, edit] of edits.entries()) {
      expect(ctx.bots.update(bot.id, edit).profileVersion).toBe(index + 2)
    }
    const version = edits.length + 1
    expect(ctx.bots.update(bot.id, { instructions: '  Review. ', avatar: 2, dailyTokens: 10_000.8 }).profileVersion).toBe(version)
    const current = ctx.bots.get(bot.id)!
    ctx.bots.observe(current, { model: 'reported-model', modelSource: 'reported' })
    ctx.bots.observeCommand(bot.id, 'ran')
    expect(ctx.bots.get(bot.id)).toMatchObject({ profileVersion: version, commandOutcome: 'ran' })
    const [copy] = ctx.bots.copy(bot.id, ['Second editor'])
    expect(copy).toMatchObject({ profileVersion: 1, instructions: 'Review.', orgId })
    expect(copy?.id).not.toBe(bot.id)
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

describe('an approval nobody can answer', () => {
  /** A runtime whose agent asks before it uses a tool, and then says what it was told. */
  function askingRuntime(): BotRuntime & { answered: Array<[boolean, string | undefined]> } {
    const answered: Array<[boolean, string | undefined]> = []
    return {
      id: 'asker',
      answered,
      status: async () => ({ id: 'asker', label: 'Asker', where: 'In the test', local: true, state: 'ready', detail: 'Ready.', models: ['ask-1'], defaultModel: 'ask-1', actions: [] }),
      async *chat() {
        let settle = (): void => undefined
        const done = new Promise<void>(resolve => { settle = resolve })
        yield { type: 'approval', approval: { id: 'ask-1', tool: 'bash', reason: 'run a command', state: 'asking' }, answer: (allow, why) => { answered.push([allow, why]); settle() } }
        await done
        yield { type: 'approval', approval: { id: 'ask-1', tool: 'bash', reason: 'run a command', state: answered[0]?.[0] === true ? 'allowed' : 'refused' } }
        yield { type: 'text', delta: answered[0]?.[0] === true ? 'ran it' : 'went on without it' }
      },
    }
  }

  /** A chat service that waits this long for someone to appear, with a turn that asks. */
  async function asking(unwatchedMs: number): Promise<{ root: Context; runtime: ReturnType<typeof askingRuntime>; events: CoreEvent[]; botId: string }> {
    await ctx.fiber.dispose()
    const root = new Context()
    await root.plugin(Runtimes)
    await root.plugin(Orgs, { dataDir })
    await root.plugin(Bots, { dataDir })
    await root.plugin(Chats, { dataDir, unwatchedMs })
    ctx = root
    const runtime = askingRuntime()
    root.effect(() => root.runtimes.add(runtime))
    const bot = root.bots.create({ name: 'Asker', role: '', runtime: 'asker', model: '', instructions: '' })
    return { root, runtime, events: collect(root), botId: bot.id }
  }
  const statuses = (events: CoreEvent[]): string[] => events.flatMap(event => (event.type === 'turn/status' ? [event.text] : []))

  it('is refused with the reason, said to the model and in the chat, once nobody appeared in the time it waits', async () => {
    const { root, runtime, events, botId } = await asking(40)
    root.chats.watching(() => false)
    root.chats.send(botId, 'do it')
    await until(() => events.some(event => event.type === 'turn/done'))
    expect(runtime.answered).toEqual([[false, NOBODY_HERE]])
    expect(statuses(events)).toContain(NOBODY_HERE)
    expect(root.chats.history(botId).at(-1)?.content).toBe('went on without it')
  })

  it('waits for the person where someone could answer: the window, or a device that may act', async () => {
    const { root, runtime, events, botId } = await asking(40)
    root.chats.watching(() => false)
    root.chats.watching(() => true)
    root.chats.send(botId, 'do it')
    await until(() => events.some(event => event.type === 'turn/approval'))
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(runtime.answered).toEqual([])
    root.chats.answer('ask-1', true)
    await until(() => events.some(event => event.type === 'turn/done'))
    expect(runtime.answered).toEqual([[true, undefined]])
    expect(statuses(events)).not.toContain(NOBODY_HERE)
  })

  it('keeps waiting for the person who was there when it was asked, though they step away after', async () => {
    const { root, runtime, events, botId } = await asking(40)
    let here = true
    root.chats.watching(() => here)
    root.chats.send(botId, 'do it')
    await until(() => events.some(event => event.type === 'turn/approval'))
    // The phone's screen sleeps a moment later: the approval it was shown is still theirs to answer.
    here = false
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(runtime.answered).toEqual([])
    root.chats.answer('ask-1', true)
    await until(() => events.some(event => event.type === 'turn/done'))
  })

  it('waits as it always did where nobody ever said who could answer', async () => {
    const { root, runtime, events, botId } = await asking(40)
    root.chats.send(botId, 'do it')
    await until(() => events.some(event => event.type === 'turn/approval'))
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(runtime.answered).toEqual([])
    root.chats.answer('ask-1', false)
    await until(() => events.some(event => event.type === 'turn/done'))
    expect(runtime.answered).toEqual([[false, undefined]])
  })

  it('is left to the person who appears before the wait ends, and to an answer already given', async () => {
    const appears = await asking(120)
    let here = false
    appears.root.chats.watching(() => here)
    appears.root.chats.send(appears.botId, 'do it')
    await until(() => appears.events.some(event => event.type === 'turn/approval'))
    here = true
    await new Promise(resolve => setTimeout(resolve, 250))
    expect(appears.runtime.answered).toEqual([])
    appears.root.chats.answer('ask-1', true)
    await until(() => appears.events.some(event => event.type === 'turn/done'))

    const answered = await asking(120)
    const stop = answered.root.chats.watching(() => false)
    answered.root.chats.send(answered.botId, 'do it')
    await until(() => answered.events.some(event => event.type === 'turn/approval'))
    answered.root.chats.answer('ask-1', false)
    await new Promise(resolve => setTimeout(resolve, 250))
    expect(answered.runtime.answered).toEqual([[false, undefined]])
    expect(statuses(answered.events)).not.toContain(NOBODY_HERE)
    // Taken back, a watcher says nothing any more.
    stop()
  })
})
