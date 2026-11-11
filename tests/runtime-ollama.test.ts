import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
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
async function fakeOllama(models: string[]): Promise<string> {
  server = createServer((request, response) => {
    if (request.url === '/api/tags') {
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ models: models.map(name => ({ name })) }))
      return
    }
    if (request.url === '/api/show') {
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ details: { family: 'qwen3' } }))
      return
    }
    if (request.url === '/api/chat') {
      let body = ''
      request.on('data', chunk => { body += String(chunk) })
      request.on('end', () => {
        const parsed = JSON.parse(body) as { model: string; messages: Array<{ role: string; content: string }>; think: boolean }
        response.write(`${JSON.stringify({ message: { role: 'assistant', content: `[${parsed.model}] ` } })}\n`)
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

  it('says how to fix it when nothing answers', async () => {
    ctx = await boot('http://127.0.0.1:9')
    const status = await ctx.runtimes.get('ollama')?.status()
    expect(['unavailable', 'needs-setup']).toContain(status?.state)
    expect(status?.detail).toMatch(/Optional\. If you use Ollama|Ollama is installed but not running/)
  })
})


it('reports the full Ollama tag confirmed by /api/show', async () => {
  ctx = await boot(await fakeOllama(['qwen3-coder:30b']))
  const chunks = []
  for await (const chunk of ctx.runtimes.get('ollama')!.chat({
    bot: { id: 'b', name: 'Builder', role: 'builder', runtime: 'ollama', model: '', instructions: '', createdAt: 0 },
    model: 'qwen3-coder:30b', messages: [], signal: AbortSignal.timeout(2000),
  })) chunks.push(chunk)
  expect(chunks).toContainEqual({ type: 'identity', identity: { model: 'qwen3-coder:30b' } })
})
