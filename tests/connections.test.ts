import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Bot, ConnectionView } from '../src/shared/contract'
import { isTrustedRoute, modelRouteClass } from '../src/shared/model-choice'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Connections } from '../src/main/core/connections'
import { Orgs } from '../src/main/core/orgs'
import type { RuntimeChunk } from '../src/main/core/runtime'
import { Runtimes, setTrustedRoute } from '../src/main/core/runtimes'
import { type SecretBox, Secrets } from '../src/main/core/secrets'
import * as free from '../src/main/plugins/runtime-free'
import { answersInText, FREE_PROVIDERS, type FreeProvider, windowOf, zeroPrice } from '../src/main/plugins/runtime-free/catalog'

let dir: string
const servers: Server[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'perkos-agent-connections-'))
})

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise(resolve => server.close(resolve))))
  rmSync(dir, { recursive: true, force: true })
})

/** Reversible stand-in for the system keychain, so tests can see that nothing is stored in clear. */
const box: SecretBox = {
  available: async () => true,
  encrypt: async plain => Buffer.from(`sealed:${[...plain].reverse().join('')}`),
  decrypt: async data => [...data.toString().slice('sealed:'.length)].reverse().join(''),
}

/** An OpenAI-compatible provider on localhost. `key` undefined means keyless. */
async function fakeProvider(options: { key?: string; models: string[]; reply?: string; status?: number; entries?: Array<Record<string, unknown>> }): Promise<string> {
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const authorized = options.key === undefined || request.headers.authorization === `Bearer ${options.key}`
    if (!authorized) {
      response.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'Invalid API Key' } }))
      return
    }
    if (request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: options.entries ?? options.models.map(id => ({ id })) }))
      return
    }
    if (options.status !== undefined) {
      response.writeHead(options.status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'Rate limit reached' } }))
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: 'hmm' } }] })}\n\n`)
    for (const word of (options.reply ?? 'hello there').split(' ')) {
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `${word} ` } }] })}\n\n`)
    }
    response.end('data: [DONE]\n\n')
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
}

const provider = (id: string, baseUrl: string, keyed: boolean): FreeProvider => ({
  id,
  label: id.toUpperCase(),
  summary: `${id} models.`,
  baseUrl,
  prefer: ['good-model'],
  ...(keyed ? { keyUrl: `https://${id}.example/keys` } : {}),
})

async function core(providers: FreeProvider[]): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Secrets, { dataDir: dir, box })
  await ctx.plugin(Connections, { dataDir: dir })
  await ctx.plugin(free, { providers })
  return ctx
}

const bot: Bot = { id: 'b1', name: 'Scout', role: 'researcher', runtime: 'free', model: '', instructions: 'Be brief.', createdAt: 0 }

async function answer(ctx: Context, model: string): Promise<RuntimeChunk[]> {
  const chunks: RuntimeChunk[] = []
  const runtime = ctx.runtimes.get('free')
  for await (const chunk of runtime?.chat({ bot, model, messages: [{ role: 'user', content: 'hi', at: 0 }], signal: new AbortController().signal }) ?? []) chunks.push(chunk)
  return chunks
}

describe('connections', () => {
  it('keeps a key only after the provider accepts it, encrypted, and never shows it', async () => {
    const groq = await fakeProvider({ key: 'gsk_right', models: ['good-model', 'whisper-large-v3', 'other-model'] })
    const ctx = await core([provider('groq', groq, true)])
    const seen: ConnectionView[][] = []
    ctx.on('connections/changed', views => {
      seen.push(views)
    })

    await expect(ctx.connections.connect('groq', '  ')).rejects.toThrow('Paste your GROQ key first.')
    await expect(ctx.connections.connect('groq', 'gsk_wrong')).rejects.toThrow('GROQ did not accept that key.')
    expect(await ctx.secrets.get('connection/groq')).toBeUndefined()

    const view = await ctx.connections.connect('groq', ' gsk_right ')
    expect(view).toMatchObject({ state: 'on', method: 'key', models: ['good-model', 'other-model'] })
    expect(await ctx.secrets.get('connection/groq')).toBe('gsk_right')
    expect(readFileSync(join(dir, 'secrets.json'), 'utf8')).not.toContain('gsk_right')
    expect(readFileSync(join(dir, 'connections.json'), 'utf8')).not.toContain('gsk_right')
    expect(JSON.stringify(seen)).not.toContain('gsk_right')

    const status = await ctx.runtimes.get('free')?.status()
    expect(status).toMatchObject({ state: 'ready', local: false, defaultModel: 'groq/good-model' })

    ctx.connections.disconnect('groq')
    expect(await ctx.secrets.get('connection/groq')).toBeUndefined()
    expect((await ctx.runtimes.get('free')?.status())?.state).toBe('needs-setup')
    await ctx.fiber.dispose()
  })

  it('connects a keyless provider with one call and streams its answer', async () => {
    const kilo = await fakeProvider({ models: ['good-model'], reply: 'free answer' })
    const ctx = await core([provider('kilo', kilo, false)])
    expect((await ctx.connections.connect('kilo')).state).toBe('on')

    const chunks = await answer(ctx, 'kilo/good-model')
    expect(chunks.slice(0, 3)).toEqual([
      { type: 'route', route: 'free-kilo', routeClass: 'free' },
      { type: 'status', text: 'Thinking…' },
      { type: 'identity', identity: { model: 'good-model', modelSource: 'flag' } },
    ])
    expect(chunks.filter(chunk => chunk.type === 'text').map(chunk => chunk.type === 'text' ? chunk.delta : '').join('')).toBe('free answer ')
    await ctx.fiber.dispose()
  })

  it.each(['paid-api', 'free'])('reports a fallback within %s when busy', async routeClass => {
    const keyed = routeClass === 'paid-api'
    const busy = await fakeProvider({ key: keyed ? 'k1' : undefined, models: ['good-model'], status: 429 })
    const spare = await fakeProvider({ key: keyed ? 'k2' : undefined, models: ['good-model'], reply: 'from spare' })
    const ctx = await core([provider('busy', busy, keyed), { ...provider('spare', spare, keyed), anonymousKey: 'anonymous' }])
    try {
      await ctx.connections.connect('busy', keyed ? 'k1' : undefined)
      await ctx.connections.connect('spare', keyed ? 'k2' : undefined)

      const chunks = await answer(ctx, 'busy/good-model')
      expect(chunks).toContainEqual({ type: 'status', text: 'BUSY is busy right now. Trying SPARE…' })
      expect(chunks.filter(chunk => chunk.type === 'route')).toEqual([
        { type: 'route', route: 'free-busy', routeClass },
        { type: 'route', route: 'free-spare', routeClass },
      ])
      expect(chunks.at(-1)).toEqual({ type: 'text', delta: 'spare ' })
      await expect(ctx.runtimes.get('free')?.route?.('busy/good-model')).resolves.toMatchObject({
        id: 'free-spare', routeClass,
      })
    } finally { await ctx.fiber.dispose() }
  })

  it('never sends a keyed model’s chat to a keyless provider after failure or disconnection', async () => {
    const busy = await fakeProvider({ key: 'k1', models: ['good-model'], status: 429 })
    const keyless = await fakeProvider({ models: ['good-model'] })
    const ctx = await core([provider('busy', busy, true), provider('keyless', keyless, false)])
    try {
      await ctx.connections.connect('busy', 'k1')
      await ctx.connections.connect('keyless')

      await expect(answer(ctx, '')).rejects.toThrow('No free provider could answer. BUSY is busy right now.')
      await expect(answer(ctx, 'busy/good-model')).rejects.toThrow('No free provider could answer. BUSY is busy right now.')
      ctx.connections.disconnect('busy')
      await expect(answer(ctx, 'busy/good-model')).rejects.toThrow('No eligible provider can answer on the Paid API route.')
    } finally { await ctx.fiber.dispose() }
  })

  it('keeps a trusted Free provider model away from Paid API after failure or disconnection', async () => {
    const busy = await fakeProvider({ models: ['good-model'], status: 429 })
    const keyed = await fakeProvider({ key: 'k1', models: ['good-model'] })
    const ctx = await core([provider('busy', busy, false), provider('keyed', keyed, true)])
    try {
      await ctx.connections.connect('busy')
      await ctx.connections.connect('keyed', 'k1')
      const model = 'busy/good-model'
      const trusted = setTrustedRoute(dir, 'free', true)
      const status = await ctx.runtimes.get('free')?.status()
      expect(isTrustedRoute(modelRouteClass(status, model), trusted)).toBe(true)
      expect(isTrustedRoute(modelRouteClass(status, 'keyed/good-model'), trusted)).toBe(false)

      await expect(answer(ctx, model)).rejects.toThrow('No free provider could answer. BUSY is busy right now.')
      ctx.connections.disconnect('busy')
      await expect(answer(ctx, model)).rejects.toThrow('No eligible provider can answer on the Free provider route.')
    } finally { await ctx.fiber.dispose() }
  })

  it('reports a resting runtime when its only provider is rate limited', async () => {
    const busy = await fakeProvider({ models: ['good-model'], status: 429 })
    const ctx = await core([provider('busy', busy, false)])
    try {
      await ctx.connections.connect('busy')
      await expect(answer(ctx, 'busy/good-model')).rejects.toThrow('BUSY is busy right now.')
      expect(await ctx.runtimes.get('free')?.status()).toMatchObject({
        state: 'busy', cooling: [{ label: 'BUSY', reason: 'busy (rate limited)' }],
      })
    } finally { await ctx.fiber.dispose() }
  })

  it('picks an explicit Kilo model and streams its answer while Groq is resting', async () => {
    const groq = await fakeProvider({ key: 'k1', models: ['good-model'], status: 429 })
    const kilo = await fakeProvider({ models: ['good-model'], reply: 'Kilo is ready' })
    const ctx = await core([provider('groq', groq, true), provider('kilo', kilo, false)])
    try {
      await ctx.plugin(Orgs, { dataDir: dir })
      await ctx.plugin(Bots, { dataDir: dir })
      await ctx.plugin(Chats, { dataDir: dir })
      await ctx.connections.connect('groq', 'k1')
      await ctx.connections.connect('kilo')
      await expect(answer(ctx, 'groq/good-model')).rejects.toThrow('GROQ is busy right now.')

      const agent = { ...bot, model: 'kilo/good-model' }
      const picked = await ctx.chats.pick(agent)
      expect(picked).toMatchObject({
        model: agent.model,
        status: {
          state: 'ready', routeClass: 'paid-api', defaultModel: 'groq/good-model',
          cooling: [{ label: 'GROQ', reason: 'busy (rate limited)' }],
        },
      })
      if ('error' in picked) throw new Error(picked.error)
      let reply = ''
      for await (const chunk of picked.runtime.chat({
        bot: agent, model: picked.model, messages: [{ role: 'user', content: 'hi', at: 0 }], signal: new AbortController().signal,
      })) {
        if (chunk.type === 'text') reply += chunk.delta
      }
      expect(reply.trim()).toBe('Kilo is ready')
    } finally { await ctx.fiber.dispose() }
  })

  it('stops using a provider that starts refusing its key', async () => {
    const revoked = await fakeProvider({ key: 'k1', models: ['good-model'] })
    const ctx = await core([provider('revoked', revoked, true)])
    await ctx.connections.connect('revoked', 'k1')
    await ctx.secrets.set('connection/revoked', 'k-old')

    await expect(answer(ctx, 'revoked/good-model')).rejects.toThrow('No free provider could answer. REVOKED refused the key.')
    expect(ctx.connections.views()[0]).toMatchObject({ state: 'error', detail: 'REVOKED stopped accepting the key. Connect it again with a new key.' })
    expect((await ctx.runtimes.get('free')?.status())?.state).toBe('needs-setup')
    await ctx.fiber.dispose()
  })

  it('removes its providers and runtime when the plugin unloads, and keeps the connection', async () => {
    const kilo = await fakeProvider({ models: ['good-model'] })
    const ctx = new Context()
    await ctx.plugin(Runtimes)
    await ctx.plugin(Secrets, { dataDir: dir, box })
    await ctx.plugin(Connections, { dataDir: dir })
    const fiber = await ctx.plugin(free, { providers: [provider('kilo', kilo, false)] })
    await ctx.connections.connect('kilo')
    expect(ctx.runtimes.get('free')).toBeDefined()

    await fiber.dispose()
    expect(ctx.runtimes.get('free')).toBeUndefined()
    expect(ctx.connections.views()).toEqual([])
    expect(readFileSync(join(dir, 'connections.json'), 'utf8')).toContain('kilo')
    await ctx.fiber.dispose()
  })

  it('refuses to keep a key on a computer with no keychain', async () => {
    const groq = await fakeProvider({ key: 'gsk_right', models: ['good-model'] })
    const ctx = new Context()
    await ctx.plugin(Runtimes)
    await ctx.plugin(Secrets, { dataDir: dir, box: { ...box, available: async () => false } })
    await ctx.plugin(Connections, { dataDir: dir })
    await ctx.plugin(free, { providers: [provider('groq', groq, true)] })
    await expect(ctx.connections.connect('groq', 'gsk_right')).rejects.toThrow('no system keychain')
    expect(ctx.connections.views()[0]?.state).toBe('off')
    await ctx.fiber.dispose()
  })

  it('asks connected providers again at start, and reports one that no longer answers without dropping it', async () => {
    const kilo = await fakeProvider({ models: ['good-model'] })
    const groq = await fakeProvider({ key: 'gsk_right', models: ['good-model'] })
    const ctx = await core([provider('kilo', kilo, false), provider('groq', groq, true)])
    await ctx.connections.connect('kilo')
    await ctx.connections.connect('groq', 'gsk_right')
    await ctx.secrets.set('connection/groq', 'gsk_revoked')
    expect(await ctx.connections.recheck()).toEqual([
      { label: 'KILO', ok: true },
      { label: 'GROQ', ok: false, reason: 'GROQ did not accept that key. Copy it again from GROQ and paste it here.' },
    ])
    expect(ctx.connections.views().map(view => view.state)).toEqual(['on', 'on'])
    await ctx.fiber.dispose()
  })
})

describe('free models as each provider describes them', () => {
  const text = { output_modalities: ['text'] }
  const entries = [
    { id: 'lab/small:free', context_length: 65536, pricing: { prompt: '0', completion: '0' }, architecture: text },
    { id: 'lab/huge:free', context_length: 1048576, pricing: { prompt: '0', completion: '0' }, architecture: text },
    // Free by its price, with no suffix to say so.
    { id: 'router/free-pick', context_length: 200000, pricing: { prompt: '0', completion: '0' }, architecture: text },
    // Free, but it answers with music: not a chat model.
    { id: 'lab/music-preview', pricing: { prompt: '0', completion: '0' }, architecture: { output_modalities: ['text', 'audio'] } },
    { id: 'lab/paid', context_length: 400000, pricing: { prompt: '0.000003', completion: '0.000015' }, architecture: text },
    // Marked free by the provider itself, and it gives no window.
    { id: 'lab/flagged', isFree: true, pricing: { prompt: '0.000001', completion: '0.000001' } },
  ]
  const priced = (id: string, baseUrl: string): FreeProvider => ({ ...provider(id, baseUrl, false), anonymousKey: 'anonymous', freeOnly: (model, entry) => model.endsWith(':free') || zeroPrice(entry) || (entry as { isFree?: boolean }).isFree === true })

  it('reads a price, a text-only answer and a window from the entry, whatever the provider calls them', () => {
    expect(zeroPrice({ pricing: { prompt: '0', completion: '0' } })).toBe(true)
    expect(zeroPrice({ pricing: { prompt: 0, completion: 0 } })).toBe(true)
    expect(zeroPrice({ pricing: { prompt: '0', completion: '0.00001' } })).toBe(false)
    expect(zeroPrice({ pricing: { prompt: '', completion: '' } })).toBe(false)
    expect(zeroPrice({ id: 'no-prices' })).toBe(false)
    expect(answersInText({ architecture: { output_modalities: ['text', 'audio'] } })).toBe(false)
    expect(answersInText({ id: 'says-nothing' })).toBe(true)
    expect([{ context_length: 262144 }, { context_window: 131072 }, { max_context_length: 32768 }, { top_provider: { context_length: 8192 } }, { inputTokenLimit: 1048576 }, { limit: { context: 200000 } }, { context_length: '9' }, {}].map(windowOf))
      .toEqual([262144, 131072, 32768, 8192, 1048576, 200000, undefined, undefined])
    // The two shipped providers that list paid models too tell free ones by the provider's own data.
    const byId = new Map(FREE_PROVIDERS.map(each => [each.id, each]))
    expect(byId.get('openrouter')?.freeOnly?.('router/free-pick', entries[2])).toBe(true)
    expect(byId.get('openrouter')?.freeOnly?.('lab/paid', entries[4])).toBe(false)
    expect(byId.get('kilo')?.freeOnly?.('lab/flagged', entries[5])).toBe(true)
    expect(byId.get('kilo')?.freeOnly?.('lab/paid', entries[4])).toBe(false)
  })

  it('lists the free chat models and gives the agent engine each one\'s own window', async () => {
    const url = await fakeProvider({ models: [], entries })
    const ctx = await core([priced('lab', url)])
    const view = await ctx.connections.connect('lab')
    expect(view.models).toEqual(['lab/small:free', 'lab/huge:free', 'router/free-pick', 'lab/flagged'])
    const runtime = ctx.runtimes.get('free')!
    expect((await runtime.route!('lab/lab/small:free')).contextWindow).toBe(65536)
    expect((await runtime.route!('lab/lab/huge:free')).contextWindow).toBe(1048576)
    expect((await runtime.route!('lab/router/free-pick')).contextWindow).toBe(200000)
    // A provider that says nothing about a model's window leaves the default.
    expect((await runtime.route!('lab/lab/flagged')).contextWindow).toBe(free.UNKNOWN_WINDOW)
    await ctx.fiber.dispose()
  })
})


it('exposes provider-reported effort on the real engine route and model catalog', async () => {
  const base = await fakeProvider({ models: [], entries: [
    { id: 'thinking:free', context_length: 32000, reasoning: { supported_efforts: ['high', 'low'] } },
    { id: 'plain:free', context_length: 16000 },
  ] })
  const ctx = await core([{ ...provider('openrouter', base, true), prefer: ['thinking:free'] }])
  try {
    await ctx.connections.connect('openrouter', 'key')
    const runtime = ctx.runtimes.get('free')!
    expect(await runtime.route!('openrouter/thinking:free')).toMatchObject({ model: 'thinking:free', effortLevels: ['low', 'high'] })
    expect(await runtime.route!('openrouter/plain:free')).toMatchObject({ effortLevels: undefined })
    expect((await runtime.status()).modelCatalog).toEqual([
      expect.objectContaining({ slug: 'openrouter/thinking:free', effortLevels: ['low', 'high'] }),
      expect.objectContaining({ slug: 'openrouter/plain:free', effortLevels: undefined }),
    ])
  } finally { await ctx.fiber.dispose() }
})
