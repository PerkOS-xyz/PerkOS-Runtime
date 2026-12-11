import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { buildContext, contextBriefs, contextSize, journalTrim, modelWindow } from '../src/main/core/context-budget'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { ProjectChat, projectChatId } from '../src/main/core/project-chat'
import { Runtimes } from '../src/main/core/runtimes'
import { Work, REVIEW_INSTRUCTIONS, reviewPrompt, reviewSource, promptContext, type WorkConfig } from '../src/main/core/work'
import { Log } from '../src/main/core/log'
import { Knowledge } from '../src/main/core/knowledge'
import { fittedSources, readKnowledgeReceipts, readReviewerReceipts, writeKnowledgeReceipt, type KnowledgeSourceSpan } from '../src/main/core/knowledge/receipts'
import { createApi } from '../src/main/api'
import type { BotRuntime, RuntimeChatRequest } from '../src/main/core/runtime'
import { sparkyOf } from '../src/shared/setup'
import { projectWithCheckout, sharedData } from './shared-data'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose() })

const parts = [
  { name: 'Instructions', priority: 0, required: true, text: 'Follow the instructions.' },
  { name: 'Current request', priority: 1, required: true, text: 'Do this task.' },
  { name: 'Earlier review notes', priority: 2, text: 'r'.repeat(2000) },
  { name: 'Briefs', priority: 3, text: 'b'.repeat(2000) },
  { name: 'Knowledge', priority: 4, text: 'k'.repeat(20000) },
  { name: 'Older messages', priority: 5, text: 'h'.repeat(20000) },
]

it('fits 8192, preserving instructions, request and path before knowledge and history', () => {
  const trimmed = vi.fn()
  const result = buildContext(parts, 8192, undefined, trimmed)
  expect(result.slice(0, 4)).toEqual(parts.slice(0, 4).map(p => p.text))
  expect(result[4]).toContain('Knowledge left out: 1.')
  expect(result[5]).toBe('Older messages left out: 1.')
  expect(contextSize(result.join('\n\n'))).toBeLessThanOrEqual(4096)
  expect(trimmed).toHaveBeenCalledOnce()
  expect(trimmed.mock.calls[0]![0]).toMatchObject({ window: 8192, budget: 4096 })
})

it.each([undefined, 131072])('leaves all text unchanged for window %s', window => {
  const trimmed = vi.fn()
  expect(buildContext(parts, window, undefined, trimmed)).toEqual(parts.map(p => p.text))
  expect(trimmed).not.toHaveBeenCalled()
})

it('refuses an impossible request instead of silently cutting instructions or overflowing', () => {
  expect(() => buildContext([{ name: 'Request', priority: 1, required: true, text: 'x'.repeat(20000) }], 8192)).toThrow('larger window')
})

async function plugBoard(ctx: Context, dataDir: string) {
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
}

async function machine(options: Pick<WorkConfig, 'connectionRetryMs'> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-context-'))
  const ctx = new Context()
  cleanup.push(async () => { await ctx.fiber.dispose(); rmSync(dataDir, { recursive: true, force: true }) })
  await plugBoard(ctx, dataDir)
  await ctx.plugin(ProjectChat)
  await ctx.plugin(Work, { dataDir, builderSpacingMs: 0, reviewSpacingMs: 0, ...options })
  await ctx.plugin(Log, { dataDir })
  const requests: RuntimeChatRequest[] = []
  const runtime: BotRuntime = {
    id: 'ollama', contextWindow: () => 8192,
    status: async () => ({ id: 'ollama', label: 'Test', where: 'Test', local: true, state: 'ready', detail: '', models: ['m'], defaultModel: 'm', actions: [] }),
    async *chat(request) { requests.push(request); yield { type: 'text', delta: 'Finished.' } },
  }
  ctx.effect(() => ctx.runtimes.add(runtime))
  const bot = ctx.bots.create({ name: 'Builder', role: 'builder', runtime: runtime.id, model: 'm', instructions: 'Keep these instructions.' })
  const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Project', goal: 'g'.repeat(20000) })
  return { ctx, bot, project, requests, runtime, dataDir }
}

it.each(['task', 'project', 'own', 'member'] as const)('retrieves body matches for a %s turn and journals a source count', async kind => {
  const { ctx, bot, project, requests, runtime, dataDir } = await machine()
  runtime.contextWindow = () => 131072
  await ctx.plugin(Knowledge, { dir: join(dataDir, 'knowledge') })
  ctx.knowledge.write(`project:${project.id}`, { title: 'Runbook', body: 'Quasar rollback restores project snapshots.' })
  ctx.knowledge.write('global', { title: 'Shared procedure', body: 'Quasar rollback requires a second reviewer.' })
  if (kind === 'task') {
    const task = ctx.projects.createTask({ projectId: project.id, agentId: bot.id, name: 'Quasar rollback', prompt: 'Describe the procedure.' })
    ctx.work.start(task.id)
  } else if (kind === 'own') ctx.chats.send(bot.id, 'Explain quasar rollback.')
  else {
    const sparky = sparkyOf(ctx.bots.list())!
    ctx.bots.update(sparky.id, { runtime: runtime.id })
    ctx.projectChat.send(project.id, 'Explain quasar rollback.', kind === 'member' ? bot.id : undefined)
  }
  await expect.poll(() => requests.length).toBe(1)
  const sent = requests[0]!
  const text = [sent.bot.instructions, ...sent.messages.map(message => message.content)].join('\n\n')
  expect(text).toContain('Quasar rollback requires a second reviewer.')
  if (kind !== 'own') expect(text).toContain('Quasar rollback restores project snapshots.')
  const entries = (await ctx.log.query({ eventPrefix: 'knowledge.sent' })).entries.reverse()
  expect(entries).toHaveLength(1)
  if (kind === 'task') expect(entries[0]!.taskId).toBeTruthy()
  expect(entries[0]!.data).toEqual({ sourceCount: kind === 'own' ? 1 : 2 })
  expect(JSON.stringify(entries)).not.toContain('Shared procedure')
  expect(JSON.stringify(entries)).not.toContain('second reviewer')
})

it('shows current and earlier builder sources after restart, rechecking privacy, removal and assignment', async () => {
  const { ctx, bot, project, requests, runtime, dataDir } = await machine()
  runtime.contextWindow = () => 131072
  await ctx.plugin(Knowledge, { dir: join(dataDir, 'knowledge') })
  const scope = `project:${project.id}`
  const source = ctx.knowledge.write(scope, { title: 'Project procedure', body: 'Quasar rollback restores project snapshots.' })
  const global = ctx.knowledge.write('global', { title: 'Global procedure', body: 'Quasar rollback requires a second reviewer.' })
  const privateNote = ctx.knowledge.write(scope, { title: 'Private marker', body: 'Quasar rollback uses a confidential key.' })
  ctx.knowledge.setPrivacy({ kind: 'note', id: privateNote.id }, 'private')
  ctx.knowledge.write(scope, { title: 'Build rule', category: 'Rules', body: 'Save the previous snapshot.' })
  const task = ctx.projects.createTask({ projectId: project.id, agentId: bot.id, name: 'Quasar rollback', prompt: 'Describe the procedure.' })
  ctx.work.start(task.id)
  // The fixture must prepare its Git checkout before the run can reach Review.
  await expect.poll(() => ctx.projects.task(task.id)?.status, { timeout: 8_000 }).toBe('Review')
  const prompt = requests.at(-1)?.messages.at(-1)?.content
  expect(prompt).toContain('Quasar rollback restores project snapshots.')
  expect(prompt).not.toContain('Private marker')

  const host = { pickFolder: async () => undefined, openExternal: async () => undefined }
  const local = createApi(ctx, { ...host, local: true })
  const paired = createApi(ctx, { ...host, local: false, scope: 'view' })
  try {
    const read = () => local.handlers['tasks.knowledgeEvidence']!(project.id, task.id)
    expect(read()).toEqual({ attempt: 1, sources: [
      { title: 'Build rule', kind: 'rule', state: 'available' },
      { title: 'Project procedure', kind: 'match', state: 'available' },
      { title: 'Global procedure', kind: 'match', state: 'available' },
    ] })
    expect(local.handlers['tasks.knowledgeEvidence']!('unrelated-project', task.id)).toBeUndefined()
    expect(() => paired.handlers['tasks.knowledgeEvidence']!(project.id, task.id)).toThrow()
    const receiptDir = join(dataDir, 'knowledge-receipts')
    const paths = readdirSync(receiptDir)
    expect(paths).toHaveLength(1)
    const path = join(receiptDir, paths[0]!)
    const receipt = readFileSync(path, 'utf8')
    for (const privateValue of ['Project procedure', 'Global procedure', 'Private marker', scope + '/', 'Quasar rollback restores', privateNote.id]) {
      expect(receipt).not.toContain(privateValue)
    }
    const first = ctx.projects.task(task.id)!.attempt!
    const nextNote = ctx.knowledge.write(scope, { title: 'New checklist', body: 'Quasar rollback also needs a seal.' })
    ctx.knowledge.setPrivacy({ kind: 'note', id: source.id }, 'private')
    ctx.knowledge.write('global', { id: global.id, title: global.title, body: 'Quasar rollback changes with the revised procedure.' })
    ctx.work.sendBack(task.id, 'Recheck the Quasar rollback procedure.', 'person')
    await expect.poll(() => {
      const current = ctx.projects.task(task.id)
      return [requests.length, current?.status, current?.attempt?.runNumber]
    }).toEqual([2, 'Review', 2])
    const current = ctx.projects.task(task.id)!.attempt!
    const nextPrompt = requests[1]!.messages.at(-1)?.content
    expect(nextPrompt).toContain('New checklist')
    expect(nextPrompt).not.toContain('Project procedure')
    expect(read()).toEqual({ attempt: 2, sources: [
      { title: 'Build rule', kind: 'rule', state: 'available' },
      { title: 'New checklist', kind: 'match', state: 'available' },
      { title: 'Global procedure', kind: 'match', state: 'available' },
    ], previous: [{ attempt: 1, runId: first.runId, sources: [
      { title: 'Build rule', kind: 'rule', state: 'available' },
      { kind: 'match', state: 'restricted' },
      { title: 'Global procedure', kind: 'match', state: 'changed' },
    ] }] })
    ctx.knowledge.remove('global', global.id)
    expect(read()).toMatchObject({ previous: [{ sources: [{ state: 'available' }, { state: 'restricted' }, { state: 'unavailable' }] }] })
    await ctx.fiber.dispose()
    const restarted = new Context()
    try {
      await plugBoard(restarted, dataDir)
      await restarted.plugin(Knowledge, { dir: join(dataDir, 'knowledge') })
      const readRestarted = () => restarted.knowledge.dispatchSources(project.id, task.id)
      expect(restarted.projects.task(task.id)?.attempt).toEqual(current)
      expect(readRestarted()).toEqual({ attempt: 2, sources: [
        { title: 'Build rule', kind: 'rule', state: 'available' },
        { title: 'New checklist', kind: 'match', state: 'available' },
        { kind: 'match', state: 'unavailable' },
      ], previous: [{ attempt: 1, runId: first.runId, sources: [
        { title: 'Build rule', kind: 'rule', state: 'available' },
        { kind: 'match', state: 'restricted' },
        { kind: 'match', state: 'unavailable' },
      ] }] })
      restarted.knowledge.setPrivacy({ kind: 'note', id: nextNote.id }, 'private')
      expect(JSON.stringify(readRestarted())).not.toContain('New checklist')
      restarted.projects.reassign(task.id, { ownerNode: 'other-node', ownerName: 'Other node' })
      expect(readRestarted()).toBeUndefined()
    } finally {
      await restarted.fiber.dispose()
    }
  } finally {
    local.dispose()
    paired.dispose()
  }
})

it.each(['no activity', 'approval', 'command'] as const)('rechecks Knowledge on a connection retry after %s', async activity => {
  const { ctx, bot, project, requests, runtime, dataDir } = await machine({ connectionRetryMs: [25, 25, 25] })
  runtime.contextWindow = () => 131072
  await ctx.plugin(Knowledge, { dir: join(dataDir, 'knowledge') })
  const scope = 'project:' + project.id
  const oldBody = 'Quasar recovery uses the first safe checkpoint.'
  const original = ctx.knowledge.write(scope, { title: 'Original recovery guide', body: oldBody })
  const task = ctx.projects.createTask({ projectId: project.id, agentId: bot.id, name: 'Quasar recovery' })
  let firstRunId: string | undefined
  runtime.chat = async function* (request) {
    requests.push(request)
    if (requests.length === 1) {
      firstRunId = ctx.projects.task(task.id, project.id)?.attempt?.runId
      yield { type: 'status', text: 'Connecting.' }
      if (activity === 'approval') yield { type: 'approval', approval: { id: 'tool-approval', tool: 'bash', reason: 'Run a check', state: 'asking' } }
      if (activity === 'command') yield { type: 'command', outcome: 'ran' }
      ctx.knowledge.setPrivacy({ kind: 'note', id: original.id }, 'private')
      ctx.knowledge.write(scope, { title: 'Current recovery guide', body: 'Quasar recovery now uses the new checkpoint.' })
      throw new Error('stream disconnected before completion')
    }
    yield { type: 'text', delta: 'Finished.' }
  }
  ctx.work.start(task.id, { kind: 'person' })
  await expect.poll(() => [requests.length, ctx.projects.task(task.id, project.id)?.status], { timeout: 8_000 }).toEqual([2, 'Review'])
  const rebuilt = ctx.projects.task(task.id, project.id)!
  expect(firstRunId).toEqual(expect.any(String))
  expect(rebuilt.attempt?.runNumber).toBe(1)
  expect(rebuilt.attempt?.runId).not.toBe(firstRunId)
  expect(requests[0]?.messages.at(-1)?.content).toContain(oldBody)
  expect(requests[1]?.messages.at(-1)?.content).toContain('Current recovery guide')
  expect(requests[1]?.messages.at(-1)?.content).not.toContain(oldBody)
  expect(ctx.knowledge.dispatchSources(project.id, task.id)).toEqual({
    attempt: 1, sources: [{ kind: 'match', title: 'Current recovery guide', state: 'available' }],
    ...(activity === 'no activity' ? {} : { previous: [{ runId: firstRunId, attempt: 1, sources: [{ kind: 'match', state: 'restricted' }] }] }),
  })
})

it('reads a legacy Knowledge receipt, keeps it through the next run and bounds the history', async () => {
  const { ctx, bot, project, dataDir } = await machine()
  const task = ctx.projects.createTask({ projectId: project.id, agentId: bot.id, name: 'Build' })
  const forRun = (runNumber: number) => ({ ...task, attempt: { runNumber, runId: `run-${runNumber}`, attemptId: `attempt-${runNumber}`, agentId: bot.id } })
  const sources = [{ scopeId: 'global', id: 'first-note', kind: 'excerpt', revision: 'a'.repeat(64) }] as const
  writeKnowledgeReceipt(dataDir, forRun(1), 'local', [...sources])
  const dir = join(dataDir, 'knowledge-receipts')
  const path = join(dir, readdirSync(dir)[0]!)
  const legacy = { runId: 'run-1', routeClass: 'local', sources: [...sources] }
  writeFileSync(path, JSON.stringify(legacy))
  expect(readKnowledgeReceipts(dataDir, forRun(1))).toEqual([legacy])
  writeKnowledgeReceipt(dataDir, forRun(2), 'local', [...sources])
  expect(readKnowledgeReceipts(dataDir, forRun(2))).toEqual([legacy, { ...legacy, runId: 'run-2', attempt: 2 }])
  writeKnowledgeReceipt(dataDir, forRun(2), 'local', [{ ...sources[0], id: 'duplicate-note' }])
  expect(readKnowledgeReceipts(dataDir, forRun(2)).at(-1)?.sources).toEqual(sources)
  for (let attempt = 3; attempt <= 10; attempt++) writeKnowledgeReceipt(dataDir, forRun(attempt), 'local', [...sources])
  expect(readKnowledgeReceipts(dataDir, forRun(10)).map(receipt => receipt.attempt)).toEqual([3, 4, 5, 6, 7, 8, 9, 10])
})

it('keeps sources with the answer in its own chat and applies current project and privacy scopes', async () => {
  const { ctx, bot, project, runtime, dataDir } = await machine()
  runtime.contextWindow = () => undefined
  await ctx.plugin(Knowledge, { dir: join(dataDir, 'knowledge') })
  const another = ctx.projects.create({ orgId: project.orgId, name: 'Another' })
  const firstScope = `project:${project.id}`
  const own = ctx.knowledge.write(firstScope, { title: 'First project manual', body: 'Quasar rollback from snapshot one.' })
  ctx.knowledge.write(`project:${another.id}`, { title: 'Second project manual', body: 'Quasar rollback from snapshot two.' })
  const shared = ctx.knowledge.write('global', { title: 'Shared manual', body: 'Quasar rollback from a shared backup.' })
  const privateNote = ctx.knowledge.write(firstScope, { title: 'Restricted manual', body: 'Quasar rollback for the private branch.' })
  ctx.knowledge.setPrivacy({ kind: 'note', id: privateNote.id }, 'private')
  const host = { pickFolder: async () => undefined, openExternal: async () => undefined }
  const local = createApi(ctx, { ...host, local: true })
  const paired = createApi(ctx, { ...host, local: false, scope: 'view' })
  cleanup.push(async () => { local.dispose(); paired.dispose() })
  const read = (chatId: string, id: string) => local.handlers['chats.knowledgeEvidence']!(chatId, [id])
  const sendProject = async (projectId: string) => {
    const { turnId } = ctx.projectChat.send(projectId, 'Explain Quasar rollback.', bot.id)
    const chatId = projectChatId(projectId, bot.id)
    await expect.poll(() => ctx.chats.history(chatId).at(-1)?.id).toBe(turnId)
    return { chatId, turnId }
  }
  const first = await sendProject(project.id)
  const second = await sendProject(another.id)
  const { turnId: ownTurn } = ctx.chats.send(bot.id, 'Explain Quasar rollback.')
  await expect.poll(() => ctx.chats.history(bot.id).at(-1)?.id).toBe(ownTurn)
  expect(read(first.chatId, first.turnId)).toEqual({ [first.turnId]: expect.arrayContaining([
    { title: 'First project manual', kind: 'match', state: 'available' },
    { title: 'Shared manual', kind: 'match', state: 'available' },
  ]) })
  expect(JSON.stringify(read(first.chatId, first.turnId))).not.toMatch(/Second project manual|Restricted manual/)
  expect(JSON.stringify(read(second.chatId, second.turnId))).toContain('Second project manual')
  expect(JSON.stringify(read(second.chatId, second.turnId))).not.toContain('First project manual')
  expect(read(second.chatId, first.turnId)).toEqual({})
  expect(read(bot.id, ownTurn)).toEqual({ [ownTurn]: [{ title: 'Shared manual', kind: 'match', state: 'available' }] })
  expect(ctx.chats.history(first.chatId).at(-1)).not.toHaveProperty('knowledgeReceipt')
  expect(() => paired.handlers['chats.knowledgeEvidence']!(first.chatId, [first.turnId])).toThrow()
  ctx.knowledge.setPrivacy({ kind: 'note', id: own.id }, 'private')
  const redacted = read(first.chatId, first.turnId)
  expect(redacted).toMatchObject({ [first.turnId]: expect.arrayContaining([{ kind: 'match', state: 'restricted' }]) })
  expect(JSON.stringify(redacted)).not.toContain(own.title)
  ctx.knowledge.remove('global', shared.id)
  expect(read(bot.id, ownTurn)).toEqual({ [ownTurn]: [{ kind: 'match', state: 'unavailable' }] })
  ctx.projectChat.clear(project.id, bot.id)
  expect(read(first.chatId, first.turnId)).toEqual({})
  expect(read(second.chatId, second.turnId)).not.toEqual({})
})

it('excludes incomplete sources and clears a receipt when a chat is reset mid-reply', async () => {
  const { ctx, bot, runtime, dataDir, requests } = await machine()
  runtime.contextWindow = () => 850
  await ctx.plugin(Knowledge, { dir: join(dataDir, 'knowledge') })
  ctx.knowledge.write('global', { title: 'Full reply manual', body: 'Use the Quasar seal.' })
  ctx.knowledge.write('global', { title: 'Long manual', body: 'A longer secondary explanation. '.repeat(100) + 'Unsent manual footer.' })
  const { turnId } = ctx.chats.send(bot.id, 'Explain the full reply manual and the long manual.')
  await expect.poll(() => ctx.chats.history(bot.id).at(-1)?.id).toBe(turnId)
  expect(requests[0]?.bot.instructions).toContain('Full reply manual')
  expect(requests[0]?.bot.instructions).not.toContain('Unsent manual footer.')
  expect(ctx.chats.knowledgeEvidence(bot.id, [turnId])).toEqual({ [turnId]: [
    { kind: 'match', title: 'Full reply manual', state: 'available' },
  ] })

  runtime.chat = async function* (request) {
    requests.push(request)
    yield { type: 'status', text: 'Preparing answer' }
  }
  const { turnId: empty } = ctx.chats.send(bot.id, 'Explain the full reply manual.')
  await expect.poll(() => requests.length).toBe(2)
  expect(ctx.chats.knowledgeEvidence(bot.id, [empty])).toEqual({})

  let resume = () => {}
  const waiting = new Promise<void>(resolve => { resume = resolve })
  runtime.chat = async function* (request) {
    requests.push(request)
    yield { type: 'text', delta: 'Started.' }
    await waiting
  }
  const { turnId: running } = ctx.chats.send(bot.id, 'Explain the full reply manual.')
  try {
    await expect.poll(() => requests.length).toBe(3)
    ctx.chats.clear(bot.id)
  } finally { resume() }
  await expect.poll(() => ctx.chats.answeringIn(id => id === bot.id)).toBe(false)
  expect(ctx.chats.history(bot.id)).toEqual([])
  expect(ctx.chats.knowledgeEvidence(bot.id, [turnId, running])).toEqual({})
})

it('uses fitted span positions instead of guessing sources from headings in Markdown', async () => {
  const { ctx, dataDir } = await machine()
  await ctx.plugin(Knowledge, { dir: join(dataDir, 'knowledge') })
  ctx.knowledge.write('global', { title: 'First', body: 'A remembered heading: ### Notes · Another document' })
  const later = ctx.knowledge.write('global', { title: 'Another document', body: 'Contains the source contents.' })
  const spans: KnowledgeSourceSpan[] = []
  const original = ctx.knowledge.relevant('First', undefined, undefined, false, undefined, undefined, spans)
  expect(spans).toHaveLength(2)
  const omitted = spans.find(span => span.source.id === later.id)!
  const fitted = original.slice(0, omitted.end - 2) + '\nKnowledge left out: 1.'
  expect(fittedSources(original, fitted, spans).map(source => source.id)).not.toContain(later.id)
  expect(fittedSources(original, original, spans).map(source => source.id)).toContain(later.id)
})

it('budgets chat history and knowledge and records one journal line without prompt bodies', async () => {
  const { ctx, bot, requests } = await machine()
  ctx.chats.brief(() => 'What you know (the global knowledge notes):\n' + 'k'.repeat(20000))
  for (let i = 0; i < 5; i++) ctx.chats.post(bot.id, bot.id, 'old'.repeat(4000))
  ctx.chats.send(bot.id, 'Answer the current question.')
  await expect.poll(() => requests.length).toBe(1)
  const request = requests[0]!
  expect(request.bot.instructions).toContain(bot.instructions)
  expect(request.messages.at(-1)!.content).toBe('Answer the current question.')
  expect(contextSize([request.bot.instructions, ...request.messages.map(m => m.content)].join('\n\n'))).toBeLessThanOrEqual(4096)
  const lines = (await ctx.log.query({ eventPrefix: 'context.trimmed' })).entries.reverse()
  expect(lines).toHaveLength(1)
  expect(lines[0]!.data).toMatchObject({ window: 8192, budget: 4096 })
  expect(JSON.stringify(lines)).not.toContain('oldoldold')
})

it('counts distinct personal values that survive the final chat fit', async () => {
  const { ctx, bot, project, requests, runtime } = await machine()
  const status = await runtime.status()
  runtime.status = async () => ({ ...status, local: false, routeClass: 'own-vendor' })
  runtime.contextWindow = () => 200
  ctx.projects.update(project.id, { sanitizeKnowledge: true })
  const chatId = projectChatId(project.id, bot.id)
  const contact = 'kept@example.test'
  ctx.chats.converse({
    id: chatId, botId: bot.id, projectId: project.id,
    brief: (_bot, _runs, _signal, _tasks, _route, knowledge) => {
      const sanitizer = knowledge?.sanitizer
      return { text: '', required: '', extra: [
        { name: 'Knowledge', priority: 3, text: sanitizer?.mask(`Send to ${contact}, repeat ${contact}. Literal [EMAIL_1].`) ?? '' },
        { name: 'Older knowledge', priority: 5, text: sanitizer?.mask('x'.repeat(1000) + ' dropped@example.test') ?? '' },
      ] }
    },
  }, 'What do the notes say?')
  await expect.poll(() => ctx.chats.history(chatId).at(-1)?.content).toBe('Finished.\n\nPersonal values masked: 1')
  expect(requests[0]?.bot.instructions).toContain('Send to [EMAIL_1], repeat [EMAIL_1]. Literal [TEXT_1].')
  expect(requests[0]?.bot.instructions).toContain('Older knowledge left out: 1.')
  expect(requests[0]?.bot.instructions).not.toMatch(/\[EMAIL_2\]|@example\.test/)
})

it('filters the brief in a new task chat on an unknown opted-in route', async () => {
  const { ctx, bot, project, requests, runtime, dataDir } = await machine()
  const status = await runtime.status()
  runtime.status = async () => ({ ...status, routeClass: 'own-vendor', providerRouteClasses: { vendor: 'own-vendor' } })
  ctx.bots.update(bot.id, { model: 'retired/model' })
  ctx.projects.update(project.id, { sanitizeKnowledge: true })
  await ctx.plugin(Knowledge, { dir: join(dataDir, 'knowledge') })
  const scope = 'project:' + project.id
  const contact = 'task-contact@example.test'
  const publicContact = 'rehearsal-channel@example.test'
  const open = 'Quasar uses a rehearsal channel at ' + publicContact + '.'
  const note = ctx.knowledge.write(scope, { title: 'Quasar contact', body: 'Write to ' + contact })
  ctx.knowledge.setPrivacy({ kind: 'note', id: note.id }, 'trusted')
  ctx.knowledge.write(scope, { title: 'Quasar procedure', body: open })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Quasar', agentId: bot.id })
  ctx.chats.sendTask(task, 'What is the Quasar procedure and contact?')
  await expect.poll(() => requests.length).toBe(1)
  expect(requests[0]?.bot.instructions).toContain('Quasar uses a rehearsal channel at [EMAIL_1].')
  expect(requests[0]?.bot.instructions).not.toContain(publicContact)
  expect(requests[0]?.bot.instructions).not.toContain(contact)
})

it('budgets a shared project chat while retaining the latest request', async () => {
  const { ctx, project, requests, runtime } = await machine()
  const sparky = sparkyOf(ctx.bots.list())!
  ctx.bots.update(sparky.id, { runtime: runtime.id, instructions: 'Coordinate.' })
  for (let i = 0; i < 5; i++) ctx.chats.post(projectChatId(project.id), sparky.id, 'old'.repeat(4000))
  ctx.projectChat.send(project.id, 'What is next?')
  await expect.poll(() => requests.length).toBe(1)
  expect(requests[0]!.messages[0]!.content).toContain('What is next?')
  expect(requests[0]!.messages[0]!.content).toContain('left out:')
  expect(contextSize([requests[0]!.bot.instructions, requests[0]!.messages[0]!.content].join('\n\n'))).toBeLessThanOrEqual(4096)
})

it('budgets a task with its prompt and send-back note preserved', async () => {
  const { ctx, bot, project, requests } = await machine()
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Change it', prompt: 'Implement this.', agentId: bot.id })
  ctx.projects.record(task.id, { feedback: 'Keep this send-back note.', result: 'r'.repeat(20000) })
  ctx.work.start(task.id)
  // Wait for Git-backed fixture setup before asserting the request content.
  await expect.poll(() => requests.length, { timeout: 8_000 }).toBe(1)
  const request = requests[0]!
  expect(request.messages[0]!.content).toContain('Implement this.')
  expect(request.messages[0]!.content).toContain('Keep this send-back note.')
  expect(contextSize(request.bot.instructions + '\n\n' + request.messages[0]!.content)).toBeLessThanOrEqual(4096)
}, 12_000)

it('budgets reviews and journals trimmed evidence', async () => {
  const { ctx, bot, project, requests } = await machine()
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Review', prompt: 'Check this.', agentId: bot.id })
  const trimmed = vi.fn(journalTrim(ctx.log))
  const prompt = reviewPrompt({ ...task, result: 'r'.repeat(20000) }, 'diff', 8192, undefined, trimmed)
  expect(trimmed).toHaveBeenCalledOnce()
  ctx.bots.update(bot.id, { role: 'reviewer' })
  await ctx.work.reviewAnswer(bot.id, prompt)
  expect(requests[0]!.bot.instructions).toBe(REVIEW_INSTRUCTIONS)
  expect(contextSize(REVIEW_INSTRUCTIONS + '\n\n' + requests[0]!.messages[0]!.content)).toBeLessThanOrEqual(4096)
  expect((await ctx.log.query({ eventPrefix: 'context.trimmed' })).entries.reverse().length).toBeGreaterThan(0)
})

it.each([[true, false], [true, true], [false, false]] as const)('records reviewer sources after model output (%s, masked %s)', async (emitsOutput, mask) => {
  const { ctx, bot, project, requests, runtime, dataDir } = await machine()
  await ctx.plugin(Knowledge, { dir: join(dataDir, 'knowledge') })
  const scope = `project:${project.id}`
  const ruleBody = 'Review the quasar seal with fixture-review@example.test.'
  const rule = ctx.knowledge.write(scope, { title: 'Reviewer rule', category: 'Rules', body: ruleBody })
  if (mask) {
    const status = await runtime.status()
    runtime.status = async () => ({ ...status, local: false, routeClass: 'own-vendor' })
    ctx.projects.update(project.id, { sanitizeKnowledge: true })
  }
  ctx.knowledge.write(scope, { title: 'Rule outside budget', category: 'Rules', body: 'Long documentation. '.repeat(150) })
  const privateRule = ctx.knowledge.write(scope, { title: 'Private reviewer rule', category: 'Rules', body: 'Keep this private.' })
  ctx.knowledge.setPrivacy({ kind: 'note', id: privateRule.id }, 'private')
  const reviewer = ctx.bots.create({ name: 'Reviewer', role: 'reviewer', runtime: runtime.id, model: 'm', instructions: '' })
  runtime.chat = async function* (request) {
    requests.push(request)
    yield { type: 'status', text: 'Waiting for the model' }
    if (emitsOutput) yield { type: 'text', delta: 'Which seal should we use?\nDECISION: direction\nVERDICT: ask the person' }
  }
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Verify seal', prompt: 'Check the seal.', agentId: bot.id })
  const self = ctx.nodes.self()
  const reviewId = 'review-seal'
  const attempt = { attemptId: `${task.id}:2`, runNumber: 2, runId: 'delivered-seal', agentId: bot.id }
  const delivery = ctx.projects.record(task.id, { status: 'Review', attempt, reviewAttempt: reviewId })
  ctx.projects.createReview({ id: reviewId, projectId: project.id, taskId: task.id, round: 1, agentId: reviewer.id, agentName: reviewer.name,
    nodeId: self.id, nodeName: self.name, source: reviewSource(delivery), prompt: reviewPrompt(delivery, 'diff'),
    state: 'queued', note: '', createdAt: Date.now() })
  ctx.projects.setReview(project.id, 'reviewer')
  await ctx.work.reviewTasks()
  await expect.poll(() => ctx.projects.reviewRecord(project.id, reviewId)?.state).toBe(emitsOutput ? 'asked the person' : 'failed')
  ctx.projects.setReview(project.id, 'person')

  const prompt = requests[0]?.messages[0]?.content
  expect(prompt).toContain(mask ? 'Review the quasar seal with [EMAIL_1].' : ruleBody)
  if (mask) expect(prompt).not.toContain('fixture-review@example.test')
  expect(prompt).not.toContain('Rule outside budget')
  expect(prompt).not.toContain('Private reviewer rule')
  const read = () => ctx.knowledge.dispatchSources(project.id, task.id)
  const receipts = readReviewerReceipts(dataDir, delivery)
  const journal = (await ctx.log.query({ eventPrefix: 'knowledge.sent', agentId: reviewer.id })).entries
  expect(journal.map(entry => entry.data)).toEqual(emitsOutput ? [{ sourceCount: 1 }] : [])
  if (!emitsOutput) {
    expect(receipts).toHaveLength(0)
    expect(read()).toBeUndefined()
    return
  }
  expect(receipts).toEqual([expect.objectContaining({
    reviewId, round: 1, attempt: 2, runId: attempt.runId, agentId: reviewer.id, nodeId: self.id,
    sources: [expect.objectContaining({ id: rule.id, kind: 'rule' })],
  })])
  expect(JSON.stringify(receipts)).not.toContain('quasar seal')
  expect(read()).toEqual({ attempt: 2, sources: [], reviewer: [{
    reviewId, round: 1, attempt: 2, deliveryId: attempt.runId, sources: [{ title: rule.title, kind: 'rule', state: 'available' }],
  }] })
  ctx.knowledge.write(scope, { id: rule.id, title: rule.title, category: 'Rules', body: 'Use the revised procedure.' })
  expect(read()?.reviewer?.[0]?.sources).toEqual([{ title: rule.title, kind: 'rule', state: 'changed' }])
  ctx.knowledge.setPrivacy({ kind: 'note', id: rule.id }, 'private')
  expect(read()?.reviewer?.[0]?.sources).toEqual([{ kind: 'rule', state: 'restricted' }])
  ctx.projects.reassign(task.id, { ownerNode: 'different-node', ownerName: 'Different node' })
  expect(read()).toBeUndefined()
})

it.each([undefined, 131072])('keeps the last 40 shared messages with window %s', async window => {
  const { ctx, project, requests, runtime } = await machine()
  runtime.contextWindow = () => window
  const sparky = sparkyOf(ctx.bots.list())!
  ctx.bots.update(sparky.id, { runtime: runtime.id, instructions: 'Coordinate.' })
  for (let i = 0; i < 45; i++) ctx.chats.post(projectChatId(project.id), sparky.id, `Earlier message ${i}.`)
  ctx.projectChat.send(project.id, 'Answer now.')
  await expect.poll(() => requests.length).toBe(1)
  expect(requests[0]!.messages[0]!.content).not.toContain('Earlier message 0.')
  expect(requests[0]!.messages[0]!.content).toContain('Earlier message 44.')
  expect((await ctx.log.query({ eventPrefix: 'context.trimmed' })).entries.reverse()).toHaveLength(0)
})

it('fits an auxiliary turn while keeping its command and reply format', () => {
  const prompt = `Plan this project.\nGoal: ${'g'.repeat(50000)}\nReply with tasks.`
  const parts = promptContext(prompt)
  expect(parts.map(part => part.text).join('')).toBe(prompt)
  const fitted = buildContext(parts, 8192, texts => texts.join(''))
  expect(fitted[0]).toBe(parts[0]!.text)
  expect(fitted.at(-1)).toBe(parts.at(-1)!.text)
  expect(contextSize(fitted.join(''))).toBeLessThanOrEqual(4096)
})

it.each([undefined, 131072, 8192])('budgets auxiliary ask calls using window %s', async window => {
  const { ctx, requests, runtime } = await machine()
  runtime.contextWindow = () => window
  const sparky = sparkyOf(ctx.bots.list())!
  ctx.bots.update(sparky.id, { runtime: runtime.id, instructions: 'Coordinate.' })
  const prompt = `Summarize the diff.\n\n${'evidence'.repeat(8000)}\n\nReturn one sentence.`
  await ctx.work.consult(prompt)
  expect(requests).toHaveLength(1)
  const sent = requests[0]!
  if (window === 8192) {
    expect(contextSize(sent.bot.instructions + '\n\n' + sent.messages[0]!.content)).toBeLessThanOrEqual(4096)
    expect(sent.messages[0]!.content).toContain('left out:')
    expect((await ctx.log.query({ eventPrefix: 'context.trimmed' })).entries.reverse()).toHaveLength(1)
  } else expect(sent.messages[0]!.content).toBe(prompt)
})

it('refuses a review when the runtime window cannot fit its diff and acceptance', async () => {
  const { ctx, bot, project, requests } = await machine()
  ctx.bots.update(bot.id, { role: 'reviewer' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Review', prompt: 'Check the change.', agentId: bot.id })
  // Build the queued prompt without knowing the eventual runtime window.
  const prompt = reviewPrompt({ ...task, acceptance: 'a'.repeat(20000) }, 'd'.repeat(30000))
  await expect(ctx.work.reviewAnswer(bot.id, prompt, undefined, undefined, false, 'd'.repeat(30000)))
    .rejects.toThrow("Waiting for you: diff too large for this reviewer's model (30000 characters; it reads 8192 characters)")
  expect(requests).toHaveLength(0)
})

it('uses route metadata when a runtime has no direct window', async () => {
  const { runtime } = await machine()
  runtime.contextWindow = undefined
  runtime.route = async () => ({ id: 'test', label: 'Test', baseURL: '', apiKey: '', model: 'm', contextWindow: 8192, maxTokens: 1000 })
  expect(await modelWindow(runtime, 'm')).toBe(8192)
})

it('aggregates 23 omitted messages into one notice with their real count', () => {
  const result = buildContext([
    { name: 'Request', priority: 1, required: true, text: 'Keep this.' },
    ...Array.from({ length: 23 }, () => ({ name: 'Older messages', priority: 5, text: 'x'.repeat(20000) })),
  ], 8192)
  expect(result.join('\n')).toContain('Older messages left out: 23.')
  expect(result.join('\n').match(/Older messages left out:/g)).toHaveLength(1)
  expect(contextSize(result.join('\n\n'))).toBeLessThanOrEqual(4096)
})

it('keeps every knowledge paragraph at knowledge priority', () => {
  const brief = 'Project brief\n\nWhat you know (knowledge notes):\nHeader\n\nLater knowledge paragraph'
  expect(contextBriefs(brief)).toEqual([
    'Project brief',
    'What you know (knowledge notes):\nHeader\n\nLater knowledge paragraph',
  ])
})

it('fits escaped review evidence and reports a diff-only omission', async () => {
  const { ctx, bot, project } = await machine()
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Review', prompt: 'Keep this request.', agentId: bot.id })
  const trimmed = vi.fn()
  const prompt = reviewPrompt({ ...task, result: 'r'.repeat(12000) }, '\"'.repeat(50000), 8192, undefined, trimmed)
  expect(prompt).toContain(task.prompt)
  expect(prompt).toContain('left out:')
  expect(contextSize(REVIEW_INSTRUCTIONS + '\n\n' + prompt)).toBeLessThanOrEqual(4096)
  expect(trimmed).toHaveBeenCalledOnce()
  const metadata = reviewPrompt({ ...task, proof: [{ status: 'passed', label: 'p'.repeat(25000), command: 'test', note: '', at: 1 }] }, 'diff', 8192, undefined, trimmed)
  expect(metadata).toContain(task.prompt)
  expect(metadata).toContain('Review proof left out: 1.')
  const evidence = JSON.parse(metadata.split('\n\n').find(part => part.startsWith('{'))!)
  expect(Array.isArray(evidence.proof)).toBe(true)
  expect(evidence.proof).toEqual([])
  expect(contextSize(REVIEW_INSTRUCTIONS + '\n\n' + metadata)).toBeLessThanOrEqual(4096)
  const diffOnly = reviewPrompt(task, 'd'.repeat(100000), 8192)
  expect(diffOnly).toMatch(/Review evidence left out: [1-9]\d* characters/)
})
