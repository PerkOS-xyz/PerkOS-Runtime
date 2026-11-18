import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { sparkyChatId } from '../src/shared/chats'
import type { ChatMessage } from '../src/shared/contract'
import { sparkyOf } from '../src/shared/setup'
import { ASKED_AGAIN } from '../src/shared/sparky-notes'
import { type ApiHost, COORDINATOR_NOT_THE_PERSON, createApi, NOT_AT_THE_WINDOW } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Coordinator } from '../src/main/core/coordinator'
import { Orgs } from '../src/main/core/orgs'
import { ProjectChat } from '../src/main/core/project-chat'
import { Projects } from '../src/main/core/projects'
import { Roster } from '../src/main/core/roster'
import type { BotRuntime, RuntimeChatRequest } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { SparkyDesk } from '../src/main/core/sparky-desk'
import { Work } from '../src/main/core/work'
import { Milestones, watchMilestones } from '../src/main/milestones'
import { sharedData } from './shared-data'

let dataDir: string
let requests: RuntimeChatRequest[]

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-sparky-desk-'))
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
    yield { type: 'text', delta: 'TASK-1 waits on its checks: press Send back with a note.' }
  },
}

/** @param lead - with the coordinator, whose settled messages the chat reads. */
async function core(lead = false): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(ProjectChat)
  if (lead) {
    await ctx.plugin(Work, { github: async () => { throw new Error('Fake GitHub: unexpected call') }, dataDir })
    await ctx.plugin(Roster)
    await ctx.plugin(Coordinator)
  }
  await ctx.plugin(SparkyDesk, { dataDir, batchMs: 10, gapMs: 250 })
  ctx.effect(() => ctx.runtimes.add(echo))
  const sparky = sparkyOf(ctx.bots.list())
  if (sparky === undefined) throw new Error('Sparky is missing.')
  ctx.bots.update(sparky.id, { runtime: 'echo' })
  return ctx
}

const until = async (check: () => boolean): Promise<void> => {
  for (let i = 0; i < 300 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5))
  expect(check()).toBe(true)
}
const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
const cards = (messages: ChatMessage[], kind: string): ChatMessage[] => messages.filter(message => message.card?.kind === kind)

/** A project with one task stopped on failed checks. */
function stuck(ctx: Context) {
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Coffee shop', goal: 'Sell beans online.' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Checkout page' })
  ctx.projects.record(task.id, { status: 'Review', result: 'Built it.', reviewNotice: 'Waiting for you: checks: npm test' })
  return { project, task }
}

describe("a project's own chat with Sparky", () => {
  it('shows where the project stands as a card, then Sparky answers with it in view, apart from the team chat', async () => {
    const ctx = await core()
    const { project, task } = stuck(ctx)
    const sparky = sparkyOf(ctx.bots.list())!
    ctx.sparkyDesk.send(project.id, '¿Qué me necesita hoy?')
    await until(() => ctx.sparkyDesk.history(project.id).length === 3)
    const [asked, card, answer] = ctx.sparkyDesk.history(project.id)
    expect(asked).toMatchObject({ role: 'user', content: '¿Qué me necesita hoy?' })
    expect(card?.card?.kind).toBe('status')
    if (card?.card?.kind !== 'status') throw new Error('No status card.')
    expect(card.card.status.groups.map(group => [group.decision, group.items.map(item => item.taskId)])).toEqual([['checks', [task.id]]])
    expect(answer).toMatchObject({ role: 'assistant', content: 'TASK-1 waits on its checks: press Send back with a note.' })

    // Sparky reads the snapshot in its brief, and answers in the person's language; the card itself is never sent.
    const instructions = requests[0]?.bot.instructions ?? ''
    expect(instructions.startsWith(sparky.instructions)).toBe(true)
    expect(instructions).toContain('one on one with the person about the project "Coffee shop"')
    expect(instructions).toContain("Answer in the language of the person's last message")
    expect(instructions).toContain(`Waiting on the person, Checks failed:\n- ${task.code} Checkout page: Checks failed before the merge: npm test.`)
    expect(requests[0]?.messages.map(message => message.content)).toEqual(['¿Qué me necesita hoy?'])
    expect(requests[0]?.messages.some(message => message.card !== undefined)).toBe(false)

    // The team's chat and Sparky's own chat are untouched, and the project's threads do not list it.
    expect(ctx.projectChat.history(project.id)).toEqual([])
    expect(ctx.chats.history(sparky.id)).toEqual([])
    expect(ctx.chats.ids(`project-${project.id}`)).toEqual([])
    await ctx.fiber.dispose()
  })

  it('shows no second card for an unchanged board, and Status always shows one without asking the model', async () => {
    const ctx = await core()
    const { project } = stuck(ctx)
    ctx.sparkyDesk.send(project.id, 'What needs me?')
    await until(() => ctx.sparkyDesk.history(project.id).length === 3)
    ctx.sparkyDesk.send(project.id, 'And now?')
    await until(() => ctx.sparkyDesk.history(project.id).length === 5)
    expect(cards(ctx.sparkyDesk.history(project.id), 'status')).toHaveLength(1)
    ctx.sparkyDesk.status(project.id)
    expect(cards(ctx.sparkyDesk.history(project.id), 'status')).toHaveLength(2)
    expect(requests).toHaveLength(2)
    await ctx.fiber.dispose()
  })

  it('keeps the thread across a restart, and counts what the person has not read', async () => {
    const ctx = await core()
    const { project, task } = stuck(ctx)
    ctx.sparkyDesk.send(project.id, 'Status please')
    await until(() => ctx.sparkyDesk.history(project.id).length === 3)
    const before = ctx.sparkyDesk.history(project.id)
    await ctx.fiber.dispose()

    const restarted = await core()
    expect(restarted.sparkyDesk.history(project.id)).toEqual(before)
    expect(restarted.sparkyDesk.unread()).toEqual({ [project.id]: 2 })
    restarted.sparkyDesk.read(project.id)
    expect(restarted.sparkyDesk.unread()).toEqual({})
    // What the person's own button did is said in the chat, and is never news to them.
    restarted.projects.record(task.id, { status: 'In progress', feedback: 'Fix the failing test', feedbackBy: 'person', reviewNotice: null })
    restarted.sparkyDesk.did(project.id, 'send-back', [task.id], [], 'Fix the failing test')
    const line = restarted.sparkyDesk.history(project.id).at(-1)
    expect(line).toMatchObject({ content: `You sent ${task.code} Checkout page back with your note: Fix the failing test.`, card: { kind: 'done', action: 'send-back', taskIds: [task.id] } })
    expect(restarted.sparkyDesk.unread()).toEqual({})
    const other = restarted.projects.create({ orgId: restarted.orgs.active(), name: 'Other' })
    expect(() => restarted.sparkyDesk.did(other.id, 'approve', [task.id])).toThrow('That task is not in this project.')
    await restarted.fiber.dispose()
  })

  it('posts what happened as one short message per project, at most one a minute', async () => {
    const ctx = await core()
    const { project, task } = stuck(ctx)
    const second = ctx.projects.createTask({ projectId: project.id, name: 'Price list', priority: 'Low' })
    const other = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Bakery' })
    const bread = ctx.projects.createTask({ projectId: other.id, name: 'Bread menu' })
    const at = Date.now()
    ctx.emit('task/milestone', { type: 'task/milestone', projectId: project.id, taskId: task.id, code: task.code, name: task.name, milestone: 'needs-you', at })
    ctx.emit('task/milestone', { type: 'task/milestone', projectId: project.id, taskId: second.id, code: second.code, name: second.name, milestone: 'merged', at })
    // The same news twice is said once; the person's own approval already has its line.
    ctx.emit('task/milestone', { type: 'task/milestone', projectId: project.id, taskId: second.id, code: second.code, name: second.name, milestone: 'merged', at })
    ctx.emit('task/milestone', { type: 'task/milestone', projectId: project.id, taskId: second.id, code: second.code, name: second.name, milestone: 'approved', at, by: 'person:window' })
    ctx.emit('task/milestone', { type: 'task/milestone', projectId: other.id, taskId: bread.id, code: bread.code, name: bread.name, milestone: 'review-cancelled', at })
    // Something a turn starting does not count as news.
    ctx.emit('task/milestone', { type: 'task/milestone', projectId: project.id, taskId: task.id, code: task.code, name: task.name, milestone: 'started', at })

    await until(() => cards(ctx.sparkyDesk.history(project.id), 'news').length === 1 && cards(ctx.sparkyDesk.history(other.id), 'news').length === 1)
    const news = cards(ctx.sparkyDesk.history(project.id), 'news')[0]!
    if (news.card?.kind !== 'news') throw new Error('No news card.')
    expect(news.card.items.map(item => [item.what, item.taskId])).toEqual([['needs-you', task.id], ['merged', second.id]])
    expect(news.content).toBe(`${task.code} Checkout page: Checks failed before the merge: npm test. Sparky sends it back to its builder.\n${second.code} Price list: Merged.`)
    expect(news.source).toBe('Sparky')
    expect(cards(ctx.sparkyDesk.history(other.id), 'news')[0]?.content).toBe(`${bread.code} Bread menu: Its review was cancelled.`)
    expect(ctx.sparkyDesk.unread()).toEqual({ [project.id]: 1, [other.id]: 1 })

    // Within the minute, the next news waits for it to pass, then comes as one message.
    ctx.emit('task/milestone', { type: 'task/milestone', projectId: project.id, taskId: task.id, code: task.code, name: task.name, milestone: 'approved', at: at + 1, by: 'reviewer' })
    await wait(80)
    expect(cards(ctx.sparkyDesk.history(project.id), 'news')).toHaveLength(1)
    await until(() => cards(ctx.sparkyDesk.history(project.id), 'news').length === 2)
    expect(cards(ctx.sparkyDesk.history(project.id), 'news')[1]?.content).toBe(`${task.code} Checkout page: Approved by its reviewer.`)
    await ctx.fiber.dispose()
  })

  it('says a cancelled review once, though without Sparky repairs it also needs the person', async () => {
    const ctx = await core()
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Coffee shop' })
    ctx.projects.setSelfRepair(project.id, false)
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Checkout page' })
    const sent: string[] = []
    const detector = new Milestones(join(dataDir, 'milestones.json'), 'self', event => {
      sent.push(event.milestone)
      ctx.emit('task/milestone', event)
    })
    const owned = () => [{ ...ctx.projects.task(task.id)!, ownerNode: 'self' }]
    detector.board(ctx.projects.project(project.id)!, owned(), true)
    ctx.projects.record(task.id, { status: 'Review', result: 'Built it.', reviewNotice: 'Review was cancelled because the task or project changed.' })
    detector.board(ctx.projects.project(project.id)!, owned())

    await until(() => cards(ctx.sparkyDesk.history(project.id), 'news').length === 1)
    expect(sent).toEqual(expect.arrayContaining(['needs-you', 'review-cancelled']))
    const news = cards(ctx.sparkyDesk.history(project.id), 'news')[0]!
    if (news.card?.kind !== 'news') throw new Error('No news card.')
    expect(news.card.items.map(item => [item.what, item.taskId])).toEqual([['review-cancelled', task.id]])
    expect(news.content.split('\n')).toHaveLength(1)
    expect(news.content.startsWith(`${task.code} Checkout page: `)).toBe(true)
    await ctx.fiber.dispose()
  })

  it("says a merge to do by hand once, in Sparky's own words from the team chat", async () => {
    const ctx = await core()
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Coffee shop' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Checkout page' })
    const sent: string[] = []
    const detector = new Milestones(join(dataDir, 'milestones.json'), 'self', event => {
      sent.push(event.milestone)
      ctx.emit('task/milestone', event)
    })
    const owned = () => [{ ...ctx.projects.task(task.id)!, ownerNode: 'self' }]
    detector.board(ctx.projects.project(project.id)!, owned(), true)
    const notice = 'Needs a manual merge on GitHub: the base branch requires signed commits.'
    ctx.projects.record(task.id, { status: 'Review', result: 'Built it.', pr: 'https://github.com/o/r/pull/12', reviewNotice: notice })
    detector.board(ctx.projects.project(project.id)!, owned())
    ctx.projectChat.manualMerge(ctx.projects.task(task.id)!, notice)

    await until(() => cards(ctx.sparkyDesk.history(project.id), 'news').length === 1)
    expect(sent).toContain('needs-you')
    const news = cards(ctx.sparkyDesk.history(project.id), 'news')[0]!
    if (news.card?.kind !== 'news') throw new Error('No news card.')
    expect(news.card.items.map(item => item.what)).toEqual(['sparky'])
    expect(news.content).toBe(`${task.code} Checkout page: ${notice} https://github.com/o/r/pull/12`)
    await ctx.fiber.dispose()
  })

  it('says a merge once, though Sparky also reports the finished task in the team chat', async () => {
    const ctx = await core(true)
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Coffee shop' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Checkout page', ownerNode: ctx.nodes.self().id })
    const other = ctx.projects.createTask({ projectId: project.id, name: 'Price list', ownerNode: ctx.nodes.self().id })
    // As the app does it: each merge is reported in the team's chat, then told as the task's milestone.
    watchMilestones(ctx, dataDir)
    ctx.projects.record(task.id, { status: 'Done', result: 'Built it.', pr: 'https://github.com/o/r/pull/12', reviewNotice: 'Merged by PerkOS Runtime.' })
    ctx.projects.record(other.id, { status: 'Done', result: 'Listed them.', pr: 'https://github.com/o/r/pull/13', reviewNotice: 'Merged by PerkOS Runtime.' })

    await until(() => cards(ctx.sparkyDesk.history(project.id), 'news').length === 1)
    const reports = ctx.projectChat.history(project.id).map(message => message.content)
    expect(reports).toHaveLength(2)
    expect(reports[0]).toContain(`${task.code} merged: `)
    expect(reports[1]).toContain(`${other.code} merged: `)
    const news = cards(ctx.sparkyDesk.history(project.id), 'news')[0]!
    if (news.card?.kind !== 'news') throw new Error('No news card.')
    expect(news.card.items.map(item => [item.what, item.taskId])).toEqual([['merged', task.id], ['merged', other.id]])
    expect(news.content).toBe(`${task.code} Checkout page: Merged (PR #12).\n${other.code} Price list: Merged (PR #13).`)
    // The reports do not come as a message of their own later either.
    await wait(400)
    expect(cards(ctx.sparkyDesk.history(project.id), 'news')).toHaveLength(1)
    await ctx.fiber.dispose()
  })

  it('says each question about a computer once, under Computer health as its card does', async () => {
    const ctx = await core(true)
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Coffee shop' })
    ctx.coordinator.notify(project.id, 'Studio has been offline for an hour')
    ctx.coordinator.notify(project.id, 'Mini is almost out of disk space')
    const messages = ctx.coordinator.messages(project.id)
    const detector = new Milestones(join(dataDir, 'milestones.json'), messages[0]!.from, event => ctx.emit('task/milestone', event))
    detector.questions(project.id, messages, ctx.projects.board(project.id))

    await until(() => cards(ctx.sparkyDesk.history(project.id), 'news').length === 1)
    const news = cards(ctx.sparkyDesk.history(project.id), 'news')[0]!
    if (news.card?.kind !== 'news') throw new Error('No news card.')
    expect(news.card.items.map(item => [item.what, item.taskId, item.name])).toEqual([['needs-you', undefined, 'Computer health'], ['needs-you', undefined, 'Computer health']])
    expect(news.content.split('\n').sort()).toEqual(['Computer health: Mini is almost out of disk space', 'Computer health: Studio has been offline for an hour'])
    await ctx.fiber.dispose()
  })

  it('says what Sparky did about the work in the team chat, and goes with its project', async () => {
    const ctx = await core()
    const { project } = stuck(ctx)
    ctx.projectChat.note(project.id, 'TASK-1 Checkout page: Sparky reviews it again: the reviewer timed out.')
    await until(() => cards(ctx.sparkyDesk.history(project.id), 'news').length === 1)
    const news = cards(ctx.sparkyDesk.history(project.id), 'news')[0]!
    expect(news.card).toEqual({ kind: 'news', items: [{ what: 'sparky', name: 'Sparky', line: 'TASK-1 Checkout page: Sparky reviews it again: the reviewer timed out.' }] })

    expect(existsSync(join(dataDir, 'chats', `${sparkyChatId(project.id)}.json`))).toBe(true)
    ctx.projectChat.remove(project.id)
    expect(existsSync(join(dataDir, 'chats', `${sparkyChatId(project.id)}.json`))).toBe(false)
    await ctx.fiber.dispose()
  })

  it("says what Sparky decided on its own, and never the person's own Review again a second time", async () => {
    const ctx = await core(true)
    const { project, task } = stuck(ctx)
    // The person presses Review again on Sparky's question: their own line says it, so it is not news.
    const question = ctx.coordinator.ask(task, 'Review it again?', { kind: 'review-again', label: 'Review again' })
    ctx.coordinator.act(project.id, question, { kind: 'person' })
    expect(ctx.coordinator.messages(project.id).find(message => message.id === question)).toMatchObject({ ok: true, answer: 'Sparky is reviewing Checkout page again.' })
    await wait(60)
    expect(cards(ctx.sparkyDesk.history(project.id), 'news')).toEqual([])
    expect(ctx.sparkyDesk.unread()).toEqual({})

    // A split and another agent are Sparky's own; asking the person comes as their question instead.
    const split = `Sparky split Checkout page: it goes on as "Cart" with the work already done, and the rest moved to TASK-2. Smaller is easier to review.`
    const base = { from: 'node', fromName: 'Studio', to: 'person' as const, taskId: task.id, ok: true, ts: Date.now() }
    ctx.emit('coordination/changed', project.id, undefined, [
      { ...base, id: 'split', kind: 'question', text: split, answer: split },
      { ...base, id: 'gave', kind: 'escalation', to: 'lead', text: 'Checkout page stopped after failing: no reason given', answer: 'Sparky gave Checkout page to Builder on Studio.' },
      { ...base, id: 'asked', kind: 'escalation', to: 'lead', text: 'Checkout page stopped after failing: no reason given', answer: 'Sparky asked you about it.' },
    ])
    await until(() => cards(ctx.sparkyDesk.history(project.id), 'news').length === 1)
    const news = cards(ctx.sparkyDesk.history(project.id), 'news')[0]!
    if (news.card?.kind !== 'news') throw new Error('No news card.')
    expect(news.card.items.map(item => item.line)).toEqual([`${task.code} Checkout page: ${split}`, `${task.code} Checkout page: Sparky gave Checkout page to Builder on Studio.`])
    await ctx.fiber.dispose()
  })

  it('lets only the window say an approval, and only one the task shows', async () => {
    const ctx = await core()
    const { project, task } = stuck(ctx)
    const remote = { pickFolder: async () => undefined, openExternal: async () => undefined }
    const coordinator: ApiHost = { local: false, scope: 'coordinate', device: 'Office phone', ...remote }
    const phone: ApiHost = { local: false, scope: 'act', device: 'Office phone', ...remote }
    const windowHost: ApiHost = { local: true, ...remote }
    const did = async (host: ApiHost, ...args: unknown[]): Promise<unknown> => await createApi(ctx, host).handlers['projects.sparky.did']!(...args)
    const last = (): ChatMessage | undefined => ctx.sparkyDesk.history(project.id).at(-1)

    // A coordinator never writes in the person's chat what was done, and only the window says an approval.
    await expect(did(coordinator, project.id, 'approve', [task.id], [])).rejects.toThrow(COORDINATOR_NOT_THE_PERSON)
    await expect(did(coordinator, project.id, 'review-again', [task.id], [])).rejects.toThrow(COORDINATOR_NOT_THE_PERSON)
    await expect(did(phone, project.id, 'approve', [task.id], [])).rejects.toThrow(NOT_AT_THE_WINDOW)
    expect(ctx.sparkyDesk.history(project.id)).toEqual([])

    // The task still waits in Review: the chat does not call it approved.
    await did(windowHost, project.id, 'approve', [task.id], [])
    expect(last()).toMatchObject({ content: `${task.code} Checkout page could not: It does not show as approved yet.`, card: { kind: 'done', action: 'approve', taskIds: [] } })
    ctx.projects.record(task.id, { dispatchState: 'awaiting_merge', approvedHead: 'abc123' })
    await did(windowHost, project.id, 'approve', [task.id], [])
    expect(last()).toMatchObject({ content: `You approved ${task.code} Checkout page.`, card: { kind: 'done', action: 'approve', taskIds: [task.id] } })

    // A phone the person paired still says what its other buttons did, and only what the task shows.
    await did(phone, project.id, 'send-back', [task.id], [], 'Check it on a small phone')
    expect(last()).toMatchObject({ content: `${task.code} Checkout page could not: It does not show as sent back with that note yet.`, card: { kind: 'done', action: 'send-back', taskIds: [] } })
    ctx.projects.record(task.id, { status: 'In progress', dispatchState: 'queued', approvedHead: null, feedback: 'Check it on a small phone', feedbackBy: 'person', reviewNotice: null })
    await did(phone, project.id, 'send-back', [task.id], [], 'Another note')
    expect(last()?.content).toBe(`${task.code} Checkout page could not: It does not show as sent back with that note yet.`)
    await did(phone, project.id, 'send-back', [task.id], [], 'Check it on a small phone')
    expect(last()).toMatchObject({ content: `You sent ${task.code} Checkout page back with your note: Check it on a small phone.`, card: { kind: 'done', action: 'send-back', taskIds: [task.id] } })
    await ctx.fiber.dispose()
  })

  it('says a start, another review and a dropped wait only for a task that shows it', async () => {
    const ctx = await core(true)
    const { project, task } = stuck(ctx)
    const second = ctx.projects.createTask({ projectId: project.id, name: 'Cart' })
    ctx.projects.record(second.id, { status: 'Review', result: 'Built it.', reviewNotice: 'Waiting for you: checks: npm test' })
    const waiting = ctx.projects.createTask({ projectId: project.id, name: 'Price list', parents: [task.id] })
    const said = (...args: Parameters<SparkyDesk['did']>): ChatMessage | undefined => {
      ctx.sparkyDesk.did(...args)
      return ctx.sparkyDesk.history(project.id).at(-1)
    }

    // Nothing was started, reviewed again or freed yet: the chat says that, not the button's line.
    expect(said(project.id, 'start', [waiting.id])).toMatchObject({ content: `${waiting.code} Price list could not: It does not show as started yet.`, card: { taskIds: [] } })
    expect(said(project.id, 'review-again', [task.id, second.id])).toMatchObject({ content: `${task.code} Checkout page could not: It does not show that another review was asked for yet. ${second.code} Cart could not: It does not show that another review was asked for yet.`, card: { taskIds: [] } })
    expect(said(project.id, 'drop-wait', [waiting.id])).toMatchObject({ content: `${waiting.code} Price list could not: It still waits for a task that is stuck in Review.`, card: { taskIds: [] } })

    // Review again from Sparky's question settles the question; from the card, the task keeps the ask.
    const question = ctx.coordinator.ask(task, 'Review it again?', { kind: 'review-again', label: 'Review again' })
    ctx.coordinator.act(project.id, question, { kind: 'person' })
    ctx.projects.record(second.id, { repair: { version: '1', count: 0, done: [], times: [], note: ASKED_AGAIN }, reviewNotice: null })
    expect(said(project.id, 'review-again', [task.id, second.id])).toMatchObject({ content: `You asked for another review of ${task.code} Checkout page and ${second.code} Cart.`, card: { taskIds: [task.id, second.id] } })

    ctx.projects.updateTask(waiting.id, { parents: [] })
    expect(said(project.id, 'drop-wait', [waiting.id])).toMatchObject({ content: `${waiting.code} Price list no longer waits.`, card: { taskIds: [waiting.id] } })
    ctx.projects.record(waiting.id, { status: 'In progress', dispatchState: 'queued' })
    expect(said(project.id, 'start', [waiting.id])).toMatchObject({ content: `You started ${waiting.code} Price list.`, card: { taskIds: [waiting.id] } })
    await ctx.fiber.dispose()
  })
})
