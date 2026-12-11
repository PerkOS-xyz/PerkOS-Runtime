import { waitingNotice } from '../src/main/notices'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Home } from '../src/main/core/home'
import { Orgs } from '../src/main/core/orgs'
import { ProfileService } from '../src/main/core/profile'
import { Projects } from '../src/main/core/projects'
import { sharedData } from './shared-data'
import { ProjectChat } from '../src/main/core/project-chat'
import type { BotRuntime, RuntimeChatRequest } from '../src/main/core/runtime'
import { sparkyOf } from '../src/shared/setup'
import { Runtimes } from '../src/main/core/runtimes'
import { Desks } from '../src/main/plugins/desks'
import { readDesk } from '../src/shared/desks'
import type { WorkState } from '../src/shared/contract'

let dataDir: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-agent-home-'))
})

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true })
})

let requests: RuntimeChatRequest[] = []

const echo: BotRuntime = {
  id: 'echo',
  status: async () => ({ id: 'echo', label: 'Echo', where: 'In the test', local: true, state: 'ready', detail: '', models: ['m'], defaultModel: 'm', actions: [] }),
  async *chat(request) {
    requests.push(request)
    yield { type: 'text', delta: 'On it.' }
  },
}

const until = async (check: () => boolean): Promise<void> => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5))
  expect(check()).toBe(true)
}

describe('home', () => {
  it('shares summary reads and rebuilds after work and turn events', async () => {
    const ctx = new Context()
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    await ctx.plugin(Chats, { dataDir })
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    await ctx.plugin(Home)
    const known = vi.spyOn(ctx.runtimes, 'known')
    const statuses = vi.spyOn(ctx.runtimes, 'statuses')
    const now = new Date().setHours(12, 0, 0, 0)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const first = ctx.home.summary()
      await Promise.resolve()
      ctx.orgs.create('New business')
      expect(ctx.home.summary()).toBe(first)
      await first
      expect(known).toHaveBeenCalledTimes(1)
      clock.mockReturnValue(now + 4_999)
      expect(ctx.home.summary()).toBe(first)
      clock.mockReturnValue(now + 5_000)
      const next = ctx.home.summary()
      expect(next).not.toBe(first)
      expect(ctx.home.summary()).toBe(next)
      expect((await next).graph.nodes).toContainEqual(expect.objectContaining({ label: 'New business' }))
      clock.mockReturnValue(now + 10_000)
      expect(ctx.home.summary()).toBe(next)
      expect(known).toHaveBeenCalledTimes(2)

      ctx.emit('work/changed', [], true)
      const afterWork = ctx.home.summary()
      expect(afterWork).not.toBe(next)
      await afterWork
      expect(known).toHaveBeenCalledTimes(3)

      ctx.emit('turn/event', { type: 'turn/start', source: 'test', chatId: 'chat', botId: 'bot', turnId: 'turn' })
      expect(ctx.home.summary()).toBe(afterWork)
      clock.mockReturnValue(now + 15_000)
      const afterTurn = ctx.home.summary()
      expect(afterTurn).not.toBe(afterWork)
      await afterTurn
      expect(known).toHaveBeenCalledTimes(4)
      expect(statuses).not.toHaveBeenCalled()
    } finally {
      clock.mockRestore()
      await ctx.fiber.dispose()
    }
  })

  it('counts tasks with a run or active dispatch state as building', async () => {
    const ctx = new Context()
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    await ctx.plugin(Chats, { dataDir })
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    await ctx.plugin(Home)
    try {
      const project = ctx.projects.create({ name: 'Build status', orgId: ctx.orgs.active() })
      const manual = ctx.projects.createTask({ projectId: project.id, name: 'Moved by hand', status: 'Backlog' })
      ctx.projects.decide(manual.id, { status: 'In progress' })
      const running = ctx.projects.createTask({ projectId: project.id, name: 'Has a run', status: 'In progress' })
      const working = ctx.projects.createTask({ projectId: project.id, name: 'Dispatched', status: 'In progress' })
      const queued = ctx.projects.createTask({ projectId: project.id, name: 'Queued', status: 'In progress' })
      ctx.projects.record(working.id, { dispatchState: 'working' })
      ctx.projects.record(queued.id, { dispatchState: 'queued' })
      const run: WorkState = { taskId: running.id, projectId: project.id, agentId: 'builder', state: 'working', text: '' }
      ctx.provide('work')
      ctx.set('work', { states: () => [run] })

      const summary = await ctx.home.summary()
      const progress = summary.projects.find(item => item.projectId === project.id)
      expect(progress?.working).toBe(3)
      expect(progress?.building?.map(task => task.id).sort()).toEqual([running.id, working.id, queued.id].sort())
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('gathers what to pick up from every business, and draws the system around Sparky', async () => {
    const ctx = new Context()
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    await ctx.plugin(Chats, { dataDir })
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    await ctx.plugin(Home)
    ctx.effect(() => ctx.runtimes.add(echo))

    const home = ctx.orgs.active()
    const scout = ctx.bots.create({ name: 'Scout', role: 'researcher', runtime: 'echo', model: '', instructions: '' })
    const launch = ctx.projects.create({ orgId: home, name: 'Launch day' })
    const menu = ctx.projects.createTask({ projectId: launch.id, name: 'Write the menu', agentId: scout.id })
    ctx.projects.record(menu.id, { status: 'Review', result: 'Six drinks.' })
    const cafe = ctx.orgs.create('Two-Table Cafe')
    const barista = ctx.bots.create({ name: 'Barista', role: 'support', runtime: 'echo', model: '', instructions: '' })
    ctx.projects.create({ orgId: cafe.id, name: 'Menu board' })
    ctx.chats.send(barista.id, 'Hello')
    for (let i = 0; i < 100 && ctx.chats.history(barista.id).length < 2; i++) await new Promise(resolve => setTimeout(resolve, 5))

    const readStatuses = vi.spyOn(ctx.runtimes, 'statuses')
    const summary = await ctx.home.summary()
    expect(readStatuses).not.toHaveBeenCalled()
    readStatuses.mockRestore()
    expect(summary.review).toEqual([expect.objectContaining({ taskId: menu.id, orgId: home, agentId: scout.id })])
    expect(summary.projects.map(project => project.name).sort()).toEqual(['Launch day', 'Menu board'])
    expect(summary.projects.find(project => project.name === 'Launch day')).toMatchObject({ total: 1, review: 1, done: 0, agentIds: [scout.id] })
    expect(summary.agents.find(agent => agent.botId === scout.id)).toMatchObject({ backlog: 0, working: 0, review: 1, done: 0 })
    expect(summary.chats[0]).toMatchObject({ botId: barista.id, orgId: cafe.id, snippet: 'On it.', fromAgent: true })

    const { nodes, links } = summary.graph
    expect(nodes.find(node => node.type === 'sparky')).toBeDefined()
    expect(nodes.filter(node => node.type === 'business').map(node => node.label)).toEqual(['My business', 'Two-Table Cafe'])
    expect(links).toEqual(expect.arrayContaining([
      { source: 'sparky', target: `org:${cafe.id}`, kind: 'coordinates' },
      { source: `agent:${scout.id}`, target: `org:${home}`, kind: 'works for' },
      { source: `task:${menu.id}`, target: `agent:${scout.id}`, kind: 'assigned to' },
      { source: `agent:${scout.id}`, target: 'model:echo', kind: 'thinks with' },
    ]))
    for (const link of links) {
      expect(nodes.some(node => node.id === link.source)).toBe(true)
      expect(nodes.some(node => node.id === link.target)).toBe(true)
    }
    await ctx.fiber.dispose()
  })

  it('tells Sparky who he talks to and what answers, before where the work stands', async () => {
    requests = []
    const ctx = new Context()
    await ctx.plugin(Runtimes)
    await ctx.plugin(ProfileService, { dataDir, defaultName: 'Ana' })
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    await ctx.plugin(Chats, { dataDir })
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    await ctx.plugin(Home)
    ctx.effect(() => ctx.runtimes.add(echo))
    const sparky = sparkyOf(ctx.bots.list())
    if (sparky === undefined) throw new Error('Sparky is missing.')
    ctx.bots.update(sparky.id, { runtime: 'echo' })
    const scout = ctx.bots.create({ name: 'Scout', role: 'researcher', runtime: 'echo', model: '', instructions: '' })
    const told = (index: number): string => requests[index]?.bot.instructions ?? ''

    // Before the runtimes were read he is told the name alone: nothing about the computer is made up.
    expect(ctx.home.sparkyBrief('echo')).toContain('The person you are talking to is called Ana.')
    expect(ctx.home.sparkyBrief('echo')).not.toContain('What you think with now')
    await ctx.runtimes.refresh()
    ctx.chats.send(sparky.id, 'hello')
    await until(() => ctx.chats.history(sparky.id).length === 2)
    expect(told(0)).toContain('The person you are talking to is called Ana.\nWhat can answer on it now: Echo.\nWhat you think with now: Echo.')
    expect(told(0).indexOf('called Ana')).toBeLessThan(told(0).indexOf('You are on Home'))
    expect(told(0)).toContain('When several Desks fit, explain briefly what each one would do and ask which outcome should come first. For other topics, end with a relevant question they can answer with yes or no. Ask in their language, and put any ACTION line after the question.')
    // A new name is what he hears from the next message on.
    ctx.profile.update({ name: 'Maria' })
    ctx.chats.send(sparky.id, 'hello again')
    await until(() => ctx.chats.history(sparky.id).length === 4)
    expect(told(1)).toContain('called Maria.')
    expect(told(1)).not.toContain('called Ana')
    // With a computer linked, he is told that its projects count on Home and are not in his list.
    expect(told(1)).not.toContain('Other computers are linked')
    vi.spyOn(ctx.nodes, 'list').mockReturnValue([{ id: 'studio', state: 'online' }] as ReturnType<typeof ctx.nodes.list>)
    expect(ctx.home.sparkyBrief('echo')).toContain('Other computers are linked to this one. Their projects are not in the list above')
    // It is Sparky's alone: another agent is told nothing about the person.
    ctx.chats.send(scout.id, 'hello')
    await until(() => ctx.chats.history(scout.id).length === 2)
    expect(told(2)).not.toContain('The person you are talking to')
    await ctx.fiber.dispose()
  })

  it('tells Sparky about the app itself: what always applies, and the part the question is about', async () => {
    requests = []
    const ctx = new Context()
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    await ctx.plugin(Chats, { dataDir })
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    await ctx.plugin(Home)
    ctx.effect(() => ctx.runtimes.add(echo))
    const sparky = sparkyOf(ctx.bots.list())
    if (sparky === undefined) throw new Error('Sparky is missing.')
    ctx.bots.update(sparky.id, { runtime: 'echo' })
    const scout = ctx.bots.create({ name: 'Scout', role: 'researcher', runtime: 'echo', model: '', instructions: '' })
    const told = (index: number): string => requests[index]?.bot.instructions ?? ''

    ctx.chats.send(sparky.id, 'How do I link my other Mac?')
    await until(() => ctx.chats.history(sparky.id).length === 2)
    expect(told(0)).toContain('You are inside PerkOS Runtime')
    expect(told(0)).toContain('About More computers, and phones:')
    expect(told(0)).toContain('choose Join a computer')
    expect(told(0)).not.toContain('About Knowledge:')
    // He is still told where every business stands.
    expect(told(0)).toContain('You are on Home')

    // A question that leans on the one before it brings the same part.
    ctx.chats.send(sparky.id, 'And how do I undo it?')
    await until(() => ctx.chats.history(sparky.id).length === 4)
    expect(told(1)).toContain('About More computers, and phones:')

    // A word of thanks is still part of that talk: the part stays for a few messages.
    ctx.chats.send(sparky.id, 'Thanks!')
    await until(() => ctx.chats.history(sparky.id).length === 6)
    expect(told(2)).toContain('You are inside PerkOS Runtime')
    expect(told(2)).toContain('About More computers, and phones:')

    // A question that touches two parts brings both. A model run by Ollama is given the closest one only,
    // because Ollama refuses a turn that may not fit a small window.
    const parts = (text: string): number => (text.match(/^About .+:$/gm) ?? []).length
    ctx.chats.send(sparky.id, 'Can I create a note from my phone?')
    await until(() => ctx.chats.history(sparky.id).length === 8)
    expect(parts(told(3))).toBe(2)
    ctx.effect(() => ctx.runtimes.add({ ...echo, id: 'ollama', status: async () => ({ ...(await echo.status()), id: 'ollama', routeClass: 'local' }) }))
    ctx.bots.update(sparky.id, { runtime: 'ollama' })
    ctx.chats.send(sparky.id, 'Can I create a note from my phone?')
    await until(() => ctx.chats.history(sparky.id).length === 10)
    expect(parts(told(4))).toBe(1)
    expect(told(4)).toContain('You are inside PerkOS Runtime')
    // The same when the built-in model is his and Ollama answers in its place. With a model that has room, the
    // whole handbook comes, before where every business stands.
    ctx.bots.update(sparky.id, { runtime: 'builtin' })
    ctx.chats.send(sparky.id, 'Can I create a note from my phone?')
    await until(() => ctx.chats.history(sparky.id).length === 12)
    expect(parts(told(5))).toBe(1)
    ctx.effect(() => ctx.runtimes.add({ ...echo, id: 'codex', status: async () => ({ ...(await echo.status()), id: 'codex' }) }))
    ctx.bots.update(sparky.id, { runtime: 'codex' })
    ctx.chats.send(sparky.id, 'Thanks!')
    await until(() => ctx.chats.history(sparky.id).length === 14)
    expect(parts(told(6))).toBe(11)
    expect(told(6).indexOf('You are inside PerkOS Runtime')).toBeLessThan(told(6).indexOf('You are on Home'))

    // The handbook is Sparky's: another agent asked the same is told nothing of it.
    ctx.chats.send(scout.id, 'How do I link my other Mac?')
    await until(() => ctx.chats.history(scout.id).length === 2)
    expect(told(7)).toBe('')
    await ctx.fiber.dispose()
  })

  it('keeps conversations and finished work in the graph, and tells Sparky where every business stands', async () => {
    requests = []
    const ctx = new Context()
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    await ctx.plugin(Chats, { dataDir })
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    await ctx.plugin(ProjectChat)
    await ctx.plugin(Home)
    ctx.effect(() => ctx.runtimes.add(echo))
    const sparky = sparkyOf(ctx.bots.list())
    if (sparky === undefined) throw new Error('Sparky is missing.')
    ctx.bots.update(sparky.id, { runtime: 'echo' })
    const scout = ctx.bots.create({ name: 'Scout', role: 'researcher', runtime: 'echo', model: '', instructions: '' })
    const launch = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Launch day', goal: 'Open on Friday.' })
    const menu = ctx.projects.createTask({ projectId: launch.id, name: 'Write the menu', agentId: scout.id })
    ctx.projects.record(menu.id, { status: 'Review', result: 'Six drinks.' })
    ctx.orgs.create('Two-Table Cafe')

    ctx.chats.send(sparky.id, 'What is waiting for me?')
    await until(() => ctx.chats.history(sparky.id).length === 2)
    const brief = requests[0]?.bot.instructions ?? ''
    expect(brief).toContain('- My business. Agents: Scout (researcher).')
    expect(brief).toContain('  - Launch day: 0 of 1 done. Goal: Open on Friday.')
    // A new business opens as it is made.
    expect(brief).toContain('- Two-Table Cafe (open now). Agents: none yet.')
    expect(brief).toContain('Waiting for the person\'s review:\n- Write the menu (Launch day, Scout)')
    // Other agents' own chats do not get Sparky's brief.
    ctx.chats.send(scout.id, 'Hello')
    await until(() => ctx.chats.history(scout.id).length === 2)
    expect(requests[1]?.bot.instructions).toBe('')

    ctx.projectChat.send(launch.id, 'Where are we?', scout.id)
    await until(() => ctx.projectChat.history(launch.id, scout.id).length === 2)
    const { nodes, links } = (await ctx.home.summary()).graph
    expect(nodes.find(node => node.id === `task:${menu.id}`)).toMatchObject({ learned: true, detail: 'Six drinks.' })
    expect(nodes.filter(node => node.type === 'chat').map(node => node.label).sort()).toEqual(['Chat with Scout', 'Chat with Sparky', 'Scout on Launch day'])
    expect(links).toEqual(expect.arrayContaining([
      { source: `chat:${sparky.id}`, target: 'sparky', kind: 'talked with' },
      { source: `chat:${scout.id}`, target: `agent:${scout.id}`, kind: 'talked with' },
      { source: `chat:project-${launch.id}-${scout.id}`, target: `project:${launch.id}`, kind: 'about' },
      { source: `chat:project-${launch.id}-${scout.id}`, target: `agent:${scout.id}`, kind: 'talked with' },
    ]))
    await ctx.fiber.dispose()
  })
})

it('counts the same board work on Home, compact cards, and in notices', async () => {
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Home)
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Runtime' })
    const add = (name: string) => ctx.projects.createTask({ projectId: project.id, name, status: 'Review' })
    const waiting = add('Review me')
    ctx.projects.record(add('Checks').id, { reviewNotice: 'Waiting for checks on TASK-88' })
    ctx.projects.record(add('Failed').id, { status: 'Backlog', dispatchState: 'failed' })
    const tasks = ctx.projects.board(project.id)
    const count = 2
    const overview = ctx.home.projects().find(item => item.projectId === project.id)
    expect(overview).toMatchObject({ waiting: count, waitingSince: waiting.statusAt })
    expect((await ctx.home.summary()).review).toHaveLength(count)
    expect(waitingNotice({ projectId: project.id, projectName: project.name, tasks, messages: [], self: ctx.nodes.self().id, hub: false }).count).toBe(count)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('reads the desk’s Home cards, checks for a repository, and summarizes waiting work in fixed language', async () => {
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Desks)
  await ctx.plugin(Home)

  try {
    const development = ctx.desks.get('development')
    const research = readDesk({ ...development, id: 'research', name: 'Research', home: ['flow', 'open-tasks'] })
    const repository = join(dataDir, 'repo')
    mkdirSync(repository)
    execFileSync('git', ['init', '--quiet', repository])

    const add = (name: string, desk: typeof development, path?: string) => {
      const project = ctx.projects.create({ name, orgId: ctx.orgs.active() })
      ctx.projects.setDesk(project.id, { ...desk, descriptor: desk }, [])
      if (path !== undefined) ctx.projects.setFolder(project.id, path)
      return project.id
    }
    const dev = add('Development', development, repository)
    const notes = add('Research', research, repository)
    const withoutDesk = ctx.projects.create({ name: 'Without a desk', orgId: ctx.orgs.active() })
    const building = ctx.projects.createTask({ projectId: dev, name: 'Build the card', status: 'In progress' })
    ctx.projects.record(building.id, { dispatchState: 'working' })
    const done = ctx.projects.createTask({ projectId: dev, name: 'Finish the layout', status: 'Done' })
    // Keep the plain folder outside a Git worktree even when the test temp directory is inside one.
    const bare = join(dataDir, 'bare')
    execFileSync('git', ['init', '--bare', '--quiet', bare])
    const plain = join(bare, 'notes')
    mkdirSync(plain)
    const noRepo = add('No repository', development, plain)
    const task = ctx.projects.createTask({ projectId: noRepo, name: 'Collect notes', status: 'Backlog' })
    ctx.projects.record(task.id, { dispatchState: 'failed', error: 'raw tool output', pr: 'https://github.com/example/repo/pull/1' })
    const blocked = ctx.projects.createTask({ projectId: noRepo, name: 'Read notes', status: 'Review' })
    ctx.projects.record(blocked.id, { reviewNotice: 'Needs a manual merge on GitHub: raw tool output', pr: 'https://github.com/example/repo/pull/2' })

    ctx.projects.record(done.id, { proof: [{ status: 'passed', label: 'Merged', at: Date.now() }] })
    const summary = await ctx.home.summary()
    expect(summary.projects.find(item => item.projectId === dev)?.building).toEqual([expect.objectContaining({ id: building.id, code: building.code, name: building.name })])
    const cards = (id: string) => summary.projects.find(item => item.projectId === id)?.home
    expect(cards(dev)).toMatchObject({ repository: true, mergedToday: 1, components: ['flow', 'problems', 'load', 'open-tasks-by-computer', 'pull-requests', 'merges'] })
    expect(cards(dev)?.flow).toEqual({
      Backlog: [], 'In progress': [{ id: building.id, name: building.name }], Review: [], Done: [{ id: done.id, name: done.name }],
    })
    expect(cards(notes)).toMatchObject({ repository: true, components: ['open-tasks'] })
    expect(cards(notes)?.flow).toBeUndefined()
    expect(cards(withoutDesk.id)?.flow).toBeUndefined()
    expect(cards(noRepo)).toMatchObject({
      repository: false, components: ['flow', 'problems', 'load', 'open-tasks-by-computer'], pullRequests: 0, merges: 0,
      problems: { failed: 1, sentBack: 0, mergeBlocked: 0 },
    })
    expect(cards(noRepo)?.flow).toEqual({
      Backlog: [{ id: task.id, name: task.name }], 'In progress': [], Review: [{ id: blocked.id, name: blocked.name }], Done: [],
    })
    expect(summary.review).toEqual(expect.arrayContaining([
      expect.objectContaining({ taskId: task.id, reason: 'Dispatch failed', action: 'open' }),
      expect.objectContaining({ taskId: blocked.id, reason: 'Needs a decision', action: 'open' }),
    ]))
    expect(JSON.stringify(summary.review)).not.toMatch(/raw tool output|github\.com/)
  } finally {
    await ctx.fiber.dispose()
  }
})
