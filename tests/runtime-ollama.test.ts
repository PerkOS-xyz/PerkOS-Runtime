import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Runtimes } from '../src/main/core/runtimes'
import * as ollama from '../src/main/plugins/runtime-ollama'
import { ndjson } from '../src/main/plugins/runtime-ollama/ndjson'

let server: Server | undefined
let ctx: Context | undefined

afterEach(async () => {
  await ctx?.fiber.dispose()
  await new Promise(resolve => server?.close(resolve) ?? resolve(undefined))
  server = undefined
  ctx = undefined
})

/** A tiny stand-in for the Ollama API: tags, chat (streamed) and pull. */
async function fakeOllama(models: string[], contextLength = 262144, calls: { show: string[]; chat: Array<{ options: { num_ctx: number } }> } = { show: [], chat: [] }): Promise<string> {
  server = createServer((request, response) => {
    if (request.url === '/api/tags') {
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ models: models.map(name => ({ name })) }))
      return
    }
    if (request.url === '/api/show') {
      let body = ''
      request.on('data', chunk => { body += String(chunk) })
      request.on('end', () => {
        calls.show.push(JSON.parse(body).model)
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ details: { family: 'qwen3' }, model_info: { 'qwen3.context_length': contextLength } }))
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
