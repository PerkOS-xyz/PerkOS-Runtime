import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it } from 'vitest'
import { createApi } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { SparkyDesk } from '../src/main/core/sparky-desk'
import { checkActions } from '../src/main/core/sparky-proposals'
import { sparkyOf } from '../src/shared/setup'
import { parseHomeProposal, parseProposal } from '../src/shared/sparky-proposal'
import { sharedData } from './shared-data'

it('keeps the code-derived scope from the task draft when confirming it', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'perkos-sparky-scope-'))
  const ctx = new Context()
  try {
    await ctx.plugin(Orgs, { dataDir: folder })
    await ctx.plugin(Bots, { dataDir: folder })
    await sharedData(ctx, folder)
    await ctx.plugin(Projects, { dataDir: folder })
    const made = ctx.projects.create({ name: 'Project', orgId: ctx.orgs.active() })
    const project = ctx.projects.setFolder(made.id, folder)
    writeFileSync(join(folder, 'shared.ts'), 'export type Shared = string')
    writeFileSync(join(folder, 'caller.ts'), 'import type { Shared } from "./shared"')
    const actions = parseProposal(JSON.stringify([{ kind: 'create', name: 'Update Shared', files: ['shared.ts'] }]))
    const preview = checkActions(project, [], [], actions)
    const files = ['shared.ts', 'caller.ts']
    expect(preview[0]?.call).toEqual(['tasks.create', expect.objectContaining({ files })])
    writeFileSync(join(folder, 'later.ts'), 'import type { Shared } from "./shared"')
    expect(checkActions(project, [], [], actions, new Map(), false, preview)[0]?.call)
      .toEqual(['tasks.create', expect.objectContaining({ files })])
  } finally {
    await ctx.fiber.dispose()
    rmSync(folder, { recursive: true, force: true })
  }
})

it('accepts outside waits only on Home updates and validates the list', () => {
  const change = { kind: 'update', task: 'TASK-3', outsideWaits: ['api/TASK-6'] }
  expect(parseHomeProposal(JSON.stringify([{ project: 'admin', ...change }]))).toEqual([
    { projectId: 'admin', action: change },
  ])
  expect(() => parseProposal(JSON.stringify([change]))).toThrow('unsupported field')
  expect(() => parseHomeProposal(JSON.stringify([{ project: 'admin', ...change, outsideWaits: ['TASK-6'] }])))
    .toThrow('projectId/task code')
  expect(() => parseHomeProposal(JSON.stringify([{ project: 'admin', ...change, outsideWaits: Array(21).fill('api/TASK-6') }])))
    .toThrow('at most 20 waits')
})

it('previews, confirms, and clears outside waits and refuses missing references and cycles', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-sparky-outside-waits-'))
  const ctx = new Context()
  try {
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    await ctx.plugin(Chats, { dataDir })
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    await ctx.plugin(SparkyDesk, { dataDir })
    let answer = ''
    ctx.effect(() => ctx.runtimes.add({
      id: 'echo',
      status: async () => ({ id: 'echo', label: 'Echo', where: 'In the test', local: true, state: 'ready', detail: '', models: ['m'], defaultModel: 'm', actions: [] }),
      async *chat() { yield { type: 'text', delta: answer } },
    }))
    const sparky = sparkyOf(ctx.bots.list())!
    ctx.bots.update(sparky.id, { runtime: 'echo' })
    const orgId = ctx.orgs.active()
    const admin = ctx.projects.create({ name: 'PerkOS Admin', orgId })
    const api = ctx.projects.create({ name: 'PerkOS API', orgId })
    const form = ctx.projects.createTask({ projectId: admin.id, name: 'Build form' })
    const endpoint = ctx.projects.createTask({ projectId: api.id, name: 'Add endpoint' })
    const handlers = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined }).handlers
    const offer = async (...actions: unknown[]) => {
      answer = 'PROPOSE: ' + JSON.stringify(actions)
      const { turnId } = handlers['home.send']!('Change the waits.') as { turnId: string }
      const reply = () => ctx.chats.history(sparky.id).find(message => message.id === turnId)
      await expect.poll(reply).toBeDefined()
      return reply()!
    }
    const setWait = { project: admin.id, kind: 'update', task: form.code, outsideWaits: [api.id + '/' + endpoint.code] }
    const reverse = { project: api.id, kind: 'update', task: endpoint.code, outsideWaits: [admin.id + '/' + form.code] }
    for (const [actions, reason] of [
      [[{ ...setWait, outsideWaits: [api.id + '/TASK-999'] }], 'Task TASK-999 was not found'],
      [[{ ...setWait, outsideWaits: ['missing/TASK-1'] }], 'does not have the project of that wait'],
      [[setWait, reverse], 'would create a cycle'],
    ] as const) {
      const refused = await offer(...actions)
      expect(refused.card).toBeUndefined()
      expect(refused.content).toContain(reason)
    }

    const proposed = await offer(setWait)
    expect(proposed.card).toMatchObject({ kind: 'proposal', rows: [
      { details: ['Waits for PerkOS API: ' + endpoint.code + ' Add endpoint'] },
    ] })
    expect(ctx.projects.task(form.id, admin.id)?.outsideWaits).toBeUndefined()
    await handlers['home.decideProposal']!(proposed.id, true, 'button')
    expect(ctx.projects.task(form.id, admin.id)?.outsideWaits).toEqual([
      { projectId: api.id, taskId: endpoint.id, label: 'PerkOS API ' + endpoint.code, status: endpoint.status },
    ])

    const cycle = await offer(reverse)
    expect(cycle.card).toBeUndefined()
    expect(cycle.content).toContain('would create a cycle')

    const clear = await offer({ ...setWait, outsideWaits: [] })
    expect(clear.card).toMatchObject({ kind: 'proposal', rows: [{ details: ['Clear waits for other projects.'] }] })
    await handlers['home.decideProposal']!(clear.id, true, 'button')
    expect(ctx.projects.task(form.id, admin.id)?.outsideWaits ?? []).toEqual([])
  } finally {
    await ctx.fiber.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
