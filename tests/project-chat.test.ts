import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CoreEvent } from '../src/shared/contract'
import { sparkyOf } from '../src/shared/setup'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Knowledge } from '../src/main/core/knowledge'
import { Orgs } from '../src/main/core/orgs'
import { ProjectChat, mentioned, projectBrief, projectChatId } from '../src/main/core/project-chat'
import { Projects } from '../src/main/core/projects'
import { sharedData } from './shared-data'
import type { BotRuntime, RuntimeChatRequest } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'

let dataDir: string
let requests: RuntimeChatRequest[]
/** What each agent answers, by name; anyone else says "Two tasks left." */
let answers: Record<string, string>

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-agent-project-chat-'))
  requests = []
  answers = {}
})

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true })
})

const echo: BotRuntime = {
  id: 'echo',
  status: async () => ({ id: 'echo', label: 'Echo', where: 'In the test', local: true, state: 'ready', detail: '', models: ['m'], defaultModel: 'm', actions: [] }),
  async *chat(request) {
    requests.push(request)
    yield { type: 'text', delta: answers[request.bot.name] ?? 'Two tasks left.' }
  },
}

async function core(directory = dataDir): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir: directory })
  await ctx.plugin(Bots, { dataDir: directory })
  await ctx.plugin(Chats, { dataDir: directory })
  await sharedData(ctx, directory)
  await ctx.plugin(Projects, { dataDir: directory })
  await ctx.plugin(ProjectChat)
  ctx.effect(() => ctx.runtimes.add(echo))
  return ctx
}

const until = async (check: () => boolean): Promise<void> => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5))
  expect(check()).toBe(true)
}

describe('project chat', () => {
  it('filters notes and prior replies for each speaker’s route', async () => {
    const ctx = await core()
    try {
      await ctx.plugin(Knowledge, { dir: join(dataDir, 'knowledge') })
      ctx.runtimes.add({
        ...echo, id: 'on-device', chatOnly: true,
        status: async () => ({ ...await echo.status(), id: 'on-device', modelRouteClasses: {} }),
        route: async model => ({
          id: 'on-device', label: 'On device', routeClass: 'local', model, baseURL: 'http://127.0.0.1', apiKey: '',
          contextWindow: 32_000, maxTokens: 4_000,
        }),
      })
      ctx.runtimes.add({ ...echo, id: 'online', status: async () => ({ ...await echo.status(), id: 'online', local: false, routeClass: 'free' }) })
      ctx.bots.update(sparkyOf(ctx.bots.list())!.id, { runtime: 'on-device' })
      const scout = ctx.bots.create({ name: 'Scout', role: 'researcher', runtime: 'online', model: '', instructions: '' })
      const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Launch day' })
      const scope = `project:${project.id}`
      const note = ctx.knowledge.write(scope, { title: 'Private launch venue', body: 'The launch is at Willow Hall.' })
      ctx.knowledge.write(scope, { title: 'Launch hours', body: 'Doors open at six.' })
      const menu = ctx.knowledge.write(scope, { title: 'Private menu', body: 'Dinner includes soup.' })
      answers.Sparky = 'The launch is at Willow Hall. @Scout'

      ctx.projectChat.send(project.id, 'Where is the launch?')
      await until(() => ctx.projectChat.history(project.id).length === 3)
      expect(requests[1]?.bot.instructions).toContain('Willow Hall')
      expect(requests[1]?.messages[0]?.content).toContain('Willow Hall')

      ctx.knowledge.setPrivacy({ kind: 'note', id: note.id }, 'private')
      ctx.knowledge.setPrivacy({ kind: 'note', id: menu.id }, 'private')
      ctx.projectChat.send(project.id, 'What about the launch?')
      await until(() => ctx.projectChat.history(project.id).length === 6)
      expect(requests[2]?.bot.instructions).toContain('Willow Hall')
      const scoutTurn = requests[3]!
      expect(scoutTurn.bot.instructions).toContain('Doors open at six.')
      expect(scoutTurn.bot.instructions).not.toMatch(/Willow Hall|Private launch venue|Private menu/)
      expect(scoutTurn.messages[0]?.content).not.toContain('Willow Hall')

      ctx.projectChat.send(project.id, 'Where is the launch?', scout.id)
      await until(() => ctx.projectChat.history(project.id, scout.id).length === 2)
      expect(requests[4]?.bot.instructions).toContain('Doors open at six.')
      expect(requests[4]?.bot.instructions).not.toContain('Willow Hall')
    } finally {
      await ctx.fiber.dispose()
    }
  })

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
    expect(instructions).toContain('the project chat of "Launch day"')
    expect(instructions).toContain('Project goal: Open on Friday.')
    expect(instructions).toContain('- [Review] TASK-1 Write the menu · Scout · High')
    expect(instructions).toContain('Latest work: Six drinks and two cakes.')
    expect(instructions).toContain('- [Backlog] TASK-2 Print the flyers · nobody yet · Medium')

    ctx.projectChat.clear(launch.id)
    expect(existsSync(join(dataDir, 'chats', `${projectChatId(launch.id)}.json`))).toBe(false)
    expect(() => ctx.projectChat.send('missing', 'Hello')).toThrow('That project no longer exists.')
    await ctx.fiber.dispose()
  })

  it('brings in the teammates Sparky or the person name, each with its own work in view', async () => {
    const ctx = await core()
    const sparky = sparkyOf(ctx.bots.list())
    if (sparky === undefined) throw new Error('Sparky is missing.')
    ctx.bots.update(sparky.id, { runtime: 'echo' })
    const scout = ctx.bots.create({ name: 'Scout', role: 'researcher', runtime: 'echo', model: '', instructions: '' })
    const barista = ctx.bots.create({ name: 'Barista', role: 'support', runtime: 'echo', model: '', instructions: '' })
    const launch = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Launch day' })
    ctx.projects.createTask({ projectId: launch.id, name: 'Write the menu', prompt: 'Six drinks.', agentId: scout.id })
    answers = { Sparky: 'The menu is with Scout.\n@Scout: how far along is it?', Scout: 'Four of six drinks are written.', Barista: 'Ready to taste.' }

    ctx.projectChat.send(launch.id, 'How is the menu going? @Barista too')
    await until(() => ctx.projectChat.history(launch.id).length === 4)
    const chat = ctx.projectChat.history(launch.id)
    // The person named Barista, so Barista answers before Scout, whom Sparky brought in.
    expect(chat.map(message => [message.botId, message.content])).toEqual([
      [undefined, 'How is the menu going? @Barista too'],
      [sparky.id, 'The menu is with Scout.\n@Scout: how far along is it?'],
      [barista.id, 'Ready to taste.'],
      [scout.id, 'Four of six drinks are written.'],
    ])
    const scoutTurn = requests.find(request => request.bot.name === 'Scout')
    expect(scoutTurn?.messages).toHaveLength(1)
    expect(scoutTurn?.messages[0]?.content).toContain('The person: How is the menu going? @Barista too')
    expect(scoutTurn?.messages[0]?.content).toContain('Barista: Ready to taste.')
    expect(scoutTurn?.bot.instructions).toContain('Your tasks on the board:\n- [Backlog] TASK-1 Write the menu · Medium\n  What to do: Six drinks.')
    expect(scoutTurn?.bot.instructions).toContain('Sparky coordinates the chat')

    // Each agent has its own chat inside the project, apart from the project chat and its own chat.
    answers.Scout = 'I am on the menu.'
    ctx.projectChat.send(launch.id, 'What are you on?', scout.id)
    await until(() => ctx.projectChat.history(launch.id, scout.id).length === 2)
    expect(ctx.projectChat.history(launch.id, scout.id).map(message => message.content)).toEqual(['What are you on?', 'I am on the menu.'])
    expect(ctx.chats.history(scout.id)).toEqual([])
    expect(requests.at(-1)?.bot.instructions).toContain('talking with the person about your work on the project "Launch day"')

    ctx.projectChat.remove(launch.id)
    expect(existsSync(join(dataDir, 'chats', `${projectChatId(launch.id)}.json`))).toBe(false)
    expect(existsSync(join(dataDir, 'chats', `${projectChatId(launch.id, scout.id)}.json`))).toBe(false)
    expect(() => ctx.projectChat.send(launch.id, 'Hello', 'someone-else')).toThrow('That agent does not work for this project')
    await ctx.fiber.dispose()
  })

  it('finds @names in order, ignoring longer names and keeping at most three', () => {
    const bot = (id: string, name: string) => ({ id, name, role: '', runtime: 'echo', model: '', instructions: '', createdAt: 0 })
    const team = [bot('a', 'Scout'), bot('b', 'Barista'), bot('c', 'Ana Paula'), bot('d', 'Chef')]
    expect(mentioned(team, ['@Scoutmaster and @barista', 'Then @Ana Paula: check.'])).toEqual(['b', 'c'])
    expect(mentioned(team, ['@Chef @Scout', '@Barista @Ana Paula'])).toEqual(['d', 'a', 'b'])
    expect(mentioned(team, ['nobody here'])).toEqual([])
  })

  it('briefs Sparky on an empty board and says who coordinates', () => {
    const sparky = { id: 's', name: 'Sparky', role: 'coordinator', runtime: 'echo', model: '', instructions: '', createdAt: 0 }
    const brief = projectBrief({ project: { id: 'p', orgId: 'o', name: 'Menu board', goal: '', createdAt: 0, updatedAt: 0 }, business: 'Two-Table Cafe', team: [sparky], tasks: [], sparky })
    expect(brief).toContain('for Two-Table Cafe')
    expect(brief).toContain('- Sparky: coordinator (you)')
    expect(brief).toContain('The board is empty.')
  })
})

it('Sparky posts a manual merge once per pull request, including after restarting the service', async () => {
  const ctx = await core()
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Manual merge', goal: '' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Update dependencies' })
  const shipped = { ...task, pr: 'https://github.com/a/b/pull/97' }
  const line = 'Needs a manual merge on GitHub: changes package.json (a sensitive path)'
  ctx.projectChat.manualMerge(shipped, line)
  ctx.projectChat.manualMerge(shipped, line)
  expect(ctx.projectChat.history(project.id)).toHaveLength(1)
  await ctx.fiber.dispose()
  const restarted = await core()
  expect(restarted.projectChat.history(project.id)).toHaveLength(1)
  const events: CoreEvent[] = []
  restarted.on('turn/event', event => events.push(event))
  restarted.projectChat.manualMerge(shipped, line)
  const messages = restarted.projectChat.history(project.id)
  expect(messages).toHaveLength(1)
  // The line names the task by its code, so two tasks with the same trouble read as two lines.
  expect(task.code).toMatch(/^TASK-\d+$/)
  expect(messages[0]).toMatchObject({ source: 'Sparky', content: `${task.code} ${task.name}: ${line}. ${shipped.pr}` })
  // It lives in the project's shared log, not in this computer's chat file, so linked computers read it too.
  expect(existsSync(join(dataDir, 'chats', `${projectChatId(project.id)}.json`))).toBe(false)
  expect(restarted.oplog.list(`project:${project.id}`, 'chat-note')).toHaveLength(1)
  expect(events).toHaveLength(0)
  // A different PR for the same task gets its own notice in the restarted store.
  restarted.projectChat.manualMerge({ ...shipped, pr: 'https://github.com/a/b/pull/98' }, line)
  expect(restarted.projectChat.history(project.id)).toHaveLength(2)
  expect(events).toHaveLength(1)
  await restarted.fiber.dispose()
})

it('shows one task report after concurrent reports from two computers and a restart', async () => {
  const first = await core()
  const second = await core(join(dataDir, 'second'))
  expect(first.nodes.self().id).not.toBe(second.nodes.self().id)
  const project = first.projects.create({ orgId: first.orgs.active(), name: 'Reports', goal: '' })
  const task = first.projects.createTask({ projectId: project.id, name: 'Update the menu' })
  const pr = 'https://github.com/a/b/pull/97'
  const mergeRequest = { id: 'merge', head: 'head', pr, summary: 'Legacy summary', state: 'merged', reason: '', mergedBy: 'Merger', mergedAt: Date.now() }
  first.projects.setMerger(project.id, { nodeId: first.nodes.self().id, agentId: 'agent', name: 'Merger' })
  first.projects.recordMerge(task, mergeRequest)
  const merged = first.projects.record(task.id, { status: 'Done', pr, changeSummary: 'The menu shows prices.' })
  const scope = `project:${project.id}`
  second.projects.adopt(project)
  expect(first.projectChat.history(project.id)).toEqual([expect.objectContaining({ source: 'PerkOS Runtime' })])
  first.projectChat.report(merged)
  second.projectChat.report(merged)
  const firstOps = first.oplog.since(scope, {})
  const secondOps = second.oplog.since(scope, {})
  first.oplog.apply(scope, secondOps)
  second.oplog.apply(scope, firstOps)
  const report = expect.objectContaining({ source: 'Sparky', content: `${task.code} merged: The menu shows prices. ${pr}` })
  expect(first.projectChat.history(project.id)).toEqual([report])
  expect(second.projectChat.history(project.id)).toEqual([report])
  await first.fiber.dispose()
  await second.fiber.dispose()

  const restarted = await core()
  restarted.projectChat.report(merged)
  expect(restarted.projectChat.history(project.id)).toEqual([report])
  const local = restarted.projects.createTask({ projectId: project.id, name: 'Write the menu notes' })
  restarted.projectChat.report({ ...local, status: 'Done' })
  expect(restarted.projectChat.history(project.id)).toEqual([
    report, expect.objectContaining({ source: 'Sparky', content: `${local.code} is done: Write the menu notes` }),
  ])
  await restarted.fiber.dispose()
})

it('shows what Sparky says about the work on every linked computer, and a repeated line once', async () => {
  const ctx = await core()
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Shared lines', goal: '' })
  const events: CoreEvent[] = []
  ctx.on('turn/event', event => events.push(event))
  ctx.projectChat.note(project.id, 'TASK-7 Menu: Sparky reviews it again: the reviewer timed out.')
  expect(events).toHaveLength(1)
  expect(events[0]).toMatchObject({ type: 'turn/done', chatId: projectChatId(project.id), message: { source: 'Sparky', content: 'TASK-7 Menu: Sparky reviews it again: the reviewer timed out.' } })
  // Each line is written at its own moment: lines of the same millisecond have no order in time to check.
  const later = async (): Promise<void> => { const before = Date.now(); while (Date.now() === before) await new Promise(resolve => setTimeout(resolve, 1)) }
  await later()
  // The same line arrives from a linked computer through the shared log: the open window hears of it too.
  ctx.oplog.write(`project:${project.id}`, 'chat-note', 'from-the-mini', { text: 'TASK-7 Menu: Sparky reviews it again: the reviewer timed out.', at: Date.now(), from: 'mini', fromName: 'Mac mini' })
  expect(events).toHaveLength(2)
  await later()
  ctx.projectChat.note(project.id, 'TASK-8 Prices: Sparky sent it back: checks failed.')
  const history = ctx.projectChat.history(project.id)
  expect(history.map(line => line.content)).toEqual([
    'TASK-7 Menu: Sparky reviews it again: the reviewer timed out. (2 times)',
    'TASK-8 Prices: Sparky sent it back: checks failed.',
  ])
  // Nothing was written to this computer's own chat file.
  expect(ctx.chats.history(projectChatId(project.id))).toEqual([])
  await ctx.fiber.dispose()
})



it('Sparky says it will bring main for a conflicting pull request', async () => {
  const ctx = await core()
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Conflict', goal: '' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Update' })
    ctx.projectChat.manualMerge({ ...task, pr: 'https://github.com/a/b/pull/280' }, 'Needs a manual merge on GitHub: the pull request has conflicts with the default branch')
    expect(ctx.projectChat.history(project.id)[0]?.content).toContain('Its pull request conflicts with main. Sparky brings the latest main next.')
    expect(ctx.projectChat.history(project.id)[0]?.content).not.toContain('Needs a manual merge on GitHub')
  } finally { await ctx.fiber.dispose() }
})

it.each([[0, true], [1, true], [2, true], [0, false], [1, false], [2, false]])('announces the actual conflict owner at count %s with Sparky %s', async (count, selfRepair) => {
  const ctx = await core()
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Conflict owner', goal: '' })
    ctx.projects.setSelfRepair(project.id, selfRepair)
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Update' })
    const original = 'Needs a manual merge on GitHub: the pull request has conflicts with the default branch'
    ctx.projectChat.manualMerge({ ...task, repair: { version: 'test', count, done: [], times: [], note: '' }, pr: 'https://github.com/a/b/pull/280' }, original)
    expect(ctx.projectChat.history(project.id)[0]?.content).toContain(selfRepair && count < 2
      ? 'Its pull request conflicts with main. Sparky brings the latest main next.' : original)
  } finally { await ctx.fiber.dispose() }
})
