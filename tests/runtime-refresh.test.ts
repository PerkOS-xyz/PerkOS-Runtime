import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { callTool } from '../src/coordinator/tools'
import type { Coordinator } from '../src/coordinator/client'
import { createApi, NOT_FROM_A_DEVICE, type ApiHost } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { Connections } from '../src/main/core/connections'
import { Orgs } from '../src/main/core/orgs'
import { Runtimes } from '../src/main/core/runtimes'
import { Secrets } from '../src/main/core/secrets'
import * as builtin from '../src/main/plugins/runtime-builtin'
import * as free from '../src/main/plugins/runtime-free'
import * as ollama from '../src/main/plugins/runtime-ollama'
import { buildApi } from '../src/shared/client'
import { AT_THE_WINDOW } from '../src/shared/initiator'
import { modelRouteClass } from '../src/shared/model-choice'
import type { RuntimeStatus } from '../src/shared/contract'

it('refreshes only the requested runtime and keeps the other last statuses', async () => {
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  const status = (id: string): RuntimeStatus => ({ id, label: id, where: '', local: true, state: 'ready', detail: '', models: [], defaultModel: '', actions: [] })
  const local = vi.fn(async () => status('ollama'))
  const subscription = vi.fn(async () => status('subscription'))
  try {
    ctx.runtimes.add({ id: 'ollama', status: local, async *chat() {} })
    ctx.runtimes.add({ id: 'subscription', status: subscription, async *chat() {} })
    await ctx.runtimes.refresh()
    local.mockClear()
    subscription.mockClear()
    const previous = ctx.runtimes.known().find(item => item.id === 'subscription')
    await ctx.runtimes.refresh('ollama')
    expect(local).toHaveBeenCalledOnce()
    expect(subscription).not.toHaveBeenCalled()
    expect(ctx.runtimes.known().find(item => item.id === 'subscription')).toBe(previous)
    await ctx.runtimes.refresh(undefined, true)
    expect(subscription).toHaveBeenCalledWith(true)
  } finally { await ctx.fiber.dispose() }
})

it('classifies local runtimes and both keyed and keyless routes served by Free models', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-route-classes-'))
  const ctx = new Context()
  vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(
    url.endsWith('/api/tags') ? { models: [{ name: 'llama' }] }
      : url.endsWith('/api/show') ? { model_info: { 'llama.context_length': 8192 } }
      : { data: [{ id: 'lab/model', context_length: 8192 }] },
  )))
  try {
    await ctx.plugin(Runtimes)
    await ctx.plugin(builtin, { dataDir, computer: () => ({ platform: 'darwin', arch: 'arm64', memory: 16 * 1024 ** 3 }) })
    await ctx.plugin(ollama)
    await ctx.plugin(Secrets, { dataDir, box: {
      available: async () => true,
      encrypt: async value => Buffer.from(value),
      decrypt: async value => value.toString(),
    } })
    await ctx.plugin(Connections, { dataDir })
    const provider = { label: 'Provider', summary: '', baseUrl: 'https://provider.example/v1', prefer: ['lab/model'] }
    await ctx.plugin(free, { providers: [
      { ...provider, id: 'keyless', anonymousKey: 'anonymous' },
      { ...provider, id: 'keyed', keyUrl: 'https://provider.example/key' },
    ] })
    await ctx.connections.connect('keyless')
    await ctx.connections.connect('keyed', 'value')
    const statuses = await ctx.runtimes.statuses()
    for (const id of ['builtin', 'ollama']) expect(statuses.find(runtime => runtime.id === id)?.routeClass).toBe('local')
    await expect(ctx.runtimes.get('ollama')?.route?.('llama')).resolves.toMatchObject({ routeClass: 'local' })

    const freeStatus = statuses.find(runtime => runtime.id === 'free')
    expect(modelRouteClass(freeStatus, '')).toBe('paid-api')
    expect(modelRouteClass(freeStatus, 'keyed/lab/model')).toBe('paid-api')
    expect(modelRouteClass(freeStatus, 'keyless/lab/model')).toBe('free')
    const runtime = ctx.runtimes.get('free')!
    await expect(runtime.route?.('keyed/lab/model')).resolves.toMatchObject({ id: 'free-keyed', routeClass: 'paid-api' })
    await expect(runtime.route?.('keyless/lab/model')).resolves.toMatchObject({ id: 'free-keyless', routeClass: 'free' })
    await expect(runtime.route?.('keyless/lab/model', ['free-keyless'])).rejects.toThrow('No eligible provider can answer on the Free provider route.')

    runtime.cool?.('free-keyed', 'busy')
    expect(modelRouteClass(await runtime.status())).toBe('paid-api')
    await expect(runtime.route?.('keyed/lab/model')).resolves.toMatchObject({ id: 'free-keyed', routeClass: 'paid-api' })
    await expect(runtime.route?.('keyed/lab/model', ['free-keyed'])).rejects.toThrow('No eligible provider can answer on the Paid API route.')

    ctx.connections.disconnect('keyed')
    const disconnected = await runtime.status()
    expect(modelRouteClass(disconnected)).toBe('free')
    expect(modelRouteClass(disconnected, 'keyed/lab/model')).toBe('paid-api')
    await expect(runtime.route?.('keyed/lab/model')).rejects.toThrow('No eligible provider can answer on the Paid API route.')
    await expect(runtime.route?.('', ['free-keyed'])).rejects.toThrow('No eligible provider can answer on the Paid API route.')
  } finally {
    await ctx.fiber.dispose()
    vi.unstubAllGlobals()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

const windowHost: ApiHost = { local: true, pickFolder: async () => undefined, openExternal: async () => undefined }

it('reads a corrupt trust file as empty and lets the window replace it', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-corrupt-trusted-routes-'))
  const file = join(dataDir, 'trusted-routes.json')
  const ctx = new Context()
  ctx.provide('db', { dataDir })
  const { handlers } = createApi(ctx, windowHost)
  const api = buildApi(async <T>(method: string, ...args: unknown[]) => handlers[method]!(...args) as T, () => () => {})
  try {
    writeFileSync(file, '["local",')
    await expect(api.runtimes.trustedRoutes()).resolves.toEqual([])
    await expect(api.runtimes.setTrustedRoute('paid-api', true)).resolves.toEqual(['paid-api'])
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(['paid-api'])
    await expect(api.runtimes.trustedRoutes()).resolves.toEqual(['paid-api'])
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

it('saves trust per computer and refuses writes from linked windows, phones and coordinators', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-trusted-routes-'))
  const another = join(dataDir, 'another-computer')
  const read = 'runtimes.trustedRoutes'
  const write = 'runtimes.setTrustedRoute'
  const call = (host: Partial<ApiHost>, dir = dataDir) => {
    const ctx = new Context()
    ctx.provide('db', { dataDir: dir })
    return createApi(ctx, { ...windowHost, ...host }).handlers
  }
  try {
    const here = call({})
    const api = buildApi(async <T>(method: string, ...args: unknown[]) => here[method]!(...args) as T, () => () => {})
    await expect(api.runtimes.trustedRoutes()).resolves.toEqual(['local', 'own-vendor'])
    const coordinator = call({ local: false, scope: 'coordinate', manageAgents: true, linkRouter: true })
    for (const remote of [call({ local: false, peer: 'linked', sameAccount: true, asking: AT_THE_WINDOW }), call({ local: false, scope: 'act' }), coordinator]) {
      expect(remote[read]!()).toEqual(['local', 'own-vendor'])
      expect(() => remote[write]!('free', true)).toThrow(NOT_FROM_A_DEVICE)
    }
    expect(() => coordinator['nodes.call']!('linked', write, ['free', true])).toThrow(NOT_FROM_A_DEVICE)
    expect(() => here[write]!('__proto__', true)).toThrow('valid model route class')
    expect(() => here[write]!('free', 'true')).toThrow('valid model route class')
    expect(here[read]!()).toEqual(['local', 'own-vendor'])
    await expect(api.runtimes.setTrustedRoute('paid-api', true)).resolves.toEqual(['local', 'own-vendor', 'paid-api'])
    expect(here[write]!('local', false)).toEqual(['own-vendor', 'paid-api'])
    expect(call({})[read]!()).toEqual(['own-vendor', 'paid-api'])
    expect(call({}, another)[read]!()).toEqual(['local', 'own-vendor'])
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

it('lists agents before runtime statuses are available', () => {
  const agents = [{ id: 'sparky', name: 'Sparky', runtime: 'builtin' }]
  const bots = { list: () => agents }
  for (const services of [{ bots }, { bots, get: () => ({}) }, { bots, get: () => ({ known: () => [] }) }]) {
    const { handlers } = createApi(services as unknown as Context, windowHost)
    expect(handlers['bots.list']!()).toEqual(agents)
  }
})

it('lists an agent’s route class in the coordinator tool on the target computer', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-agent-routes-'))
  const ctx = new Context()
  try {
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    ctx.provide('nodes', { self: () => ({ id: 'here' }), list: () => [] })
    ctx.runtimes.add({
      id: 'builtin',
      status: async () => ({ id: 'builtin', label: 'Built-in', where: '', local: true, routeClass: 'local', state: 'ready', detail: '', models: [], defaultModel: '', actions: [] }),
      async *chat() {},
    })
    await ctx.runtimes.refresh()
    const { handlers } = createApi(ctx, { ...windowHost, local: false, scope: 'coordinate' })
    const client = { call: async (method: string, args: unknown[] = []) => handlers[method]!(...args) } as Coordinator
    expect(await callTool(client, 'list_agents', {})).toMatchObject({
      computer: 'here', agents: [{ name: 'Sparky', routeClass: 'local' }],
    })
    expect(ctx.bots.list()[0]?.routeClass).toBeUndefined()
  } finally {
    await ctx.fiber.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
