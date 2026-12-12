import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Context as CordisContext, Context, Service } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CoreEvent, RouteClass, ToolView } from '../src/shared/contract'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Engine, type EngineTurn } from '../src/main/core/engine'
import { Knowledge } from '../src/main/core/knowledge'
import { PerkOSAgentEngine } from '../src/main/engine/agent-engine'
import { linkedHandoffFileTool } from '../src/main/engine/linked-handoff-file-tool'
import { linkedHandoffScreenshotTool } from '../src/main/engine/linked-handoff-screenshot-tool'
import { Orgs } from '../src/main/core/orgs'
import type { BotRuntime } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { describeTool, shortOutput, toolFailed } from '../src/main/engine/tools'

describe('describeTool', () => {
  it('shows the command, the file inside the folder, or the pattern', () => {
    expect(describeTool('bash', JSON.stringify({ command: 'npm test\nnpm run build' }), '/work')).toBe('$ npm test')
    expect(describeTool('edit', JSON.stringify({ file_path: '/work/src/math.js' }), '/work')).toBe('src/math.js')
    expect(describeTool('read', JSON.stringify({ file_path: '/elsewhere/notes.md' }), '/work')).toBe('/elsewhere/notes.md')
    expect(describeTool('grep', JSON.stringify({ pattern: 'TODO', path: '/work/src' }), '/work')).toBe('TODO in src')
    expect(describeTool('todo_write', '{}', '/work')).toBe('Updated the to-do list')
    expect(describeTool('mystery', 'not json', '/work')).toBe('mystery')
  })

  it('counts a failing command or a sandbox block as failed', () => {
    expect(toolFailed(true, 'PASS')).toBe(false)
    expect(toolFailed(true, '[stderr] FAIL [exit code: 1]')).toBe(true)
    expect(toolFailed(true, 'ok [exit code: 0]')).toBe(false)
    expect(toolFailed(true, 'Operation not permitted [sandbox: file access denied under workspace-write]')).toBe(true)
    expect(toolFailed(false, '')).toBe(true)
  })

  it('keeps the end of a long output', () => {
    expect(shortOutput('  short  ')).toBe('short')
    expect(shortOutput('a'.repeat(50) + 'END', 10)).toBe('…aaaaaaaEND')
  })
})

const calls: EngineTurn[] = []
const forgotten: string[] = []
const reaches: Array<[string, string]> = []

/** Stands in for the agent engine: one tool, one approval, then an answer. */
class FakeEngine extends Service {
  constructor(ctx: CordisContext) {
    super(ctx, 'engine')
  }

  serves(runtime: BotRuntime): boolean {
    return runtime.route !== undefined
  }

  async turn(turn: EngineTurn): Promise<{ outcome: { kind: 'completed' }; tools: ToolView[] }> {
    calls.push(turn)
    turn.onIdentity?.('echo-reported', 'high')
    const tool: ToolView = { id: 'call-1', name: 'bash', title: '$ node test.js', state: 'running' }
    turn.onTool(tool)
    turn.onApproval({ id: 'ask-1', tool: 'bash', reason: 'Needs the network.', state: 'asking' })
    const done: ToolView = { ...tool, state: 'done', output: 'PASS' }
    turn.onTool(done)
    turn.onText('Fixed it.')
    return { outcome: { kind: 'completed' }, tools: [done] }
  }

  answer(): void {}

  async setAccess(chatId: string, access: string): Promise<void> {
    reaches.push([chatId, access])
  }

  async forget(chatId: string): Promise<void> {
    forgotten.push(chatId)
  }
}

const toolRuntime: BotRuntime = {
  id: 'echo',
  status: async () => ({ id: 'echo', label: 'Echo', where: 'In the test', local: true, state: 'ready', detail: 'Ready.', models: ['echo-1'], defaultModel: 'echo-1', actions: [] }),
  async *chat(request) {
    yield { type: 'text', delta: `plain ${request.messages.at(-1)?.content ?? ''}` }
  },
  route: async model => ({ id: 'echo', label: 'Echo', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'test', model, contextWindow: 32768, maxTokens: 4096 }),
}

let dataDir: string
let ctx: Context

beforeEach(async () => {
  calls.length = 0
  forgotten.length = 0
  reaches.length = 0
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-engine-'))
  ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(FakeEngine)
  await ctx.plugin(Chats, { dataDir })
  ctx.runtimes.add(toolRuntime)
})

afterEach(async () => {
  await ctx.fiber.dispose()
  rmSync(dataDir, { recursive: true, force: true })
})

async function turnEvents(botId: string, text: string): Promise<CoreEvent[]> {
  const events: CoreEvent[] = []
  ctx.on('turn/event', event => {
    events.push(event)
  })
  ctx.chats.send(botId, text)
  for (let i = 0; i < 200 && !events.some(event => event.type === 'turn/done' || event.type === 'turn/error'); i++) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  return events
}

describe('chats on the agent engine', () => {
  it('resumes folder sessions only when their Global note policy still matches', async () => {
    const opens: Array<string | undefined> = []
    const closed: string[] = []
    const requests: Array<Parameters<PerkOSAgentEngine['turn']>[1]> = []
    let routeClass: RouteClass = 'local'
    const runtime: BotRuntime = {
      ...toolRuntime,
      status: async () => ({ ...await toolRuntime.status(), routeClass: 'local' }),
      route: async model => ({ ...await toolRuntime.route!(model), routeClass }),
    }
    const kernel = {
      open: async (known: string | undefined) => {
        opens.push(known)
        return { session: { id: known ?? `session-${opens.length}` }, status: 'idle' }
      },
      turn: async (_agent: unknown, request: Parameters<PerkOSAgentEngine['turn']>[1]) => {
        requests.push(request)
        const delta = request.persona.includes('violet cabinet') ? 'Folder answer derived from the note.' : 'Folder answer.'
        request.onEvent({ type: 'text', delta })
        return { kind: 'completed' }
      },
      close: async (agent: { session: { id: string } }) => { closed.push(agent.session.id) },
      dispose: async () => undefined,
    }
    const start = vi.spyOn(PerkOSAgentEngine, 'start').mockResolvedValue(kernel as never)
    const boot = async () => {
      const root = new Context()
      await root.plugin(Orgs, { dataDir })
      await root.plugin(Bots, { dataDir })
      await root.plugin(Runtimes)
      await root.plugin(Chats, { dataDir })
      await root.plugin(Engine, { dataDir })
      root.provide('projects')
      root.set('projects', { list: () => [] })
      await root.plugin(Knowledge, { dir: join(dataDir, 'knowledge') })
      root.effect(() => root.runtimes.add(runtime))
      return root
    }
    let root = await boot()
    try {
      const bot = root.bots.create({ name: 'Scout', role: 'builder', runtime: 'echo', model: '', instructions: '' })
      await root.chats.setFolder(bot.id, dataDir)
      const body = 'Quasar stores the synthetic rollback in a violet cabinet.'
      const note = root.knowledge.write('global', { title: 'Quasar rollback', body })
      root.knowledge.setPrivacy({ kind: 'note', id: note.id }, 'trusted')
      const privateBody = 'Quasar uses a synthetic amber recovery code.'
      const privateNote = root.knowledge.write('global', { title: 'Quasar recovery code', body: privateBody })
      root.knowledge.setPrivacy({ kind: 'note', id: privateNote.id }, 'private')
      root.chats.post(bot.id, bot.id, 'Legacy assistant material.')
      writeFileSync(join(dataDir, 'engine', 'conversations.json'), JSON.stringify({ [bot.id]: { folder: dataDir, sessionId: 'legacy' } }))
      const send = async (question: string) => {
        const count = root.chats.history(bot.id).length
        root.chats.send(bot.id, question)
        await vi.waitFor(() => {
          expect(root.chats.answeringIn(chatId => chatId === bot.id)).toBe(false)
          expect(root.chats.history(bot.id)).toHaveLength(count + 2)
        })
      }
      await send('First Quasar question.')
      const firstAnswer = root.chats.history(bot.id).at(-1)!
      expect(root.chats.knowledgeEvidence(bot.id, [firstAnswer.id!])).toEqual({
        [firstAnswer.id!]: [{ kind: 'match', state: 'restricted' }],
      })
      await send('Continue Quasar with the folder.')
      expect(opens).toEqual([undefined])
      expect(requests[0]?.persona).toContain(body)
      expect(requests[0]?.persona).not.toContain(privateNote.title)
      expect(requests[0]?.persona).not.toContain(privateBody)
      expect(root.chats.history(bot.id).at(-1)?.privacyNotice).toBe('1 Private note was left out: this turn uses a project folder.')
      expect(requests[0]?.text).toBe('First Quasar question.')
      expect(requests[1]?.text).toBe('Continue Quasar with the folder.')

      root.knowledge.setPrivacy({ kind: 'note', id: note.id }, 'trusted')
      await root.fiber.dispose()
      root = await boot()
      expect(root.chats.knowledgeEvidence(bot.id, [firstAnswer.id!])).toEqual({
        [firstAnswer.id!]: [{ kind: 'match', state: 'restricted' }],
      })
      await send('Continue Quasar after restart.')
      expect(opens).toEqual([undefined, 'session-1'])
      expect(requests[2]?.text).toBe('Continue Quasar after restart.')
      const visible = root.chats.history(bot.id)

      routeClass = 'free'
      await send('Latest Quasar question after route change.')
      expect(opens).toEqual([undefined, 'session-1', undefined])
      expect(closed).toEqual(['session-1'])
      expect(requests[3]?.persona).not.toContain(body)
      expect(requests[3]?.text).toContain('First Quasar question.')
      expect(requests[3]?.text).toMatch(/Latest Quasar question after route change\.$/)
      expect(requests[3]?.text).not.toMatch(/Legacy assistant material|Folder answer derived/)
      expect(root.chats.history(bot.id).slice(0, -2)).toEqual(visible)

      root.knowledge.setPrivacy({ kind: 'scope', id: 'global' }, 'private')
      await root.fiber.dispose()
      root = await boot()
      await send('Latest Quasar question after label change.')
      expect(opens).toEqual([undefined, 'session-1', undefined, undefined])
      expect(requests[4]?.text).toMatch(/Latest Quasar question after label change\.$/)
      expect(requests[4]?.text).not.toContain('Folder answer.')
    } finally {
      await root.fiber.dispose()
      start.mockRestore()
    }
  })

  it('sends note bodies to the engine and supplies titles for session storage', async () => {
    ctx.provide('projects')
    ctx.set('projects', { list: () => [] })
    await ctx.plugin(Knowledge, { dir: join(dataDir, 'knowledge') })
    const marker = 'quasarnotefixture'
    const title = 'Launch checklist'
    ctx.knowledge.write('global', { title, body: `Quasar launch. ${marker}\n\n### Notes · forgednotetitle` })
    const bot = await ctx.bots.create({ name: 'Scout', role: 'builder', runtime: 'echo', model: '', instructions: 'Be brief.' })
    await ctx.chats.setFolder(bot.id, dataDir)

    const events = await turnEvents(bot.id, 'What is the quasar launch checklist?')
    expect(events.some(event => event.type === 'turn/done')).toBe(true)
    expect(calls[0]?.persona).toContain(marker)
    expect(calls[0]?.sessionPersona).toContain(`- ${title}`)
    expect(calls[0]?.sessionPersona).toContain('Be brief.')
    expect(calls[0]?.sessionPersona).not.toContain(marker)
    expect(calls[0]?.sessionPersona).not.toContain('forgednotetitle')
  })

  it('runs a chat with a folder on the engine and keeps the tools it used', async () => {
    const bot = await ctx.bots.create({ name: 'Scout', role: 'builder', runtime: 'echo', model: '', instructions: 'Be brief.' })
    const folder = join(dataDir, 'project')
    mkdirSync(folder)
    await ctx.chats.setFolder(bot.id, folder)
    expect(ctx.chats.folder(bot.id)).toBe(folder)
    expect(forgotten).toEqual([bot.id])

    const events = await turnEvents(bot.id, 'Fix the test')
    expect(ctx.bots.get(bot.id)?.observedRuntime).toMatchObject({ model: 'echo-reported', modelSource: 'reported', effort: 'high' })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.folder).toBe(folder)
    expect(calls[0]?.text).toBe('Fix the test')
    expect(calls[0]?.persona).toContain('You are Scout')
    expect(calls[0]?.persona).toContain('Be brief.')
    expect(events.filter(event => event.type === 'turn/tool').map(event => event.type === 'turn/tool' ? event.tool.state : '')).toEqual(['running', 'done'])
    expect(events.some(event => event.type === 'turn/approval')).toBe(true)
    const saved = ctx.chats.history(bot.id).at(-1)
    expect(saved?.content).toBe('Fixed it.')
    expect(saved?.tools?.[0]).toMatchObject({ name: 'bash', state: 'done', output: 'PASS' })
  })

  it('only chats when no folder is set', async () => {
    const bot = await ctx.bots.create({ name: 'Scout', role: 'builder', runtime: 'echo', model: '', instructions: '' })
    await turnEvents(bot.id, 'hello')
    expect(calls).toHaveLength(0)
    expect(ctx.chats.history(bot.id).at(-1)?.content).toBe('plain hello')
  })

  it('refuses a folder that does not exist, and forgets the session when the chat is cleared', async () => {
    const bot = await ctx.bots.create({ name: 'Scout', role: 'builder', runtime: 'echo', model: '', instructions: '' })
    await expect(ctx.chats.setFolder(bot.id, join(dataDir, 'missing'))).rejects.toThrow('That folder does not exist.')
    await expect(ctx.chats.setFolder(bot.id, 'relative/path')).rejects.toThrow('That folder does not exist.')
    ctx.chats.clear(bot.id)
    expect(forgotten).toContain(bot.id)
  })

  it('keeps each chat\'s reach and tells the agent', async () => {
    const bot = await ctx.bots.create({ name: 'Scout', role: 'builder', runtime: 'echo', model: '', instructions: '' })
    const folder = join(dataDir, 'project')
    mkdirSync(folder)
    await ctx.chats.setFolder(bot.id, folder)
    expect(ctx.chats.access(bot.id)).toBe('ask')
    await turnEvents(bot.id, 'First')
    expect(calls[0]?.access).toBe('ask')
    expect(calls[0]?.persona).toContain('needs the person\'s approval')

    await ctx.chats.setAccess(bot.id, 'full')
    expect(ctx.chats.access(bot.id)).toBe('full')
    expect(reaches).toEqual([[bot.id, 'full']])
    await turnEvents(bot.id, 'Second')
    expect(calls[1]?.access).toBe('full')
    expect(calls[1]?.persona).toContain('full access to this computer')

    await ctx.chats.setAccess(bot.id, 'ask')
    expect(ctx.chats.access(bot.id)).toBe('ask')
  })

  it('says when the folder of a chat is gone, instead of running', async () => {
    const bot = await ctx.bots.create({ name: 'Scout', role: 'builder', runtime: 'echo', model: '', instructions: '' })
    const folder = join(dataDir, 'moved-away')
    mkdirSync(folder)
    await ctx.chats.setFolder(bot.id, folder)
    rmSync(folder, { recursive: true })
    const events = await turnEvents(bot.id, 'Go')
    const error = events.find(event => event.type === 'turn/error')
    expect(error?.type === 'turn/error' ? error.error : '').toContain('The folder moved-away is gone')
    expect(calls).toHaveLength(0)
  })
})

describe('engine turns while this computer updates', () => {
  const engines: Context[] = []
  afterEach(async () => {
    vi.restoreAllMocks()
    for (const each of engines.splice(0)) await each.fiber.dispose()
  })

  /** The real engine on a kernel that answers every turn, on a computer whose update is in the given state. */
  async function engine(updater: { updating: boolean; applying: boolean }): Promise<{ engine: Engine; turns: string[] }> {
    const turns: string[] = []
    const kernel = {
      open: async () => ({ session: { id: 'session-1' }, status: 'idle' }),
      turn: async (_agent: unknown, request: { text: string; onEvent: (event: { type: 'text'; delta: string }) => void }) => {
        turns.push(request.text)
        request.onEvent({ type: 'text', delta: 'Done.' })
        return { kind: 'completed' }
      },
      close: async () => undefined,
      dispose: async () => undefined,
    }
    vi.spyOn(PerkOSAgentEngine, 'start').mockResolvedValue(kernel as never)
    const each = new Context()
    engines.push(each)
    each.provide('nodes')
    each.set('nodes', { updater })
    await each.plugin(Engine, { dataDir })
    return { engine: each.engine, turns }
  }

  function turn(text: string): EngineTurn {
    return {
      chatId: 'chat-1', folder: dataDir, runtime: toolRuntime, model: 'echo-1', persona: 'You are Scout.', access: 'ask', text, earlier: '',
      signal: new AbortController().signal, onStatus: () => undefined, onText: () => undefined, onTool: () => undefined, onApproval: () => undefined, onUsage: () => undefined,
    }
  }

  it('an engine turn runs while an update only waits', async () => {
    const { engine: waiting, turns } = await engine({ updating: true, applying: false })
    const texts: string[] = []
    const result = await waiting.turn({ ...turn('Fix the test'), onText: delta => { texts.push(delta) } })
    expect(result.outcome).toEqual({ kind: 'completed' })
    expect(turns).toEqual(['Fix the test'])
    expect(texts).toEqual(['Done.'])
  })

  it('passes effort only to engine routes that advertise supported levels', async () => {
    const { engine: running } = await engine({ updating: false, applying: false })
    const observed = vi.fn()
    const route = await toolRuntime.route!('echo-1')
    const routed = { ...toolRuntime, route: async () => ({ ...route, effortLevels: ['low', 'high'] }) }
    await running.turn(turn('Warm up'))
    const kernel = await vi.mocked(PerkOSAgentEngine.start).mock.results.at(-1)!.value
    const capture = vi.spyOn(kernel, 'turn')
    await running.turn({ ...turn('Think'), runtime: routed, effort: 'ultra', onIdentity: observed })
    expect(capture.mock.calls[0]![1]).toMatchObject({ route: { effort: 'high' } })
    expect(observed).toHaveBeenLastCalledWith('echo-1', 'high')
    await running.turn({ ...turn('Plain'), effort: 'high', onIdentity: observed })
    expect(capture.mock.calls[1]![1]).toMatchObject({ route: { effort: undefined } })
    expect(observed).toHaveBeenLastCalledWith('echo-1', undefined)
  })

  it.each([true, false])('allows fallback only if the local route did not receive the historical summary (%s)', async sendsSummary => {
    const { engine: running } = await engine({ updating: false, applying: false })
    const route = await toolRuntime.route!('echo-1')
    const initial = { ...route, id: 'local-review', routeClass: 'local' as const }
    const fallback = { ...route, id: 'fallback-review', routeClass: 'paid-api' as const }
    const runtime = { ...toolRuntime, cool: vi.fn(), route: vi.fn(async () => fallback) }
    const summary = sendsSummary ? 'Historical Review check: failed · 2026-12-12T01:00:00.000Z · 36 ms.' : undefined
    const privateInput = vi.fn(async () => summary)
    await running.turn({ ...turn('Warm up'), route: fallback })
    const kernel: PerkOSAgentEngine = await vi.mocked(PerkOSAgentEngine.start).mock.results.at(-1)!.value
    const capture = vi.spyOn(kernel, 'turn').mockImplementationOnce(async (_agent, request) => {
      expect(await request.privateInput?.()).toBe(summary)
      return { kind: 'error', message: 'Network unavailable' }
    })

    const result = await running.turn({ ...turn('Check the booking labels.'), route: initial, runtime, privateInput })

    expect(privateInput).toHaveBeenCalledOnce()
    if (sendsSummary) {
      expect(result.outcome).toMatchObject({ kind: 'error' })
      expect(capture).toHaveBeenCalledTimes(1)
      expect(runtime.cool).not.toHaveBeenCalled()
      expect(runtime.route).not.toHaveBeenCalled()
    } else {
      expect(result.outcome).toEqual({ kind: 'completed' })
      expect(capture).toHaveBeenCalledTimes(2)
      expect(capture.mock.calls[1]![1]).toMatchObject({ route: fallback, privateInput: undefined })
    }
  })

  it.each([
    ['http://127.0.0.1:1/v1', 'local', true],
    ['http://[::1]:1/v1', 'local', true],
    ['http://localhost:1/v1', 'local', true],
    ['https://models.example.test/v1', 'local', false],
    ['http://127.example.test/v1', 'local', false],
    ['https://models.example.test/v1', 'paid-api', false],
    ['http://localhost:1/v1', undefined, false],
  ] as const)('limits the handoff tool to a local loopback route (%s, %s)', async (baseURL, routeClass, available) => {
    const { engine: running } = await engine({ updating: false, applying: false })
    const route = { ...await toolRuntime.route!('echo-1'), baseURL, routeClass }
    const read = vi.fn(async () => Buffer.from('Saved mock evidence'))
    const call = turn('Inspect the handoff')
    const handoffEvidence = { tool: linkedHandoffFileTool(read, call.signal), hasAccess: () => true }
    await running.turn({ ...turn('Warm up'), route })
    const kernel: PerkOSAgentEngine = await vi.mocked(PerkOSAgentEngine.start).mock.results.at(-1)!.value
    const capture = vi.spyOn(kernel, 'turn')

    const result = await running.turn({ ...call, route, handoffEvidence })

    expect(result.outcome).toEqual({ kind: 'completed' })
    expect(capture).toHaveBeenCalledTimes(1)
    expect(capture.mock.calls[0]![1].handoffEvidence).toBe(available ? handoffEvidence : undefined)
    expect(read).not.toHaveBeenCalled()
  })

  it('does not expose the screenshot tool to a different local model', async () => {
    const { engine: running } = await engine({ updating: false, applying: false })
    const call = turn('Inspect the handoff screenshot')
    const route = { ...await toolRuntime.route!('echo-1'), routeClass: 'local' as const, baseURL: 'http://127.0.0.1:11223/v1' }
    const inspect = vi.fn(async () => 'Visible evidence')
    const handoffEvidence = { tool: linkedHandoffScreenshotTool(inspect, call.signal), route: { id: route.id, model: 'expected-model' }, hasAccess: () => true }
    await running.turn({ ...turn('Warm up'), route })
    const kernel: PerkOSAgentEngine = await vi.mocked(PerkOSAgentEngine.start).mock.results.at(-1)!.value
    const capture = vi.spyOn(kernel, 'turn')

    const result = await running.turn({ ...call, route, handoffEvidence })

    expect(result.outcome).toEqual({ kind: 'completed' })
    expect(capture).toHaveBeenCalledTimes(1)
    expect(capture.mock.calls[0]![1].handoffEvidence).toBeUndefined()
    expect(inspect).not.toHaveBeenCalled()
  })

  it.each([true, false])('keeps the file off fallback routes (started reading: %s)', async startedReading => {
    const { engine: running } = await engine({ updating: false, applying: false })
    const route = await toolRuntime.route!('echo-1')
    const initial = { ...route, id: 'initial-local', routeClass: 'local' as const }
    const fallback = { ...route, id: 'another-local', routeClass: 'local' as const, baseURL: 'http://localhost:2/v1' }
    const runtime = { ...toolRuntime, cool: vi.fn(), route: vi.fn(async () => fallback) }
    const call = turn('Inspect the handoff')
    const handoffEvidence = { tool: linkedHandoffFileTool(async () => Buffer.from('Saved mock evidence'), call.signal), hasAccess: () => true }
    await running.turn({ ...turn('Warm up'), route: initial })
    const kernel: PerkOSAgentEngine = await vi.mocked(PerkOSAgentEngine.start).mock.results.at(-1)!.value
    const capture = vi.spyOn(kernel, 'turn').mockImplementationOnce(async (_agent, request) => {
      if (startedReading) request.onEvent({ type: 'tool-start', id: 'read-file', name: handoffEvidence.tool.name, args: '{}' })
      return { kind: 'error', message: 'Network unavailable' }
    })

    const result = await running.turn({ ...call, route: initial, runtime, handoffEvidence })

    expect(capture.mock.calls[0]![1].handoffEvidence).toBe(handoffEvidence)
    if (startedReading) {
      expect(result.outcome).toMatchObject({ kind: 'error' })
      expect(capture).toHaveBeenCalledTimes(1)
      expect(runtime.route).not.toHaveBeenCalled()
    } else {
      expect(result.outcome).toEqual({ kind: 'completed' })
      expect(capture).toHaveBeenCalledTimes(2)
      expect(capture.mock.calls[1]![1]).toMatchObject({ route: fallback, handoffEvidence: undefined })
      expect(runtime.route).toHaveBeenCalledExactlyOnceWith('echo-1', [initial.id])
    }
  })

  it('scopes preview access to a local turn and keeps its history off another model route', async () => {
    const { engine: running } = await engine({ updating: false, applying: false })
    const close = vi.fn()
    const browser = vi.fn(() => ({ act: async () => 'preview', close }))
    running.projectBrowser = browser
    const route = await toolRuntime.route!('echo-1')
    const local = { ...route, id: 'local', routeClass: 'local' as const }
    const cloud = { ...route, id: 'cloud', routeClass: 'paid-api' as const }
    const runtime = { ...toolRuntime, cool: vi.fn(), route: async () => cloud }
    await running.turn({ ...turn('Warm up'), route: cloud })
    const kernel = await vi.mocked(PerkOSAgentEngine.start).mock.results.at(-1)!.value
    const open = vi.spyOn(kernel, 'open')
    const capture = vi.spyOn(kernel, 'turn').mockResolvedValueOnce({ kind: 'error', message: 'Network unavailable' })
    await expect(running.turn({ ...turn('Open the local page'), route: local, runtime, preview: true }))
      .resolves.toMatchObject({ outcome: { kind: 'error' } })
    expect(capture).toHaveBeenCalledTimes(1)
    expect(capture.mock.calls[0]![1]).toMatchObject({ projectPreview: { name: 'project_preview' } })
    expect(browser).toHaveBeenCalledWith(dataDir)
    expect(close).toHaveBeenCalledOnce()
    await running.turn({ ...turn('Continue on cloud'), route: cloud, preview: true })
    expect(capture.mock.calls[1]![1]).toMatchObject({ projectPreview: undefined })
    expect(open.mock.calls.map(([id]) => id)).toEqual([undefined, undefined])
  })

  it('an engine turn is refused while the update is being applied', async () => {
    const { engine: applying, turns } = await engine({ updating: true, applying: true })
    await expect(applying.turn(turn('Fix the test'))).rejects.toThrow('This computer is updating. Try again after it restarts.')
    expect(turns).toHaveLength(0)
  })
})
