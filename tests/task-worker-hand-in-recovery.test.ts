import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it } from 'vitest'
import operationsRoutine from '../docs/desks/operations-routine.json'
import { createApi, WORK_PERMISSION, type ApiHost } from '../src/main/api'
import { TASK, projectScope } from '../src/main/core/board'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { Work } from '../src/main/core/work'
import * as session from '../src/main/plugins/runtime-session'
import type { DeviceView } from '../src/shared/contract'
import { readDesk } from '../src/shared/desks'
import { sharedData } from './shared-data'

const device: DeviceView = { id: 'desk-worker', name: 'Desk worker', pairedAt: 0, online: true, mcp: true, buildTasks: true }
const host: ApiHost = {
  local: false, scope: 'coordinate', mcp: true, buildTasks: true, deviceId: device.id,
  pickFolder: async () => undefined, openExternal: async () => {},
}

async function openRuntime(dataDir: string) {
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(session, { devices: () => [device] })
  await ctx.plugin(Work, { dataDir, builderSpacingMs: 0, github: async () => { throw new Error('No Git provider in this fixture.') } })
  ctx.work.setBuilderLimit(8)
  return ctx
}

it.each(['recorded', 'interrupted'] as const)('recovers a %s exact Task worker hand-in after reopening its Desk', async state => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-task-worker-receipt-')))
  let ctx = await openRuntime(dataDir)
  const apis: ReturnType<typeof createApi>[] = []
  try {
    const desk = readDesk(operationsRoutine)
    const orgId = ctx.orgs.active()
    const agent = ctx.bots.create({ name: device.name, role: 'builder', runtime: 'session', model: device.id, orgId, instructions: '' })
    const project = ctx.projects.create({ orgId, name: desk.name })
    const folder = join(dataDir, 'operations')
    const alias = join(dataDir, 'operations-alias')
    mkdirSync(folder)
    symlinkSync(folder, alias, 'junction')
    ctx.projects.setFolder(project.id, alias)
    ctx.projects.setDesk(project.id, { id: desk.id, name: desk.name, version: desk.version, descriptor: desk }, [
      { seat: 'investigate', role: 'builder', nodeId: ctx.nodes.self().id, agentId: agent.id, agentName: agent.name },
    ])
    ctx.projects.setAutoRun(project.id, false)
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Confirm the synthetic anomaly',
      agentId: agent.id, prompt: 'Write a short finding.', files: ['finding.md'] })
    const connect = (overrides: Partial<ApiHost> = {}) => {
      const api = createApi(ctx, { ...host, workProjectId: project.id, ...overrides })
      apis.push(api)
      return api
    }
    const take = async (api: ReturnType<typeof createApi>) => {
      const next = () => api.handlers['work.next']!() as { folder: string; assignmentId?: string } | null
      await expect.poll(() => {
        const current = ctx.projects.task(task.id)
        return { offered: ctx.workOrders.open(agent.id) !== undefined, status: current?.status, reason: current?.error ?? current?.waitNotice }
      }, { timeout: 10_000 }).toMatchObject({ offered: true, status: 'In progress' })
      const order = next()
      expect.assert(order?.assignmentId !== undefined, 'The scoped worker should receive an exact assignment.')
      return { folder: order.folder, assignmentId: order.assignmentId }
    }
    const reviewCount = () => ctx.oplog.history(projectScope(project.id), TASK, 'status')
      .filter(entry => entry.entityId === task.id && entry.value === 'Review').length
    const first = connect()
    ctx.work.start(task.id, { kind: 'person' })
    const order = await take(first)
    const runId = ctx.projects.task(task.id)?.attempt?.runId
    expect(runId).toEqual(expect.any(String))
    expect(order.folder).toBe(folder)
    expect(existsSync(join(order.folder, '.git'))).toBe(false)
    writeFileSync(join(order.folder, 'finding.md'), 'Synthetic variance confirmed.\n')
    if (state === 'interrupted') ctx.db.database.exec(`
      CREATE TEMP TRIGGER abort_task_worker_receipt BEFORE UPDATE OF recorded ON task_worker_hand_ins
      WHEN NEW.recorded = 1 BEGIN SELECT RAISE(ABORT, 'Synthetic receipt commit denied'); END
    `)
    const summary = 'Synthetic finding saved.'
    await expect((async () => {
      expect(first.handlers['work.handInExact']!(order.assignmentId, summary)).toEqual({
        status: 'submitted', assignmentId: order.assignmentId, receiptState: 'pending',
      })
      throw new Error('The worker never received the reply.')
    })()).rejects.toThrow('The worker never received the reply.')
    await expect.poll(() => ctx.projects.task(task.id), { timeout: 10_000 }).toMatchObject(state === 'recorded'
      ? { status: 'Review', result: summary, attempt: { runId }, folderDeliveries: [{ runId }] }
      : { status: 'Backlog', error: expect.stringContaining('Synthetic receipt commit denied'), attempt: { runId } })
    await expect.poll(() => ctx.work.states()).toEqual([])
    expect(reviewCount()).toBe(state === 'recorded' ? 1 : 0)

    first.dispose()
    await ctx.fiber.dispose()
    ctx = await openRuntime(dataDir)
    const reopened = connect()
    const handIn = reopened.handlers['work.handInExact']!
    const receipt = { status: 'submitted', assignmentId: order.assignmentId, receiptState: state }
    expect(handIn(order.assignmentId, summary)).toEqual(receipt)
    expect(handIn(order.assignmentId, summary)).toEqual(receipt)
    expect(ctx.projects.task(task.id)?.attempt?.runId).toBe(runId)
    expect(ctx.work.states()).toEqual([])
    expect(reviewCount()).toBe(state === 'recorded' ? 1 : 0)
    expect(() => handIn(order.assignmentId, 'Changed summary.')).toThrow('does not match')
    ctx.projects.setFolder(project.id, mkdtempSync(join(dataDir, 'different-operations-')))
    expect(() => handIn(order.assignmentId, summary)).toThrow('does not match')
    ctx.projects.setFolder(project.id, alias)
    const other = ctx.projects.create({ orgId, name: 'Different Desk' })
    for (const wrong of [connect({ workProjectId: other.id }), connect({ deviceId: 'different-worker' })]) {
      expect(() => wrong.handlers['work.handInExact']!(order.assignmentId, summary)).toThrow('does not match')
    }
    expect(() => connect({ buildTasks: false }).handlers['work.handInExact']!(order.assignmentId, summary)).toThrow(WORK_PERMISSION)

    if (state === 'recorded') await ctx.work.sendBack(task.id, 'Check this again.', 'person')
    else ctx.work.start(task.id, { kind: 'person' })
    const newer = await take(reopened)
    expect(newer.assignmentId).not.toBe(order.assignmentId)
    expect(ctx.projects.task(task.id)?.attempt?.runId).not.toBe(runId)
    expect(() => handIn(order.assignmentId, summary)).toThrow('does not match')
    expect(ctx.workOrders.open(agent.id)?.assignment?.id).toBe(newer.assignmentId)
    ctx.work.stop(task.id, { kind: 'person' })
  } finally {
    for (const api of apis) api.dispose()
    await ctx.fiber.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
}, 25_000)
