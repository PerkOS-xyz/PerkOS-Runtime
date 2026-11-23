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

const key = 'sk-test-accepted'
const wrongKey = 'sk-test-refused'
const models = ['deepseek-chat', 'deepseek-reasoner']
let ctx: Context
let dir: string
let server: Server

beforeEach(async () => {
  const provider = FREE_PROVIDERS.find(entry => entry.id === 'deepseek')!
  expect(provider).toMatchObject({ baseUrl: 'https://api.deepseek.com', prefer: models })
  dir = mkdtempSync(join(tmpdir(), 'perkos-deepseek-'))
  ctx = new Context()
  server = createServer((request, response) => {
    if (request.method !== 'GET' || request.url !== '/models') {
      response.writeHead(404).end()
      return
    }
    const authorization = request.headers.authorization
    if (authorization === 'Bearer sk-test-offline') {
      request.socket.destroy()
      return
    }
    const status = authorization === `Bearer ${key}` ? 200 : authorization === `Bearer ${wrongKey}` ? 401 : 503
    const body = status === 200 ? { data: models.map(id => ({ id })) } : { error: { message: authorization } }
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
  await ctx.plugin(free, { providers: FREE_PROVIDERS.map(entry => entry === provider ? { ...entry, baseUrl } : entry) })
})

afterEach(async () => {
  await ctx?.fiber.dispose()
  if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()))
  if (dir) rmSync(dir, { recursive: true, force: true })
})

it('lists DeepSeek, keeps an accepted key in secrets, and routes agents to the discovered models', async () => {
  expect(ctx.connections.views()).toContainEqual(expect.objectContaining({
    providerId: 'deepseek',
    label: 'DeepSeek',
    method: 'key',
    keyUrl: 'https://platform.deepseek.com/api_keys',
    keyPlaceholder: 'sk-…',
  }))
  const view = await ctx.connections.connect('deepseek', key)
  expect(view).toMatchObject({ state: 'on', models })
  expect(await ctx.secrets.get('connection/deepseek')).toBe(key)
  const runtime = ctx.runtimes.get('free')!
  const status = await runtime.status()
  expect(status.defaultModel).toBe('deepseek/deepseek-chat')
  for (const model of models) {
    expect(await runtime.route!(`deepseek/${model}`)).toMatchObject({ id: 'free-deepseek', model, apiKey: key })
  }
  expect(JSON.stringify([view, ctx.connections.views(), status])).not.toContain(key)
  for (const name of ['connections.json', 'secrets.json']) {
    expect(readFileSync(join(dir, name), 'utf8')).not.toContain(key)
  }
})

it('gives actionable errors for a refused key and a dropped connection', async () => {
  await expect(ctx.connections.connect('deepseek', wrongKey)).rejects.toThrow(
    /^DeepSeek did not accept that key\. Copy it again from DeepSeek and paste it here\.$/,
  )
  await expect(ctx.connections.connect('deepseek', 'sk-test-offline')).rejects.toThrow(
    'Could not reach DeepSeek. Check the internet connection and try again.',
  )
  expect(await ctx.secrets.get('connection/deepseek')).toBeUndefined()
})

it('redacts the key if DeepSeek echoes it in an upstream error', async () => {
  await expect(ctx.connections.connect('deepseek', 'sk-test-echo')).rejects.toThrow(
    /^DeepSeek answered Bearer \[redacted\]\. Try again in a minute\.$/,
  )
})
