import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { projectChatId } from '../src/shared/chats'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Home } from '../src/main/core/home'
import { LiveTurns } from '../src/main/core/live'
import { Orgs } from '../src/main/core/orgs'
import { ProjectChat } from '../src/main/core/project-chat'
import { Projects } from '../src/main/core/projects'
import { sharedData } from './shared-data'
import type { BotRuntime } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { Work } from '../src/main/core/work'

let dataDir: string
let ctx: Context

const echo: BotRuntime = {
  id: 'echo',
  status: async () => ({ id: 'echo', label: 'Echo', where: 'In the test', local: true, state: 'ready', detail: 'Ready.', models: ['e-1'], defaultModel: 'e-1', actions: [] }),
  async *chat(request) {
    yield { type: 'text', delta: `you said ${request.messages.at(-1)?.content ?? ''}` }
  },
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10))
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-overview-'))
  ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(LiveTurns)
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Work, { github: async () => { throw new Error('Fake GitHub: unexpected call') }, dataDir })
  await ctx.plugin(ProjectChat)
  await ctx.plugin(Home)
  ctx.effect(() => ctx.runtimes.add(echo))
})

afterEach(async () => {
  await ctx.fiber.dispose()
  rmSync(dataDir, { recursive: true, force: true })
})

describe('projects at a glance', () => {
  it('lists each project\'s conversations, who works now and what waits for the person', async () => {
    const org = ctx.orgs.defaultOrg()
    const quiet = ctx.projects.create({ orgId: org.id, name: 'Quiet' })
    const busy = ctx.projects.create({ orgId: org.id, name: 'Cafe site' })
    const builder = ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'echo', model: '', instructions: '' })

    ctx.projectChat.send(busy.id, 'Hi', builder.id)
    await until(() => ctx.chats.history(projectChatId(busy.id, builder.id)).length === 2)
    const review = ctx.projects.createTask({ projectId: busy.id, name: 'Menu' })
    ctx.projects.record(review.id, { status: 'Review', result: 'Five dishes.' })

    // An answer running now that asks the person for an approval.
    const chatId = projectChatId(busy.id, builder.id)
    ctx.emit('turn/event', { type: 'turn/start', botId: builder.id, chatId, turnId: 't1', source: 'Echo' })
    ctx.emit('turn/event', { type: 'turn/approval', botId: builder.id, chatId, turnId: 't1', approval: { id: 'a1', tool: 'bash', reason: 'Run npm publish', state: 'asking' } })

    const [first, second] = ctx.home.projects()
    expect(first).toMatchObject({ projectId: busy.id, name: 'Cafe site', working: 0, waiting: 2, needsYou: 1 })
    expect(first?.threads).toEqual([{ chatId, botId: builder.id, title: 'Builder', at: expect.any(Number) as number, state: 'waiting' }])
    const statusAt = ctx.projects.board(busy.id).find(task => task.id === review.id)!.statusAt!
    expect(first?.waitingSince).toBe(Math.min(statusAt, first!.threads[0]!.at))
    expect(second).toMatchObject({ projectId: quiet.id, working: 0, waiting: 0, needsYou: 0, threads: [] })

    ctx.emit('turn/event', { type: 'turn/approval', botId: builder.id, chatId, turnId: 't1', approval: { id: 'a1', tool: 'bash', reason: 'Run npm publish', state: 'allowed' } })
    expect(ctx.home.projects()[0]).toMatchObject({ working: 1, waiting: 1, waitingSince: statusAt })
    expect(ctx.home.projects()[0]?.threads[0]?.state).toBe('working')
  })

  it('reuses overview and summary reads until their inputs change', async () => {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Cached' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Menu' })
    const overview = ctx.home.projects()
    const summary = await ctx.home.summary()
    expect(ctx.home.projects()).toBe(overview)
    expect(await ctx.home.summary()).toBe(summary)
    ctx.projects.record(task.id, { status: 'Review', result: 'Five dishes.' })
    expect(ctx.home.projects()[0]?.waiting).toBe(1)
    expect(await ctx.home.summary()).toBe(summary)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5_000)
    try {
      expect((await ctx.home.summary()).projects[0]?.review).toBe(1)
    } finally {
      clock.mockRestore()
    }
    const chat = projectChatId(project.id)
    ctx.chats.post(chat, 'sparky', 'The menu is ready.')
    expect(ctx.home.projects()[0]?.threads).toHaveLength(1)
    ctx.chats.clear(chat)
    expect(ctx.home.projects()[0]?.threads).toEqual([])
  })

  it('takes on a project another computer works on, under the same id, in the business of the same name', () => {
    const cafe = ctx.orgs.create('Two-Table Cafe')
    const adopted = ctx.projects.adopt({ id: 'shared-project-1', name: 'PerkOS-App', goal: 'Ship nodes.', business: 'two-table cafe' })
    expect(adopted).toMatchObject({ id: 'shared-project-1', orgId: cafe.id, name: 'PerkOS-App', goal: 'Ship nodes.' })
    // Taking it on again changes nothing.
    ctx.projects.setFolder('shared-project-1', dataDir)
    expect(ctx.projects.adopt({ id: 'shared-project-1', name: 'Renamed' })).toMatchObject({ name: 'PerkOS-App', folder: dataDir })
    const other = ctx.projects.adopt({ id: 'other', name: 'Elsewhere', business: 'No such business' })
    expect(ctx.orgs.list().find(org => org.id === other.orgId)?.name).toBe('No such business')
    expect(() => ctx.projects.adopt({ id: 'not an id!', name: 'Bad' })).toThrow('Invalid project id.')
  })
})
