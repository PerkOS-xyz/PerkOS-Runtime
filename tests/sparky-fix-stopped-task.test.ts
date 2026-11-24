import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { createApi } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import { ProjectChat } from '../src/main/core/project-chat'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { SparkyDesk } from '../src/main/core/sparky-desk'
import { Work } from '../src/main/core/work'
import { sparkyOf } from '../src/shared/setup'
import { sharedData } from './shared-data'

async function fixture(run: (test: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-fix-stopped-'))
  const ctx = new Context()
  try {
    await run(await setup(ctx, dataDir))
  } finally {
    await ctx.fiber.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

async function setup(ctx: Context, dataDir: string) {
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(ProjectChat)
  await ctx.plugin(Work, { dataDir })
  await ctx.plugin(SparkyDesk, { dataDir })
  let reply = ''
  ctx.effect(() => ctx.runtimes.add({
    id: 'echo',
    status: async () => ({ id: 'echo', label: 'Echo', where: 'In the test', local: true, state: 'ready', detail: '', models: ['m'], defaultModel: 'm', actions: [] }),
    async *chat() { yield { type: 'text', delta: reply } },
  }))
  const sparky = sparkyOf(ctx.bots.list())!
  ctx.bots.update(sparky.id, { runtime: 'echo' })
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Demo run' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Fix checkout', files: ['src/cart.ts'] })
  const read = () => ctx.projects.task(task.id, project.id)!
  const api = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined }).handlers
  const start = vi.spyOn(ctx.work, 'start').mockImplementation(id => {
    ctx.projects.record(id, { status: 'In progress', dispatchState: 'queued' })
  })
  const sendBack = vi.spyOn(ctx.work, 'sendBack')
  const update = { kind: 'update', task: task.code, files: ['src/cart.ts', 'src/checkout.ts'] }
  async function ask(actions: unknown[], home = true) {
    reply = 'I found the fix.\nPROPOSE: ' + JSON.stringify(home ? actions.map(action => ({ project: project.id, ...action as object })) : actions)
    const { turnId } = (home ? api['home.send']!('Fix the stopped checkout task') : api['projects.sparky.send']!(project.id, 'Fix the stopped checkout task')) as { turnId: string }
    return await vi.waitFor(() => {
      const message = (home ? ctx.chats.history(sparky.id) : ctx.sparkyDesk.history(project.id)).find(message => message.id === turnId)
      expect(message).toBeDefined()
      return message!
    }, { timeout: 5000 })
  }
  return { ctx, api, project, task, read, start, sendBack, update, ask }
}

it('puts a file update and send-back on the same Home card with automatic fixes off', async () => {
  await fixture(async ({ ctx, api, project, task, read, start, sendBack, update, ask }) => {
    ctx.projects.record(task.id, { status: 'In progress', dispatchState: 'failed', failures: 2 })
    expect(ctx.projects.project(project.id)?.fixStoppedTasks).toBe(false)
    const answer = await ask([update])
    const note = 'Allowed files now include src/checkout.ts.'
    expect(answer.card).toMatchObject({ kind: 'proposal', available: true, rows: [
      { label: expect.stringContaining('Change') },
      { label: expect.stringContaining('Send back'), details: [note] },
    ] })
    expect(read().files).toEqual(['src/cart.ts'])
    expect(sendBack).not.toHaveBeenCalled()
    await api['home.decideProposal']!(answer.id, true, 'button')
    expect(read()).toMatchObject({ files: update.files, feedback: note, dispatchState: 'queued' })
    expect(start).toHaveBeenCalledOnce()
  })
})

it('applies a round-limit fix immediately and reports it in the project chat', async () => {
  await fixture(async ({ ctx, api, project, task, read, start, update, ask }) => {
    await api['projects.update']!(project.id, { fixStoppedTasks: true })
    expect(ctx.projects.project(project.id)?.fixStoppedTasks).toBe(true)
    ctx.projects.record(task.id, { status: 'Review', reviewNotice: 'Stopped after 3 reviewer rounds. The person needs to review this task.', reviewRounds: 3 })
    const answer = await ask([update], false)
    expect(answer.card).toBeUndefined()
    expect(read()).toMatchObject({ files: update.files, dispatchState: 'queued', feedback: expect.stringContaining('src/checkout.ts') })
    expect(read().reviewRounds).toBeUndefined()
    expect(start).toHaveBeenCalledOnce()
    expect(ctx.projectChat.history(project.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ content: expect.stringMatching(/Sparky sent back .*Allowed files now include src\/checkout.ts\./) }),
    ]))
  })
})

it('sends a stopped task back to wait for its new prerequisite', async () => {
  await fixture(async ({ ctx, api, project, task, read, start, ask }) => {
    await api['projects.update']!(project.id, { fixStoppedTasks: true })
    const builder = ctx.bots.create({ name: 'Checkout builder', role: 'Builder', runtime: 'echo', model: 'm', instructions: '' })
    const prerequisite = ctx.projects.createTask({ projectId: project.id, name: 'Prepare checkout fixtures' })
    ctx.projects.updateTask(task.id, { agentId: builder.id })
    ctx.projects.record(task.id, { status: 'In progress', dispatchState: 'failed', failures: 2 })
    start.mockRestore()
    const answer = await ask([{ kind: 'update', task: task.code, waits: [prerequisite.code] }])
    expect(answer.card).toBeUndefined()
    expect(answer.content).toContain('Done: Send back')
    expect(read()).toMatchObject({ status: 'Backlog', parents: [prerequisite.id], feedback: 'Added waits for ' + prerequisite.code + '.' })
    expect(read().waitNotice).toContain('has no folder for this project yet')
    expect(ctx.work.states()).toEqual([])
  })
})

it('does not automatically retry the same stop after the restart is refused', async () => {
  await fixture(async ({ ctx, api, project, task, sendBack, update, ask }) => {
    await api['projects.update']!(project.id, { fixStoppedTasks: true })
    ctx.projects.record(task.id, { status: 'In progress', dispatchState: 'failed', failures: 2 })
    sendBack.mockImplementation(() => { throw new Error('Everything is stopped. Press Resume first.') })
    const first = await ask([update])
    expect(first.content).toContain('Everything is stopped')
    const second = await ask([{ ...update, files: [...update.files, 'src/payment.ts'] }])
    expect(second.card).toMatchObject({ kind: 'proposal', available: true })
    expect(sendBack).toHaveBeenCalledOnce()
    expect(ctx.projectChat.history(project.id).filter(message => message.content.includes('could not send it back'))).toHaveLength(1)
  })
})

it.each(['done', 'approve', 'merge', 'delete', 'routine-remove'])('keeps %s out of automatic stopped-task fixes', async kind => {
  await fixture(async ({ ctx, api, project, task, read, sendBack, update, ask }) => {
    await api['projects.update']!(project.id, { fixStoppedTasks: true })
    ctx.projects.record(task.id, { status: 'Review', reviewNotice: 'Stopped after 3 reviewer rounds.' })
    const removal = kind === 'routine-remove'
    const routine = removal ? ctx.projects.saveRoutine({
      projectId: project.id, name: 'Check checkout', prompt: 'Check the checkout', every: { kind: 'hours', hours: 6 }, enabled: true,
      ownerNode: ctx.nodes.self().id, agentId: sparkyOf(ctx.bots.list())!.id,
    }) : undefined
    const action = routine === undefined ? { kind, task: task.code, reason: 'Finished by another task.' }
      : { kind, routine: routine.id }
    const answer = await ask([update, action], false)
    if (kind === 'done' || removal) expect(answer.card).toMatchObject({ kind: 'proposal', available: true })
    else expect(answer.content).toContain('No proposal was made.')
    expect(read()).toMatchObject({ status: 'Review', files: ['src/cart.ts'] })
    expect(sendBack).not.toHaveBeenCalled()
    if (removal) expect(ctx.projects.routines(project.id)).toHaveLength(1)
  })
})
