import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Connections } from '../src/main/core/connections'
import { Runtimes } from '../src/main/core/runtimes'
import { Secrets } from '../src/main/core/secrets'
import * as free from '../src/main/plugins/runtime-free'
import { FREE_PROVIDERS } from '../src/main/plugins/runtime-free/catalog'

const key = 'ollama-test-accepted'
const wrongKey = 'ollama-test-refused'
const models = ['deepseek-v4.1-flash', 'glm-5.3', 'kimi-k3.1-pro']
let ctx: Context
let dir: string
let server: Server
let chatRequests: unknown[]

beforeEach(async () => {
  const provider = FREE_PROVIDERS.find(entry => entry.id === 'ollama-cloud')!
  expect(provider).toMatchObject({ baseUrl: 'https://ollama.com/v1', keyChatCheckUrl: 'https://ollama.com/api/chat' })
  chatRequests = []
  dir = mkdtempSync(join(tmpdir(), 'perkos-ollama-cloud-'))
  ctx = new Context()
  server = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: models.map(id => ({ id })) }))
      return
    }
    if (request.method === 'GET' && request.url === '/api/ps') {
      response.writeHead(401).end()
      return
    }
    if (request.method !== 'POST' || request.url !== '/api/chat') {
      response.writeHead(404).end()
      return
    }
    let payload = ''
    request.setEncoding('utf8').on('data', chunk => { payload += chunk })
    request.on('end', () => { chatRequests.push(JSON.parse(payload)) })
    const authorization = request.headers.authorization
    if (authorization === 'Bearer ollama-test-offline') {
      request.socket.destroy()
      return
    }
    const status = authorization === `Bearer ${key}` ? 200 : authorization === `Bearer ${wrongKey}` ? 401 : 503
    const body = status === 200 ? { message: { role: 'assistant', content: 'OK' }, done: true } : { error: { message: authorization } }
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  await ctx.plugin(Runtimes)
  await ctx.plugin(Secrets, { dataDir: dir, box: {
    available: async () => true,
    encrypt: async plain => Buffer.from([...plain].reverse().join('')),
    decrypt: async sealed => [...sealed.toString()].reverse().join(''),
  } })
  await ctx.plugin(Connections, { dataDir: dir })
  await ctx.plugin(free, { providers: FREE_PROVIDERS.map(entry => entry === provider ? { ...entry, baseUrl: baseUrl + '/v1', keyChatCheckUrl: baseUrl + '/api/chat' } : entry) })
})

afterEach(async () => {
  await ctx?.fiber.dispose()
  if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()))
  if (dir) rmSync(dir, { recursive: true, force: true })
})

it('lists Ollama Cloud, keeps an accepted key in secrets, and routes agents to the discovered models', async () => {
  expect(ctx.connections.views()).toContainEqual(expect.objectContaining({
    providerId: 'ollama-cloud',
    label: 'Ollama Cloud',
    method: 'key',
    keyUrl: 'https://ollama.com/settings/keys',
  }))
  const view = await ctx.connections.connect('ollama-cloud', key)
  expect(view).toMatchObject({ state: 'on', models })
  expect(chatRequests).toEqual([{
    model: 'kimi-k3.1-pro', messages: [{ role: 'user', content: 'Reply OK.' }], stream: false, options: { num_predict: 4 },
  }])
  expect(await ctx.connections.recheck()).toEqual([{ label: 'Ollama Cloud', ok: true }])
  expect(chatRequests).toHaveLength(1)
  expect(await ctx.secrets.get('connection/ollama-cloud')).toBe(key)
  const runtime = ctx.runtimes.get('free')!
  const status = await runtime.status()
  expect(status.defaultModel).toBe('ollama-cloud/kimi-k3.1-pro')
  for (const model of models) {
    expect(await runtime.route!(`ollama-cloud/${model}`)).toMatchObject({ id: 'free-ollama-cloud', model, apiKey: key })
  }
  expect(JSON.stringify([view, ctx.connections.views(), status])).not.toContain(key)
  for (const name of ['connections.json', 'secrets.json']) {
    expect(readFileSync(join(dir, name), 'utf8')).not.toContain(key)
  }
})

it('gives actionable errors for a refused key and a dropped connection', async () => {
  await expect(ctx.connections.connect('ollama-cloud', wrongKey)).rejects.toThrow(
    /^Ollama Cloud did not accept that key\. Copy it again from Ollama Cloud and paste it here\.$/,
  )
  await expect(ctx.connections.connect('ollama-cloud', 'ollama-test-offline')).rejects.toThrow(
    'Could not reach Ollama Cloud. Check the internet connection and try again.',
  )
  expect(await ctx.secrets.get('connection/ollama-cloud')).toBeUndefined()
  expect(JSON.stringify(ctx.connections.views())).not.toContain(wrongKey)
})

it('redacts the key if Ollama Cloud echoes it in an upstream error', async () => {
  await expect(ctx.connections.connect('ollama-cloud', 'ollama-test-echo')).rejects.toThrow(
    /^Ollama Cloud answered Bearer \[redacted\]\. Try again in a minute\.$/,
  )
})
