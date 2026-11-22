import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { localRuntimeAccess, type RuntimeChatRequest } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import * as session from '../src/main/plugins/runtime-session'
import type { DeviceView } from '../src/shared/contract'

const device: DeviceView = { id: 'device', name: 'My session', pairedAt: 0, online: true, mcp: true, buildTasks: true }
const offlineDevice: DeviceView = { ...device, id: 'offline', name: 'Other session', online: false }
const request: Omit<RuntimeChatRequest, 'signal'> = {
  bot: { id: 'agent', name: 'Builder', role: '', runtime: 'session', model: device.id, instructions: '', createdAt: 0 },
  model: device.id,
  workspace: { folder: '/task', access: 'ask' },
  messages: [{ role: 'user', content: 'Fix it.', at: 0 }, { role: 'user', content: 'Run the tests.', at: 1 }],
}
let ctx: Context
let devices: DeviceView[]

beforeEach(async () => {
  devices = [device, { ...device, id: 'no-grant', buildTasks: false }, { ...device, id: 'not-mcp', mcp: false }]
  ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(session, { devices: () => devices })
})

afterEach(async () => { await ctx.fiber.dispose() })

function chat(overrides: Partial<RuntimeChatRequest> = {}) {
  return ctx.runtimes.get('session')!.chat({ ...request, signal: new AbortController().signal, ...overrides })[Symbol.asyncIterator]()
}

it('registers Outside session with both access levels and lists eligible MCP devices', async () => {
  devices.push(offlineDevice)
  expect(await ctx.runtimes.statuses()).toEqual([expect.objectContaining({
    id: 'session', label: 'Outside session', state: 'ready', tools: true,
    models: [device.id, offlineDevice.id], defaultModel: device.id,
    modelCatalog: [
      expect.objectContaining({ slug: device.id, displayName: device.name }),
      expect.objectContaining({ slug: offlineDevice.id, displayName: 'Other session (not connected)' }),
    ],
  })])
  expect(localRuntimeAccess(ctx, 'session')).toEqual(['ask', 'full'])
  devices = []
  expect(await ctx.runtimes.get('session')!.status()).toMatchObject({ state: 'needs-setup', models: [] })
})

it('fails immediately without offering an order when the selected device disconnects', async () => {
  devices = [{ ...device, online: false }]
  const pending = chat().next()
  expect(ctx.workOrders.open('agent')).toBeUndefined()
  await expect(pending).rejects.toThrow(new Error(
    'The outside session My session is not connected. Open it and connect it to PerkOS Runtime, then start the task again.',
  ))
})

it('waits for the work order hand-in through the shared service', async () => {
  const reply = chat()
  const pending = reply.next()
  expect(ctx.workOrders.take('agent')).toMatchObject({ agentId: 'agent', folder: '/task', prompt: 'Fix it.\n\nRun the tests.' })
  expect(ctx.workOrders.handIn('another-agent', 'Wrong agent.')).toBe(false)
  expect(ctx.workOrders.handIn('agent', 'Fixed.')).toBe(true)
  await expect(pending).resolves.toMatchObject({ value: { type: 'text', delta: 'Fixed.' } })
  await expect(reply.next()).resolves.toMatchObject({ done: true })
})

it('rejects the chat and clears the order when aborted', async () => {
  const controller = new AbortController()
  const pending = chat({ signal: controller.signal }).next()
  expect(ctx.workOrders.open('agent')).toBeDefined()
  controller.abort()
  await expect(pending).rejects.toThrow('Stopped.')
  expect(ctx.workOrders.open('agent')).toBeUndefined()
})

it('refuses a work order after the selected device loses its grant', async () => {
  devices = [{ ...device, buildTasks: false }]
  await expect(chat().next()).rejects.toThrow('The selected outside session must be paired and allowed to build tasks.')
  expect(ctx.workOrders.open('agent')).toBeUndefined()
})

it('explains that outside sessions only work on tasks when there is no folder', async () => {
  await expect(chat({ workspace: undefined }).next()).resolves.toMatchObject({
    value: { type: 'text', delta: 'Outside sessions only work on board tasks.' },
  })
  expect(ctx.workOrders.open('agent')).toBeUndefined()
})
