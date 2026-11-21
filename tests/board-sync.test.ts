import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { createApi } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { Brakes, PAUSED } from '../src/main/core/brakes'
import { Chats } from '../src/main/core/chats'
import { fileBox } from '../src/main/core/file-box'
import { Log } from '../src/main/core/log'
import { Nodes } from '../src/main/core/nodes'
import { OplogSync } from '../src/main/core/oplog-sync'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import type { BotRuntime } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { Secrets } from '../src/main/core/secrets'
import { Work } from '../src/main/core/work'
import { RemoteAccess } from '../src/main/remote'
import { sharedData } from './shared-data'
import { freePort } from './free-port'

const folders: string[] = []
interface Machine { ctx: Context; remote?: RemoteAccess; port: number }
const machines: Machine[] = []

/** An agent runtime that answers at once. */
const fake: BotRuntime = {
  id: 'fake',
  status: async () => ({ id: 'fake', label: 'Fake', where: 'In the test', local: true, state: 'ready', detail: 'Ready.', models: ['m'], defaultModel: 'm', actions: [] }),
  async *chat(request) {
    yield { type: 'text', delta: `Done: ${request.messages.at(-1)?.content.split('\n').find(line => line.startsWith('Your task:')) ?? ''}` }
  },
}

async function machine(serve: boolean, runtime = fake): Promise<Machine> {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-board-sync-'))
  folders.push(dataDir)
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
  await ctx.plugin(Nodes, { dataDir, link: { retryMinMs: 40, retryMaxMs: 150, silenceMs: 2000 } })
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Work, { github: async () => { throw new Error('Fake GitHub: unexpected call') }, dataDir, builderSpacingMs: 0 })
  await ctx.plugin(Log, { dataDir })
  await ctx.plugin(OplogSync)
  ctx.effect(() => ctx.runtimes.add(runtime))
  const made: Machine = { ctx, port: await freePort() }
  if (serve) {
    made.remote = new RemoteAccess(ctx, { dataDir, webRoot: join(dataDir, 'web'), port: made.port })
    await made.remote.enable()
  }
  machines.push(made)
  return made
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 15))
  if (!check()) throw new Error('timed out waiting')
}

afterEach(async () => {
  for (const each of machines.splice(0)) {
    await each.remote?.dispose()
    await each.ctx.fiber.dispose()
  }
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('one board across linked computers', () => {
  it.each(['free', 'updating', 'paused', 'full'] as const)('hands off a queued build to a %s computer', async destination => {
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    const runtime: BotRuntime = {
      ...fake,
      async *chat(request) {
        if (request.messages.at(-1)?.content.includes('Your task: Hold a slot')) await blocked
        yield* fake.chat(request)
      },
    }
    const source = await machine(false, runtime)
    const target = await machine(true, runtime)
    const project = source.ctx.projects.create({ orgId: source.ctx.orgs.active(), name: 'Move a waiting task' })
    target.ctx.projects.adopt({ id: project.id, name: project.name })
    const node = await source.ctx.nodes.link(`127.0.0.1:${target.port}`, target.remote!.pair().pairing!.code)
    await until(() => source.ctx.nodes.list()[0]?.state === 'online')
    const builder = (computer: Machine, name: string) => computer.ctx.bots.create({ name, role: 'builder', runtime: 'fake', model: '', instructions: '' })
    const from = builder(source, 'Old builder')
    const to = builder(target, 'New builder')
    const api = createApi(source.ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined })
    try {
      const hold = source.ctx.projects.createTask({ projectId: project.id, name: 'Hold a slot', agentId: from.id })
      source.ctx.work.start(hold.id)
      await until(() => source.ctx.projects.task(hold.id)?.dispatchState === 'working')
      const task = source.ctx.projects.createTask({ projectId: project.id, name: 'Move me', agentId: from.id })
      source.ctx.work.start(task.id)
      expect(source.ctx.work.states()).toContainEqual(expect.objectContaining({ taskId: task.id, state: 'queued' }))
      const updater = { updating: true, holdingStarts: true, applying: true, beforeWork: async () => true }
      if (destination === 'updating') target.ctx.nodes.updater = updater as never
      if (destination === 'paused') {
        await target.ctx.plugin(Brakes)
        target.ctx.brakes.stop()
      }
      if (destination === 'full') {
        target.ctx.work.setBuilderLimit(1)
        const busy = target.ctx.projects.createTask({ projectId: project.id, name: 'Hold a slot', agentId: builder(target, 'Busy builder').id })
        target.ctx.work.start(busy.id)
        await until(() => target.ctx.projects.task(busy.id)?.dispatchState === 'working')
      }

      await api.handlers['tasks.update']!(task.id, { ownerNode: node.id, agentId: to.id })
      await until(() => !source.ctx.work.states().some(run => run.taskId === task.id))
      expect(source.ctx.work.states()).toContainEqual(expect.objectContaining({ taskId: hold.id, state: 'working' }))
      if (destination === 'updating') {
        await until(() => source.ctx.projects.task(task.id)?.dispatchState === 'after_update')
        expect(target.ctx.work.states().some(run => run.taskId === task.id)).toBe(false)
        expect((await target.ctx.log.query({ eventPrefix: 'task.start_deferred' })).entries)
          .toContainEqual(expect.objectContaining({ taskId: task.id, msg: 'Starts after the update' }))
        updater.updating = updater.applying = updater.holdingStarts = false
        updater.beforeWork = async () => false
        target.ctx.nodes.publishVersion()
      }
      if (destination === 'paused') {
        await until(() => source.ctx.projects.task(task.id)?.waitNotice === PAUSED)
        target.ctx.brakes.resume()
      }
      if (destination === 'full') {
        await until(() => source.ctx.projects.task(task.id)?.waitNotice?.includes('1 of 1 slots in use') === true)
        release()
      }
      await until(() => target.ctx.projects.task(task.id)?.status === 'Review')
      expect(target.ctx.projects.task(task.id)).toMatchObject({ result: 'Done: Your task: Move me', agentId: to.id })
      expect(target.ctx.projects.task(task.id)?.waitNotice).toBeUndefined()
      const data = {
        from: { ownerNode: source.ctx.nodes.self().id, agentId: from.id },
        to: { ownerNode: target.ctx.nodes.self().id, agentId: to.id },
        state: 'waiting',
      }
      for (const { ctx } of [source, target]) {
        expect((await ctx.log.query({ eventPrefix: 'task.moved' })).entries).toMatchObject([{ taskId: task.id, data }])
      }
      expect((await target.ctx.log.query({ eventPrefix: 'task.started' })).entries).toContainEqual(expect.objectContaining({ taskId: task.id }))
      if (destination === 'free') {
        await api.handlers['tasks.update']!(hold.id, { ownerNode: node.id, agentId: to.id })
        await until(() => target.ctx.projects.task(hold.id)?.ownerNode === node.id)
        expect(target.ctx.projects.task(hold.id)?.dispatchState).toBe('working')
        expect(target.ctx.work.states().some(run => run.taskId === hold.id)).toBe(false)
        expect(source.ctx.work.states()).toContainEqual(expect.objectContaining({ taskId: hold.id, state: 'working' }))
        for (const { ctx } of [source, target]) {
          expect((await ctx.log.query({ eventPrefix: 'task.moved' })).entries)
            .toContainEqual(expect.objectContaining({ taskId: hold.id, data: expect.objectContaining({ ...data, state: 'running' }) }))
        }
      }
    } finally {
      release()
      api.dispose()
      await until(() => [...source.ctx.work.states(), ...target.ctx.work.states()].every(run => run.state !== 'working'))
    }
  }, 20_000)

  it('keeps fields from same-code tasks on their own boards through sync and deletion', async () => {
    const source = await machine(true)
    const target = await machine(false)
    const projects = ['Cafe', 'Bakery'].map(name => source.ctx.projects.create({ orgId: source.ctx.orgs.active(), name }))
    const tasksToSync = projects.map(project => {
      target.ctx.projects.adopt({ id: project.id, name: project.name })
      const tasks = Array.from({ length: 4 }, (_, index) => source.ctx.projects.createTask({ projectId: project.id, name: `Step ${index + 1}` }))
      return source.ctx.projects.createTask({
        projectId: project.id, name: project.name, prompt: `Build ${project.name}`, acceptance: `Check ${project.name}`, parents: [tasks[3]!.id],
      })
    })
    const first = tasksToSync[0]!
    const second = tasksToSync[1]!
    expect(first.code).toBe('TASK-5')
    expect(second.code).toBe(first.code)

    const node = await target.ctx.nodes.link(`127.0.0.1:${source.port}`, source.remote!.pair().pairing!.code)
    await until(() => target.ctx.nodes.list()[0]?.state === 'online')
    await target.ctx.oplogSync.sync(node.id)
    const boardTask = (task: typeof first) => target.ctx.projects.board(task.projectId).find(each => each.code === 'TASK-5')
    const fields = ({ id, name, prompt, acceptance, parents }: typeof first) => ({ id, name, prompt, acceptance, parents })
    expect(boardTask(first)).toMatchObject(fields(first))
    expect(boardTask(second)).toMatchObject(fields(second))

    source.ctx.projects.removeTask(second.id)
    await target.ctx.oplogSync.sync(node.id)
    expect(boardTask(first)).toMatchObject(fields(first))
    expect(boardTask(second)).toBeUndefined()
  }, 20_000)

  it('syncs project themes and clearing them to a linked computer', async () => {
    const source = await machine(true)
    const target = await machine(false)
    const project = source.ctx.projects.create({ orgId: source.ctx.orgs.active(), name: 'Studio' })
    target.ctx.projects.adopt({ id: project.id, name: project.name })
    const node = await target.ctx.nodes.link(`127.0.0.1:${source.port}`, source.remote!.pair().pairing!.code)
    await until(() => target.ctx.nodes.list()[0]?.state === 'online')
    const update = createApi(source.ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined }).handlers['projects.update']
    const published: unknown[] = []
    target.ctx.on('projects/changed', projects => { published.push(projects.find(each => each.id === project.id)?.theme) })
    const custom = { name: 'Studio colors', version: 1, scheme: 'light', tokens: { '--text': '#123456' } }

    for (const theme of ['copper', custom, null]) {
      await update?.(project.id, { theme })
      await target.ctx.oplogSync.sync(node.id)
      expect(target.ctx.projects.project(project.id)?.theme).toEqual(theme ?? undefined)
      expect(published.at(-1)).toEqual(theme ?? undefined)
    }
    expect(() => update?.(project.id, { theme: { ...custom, tokens: { '--text': 'url(example)' } } })).toThrow('Invalid value for --text.')
    expect(() => update?.(project.id, { theme: 'custom-local-id' })).toThrow('Choose a built-in theme or a custom palette.')
    expect(source.ctx.projects.project(project.id)?.theme).toBeUndefined()
  }, 20_000)

  it('shows a task made on the laptop on the studio, runs it there, and brings the work back', async () => {
    const studio = await machine(true)
    const laptop = await machine(false)
    const chef = studio.ctx.bots.create({ name: 'Chef', role: 'cook', runtime: 'fake', model: '', instructions: '' })
    const code = studio.remote?.pair().pairing?.code ?? ''
    const node = await laptop.ctx.nodes.link(`127.0.0.1:${studio.port}`, code)
    await until(() => laptop.ctx.nodes.list()[0]?.state === 'online')
    const project = laptop.ctx.projects.create({ orgId: laptop.ctx.orgs.active(), name: 'Launch day', goal: 'Open on Friday.' })
    studio.ctx.projects.adopt({ id: project.id, name: project.name })
    const window = createApi(laptop.ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined }).handlers

    // Made on the laptop for the studio's agent: it shows on both boards.
    const task = await window['tasks.create']?.({ projectId: project.id, name: 'Price the menu', agentId: chef.id, ownerNode: node.id }) as { id: string }
    expect(laptop.ctx.projects.task(task.id)).toMatchObject({ agentId: chef.id, ownerNode: node.id, ownerName: node.name })
    await until(() => studio.ctx.projects.task(task.id)?.name === 'Price the menu')

    // Started from the laptop, it runs on the studio; the work comes back to the laptop's board.
    await window['tasks.start']?.(task.id)
    await until(() => laptop.ctx.projects.task(task.id)?.status === 'Review')
    expect(laptop.ctx.projects.task(task.id)).toMatchObject({ result: 'Done: Your task: Price the menu', ownerNode: node.id })
    expect(laptop.ctx.projects.task(task.id)?.dispatchState).toBeUndefined()
    expect(laptop.ctx.work.states()).toEqual([])
    expect(() => laptop.ctx.projects.record(task.id, { result: 'From the laptop' })).toThrow(/only it records the work/)

    // The studio moves it, and the change comes back.
    studio.ctx.projects.updateTask(task.id, { status: 'Done' })
    await until(() => laptop.ctx.projects.task(task.id)?.status === 'Done')
    expect(laptop.ctx.projects.task(task.id)?.conflicts).toBeUndefined()

    // A project the studio does not work on cannot send it a task to run.
    const other = laptop.ctx.projects.create({ orgId: laptop.ctx.orgs.active(), name: 'Only here' })
    const stranded = laptop.ctx.projects.createTask({ projectId: other.id, name: 'Count the chairs', agentId: chef.id, ownerNode: node.id })
    await expect(Promise.resolve(window['tasks.start']?.(stranded.id))).rejects.toThrow(/does not work on this project yet/)
  }, 20_000)
})
