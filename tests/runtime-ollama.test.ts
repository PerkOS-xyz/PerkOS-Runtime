import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Knowledge } from '../src/main/core/knowledge'
import { Orgs } from '../src/main/core/orgs'
import { Runtimes } from '../src/main/core/runtimes'
import * as ollama from '../src/main/plugins/runtime-ollama'
import { ndjson } from '../src/main/plugins/runtime-ollama/ndjson'
import { modelRouteClass } from '../src/shared/model-choice'

let server: Server | undefined
let ctx: Context | undefined

afterEach(async () => {
  await ctx?.fiber.dispose()
  await new Promise(resolve => server?.close(resolve) ?? resolve(undefined))
  server = undefined
  ctx = undefined
})

type ModelMetadata = { remote_model?: string; remote_host?: string }
type ModelTag = ModelMetadata & { name: string; digest?: string }

/** A tiny stand-in for the Ollama API: tags, show and streamed chat. */
async function fakeOllama(models: Array<string | ModelTag>, contextLength = 262144,
  calls: { show: string[]; chat: Array<{ options: { num_ctx: number } }> } = { show: [], chat: [] },
  showMetadata: Record<string, ModelMetadata> = {},
): Promise<string> {
  server = createServer((request, response) => {
    if (request.url === '/api/tags') {
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ models: models.map(model => typeof model === 'string' ? { name: model } : model) }))
      return
    }
    if (request.url === '/api/show') {
      let body = ''
      request.on('data', chunk => { body += String(chunk) })
      request.on('end', () => {
        const model: string = JSON.parse(body).model
        calls.show.push(model)
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ details: { family: 'qwen3' }, model_info: { 'qwen3.context_length': contextLength }, ...showMetadata[model] }))
      })
      return
    }
    if (request.url === '/api/chat') {
      let body = ''
      request.on('data', chunk => { body += String(chunk) })
      request.on('end', () => {
        calls.chat.push(JSON.parse(body))
        const parsed = JSON.parse(body) as { model: string; messages: Array<{ role: string; content: string }>; think: boolean }
        response.write(`${JSON.stringify({ model: parsed.model, message: { role: 'assistant', content: `[${parsed.model}] ` } })}\n`)
        response.write(`${JSON.stringify({ message: { role: 'assistant', content: `${parsed.messages[0]?.role}:${parsed.think}` } })}\n`)
        response.end(`${JSON.stringify({ done: true })}\n`)
      })
      return
    }
    response.statusCode = 404
    response.end()
  })
  await new Promise<void>(resolve => server?.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server?.address() as AddressInfo).port}`
}

async function boot(baseUrl: string): Promise<Context> {
  const root = new Context()
  await root.plugin(Runtimes)
  await root.plugin(ollama, { baseUrl })
  return root
}

describe('ndjson', () => {
  it('parses lines split across chunks and a last line with no newline', async () => {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"a":1}\n{"b"'))
        controller.enqueue(encoder.encode(':2}\n\n{"c":3}'))
        controller.close()
      },
    })
    const lines: unknown[] = []
    for await (const line of ndjson(body)) lines.push(line)
    expect(lines).toEqual([{ a: 1 }, { b: 2 }, { c: 3 }])
  })
})

describe('runtime-ollama', () => {
  it('offers the recommended model when Ollama runs with none', async () => {
    ctx = await boot(await fakeOllama([]))
    const status = await ctx.runtimes.get('ollama')?.status()
    expect(status?.state).toBe('needs-setup')
    expect(status?.actions.map(action => action.id)).toEqual(['pull'])
  })

  it('is ready with installed models and prefers the recommended one', async () => {
    ctx = await boot(await fakeOllama(['llama3.2:3b', ollama.RECOMMENDED_MODEL.id]))
    const status = await ctx.runtimes.get('ollama')?.status()
    expect(status?.state).toBe('ready')
    expect(status?.defaultModel).toBe(ollama.RECOMMENDED_MODEL.id)
  })

  it('classifies the deployed model using loopback, tags, and show metadata', async () => {
    ctx = await boot(await fakeOllama([
      'local:latest',
      { name: 'listed-remote-model', remote_model: 'upstream' },
      { name: 'listed-remote-host', remote_host: 'https://synthetic.invalid' },
      'shown-remote-model',
      'shown-remote-host',
      'explicit:cloud',
    ], 8192, undefined, {
      'shown-remote-model': { remote_model: 'upstream' },
      'shown-remote-host': { remote_host: 'https://synthetic.invalid' },
    }))
    const runtime = ctx.runtimes.get('ollama')!
    const status = await runtime.status()
    expect(modelRouteClass(status)).toBe('local')
    expect(modelRouteClass(status, 'local:latest')).toBe('local')
    expect(modelRouteClass(status, 'listed-remote-model')).toBeUndefined()
    expect(modelRouteClass(status, 'shown-remote-model')).toBeUndefined()
    expect(modelRouteClass(status, 'not-listed')).toBeUndefined()
    expect(modelRouteClass(status, 'explicit:cloud')).toBeUndefined()
    await expect(runtime.route!('local')).resolves.toMatchObject({ routeClass: 'local' })
    for (const model of ['listed-remote-model', 'listed-remote-host', 'shown-remote-model', 'shown-remote-host', 'not-listed']) {
      await expect(runtime.route!(model)).resolves.toMatchObject({ routeClass: undefined })
    }
    for (const model of ['explicit:cloud', 'unlisted:cloud', 'legacy:32b-cloud']) {
      await expect(runtime.route!(model)).resolves.toMatchObject({ routeClass: undefined })
    }
  })

  it('keeps a model on a non-loopback daemon unclassified', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(url.endsWith('/api/tags')
      ? { models: [{ name: 'test:latest' }] }
      : { model_info: { 'test.context_length': 8192 } })))
    try {
      ctx = await boot('http://127.synthetic.invalid:11434')
      const runtime = ctx.runtimes.get('ollama')!
      expect(modelRouteClass(await runtime.status())).toBeUndefined()
      await expect(runtime.route!('test:latest')).resolves.toMatchObject({ routeClass: undefined })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('does not use a cloud model as the automatic fallback for a local agent', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'perkos-ollama-fallback-'))
    const root = await boot(await fakeOllama(['explicit:cloud']))
    try {
      await root.plugin(Orgs, { dataDir })
      await root.plugin(Bots, { dataDir })
      await root.plugin(Chats, { dataDir })
      const bot = root.bots.create({ name: 'Local agent', role: 'builder', runtime: 'builtin', model: '', instructions: '' })

      await expect(root.chats.pick(bot)).resolves.toHaveProperty('error')
    } finally {
      await root.fiber.dispose()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  it('drops Private notes and older derived replies if a local tag becomes remote on the same daemon', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'perkos-ollama-privacy-'))
    const model = 'test:latest'
    const tags = [{ name: model, digest: 'a'.repeat(64) }]
    const shown: Record<string, ModelMetadata> = {}
    const calls = { show: [] as string[], chat: [] as Array<{ options: { num_ctx: number }; messages: Array<{ role: string; content: string }> }> }
    const root = await boot(await fakeOllama(tags, 32768, calls, shown))
    try {
      await root.plugin(Orgs, { dataDir })
      await root.plugin(Bots, { dataDir })
      await root.plugin(Chats, { dataDir })
      root.provide('projects')
      root.set('projects', { list: () => [] })
      await root.plugin(Knowledge, { dir: join(dataDir, 'knowledge') })
      const body = 'Quasar synthetic detail for the local model.'
      const note = root.knowledge.write('global', { title: 'Quasar', body })
      root.knowledge.setPrivacy({ kind: 'note', id: note.id }, 'private')
      const bot = root.bots.create({ name: 'Scout', role: 'builder', runtime: 'ollama', model: '', instructions: '' })
      const send = async (question: string) => {
        const count = root.chats.history(bot.id).length
        root.chats.send(bot.id, question)
        await vi.waitFor(() => {
          expect(root.chats.answeringIn(chatId => chatId === bot.id)).toBe(false)
          expect(root.chats.history(bot.id)).toHaveLength(count + 2)
        })
      }

      await send('First Quasar question.')
      await send('Continue Quasar.')
      expect(calls.show).toEqual([model])
      expect(calls.chat[0]?.messages[0]?.content).toContain(body)
      expect(calls.chat[1]?.messages.some(message => message.role === 'assistant')).toBe(true)

      // A different manifest with the same tag. Only /api/show reports its upstream metadata.
      tags[0]!.digest = 'b'.repeat(64)
      shown[model] = { remote_host: 'https://synthetic.invalid' }
      await send('Latest Quasar question.')
      expect(calls.show).toEqual([model, model])
      expect(calls.chat[2]?.messages).toEqual([
        { role: 'user', content: 'First Quasar question.' },
        { role: 'user', content: 'Continue Quasar.' },
        { role: 'user', content: 'Latest Quasar question.' },
      ])
      expect(root.chats.history(bot.id).filter(message => message.role === 'assistant')).toHaveLength(3)
    } finally {
      await root.fiber.dispose()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  it('streams chat with the bot instructions as the system message and thinking off', async () => {
    ctx = await boot(await fakeOllama(['qwen3.5:4b']))
    const runtime = ctx.runtimes.get('ollama')
    const bot = { id: 'b', name: 'B', role: '', runtime: 'ollama', model: '', instructions: 'Be brief.', createdAt: 0 }
    let text = ''
    for await (const chunk of runtime?.chat({ bot, model: 'qwen3.5:4b', messages: [{ role: 'user', content: 'hi', at: 0 }], signal: new AbortController().signal }) ?? []) {
      if (chunk.type === 'text') text += chunk.delta
    }
    expect(text).toBe('[qwen3.5:4b] system:false')
  })

  it.each([8192, 262144])('discovers and caches a %i-token window and caps every chat request', async contextLength => {
    const calls = { show: [] as string[], chat: [] as Array<{ options: { num_ctx: number } }> }
    ctx = await boot(await fakeOllama(['test'], contextLength, calls))
    const runtime = ctx.runtimes.get('ollama')!
    const log = vi.spyOn(ctx.logger, 'info')
    const expected = Math.min(contextLength, 32768)
    // The route reports the window a chat really gets, so review diffs are sized for it.
    expect(await Promise.all([runtime.route?.('test').then(route => route.contextWindow), runtime.route?.('test').then(route => route.contextWindow)])).toEqual([expected, expected])
    // Two lookups at once share one request.
    expect(calls.show).toEqual(['test'])
    const bot = { id: 'b', name: 'B', role: '', runtime: 'ollama', model: '', instructions: 'Be brief.', createdAt: 0 }
    for (let turn = 0; turn < 2; turn++) {
      for await (const chunk of runtime.chat({ bot, model: 'test', messages: [{ role: 'user', content: 'hi', at: 0 }], signal: new AbortController().signal })) void chunk
    }
    // One lookup of the window, however many chats.
    expect(calls.show).toEqual(['test'])
    expect(calls.chat.map(call => call.options.num_ctx)).toEqual([expected, expected])
    expect(log).toHaveBeenCalledTimes(2)
    expect(log).toHaveBeenCalledWith(`Ollama chat model=test num_ctx=${expected}`)
    log.mockRestore()
    await runtime.route?.('another')
    expect(calls.show).toEqual(['test', 'another'])
  })

  it('caps a bounded reply and refuses a cloud model before sending its prompt', async () => {
    const calls = { show: [] as string[], chat: [] as Array<{ options: { num_ctx: number; num_predict?: number } }> }
    ctx = await boot(await fakeOllama(['test', { name: 'online', remote_host: 'https://provider.example' }], 8192, calls))
    const runtime = ctx.runtimes.get('ollama')!
    await runtime.status()
    const bot = { id: 'b', name: 'B', role: '', runtime: 'ollama', model: '', instructions: 'Be brief.', createdAt: 0 }
    const reply = async (model: string) => {
      for await (const chunk of runtime.chat({ bot, model, maxOutputTokens: 24,
        messages: [{ role: 'user', content: 'Please answer.', at: 0 }], signal: new AbortController().signal })) void chunk
    }
    await reply('test')
    await expect(reply('online')).rejects.toThrow('on-device model')
    expect(calls.chat.map(call => call.options)).toEqual([{ num_ctx: 8192, num_predict: 24 }])
  })

  it.each([8192, 262144])('rejects a small diff when the complete review exceeds model window %i', async contextLength => {
    const calls = { show: [] as string[], chat: [] as Array<{ options: { num_ctx: number } }> }
    ctx = await boot(await fakeOllama(['test'], contextLength, calls))
    const runtime = ctx.runtimes.get('ollama')!
    const numCtx = Math.min(contextLength, 32768)
    const bot = { id: 'b', name: 'B', role: '', runtime: 'ollama', model: '', instructions: 'x'.repeat(200), createdAt: 0 }
    const diff = '-old\n+new'
    const collect = async () => {
      for await (const chunk of runtime.chat({ bot, model: 'test', reviewOnly: true, messages: [
        { role: 'user', content: 'x'.repeat(numCtx - 1550), at: 0 },
        { role: 'user', content: diff, at: 1 },
      ], signal: new AbortController().signal })) void chunk
    }
    const failure = await collect().catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ollama.PromptContextSizeError)
    expect(ollama.PromptContextSizeError.windowFromMessage((failure as Error).message)).toBe(numCtx)
    expect(calls.chat).toEqual([])
  })

  it('rejects overflowing history instead of silently dropping older messages', async () => {
    const calls = { show: [] as string[], chat: [] as Array<{ options: { num_ctx: number } }> }
    ctx = await boot(await fakeOllama(['test'], 32768, calls))
    const runtime = ctx.runtimes.get('ollama')!
    const bot = { id: 'b', name: 'B', role: '', runtime: 'ollama', model: '', instructions: 'Keep these instructions.', createdAt: 0 }
    const collect = async () => {
      for await (const chunk of runtime.chat({ bot, model: 'test', messages: [
        { role: 'user', content: 'a9!'.repeat(11000), at: 0 },
        { role: 'user', content: 'Newest question', at: 1 },
      ], signal: new AbortController().signal })) void chunk
    }
    await expect(collect()).rejects.toThrow('The prompt is too large')
    expect(calls.chat).toEqual([])
  })

  it('counts UTF-8 bytes when checking multibyte prompts', async () => {
    const calls = { show: [] as string[], chat: [] as Array<{ options: { num_ctx: number } }> }
    ctx = await boot(await fakeOllama(['test'], 8192, calls))
    const runtime = ctx.runtimes.get('ollama')!
    const bot = { id: 'b', name: 'B', role: '', runtime: 'ollama', model: '', instructions: '', createdAt: 0 }
    const collect = async () => {
      for await (const chunk of runtime.chat({ bot, model: 'test', messages: [
        { role: 'user', content: '界'.repeat(3000), at: 0 },
      ], signal: new AbortController().signal })) void chunk
    }
    await expect(collect()).rejects.toThrow("The prompt is too large for test's 8192-token context window.")
    expect(calls.chat).toEqual([])
  })

  it.each([false, true])('sends a 30,000-character prompt intact with reviewOnly=%s', async reviewOnly => {
    const calls = { show: [] as string[], chat: [] as Array<{ options: { num_ctx: number }; messages: Array<{ role: string; content: string }> }> }
    ctx = await boot(await fakeOllama(['test'], 262144, calls))
    const runtime = ctx.runtimes.get('ollama')!
    const bot = { id: 'b', name: 'B', role: '', runtime: 'ollama', model: '', instructions: 'Review the complete diff carefully.', createdAt: 0 }
    const content = 'a9!'.repeat(10000)
    for await (const chunk of runtime.chat({ bot, model: 'test', reviewOnly, messages: [{ role: 'user', content, at: 0 }], signal: new AbortController().signal })) void chunk
    expect(calls.chat[0]?.messages).toEqual([{ role: 'system', content: bot.instructions }, { role: 'user', content }])
    expect(calls.chat[0]?.options.num_ctx).toBe(32768)
    expect((await ctx!.runtimes.statuses())[0]?.tools).toBeUndefined()
  })

  it.each(['', 'Keep these instructions.'])('rejects chat when the newest message cannot fit, with instructions %j', async instructions => {
    const calls = { show: [] as string[], chat: [] as Array<{ options: { num_ctx: number } }> }
    ctx = await boot(await fakeOllama(['test'], 8192, calls))
    const runtime = ctx.runtimes.get('ollama')!
    const bot = { id: 'b', name: 'B', role: '', runtime: 'ollama', model: '', instructions, createdAt: 0 }
    const collect = async () => {
      for await (const chunk of runtime.chat({ bot, model: 'test', messages: [
        { role: 'assistant', content: 'Old reply', at: 0 },
        { role: 'user', content: 'x'.repeat(30000), at: 1 },
      ], signal: new AbortController().signal })) void chunk
    }
    await expect(collect()).rejects.toThrow("The prompt is too large for test's 8192-token context window.")
    expect(calls.chat).toEqual([])
  })

  it('says how to fix it when nothing answers', async () => {
    ctx = await boot('http://127.0.0.1:9')
    const status = await ctx.runtimes.get('ollama')?.status()
    expect(['unavailable', 'needs-setup']).toContain(status?.state)
    expect(status?.detail).toMatch(/Optional\. If you use Ollama|Ollama is installed but not running/)
  })
})


it('reports the full Ollama tag named in the chat response', async () => {
  ctx = await boot(await fakeOllama(['qwen3-coder:30b']))
  const chunks = []
  for await (const chunk of ctx.runtimes.get('ollama')!.chat({
    bot: { id: 'b', name: 'Builder', role: 'builder', runtime: 'ollama', model: '', instructions: '', createdAt: 0 },
    model: 'qwen3-coder:30b', messages: [], signal: AbortSignal.timeout(2000),
  })) chunks.push(chunk)
  expect(chunks).toContainEqual({ type: 'identity', identity: { model: 'qwen3-coder:30b' } })
})
