import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CoreEvent } from '../src/shared/contract'
import { sparkyOf } from '../src/shared/setup'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import { ProjectChat, projectBrief, projectChatId } from '../src/main/core/project-chat'
import { Projects } from '../src/main/core/projects'
import type { BotRuntime, RuntimeChatRequest } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'

let dataDir: string
let requests: RuntimeChatRequest[]

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-agent-project-chat-'))
  requests = []
})

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true })
})

const echo: BotRuntime = {
  id: 'echo',
  status: async () => ({ id: 'echo', label: 'Echo', where: 'In the test', local: true, state: 'ready', detail: '', models: ['m'], defaultModel: 'm', actions: [] }),
  async *chat(request) {
    requests.push(request)
    yield { type: 'text', delta: 'Two tasks left.' }
  },
}

async function core(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(ProjectChat)
  ctx.effect(() => ctx.runtimes.add(echo))
  return ctx
}

const until = async (check: () => boolean): Promise<void> => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5))
  expect(check()).toBe(true)
}

describe('project chat', () => {
  it('has Sparky answer with the board in view, in a conversation of its own', async () => {
    const ctx = await core()
    const sparky = sparkyOf(ctx.bots.list())
    if (sparky === undefined) throw new Error('Sparky is missing.')
    ctx.bots.update(sparky.id, { runtime: 'echo' })
    const scout = ctx.bots.create({ name: 'Scout', role: 'researcher', runtime: 'echo', model: '', instructions: '' })
    const launch = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Launch day', goal: 'Open on Friday.' })
    const menu = ctx.projects.createTask({ projectId: launch.id, name: 'Write the menu', agentId: scout.id, priority: 'High' })
    ctx.projects.record(menu.id, { status: 'Review', result: 'Six drinks and two cakes.' })
    ctx.projects.createTask({ projectId: launch.id, name: 'Print the flyers' })

    const events: CoreEvent[] = []
    ctx.on('turn/event', event => events.push(event))
    ctx.projectChat.send(launch.id, 'What is left?')
    await until(() => ctx.projectChat.history(launch.id).length === 2)

    expect(ctx.projectChat.history(launch.id).map(message => message.content)).toEqual(['What is left?', 'Two tasks left.'])
    expect(ctx.chats.history(sparky.id)).toEqual([])
    expect(events.every(event => 'chatId' in event && event.chatId === projectChatId(launch.id) && event.botId === sparky.id)).toBe(true)

    const instructions = requests[0]?.bot.instructions ?? ''
    expect(instructions.startsWith(sparky.instructions)).toBe(true)
    expect(instructions).toContain('the project "Launch day"')
    expect(instructions).toContain('Project goal: Open on Friday.')
    expect(instructions).toContain('- [Review] Write the menu · Scout · High')
    expect(instructions).toContain('Latest work: Six drinks and two cakes.')
    expect(instructions).toContain('- [Backlog] Print the flyers · nobody yet · Medium')

    ctx.projectChat.clear(launch.id)
    expect(existsSync(join(dataDir, 'chats', `${projectChatId(launch.id)}.json`))).toBe(false)
    expect(() => ctx.projectChat.send('missing', 'Hello')).toThrow('That project no longer exists.')
    await ctx.fiber.dispose()
  })

  it('briefs Sparky on an empty board and says who coordinates', () => {
    const sparky = { id: 's', name: 'Sparky', role: 'coordinator', runtime: 'echo', model: '', instructions: '', createdAt: 0 }
    const brief = projectBrief({ project: { id: 'p', orgId: 'o', name: 'Menu board', goal: '', createdAt: 0, updatedAt: 0 }, business: 'Two-Table Cafe', team: [sparky], tasks: [], sparky })
    expect(brief).toContain('for Two-Table Cafe')
    expect(brief).toContain('- Sparky: coordinator (you)')
    expect(brief).toContain('The board is empty.')
  })
})
