import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createApi, type ApiHost } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { ListenerWebhook } from '../src/main/core/listener-webhook'
import { Listeners } from '../src/main/core/listeners'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { buildApi } from '../src/shared/client'
import type { ListenerDraft } from '../src/shared/contract'
import { sharedData } from './shared-data'

let dataDir: string
let ctx: Context
let projectId: string
let draft: ListenerDraft & { action: Extract<ListenerDraft['action'], { kind: 'board-task' }> }
const desktop: ApiHost = { local: true, pickFolder: async () => undefined, openExternal: async () => undefined }

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-listener-api-'))
  ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Listeners)
  await ctx.plugin(ListenerWebhook, { dataDir })
  await ctx.listenerWebhook.ready
  projectId = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Operations' }).id
  const { id: agentId } = ctx.bots.create({ name: 'Builder', role: 'developer', runtime: 'free', model: '', instructions: '' })
  draft = {
    name: 'Check report', source: { kind: 'local-webhook' }, rule: 'event is "ready"',
    action: { kind: 'board-task', agentId, prompt: 'Check the report.' },
  }
})

afterEach(async () => {
  await ctx.fiber.dispose()
  rmSync(dataDir, { recursive: true, force: true })
})

function client(host: ApiHost) {
  const { handlers } = createApi(ctx, host)
  return buildApi(async <T>(name: string, ...args: unknown[]) => {
    const handler = handlers[name]
    if (!handler) throw new Error('Missing handler ' + name)
    return await handler(...args) as T
  }, () => () => {}).listeners
}

it('exposes the project-scoped listener lifecycle through the desktop client', async () => {
  const api = client(desktop)
  const listener = await api.save(projectId, draft)
  expect(listener).toMatchObject({ ...draft, enabled: false, ownerNode: ctx.nodes.self().id })
  expect(await api.list(projectId)).toEqual([listener])
  expect(await api.save(projectId, { ...draft, id: listener.id, name: 'Updated' }))
    .toMatchObject({ id: listener.id, name: 'Updated' })
  expect(await api.pause(projectId, listener.id, false)).toMatchObject({ enabled: true })
  const result = await api.test(projectId, listener.id, { event: 'other' })
  expect(result.run.outcome).toEqual({ status: 'test-no-match' })
  expect(result.preview).toBeUndefined()
  expect(await api.log(projectId, listener.id)).toEqual([result.run])
  const other = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Other' }).id
  await expect(api.log(other, listener.id)).rejects.toThrow('Listener not found')
  await api.remove(projectId, listener.id)
  expect(await api.list(projectId)).toEqual([])
})

it('rejects unsupported sources and agents outside the project business', async () => {
  const api = client(desktop)
  const { handlers } = createApi(ctx, desktop)
  expect(() => handlers['listeners.save']!(projectId, { ...draft, source: { kind: 'cloud' } }))
    .toThrow('Choose a local webhook')
  expect(() => handlers['listeners.save']!(projectId, { ...draft, action: { kind: 'unsupported', prompt: 'Check the report.' } }))
    .toThrow('supported listener action')
  const orgId = ctx.orgs.create('Another business').id
  const { id: agentId } = ctx.bots.create({ name: 'Other builder', orgId, role: 'developer', runtime: 'free', model: '', instructions: '' })
  for (const invalid of [agentId, 'missing-agent']) {
    await expect(api.save(projectId, { ...draft, action: { ...draft.action, agentId: invalid } }))
      .rejects.toThrow('Choose a local agent')
  }
  expect(await api.list(projectId)).toEqual([])
})

it('shows the local endpoint and reveals its signing key only at issue or rotation', async () => {
  const api = client(desktop)
  const { id } = await api.save(projectId, draft)
  const endpoint = await api.endpoint(projectId, id)
  expect(endpoint).toEqual({ url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/), keyIssued: false })
  const issued = await api.rotateKey(projectId, id)
  expect(issued).toEqual({ url: endpoint.url, keyIssued: true, key: expect.stringMatching(/^[a-f0-9]{64}$/) })
  expect(await api.endpoint(projectId, id)).toEqual({ url: endpoint.url, keyIssued: true })
  expect(JSON.stringify(await api.list(projectId))).not.toContain(issued.key)
  const other = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Other' }).id
  await expect(api.endpoint(other, id)).rejects.toThrow('Listener not found')
  await expect(api.rotateKey(other, id)).rejects.toThrow('Listener not found')
})

it('refuses all listener calls from paired devices and linked computers', async () => {
  const { id } = await client(desktop).save(projectId, draft)
  for (const host of [
    { ...desktop, local: false, scope: 'act' as const },
    { ...desktop, local: false, scope: 'coordinate' as const },
    { ...desktop, local: false, peer: 'linked-node' },
  ]) {
    const api = client(host)
    const calls = [
      api.list(projectId), api.save(projectId, draft), api.pause(projectId, id, false),
      api.test(projectId, id, { event: 'ready' }), api.log(projectId, id), api.remove(projectId, id),
      api.endpoint(projectId, id), api.rotateKey(projectId, id),
    ]
    await Promise.all(calls.map(call => expect(call).rejects.toThrow('computer itself')))
  }
  expect(await client(desktop).list(projectId)).toMatchObject([{ id, enabled: false }])
  expect(await client(desktop).log(projectId, id)).toEqual([])
})

it('blocks desktops and paired devices from forwarding listener calls to another computer', () => {
  for (const host of [desktop, { ...desktop, local: false, scope: 'act' as const }]) {
    const { handlers } = createApi(ctx, host)
    for (const method of ['list', 'save', 'pause', 'test', 'log', 'remove', 'endpoint', 'rotateKey']) {
      expect(() => handlers['nodes.call']!('linked-node', 'listeners.' + method, [projectId]))
        .toThrow('computer itself')
    }
  }
})
