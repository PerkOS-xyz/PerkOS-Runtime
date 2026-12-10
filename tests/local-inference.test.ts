import { once } from 'node:events'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LocalInference } from '../src/main/local-inference'

const model = 'fixture-model'
const nativeKey = 'engine-key'
const body = { model, messages: [{ role: 'user', content: 'Hello' }] }
let native: Server | undefined
let api: LocalInference | undefined

afterEach(() => {
  api?.stop()
  native?.close()
  native?.closeAllConnections()
  api = undefined
  native = undefined
  vi.restoreAllMocks()
})

async function fixture(withhold = false) {
  let forwarded = 0
  let closed = false
  let payload: unknown
  let key: string | undefined
  async function read(request: IncomingMessage) {
    let data = ''
    for await (const piece of request) data += piece.toString()
    return JSON.parse(data)
  }
  native = createServer(async (request, response) => {
    const input = await read(request)
    forwarded++
    payload = input
    key = request.headers.authorization
    if (withhold) {
      response.on('close', () => { closed = true })
    } else if (input.stream) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write('data: {"chunk":"fixture"}\n\n')
      response.on('close', () => { closed = true })
    } else {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ path: request.url }))
    }
  })
  native.listen(0, '127.0.0.1')
  await once(native, 'listening')
  const addr = native.address()
  if (addr === null || typeof addr === 'string') throw new Error('No fixture address.')
  const baseURL = `http://127.0.0.1:${addr.port}/v1`
  api = new LocalInference(async () => ({ model, route: async () => ({ id: 'fixture', routeClass: 'local',
    baseURL, apiKey: nativeKey, model, label: 'Fixture', contextWindow: 32768, maxTokens: 8192 }) }))
  const connection = await api.start()
  const request = (path: string, input?: unknown, header?: Record<string, string>, signal?: AbortSignal) =>
    fetch(connection.origin + path, {
      method: input === undefined ? 'GET' : 'POST', signal,
      headers: { authorization: `Bearer ${connection.key}`, 'content-type': 'application/json', ...header },
      body: input === undefined ? undefined : JSON.stringify(input),
    })
  return { api, connection, request, forwarded: () => forwarded, closed: () => closed, payload: () => payload, key: () => key }
}

describe('desktop local inference API', () => {
  it('authenticates before loading a model and limits its routes to inference', async () => {
    const server = await fixture()
    expect((await server.request('/v1/models', undefined, { authorization: 'Bearer invalid' })).status).toBe(401)
    expect((await server.request('/v1/models', undefined, { origin: 'https://example.test' })).status).toBe(403)
    expect(await (await server.request('/v1/models')).json()).toMatchObject({ data: [{ id: model }] })
    expect((await server.request('/slots', body)).status).toBe(404)
    expect(server.forwarded()).toBe(0)
    expect(await server.api.status()).toEqual(server.connection)
    server.api.stop()
    expect(await server.api.status()).toBeNull()
    const restarted = await server.api.start()
    expect(restarted.key).not.toEqual(server.connection.key)
    expect((await fetch(restarted.origin + '/v1/models', { headers: { authorization: `Bearer ${server.connection.key}` } })).status).toBe(401)
  })

  it('forwards each dialect with a private engine key', async () => {
    const server = await fixture()
    for (const path of ['/v1/chat/completions', '/v1/messages', '/v1/messages/count_tokens', '/v1/responses']) {
      const input = path === '/v1/responses' ? { model, input: 'Hello' } : body
      const headers = path.startsWith('/v1/messages') ? { 'x-api-key': server.connection.key, authorization: '' } : undefined
      const response = await server.request(path, input, headers)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ path })
      expect(server.key()).toBe(`Bearer ${nativeKey}`)
    }
    expect(server.payload()).toMatchObject({ model, input: 'Hello', store: false })
  })

  it('allows function descriptions and keeps unsupported request content out of the engine', async () => {
    const server = await fixture()
    const bad = [
      { ...body, model: 'another-model' },
      { ...body, messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.test/image' } }] }] },
      { ...body, tools: [{ type: 'web_search' }] },
      { ...body, max_tokens: 9000 },
    ]
    for (const input of bad) expect((await server.request('/v1/chat/completions', input)).status).toBe(400)
    expect((await server.request('/v1/responses', { model, input: 'Hello', previous_response_id: 'old' })).status).toBe(400)
    expect(server.forwarded()).toBe(0)
    const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }]
    expect((await server.request('/v1/chat/completions', { ...body, tools, chat_template: 'override' })).status).toBe(200)
    expect(server.payload()).toMatchObject({ tools })
    expect(server.payload()).not.toHaveProperty('chat_template')
  })

  it('returns an error when the engine never sends response headers', async () => {
    const server = await fixture(true)
    const deadline = new AbortController()
    const original = AbortSignal.timeout
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms === 120_000 ? deadline.signal : original(ms))
    const pending = server.request('/v1/chat/completions', body)
    await expect.poll(server.forwarded).toBe(1)
    deadline.abort()
    expect((await pending).status).toBe(504)
    await expect.poll(server.closed).toBe(true)
  })

  it('cancels the engine stream when the client disconnects and releases the slot', async () => {
    const server = await fixture()
    const controller = new AbortController()
    const result = await server.request('/v1/chat/completions', { ...body, stream: true }, undefined, controller.signal)
    const reader = result.body?.getReader()
    expect((await reader?.read())?.done).toBe(false)
    expect((await server.request('/v1/responses', { model, input: 'Hello' })).status).toBe(429)
    controller.abort()
    await expect.poll(server.closed).toBe(true)
    expect((await server.request('/v1/messages', body)).status).toBe(200)
  })
})
