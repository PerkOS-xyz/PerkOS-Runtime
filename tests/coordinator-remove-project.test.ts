import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { createApi, NOT_FROM_A_DEVICE } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import { ProjectChat } from '../src/main/core/project-chat'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { WorkOrders } from '../src/main/core/work-orders'
import { RemoteAccess } from '../src/main/remote'
import { freePort } from './free-port'
import { sharedData } from './shared-data'

let dataDir: string
let ctx: Context
let access: RemoteAccess | undefined
const transport = { pickFolder: async () => undefined, openExternal: async () => undefined }
const denial = 'To let this coordinator delete projects, turn on May delete projects under Devices in Settings.'
const workPermission = 'Turn on May work on tasks for this device under Devices in Settings.'
const makeProject = () => ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Test project' }).id

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-remove-project-'))
  ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await ctx.plugin(ProjectChat)
})

afterEach(async () => {
  await access?.stop()
  access = undefined
  await ctx.fiber.dispose()
  rmSync(dataDir, { recursive: true, force: true })
})

it('requires grants to build or delete and clears them when the device stops coordinating', async () => {
  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  access = new RemoteAccess(ctx, { dataDir, webRoot: join(dataDir, 'web'), port })
  await access.enable()
  const pairing = await fetch(`${base}/pair`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: access.pair().pairing?.code, name: 'Helper' }),
  })
  const { token } = await pairing.json() as { token: string }
  const ask = async (method: string, ...args: unknown[]) => {
    const response = await fetch(`${base}/ticket`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })
    const { ticket } = await response.json() as { ticket: string }
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?ticket=${ticket}`)
    try {
      return await new Promise<{ id: number; error?: string }>((resolve, reject) => {
        socket.once('error', reject)
        socket.on('message', raw => {
          const message = JSON.parse(String(raw)) as { id: number; error?: string }
          if (message.id === 1) resolve(message)
        })
        socket.once('open', () => socket.send(JSON.stringify({ id: 1, method, args })))
      })
    } finally {
      socket.close()
    }
  }
  const device = access.status().devices[0]!
  const window = createApi(ctx, { ...transport, local: true, remote: access }).handlers
  window['remote.setScope']!(device.id, 'coordinate')
  const project = makeProject()
  const task = ctx.projects.createTask({ projectId: project, name: 'Test task' }).id
  expect(device.removeProjects).toBeUndefined()
  expect(device.buildTasks).toBeUndefined()
  expect((await ask('work.next')).error).toBe(workPermission)
  expect(() => window['work.next']!()).toThrow(workPermission)
  expect((await ask('remote.setBuildTasks', device.id, true)).error).toBe(NOT_FROM_A_DEVICE)
  expect(window['remote.setBuildTasks']!(device.id, true)).toMatchObject({ devices: [{ buildTasks: true }] })
  window['remote.setBuildTasks']!(device.id, false)
  expect(access.status().devices[0]?.buildTasks).toBeUndefined()
  window['remote.setBuildTasks']!(device.id, true)
  const orders = new WorkOrders()
  ctx.provide('workOrders', orders)
  const { id, name } = ctx.bots.create({ name: 'Builder', role: '', runtime: 'session', model: device.id, instructions: '' })
  expect(await ask('work.next')).toMatchObject({ result: null })
  const order = { agentId: id, folder: join(dataDir, 'task'), prompt: 'Build the task.' }
  const offered = orders.offer(order)
  expect((await ask('work.handIn', 'Too soon.')).error).toBe('Take a work order first.')
  expect(await ask('work.next')).toMatchObject({ result: { agent: { id, name }, folder: order.folder, instructions: order.prompt } })
  expect((await ask('work.handIn', '  ')).error).toBe('Enter a summary.')
  expect((await ask('work.handIn', 'Finished.')).error).toBeUndefined()
  await expect(offered).resolves.toBe('Finished.')
  expect(await ask('work.next')).toMatchObject({ result: null })

  const released = expect(orders.offer(order)).rejects.toThrow('Unable to finish.')
  await ask('work.next')
  expect((await ask('work.release', 'Unable to finish.')).error).toBeUndefined()
  await released
  expect((await ask('projects.remove', project)).error).toBe(denial)
  expect(ctx.projects.project(project)).toBeDefined()
  expect((await ask('tasks.remove', task)).error).toBe('To let this coordinator delete tasks, turn on May delete projects under Devices in Settings.')
  expect(ctx.projects.task(task)).toBeDefined()
  expect((await ask('remote.setRemoveProjects', device.id, true)).error).toBe(NOT_FROM_A_DEVICE)

  window['remote.setRemoveProjects']!(device.id, true)
  expect(access.status().devices[0]?.removeProjects).toBe(true)
  expect((await ask('tasks.remove', task)).error).toBeUndefined()
  expect(ctx.projects.task(task)).toBeUndefined()
  expect((await ask('projects.remove', project)).error).toBeUndefined()
  expect(ctx.projects.project(project)).toBeUndefined()

  access.setScope(device.id, 'view')
  expect((await ask('work.next')).error).toBe(workPermission)
  expect(access.status().devices[0]?.removeProjects).toBeUndefined()
  expect(() => window['remote.setRemoveProjects']!(device.id, true)).toThrow('Only a device that coordinates')
  expect(access.status().devices[0]?.buildTasks).toBeUndefined()
  expect(() => window['remote.setBuildTasks']!(device.id, true)).toThrow('Only a device that coordinates')
  access.setScope(device.id, 'coordinate')
  expect(access.status().devices[0]?.buildTasks).toBeUndefined()
  expect((await ask('projects.remove', makeProject())).error).toBe(denial)
})

it('keeps a claimed order tied to its device, even when the agent is rebound', async () => {
  const orders = new WorkOrders()
  ctx.provide('workOrders', orders)
  const api = (deviceId: string) => createApi(ctx, { ...transport, local: false, scope: 'coordinate', buildTasks: true, deviceId }).handlers
  const owner = api('owner')
  const other = api('other')
  const agent = ctx.bots.create({ name: 'Builder', role: '', runtime: 'session', model: 'owner', instructions: '' })
  const offered = orders.offer({ agentId: agent.id, folder: dataDir, prompt: 'Build the task.' })
  expect(other['work.next']!()).toBeNull()
  expect(owner['work.next']!()).toMatchObject({ agent: { id: agent.id } })
  expect(() => other['work.handIn']!('Finished.')).toThrow('Take a work order first.')
  expect(() => other['work.release']!('Unable to finish.')).toThrow('Take a work order first.')
  ctx.bots.update(agent.id, { model: 'other' })
  expect(other['work.next']!()).toBeNull()
  expect(() => other['work.handIn']!('Finished.')).toThrow('Take a work order first.')
  expect(() => owner['work.release']!('Unable to finish.')).toThrow('Take a work order first.')
  ctx.bots.update(agent.id, { model: 'owner' })
  api('owner')['work.handIn']!('Finished.')
  await expect(offered).resolves.toBe('Finished.')
})

it('refuses a coordinator deleting a task through a linked computer', async () => {
  const task = ctx.projects.createTask({ projectId: makeProject(), name: 'Test task' }).id
  const coordinator = createApi(ctx, { ...transport, local: false, scope: 'coordinate', removeProjects: true }).handlers
  const linked = createApi(ctx, {
    ...transport, local: false, peer: 'other', asking: { for: { kind: 'coordinator', name: 'Helper' }, scope: 'coordinate' },
  }).handlers
  const denial = 'A coordinator can only delete tasks on the computer it is paired with.'
  expect(() => coordinator['nodes.call']!('other', 'tasks.remove', [task])).toThrow(denial)
  await expect(linked['tasks.remove']!(task)).rejects.toThrow(denial)
  expect(ctx.projects.task(task)).toBeDefined()
})

it.each([
  ['the app window', { local: true }],
  ['a device that may look and act', { local: false, scope: 'act' as const }],
])('allows %s to delete a task', async (_name, host) => {
  const task = ctx.projects.createTask({ projectId: makeProject(), name: 'Test task' }).id
  await createApi(ctx, { ...transport, ...host }).handlers['tasks.remove']!(task)
  expect(ctx.projects.task(task)).toBeUndefined()
})

it('allows the window to delete and refuses coordinator requests over a link', () => {
  const project = makeProject()
  const coordinator = createApi(ctx, { ...transport, local: false, scope: 'coordinate', removeProjects: true }).handlers
  const linked = createApi(ctx, {
    ...transport, local: false, peer: 'other', asking: { for: { kind: 'coordinator', name: 'Helper' }, scope: 'coordinate' },
  }).handlers
  expect(() => coordinator['nodes.call']!('other', 'projects.remove', [project])).toThrow('on the computer it is paired with')
  expect(() => linked['projects.remove']!(project)).toThrow('on the computer it is paired with')
  expect(ctx.projects.project(project)).toBeDefined()

  createApi(ctx, { ...transport, local: true }).handlers['projects.remove']!(project)
  expect(ctx.projects.project(project)).toBeUndefined()
  const linkedProject = makeProject()
  createApi(ctx, { ...transport, local: false, peer: 'other' }).handlers['projects.remove']!(linkedProject)
  expect(ctx.projects.project(linkedProject)).toBeUndefined()
})
