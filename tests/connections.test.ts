import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Bot, ConnectionView } from '../src/shared/contract'
import { Connections } from '../src/main/core/connections'
import type { RuntimeChunk } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { type SecretBox, Secrets } from '../src/main/core/secrets'
import * as free from '../src/main/plugins/runtime-free'
import type { FreeProvider } from '../src/main/plugins/runtime-free/catalog'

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
async function fakeProvider(options: { key?: string; models: string[]; reply?: string; status?: number }): Promise<string> {
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const authorized = options.key === undefined || request.headers.authorization === `Bearer ${options.key}`
    if (!authorized) {
      response.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'Invalid API Key' } }))
      return
    }
    if (request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: options.models.map(id => ({ id })) }))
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
    expect(chunks[0]).toEqual({ type: 'status', text: 'Thinking…' })
    expect(chunks.filter(chunk => chunk.type === 'text').map(chunk => chunk.type === 'text' ? chunk.delta : '').join('')).toBe('free answer ')
    await ctx.fiber.dispose()
  })

  it('moves to the next provider when one is busy, and says so', async () => {
    const busy = await fakeProvider({ key: 'k1', models: ['good-model'], status: 429 })
    const spare = await fakeProvider({ models: ['good-model'], reply: 'from spare' })
    const ctx = await core([provider('busy', busy, true), provider('spare', spare, false)])
    await ctx.connections.connect('busy', 'k1')
    await ctx.connections.connect('spare')

    const chunks = await answer(ctx, 'busy/good-model')
    expect(chunks).toContainEqual({ type: 'status', text: 'BUSY is busy right now. Trying SPARE…' })
    expect(chunks.at(-1)).toEqual({ type: 'text', delta: 'spare ' })
    await ctx.fiber.dispose()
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
