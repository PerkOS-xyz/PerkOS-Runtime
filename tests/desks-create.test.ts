import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DESK_COLUMNS_FORMAT, type Desk, deskCard, readDesk } from '../src/shared/desks'
import { buildApi, type Call } from '../src/shared/client'
import { answersOf, firstTaskSeat, startState, withLook, type DeskSetupOutcome } from '../src/shared/desk-wizard'
import { readAction } from '../src/shared/sparky-actions'
import { APPROVE_FOLDER_DELIVERY, folderDeliveryApprovalRevision, reviewDeliveryRevision } from '../src/shared/review'
import { criterionEvidenceRevision } from '../src/shared/review-feedback'
import { FOLDER_DELIVERY_FILE, LINK_FOLDER_CRITERION_EVIDENCE, type ReviewFileRef } from '../src/shared/folder-delivery'
import { LINK_REVIEW_CRITERION_EVIDENCE, REVIEW_CRITERION_CHECK, REVIEW_CRITERION_DIFF, type ReviewCaptureRef, type ReviewCheckRef, type ReviewDiffRef } from '../src/shared/review-criterion-evidence'
import { taskJournal } from '../src/main/core/attempt-journal'
import { captureDeliveryFiles } from '../src/main/core/task-files'
import { saveReviewDiff } from '../src/main/core/review-diff-store'
import { checkJournal, storeProofImage } from '../src/main/core/proof'
import type { Task } from '../src/shared/contract'
import { type ApiHost, COMPUTER_ONLY, createApi, NOT_FROM_A_DEVICE, REGISTERED_WINDOW_START, VIEW_CALLS, WORK_PERMISSION } from '../src/main/api'
import { PERSON_APPROVED } from '../src/shared/review-exits'
import { parseThemeTemplateFile } from '../src/shared/theme-template-file'
import { Coordinator as CoordinatorClient } from '../src/coordinator/client'
import { callTool } from '../src/coordinator/tools'
import { RemoteAccess } from '../src/main/remote'
import { NodeLink } from '../src/main/core/node-link'
import * as runtimeSession from '../src/main/plugins/runtime-session'
import { freePort } from './free-port'
import { linkComputers } from './link-fixture'
import { AT_THE_WINDOW } from '../src/shared/initiator'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Engine } from '../src/main/core/engine'
import { PerkOSAgentEngine } from '../src/main/engine/agent-engine'
import { ProjectChat, projectChatId } from '../src/main/core/project-chat'
import { findCli } from '../src/main/core/cli'
import { Log } from '../src/main/core/log'
import { SparkyDesk } from '../src/main/core/sparky-desk'
import { sparkyOf } from '../src/shared/setup'
import { Home } from '../src/main/core/home'
import { Orgs } from '../src/main/core/orgs'
import { OplogSync } from '../src/main/core/oplog-sync'
import { Projects } from '../src/main/core/projects'
import type { BotRuntime, RuntimeChatRequest } from '../src/main/core/runtime'
import { Work } from '../src/main/core/work'
import { startSeatCommandServer } from '../src/main/plugins/tool-plugins/command-server'
import { Runtimes } from '../src/main/core/runtimes'
import { AT_THE_COMPUTER, Desks } from '../src/main/plugins/desks'
import { DeskHandoffs } from '../src/main/plugins/desks/handoffs'
import { linkedFollowUpCheck, readLinkedOffers } from '../src/main/plugins/desks/linked-offer'
import { PLUGIN_CATALOGUE_SOURCE } from '../src/shared/plugin-api'
import sdk from './fixtures/tool-plugins/sdk-required-tools.json'
import snapshot from '../src/main/plugins/desks/public-snapshot.json'
import supportTriage from '../docs/desks/support-triage.json'
import operationsRoutine from '../docs/desks/operations-routine.json'
import { sharedData, testCheckout } from './shared-data'
import { LINKED_DESK_HANDOFF_OFFER, LINKED_DESK_HANDOFF_PREFLIGHT, LINKED_DESK_HANDOFF_RESULT, type DeskHandoff, type DeskHandoffRecipientReceipt, type LinkedDeskHandoffPreview, type LinkedDeskOfferDecision, type LinkedDeskOfferDecisionReceipt } from '../src/shared/desk-handoff'
import { projectScope } from '../src/main/core/board'
import { Usage } from '../src/main/core/usage'

const folders: string[] = []
const bundledCards = [supportTriage, operationsRoutine].map(value => deskCard(readDesk(value)))
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function plainFolder(): string {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-desk-plain-')))
  folders.push(parent)
  // A bare parent stops Git discovery when the sandbox puts its temp directory inside a worktree.
  execFileSync('git', ['init', '--bare', '--quiet', parent])
  const plain = join(parent, 'project')
  mkdirSync(plain)
  return plain
}

const fake: BotRuntime = {
  id: 'fake',
  status: async () => ({ id: 'fake', label: 'Fake', where: 'In the test', local: true, state: 'ready', detail: 'Ready.', models: ['m'], defaultModel: 'm', actions: [] }),
  async *chat() {
    yield { type: 'text', delta: 'ok' }
  },
}

function catalogueFolder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-desks-'))
  folders.push(dir)
  return dir
}

type HandoffModelRequest = {
  messages: Array<{ role: string; content: unknown; tool_call_id?: string }>
  tools?: Array<{ function?: { name?: string } }>
}
const HANDOFF_FILE_TOOL = 'read_handoff_file'
const HANDOFF_FILE_CALL = 'read-booking-evidence'
const HANDOFF_SCREENSHOT_TOOL = 'inspect_handoff_screenshot'
const HANDOFF_SCREENSHOT_CALL = 'inspect-booking-screenshot'
const screenshotDescription = 'Two reservations with private reference BOOKING-427.'

async function loopbackHandoffModel(output?: { path: string; contents: string }, inspectImage?: BotRuntime['inspectImage']) {
  const requests: string[] = []
  const model = 'm'
  const server = createServer((request, response) => {
    if (request.url !== '/v1/chat/completions' || request.method !== 'POST') {
      response.writeHead(404).end()
      return
    }
    request.setEncoding('utf8')
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.once('end', () => {
      const parsed = JSON.parse(body) as HandoffModelRequest
      requests.push(body)
      const payload = (delta: object, finishReason: 'stop' | 'tool_calls' | null) => `data: ${JSON.stringify({
        id: 'synthetic-follow-up', object: 'chat.completion.chunk', created: 1, model,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })}\n\n`
      const hasResult = (id: string) => parsed.messages.some(message => message.role === 'tool' && message.tool_call_id === id)
      const inspect = parsed.tools?.some(tool => tool.function?.name === HANDOFF_SCREENSHOT_TOOL) && !hasResult(HANDOFF_SCREENSHOT_CALL)
      const action = inspect ? { id: HANDOFF_SCREENSHOT_CALL, name: HANDOFF_SCREENSHOT_TOOL, arguments: '{}' }
        : parsed.tools?.some(tool => tool.function?.name === HANDOFF_FILE_TOOL) && !hasResult(HANDOFF_FILE_CALL)
        ? { id: HANDOFF_FILE_CALL, name: HANDOFF_FILE_TOOL, arguments: '{}' }
        : output !== undefined && !hasResult('write-booking-report')
          ? { id: 'write-booking-report', name: 'write', arguments: JSON.stringify({ file_path: output.path, content: output.contents }) }
          : undefined
      const delta = action === undefined ? { role: 'assistant', content: 'Checked the booking labels.' }
        : { role: 'assistant', tool_calls: [{ index: 0, id: action.id, type: 'function', function: { name: action.name, arguments: action.arguments } }] }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(
        payload(delta, null) + payload({}, action === undefined ? 'stop' : 'tool_calls') + 'data: [DONE]\n\n',
      )
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('The fixture model did not bind to loopback.')
  const id = inspectImage === undefined ? 'desk-check-engine' : 'builtin'
  const runtime: BotRuntime = { ...fake, id, inspectImage,
    status: async () => ({ ...await fake.status(), id, routeClass: 'local' }),
    route: async () => ({ id: inspectImage === undefined ? 'desk-check-fixture' : id, model, label: 'Desk check fixture', routeClass: 'local',
      baseURL: `http://127.0.0.1:${address.port}/v1`, apiKey: 'fixture', contextWindow: 32_768, maxTokens: 4096 }),
    async *chat() { throw new Error('The linked follow-up did not use the native engine.') },
  }
  const dispose = async () => {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  }
  return { requests, runtime, dispose }
}

async function core(dataDir = catalogueFolder(), fetcher?: typeof fetch): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Log, { dataDir })
  await ctx.plugin(Desks, { dataDir, fetcher })
  ctx.effect(() => ctx.runtimes.add(fake))
  return ctx
}

/** A folder with a repository in it, as a person's project would be. */
function repository(files: Record<string, string> = {}): string {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-desk-repo-')))
  folders.push(folder)
  const git = (...args: string[]): void => { execFileSync('git', args, { cwd: folder, stdio: 'ignore', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }) }
  git('init', '-q', '-b', 'main')
  git('remote', 'add', 'origin', 'https://github.com/example/cafe-site.git')
  for (const [name, text] of Object.entries(files)) writeFileSync(join(folder, name), text)
  return folder
}

const answers = (folder: string, more: Record<string, unknown> = {}): Record<string, unknown> => ({
  values: { folder, name: 'Cafe site', goal: 'Guests can book a table.' },
  seats: { builder: { create: { name: 'Builder', runtime: 'fake' } }, reviewer: { create: { name: 'Reviewer', runtime: 'fake' } } },
  power: {},
  ...more,
})
const make = (ctx: Context, input: Record<string, unknown>, atTheWindow = true) => ctx.desks.create({ deskId: 'development', orgId: ctx.orgs.active(), answers: input, atTheWindow })
/** What a failed attempt must leave behind: nothing. */
const untouched = (ctx: Context, agents: number): void => {
  expect(ctx.projects.list()).toEqual([])
  expect(ctx.bots.list()).toHaveLength(agents)
}

it('previews destination permissions and reuses a profile without copying project settings or private fields', async () => {
  const ctx = await core()
  try {
    const orgId = ctx.orgs.active()
    const bot = ctx.bots.create({ name: 'Researcher', role: 'researcher', runtime: 'fake', model: 'm', instructions: 'Private source instructions' })
    const desk = ctx.desks.get('development')
    const origin = { id: desk.id, name: desk.name, version: desk.version, descriptor: desk }
    const source = ctx.projects.create({ orgId, name: 'Source desk' })
    ctx.projects.setDesk(source.id, origin, [{ seat: 'builder', role: 'builder', agentId: bot.id, agentName: bot.name, nodeId: ctx.nodes.self().id }])
    ctx.projects.setAccess(source.id, 'full')
    const destination = ctx.projects.create({ orgId, name: 'Destination desk' })
    const occupied = ctx.bots.create({ name: 'Existing builder', role: 'builder', runtime: 'fake', model: '', instructions: '' })
    ctx.projects.setDesk(destination.id, origin, [{ seat: 'builder', role: 'builder', agentId: occupied.id, agentName: occupied.name, nodeId: ctx.nodes.self().id }])
    const seat = desk.seats.find(seat => seat.optional && seat.role !== 'reviewer')!
    expect(seat).toBeDefined()
    ctx.projects.setFolder(destination.id, plainFolder())
    ctx.projects.setAllowed(destination.id, ['npm test'])
    const externalOrgId = ctx.orgs.create('Other business').id
    const external = ctx.bots.create({ name: 'External', role: 'builder', orgId: externalOrgId, runtime: 'fake', model: '', instructions: '' })
    const count = ctx.bots.list().length

    expect(ctx.desks.reusableProfiles(destination.id)).toContainEqual({
      id: seat.id, name: seat.name, profiles: [{ id: bot.id, name: bot.name, version: 1 }],
    })
    expect(() => ctx.desks.profilePreview(destination.id, seat.id, external.id)).toThrow('unavailable')
    expect(() => ctx.desks.profilePreview(destination.id, 'builder', bot.id)).toThrow('unavailable')
    const preview = ctx.desks.profilePreview(destination.id, seat.id, bot.id)
    expect(preview).toMatchObject({ profile: { id: bot.id, version: 1 }, access: 'ask', allowedCommands: 1, workspaceConfigured: true })
    expect(JSON.stringify(preview)).not.toMatch(/Private source instructions|npm test|perkos-desk-plain/)
    expect(ctx.projects.project(destination.id)?.team).toHaveLength(1)
    expect(() => ctx.desks.assignProfile(destination.id, seat.id, bot.id, 'made-up')).toThrow('Preview access again')
    ctx.projects.setAllowed(destination.id, ['npm run check'])
    expect(() => ctx.desks.assignProfile(destination.id, seat.id, bot.id, preview.revision)).toThrow('Preview access again')
    const revised = ctx.desks.profilePreview(destination.id, seat.id, bot.id)
    ctx.bots.update(bot.id, { instructions: 'Private revised instructions' })
    expect(() => ctx.desks.assignProfile(destination.id, seat.id, bot.id, revised.revision)).toThrow('Preview access again')

    const final = ctx.desks.profilePreview(destination.id, seat.id, bot.id)
    const api = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined })
    const assignment = await api.handlers['desks.assignProfile']!(destination.id, seat.id, bot.id, final.revision)
    expect(assignment).toMatchObject({ seat: seat.id, agentId: bot.id, nodeId: ctx.nodes.self().id })
    expect(ctx.projects.project(destination.id)).toMatchObject({ allow: ['npm run check'], team: [expect.anything(), assignment] })
    expect(ctx.projects.project(destination.id)?.access ?? 'ask').toBe('ask')
    expect(ctx.projects.project(source.id)).toMatchObject({ access: 'full', team: [expect.objectContaining({ agentId: bot.id })] })
    expect(ctx.bots.list()).toHaveLength(count)
    expect(() => ctx.desks.assignProfile(destination.id, seat.id, bot.id, final.revision)).toThrow('unavailable')
  } finally {
    await ctx.fiber.dispose()
  }
})

it('keeps profile reuse in the local window', async () => {
  const ctx = await core()
  try {
    const host: ApiHost = { local: false, scope: 'act', pickFolder: async () => undefined, openExternal: async () => undefined }
    const linked: ApiHost = { ...host, peer: 'linked-window', asking: { for: { kind: 'person' }, scope: 'act' } }
    const desk = ctx.desks.get('development')
    const imported = ctx.projects.adopt({ id: 'other-desk', name: 'Copied project' })
    ctx.projects.setDesk(imported.id, { id: desk.id, name: desk.name, version: desk.version, descriptor: desk }, [])
    expect(() => ctx.desks.reusableProfiles(imported.id)).toThrow('created on this computer')
    for (const caller of [host, linked]) {
      const api = createApi(ctx, caller)
      for (const method of ['desks.reusableProfiles', 'desks.profilePreview', 'desks.assignProfile']) {
        await expect(async () => api.handlers[method]!('project', 'seat', 'agent', 'revision')).rejects.toThrow()
      }
    }
  } finally {
    await ctx.fiber.dispose()
  }
})

describe('the desks this computer has', () => {
  it('lists the Development desk shipped with the app and hands it over whole', async () => {
    const ctx = await core()
    expect(ctx.desks.list()).toEqual([
      expect.objectContaining({ id: 'development', name: 'Development', tier: 'public', version: 1, seats: 3 }),
      expect.objectContaining({ id: 'theme-studio', name: 'Theme Studio', tier: 'public', version: 1, seats: 3 }),
      expect.objectContaining({ id: 'social-video', name: 'Social Video', tier: 'public', version: 1, seats: 5 }),
      ...bundledCards,
    ])
    expect(ctx.desks.get('development').steps.map(step => step.id)).toEqual(['code', 'project', 'team', 'reach'])
    expect(() => ctx.desks.get('trading')).toThrow('This computer does not have that desk.')
    await ctx.fiber.dispose()
  })

  it('records one held first task for concurrent confirmations and returns it after reopening the data', async () => {
    const dataDir = catalogueFolder()
    let ctx = await core(dataDir)
    try {
      const input = {
        deskId: 'development', orgId: ctx.orgs.active(), atTheWindow: true,
        answers: answers(repository(), { power: { 'project.autoRun': true } }),
        firstTask: { requestId: 'a98ff4bb-48b8-4bf9-adea-b4a68f5913a6',
          name: 'Add a booking form', prompt: 'Guests can book a table.', acceptance: 'The form accepts a valid booking.' },
      }
      const blockedWrite = join(dataDir, 'projects.json.tmp')
      mkdirSync(blockedWrite)
      await expect(ctx.desks.create(input)).rejects.toThrow()
      expect(ctx.projects.list()).toHaveLength(0)
      expect(ctx.db.database.prepare('SELECT id FROM desk_first_task_requests').all()).toEqual([])
      expect(ctx.desks.activationSummary()).toEqual([])
      rmSync(blockedWrite, { recursive: true })
      const [first, duplicate] = await Promise.all([ctx.desks.create(input), ctx.desks.create(input)])
      expect(duplicate.firstTask?.id).toBe(first.firstTask?.id)
      expect(first.project.autoRun).toBe(true)
      expect(first.firstTask).toMatchObject({ name: input.firstTask.name, prompt: input.firstTask.prompt,
        acceptance: input.firstTask.acceptance, status: 'Backlog', dispatchState: 'held', agentId: first.agents[0]?.id })
      expect(ctx.projects.list()).toHaveLength(1)
      expect(ctx.projects.board(first.project.id)).toHaveLength(1)
      expect(ctx.bots.list().filter(agent => first.agents.some(made => made.id === agent.id))).toHaveLength(2)
      const development = { deskId: 'development', version: 1, created: 1, activated: 0, repeated: 0 }
      expect(ctx.desks.activationSummary()).toEqual([development])
      // Simulate a completed receipt written before the cohort metadata columns existed.
      ctx.db.database.prepare('UPDATE desk_first_task_requests SET org_id = NULL, desk_id = NULL, desk_version = NULL').run()

      await ctx.fiber.dispose()
      ctx = await core(dataDir)
      const replay = await ctx.desks.create(input)
      expect(replay.project.id).toBe(first.project.id)
      expect(replay.agents.map(agent => agent.id)).toEqual(first.agents.map(agent => agent.id))
      expect(replay.firstTask).toMatchObject({ id: first.firstTask?.id, dispatchState: 'held' })
      expect(ctx.desks.activationSummary()).toEqual([development])
      await expect(ctx.desks.create({ ...input, firstTask: { ...input.firstTask, prompt: 'Changed objective.' } })).rejects.toThrow('These answers changed.')
      await expect(ctx.desks.create({ ...input, atTheWindow: false })).rejects.toThrow('Confirm the first task in PerkOS Runtime on this computer.')
      expect(ctx.projects.list()).toHaveLength(1)
      const descriptor = ctx.desks.get('development')
      vi.spyOn(ctx.desks, 'chosenDesk').mockReturnValue({ ...descriptor, version: 2 })
      await ctx.desks.create({ ...input, version: 2, answers: answers(repository()),
        firstTask: { ...input.firstTask, requestId: '16dc65f5-ae2b-4d31-882a-ae22e50c7ef2' } })
      const summaries = [development, { ...development, version: 2 }]
      expect(ctx.desks.activationSummary()).toEqual(summaries)
      ctx.orgs.create('Another business')
      expect(ctx.desks.activationSummary()).toEqual([])
      ctx.orgs.setActive(input.orgId)
      expect(ctx.desks.activationSummary()).toEqual(summaries)
    } finally { await ctx.fiber.dispose() }
  })

  it('preserves the reservation when setup throws after publishing a project', async () => {
    const ctx = await core()
    try {
      const input = {
        deskId: 'development', orgId: ctx.orgs.active(), atTheWindow: true, answers: answers(repository()),
        firstTask: { requestId: '635696b4-7d25-4446-8684-a364b3d5f8cd',
          name: 'Add a booking form', prompt: 'Guests can book.', acceptance: 'A valid booking is accepted.' },
      }
      const save = ctx.projects.create.bind(ctx.projects)
      vi.spyOn(ctx.projects, 'create').mockImplementationOnce((...args) => {
        save(...args)
        throw new Error('Shared project initialization stopped.')
      })
      await expect(ctx.desks.create(input)).rejects.toThrow('Shared project initialization stopped.')
      await expect(ctx.desks.create(input)).rejects.toThrow('Setup was interrupted.')
      expect(ctx.projects.list()).toHaveLength(1)
    } finally { await ctx.fiber.dispose() }
  })

  it('creates a reviewed desk and held task only from its local Sparky confirmation', async () => {
    const ctx = await core()
    await ctx.plugin(Chats, { dataDir: ctx.db.dataDir })
    await ctx.plugin(SparkyDesk, { dataDir: ctx.db.dataDir, headless: true })
    const host = { pickFolder: async () => undefined, openExternal: async () => undefined }
    const local = createApi(ctx, { ...host, local: true })
    const paired = createApi(ctx, { ...host, local: false, scope: 'view' })
    try {
      const input = {
        deskId: 'development', orgId: ctx.orgs.active(),
        answers: answers(repository()),
        firstTask: { requestId: '654c4766-1a73-47d2-9bb2-348c3b607891',
          name: 'Improve booking', prompt: 'Guests can book.', acceptance: 'One valid booking is accepted.' },
      }
      expect(() => paired.handlers['home.stageDeskConfirmation']!(input)).toThrow()
      await local.handlers['home.stageDeskConfirmation']!(input)
      await local.handlers['home.stageDeskConfirmation']!(input)
      const chat = sparkyOf(ctx.bots.list())!.id
      const cards = ctx.sparkyDesk.chatHistory(chat, true).filter(message => message.card?.kind === 'proposal')
      expect(cards).toHaveLength(1)
      const confirmation = cards[0]!
      expect(confirmation.card).toMatchObject({ kind: 'proposal', deskSetup: true, buttonOnly: true, available: true })
      expect(confirmation.card?.kind === 'proposal' && confirmation.card.rows).toContainEqual(expect.objectContaining({
        label: 'First task · Improve booking', details: expect.arrayContaining(['Acceptance criteria: One valid booking is accepted.']),
      }))
      expect(ctx.sparkyDesk.chatHistory(chat, false, true)).toEqual([])
      expect(ctx.sparkyDesk.pendingProposals(false)).toEqual([])
      expect(ctx.projects.list()).toEqual([])
      expect(() => paired.handlers['home.decideProposal']!(confirmation.id, true, 'button')).toThrow()
      await expect(local.handlers['home.decideProposal']!(confirmation.id, true, 'voice')).rejects.toThrow('proposal card')

      // The actual prepared draft does not share references with the caller.
      input.firstTask.prompt = 'Replace the objective after review.'
      const post = ctx.chats.postOnce.bind(ctx.chats)
      let missingReply = true
      vi.spyOn(ctx.chats, 'postOnce').mockImplementation((...args) => {
        if (missingReply && args[1].id === 'result-' + confirmation.id) {
          missingReply = false
          throw new Error('The chat reply could not be written.')
        }
        post(...args)
      })
      await expect(local.handlers['home.decideProposal']!(confirmation.id, true, 'button')).rejects.toThrow('The chat reply could not be written.')
      expect(ctx.projects.list()).toHaveLength(1)
      const complete = await local.handlers['home.decideProposal']!(confirmation.id, true, 'button') as { projectId: string; taskId: string }
      expect(ctx.projects.list()).toHaveLength(1)
      expect(ctx.projects.board(complete.projectId)).toMatchObject([{ id: complete.taskId, prompt: 'Guests can book.',
        acceptance: 'One valid booking is accepted.', status: 'Backlog', dispatchState: 'held' }])
      expect(ctx.sparkyDesk.chatHistory(chat, true).at(-1)?.content).toBe('Desk created. The first task is in Backlog.')
      await expect(local.handlers['home.decideProposal']!(confirmation.id, true, 'button')).rejects.toThrow('new review')
      expect(ctx.projects.list()).toHaveLength(1)
    } finally {
      paired.dispose()
      local.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('refuses a desk confirmation whose assignment changed or whose review expired', async () => {
    const ctx = await core()
    await ctx.plugin(Chats, { dataDir: ctx.db.dataDir })
    await ctx.plugin(SparkyDesk, { dataDir: ctx.db.dataDir, headless: true })
    const api = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined })
    try {
      const orgId = ctx.orgs.active()
      const builder = ctx.bots.create({ name: 'Original builder', role: 'builder', orgId, runtime: 'fake', model: 'm', instructions: '' })
      const input = {
        deskId: 'development', orgId,
        answers: answers(repository(), { seats: { builder: { agentId: builder.id } } }),
        firstTask: { requestId: 'ff728a67-d8ff-4ada-9a48-4c2819937d0a',
          name: 'Improve booking', prompt: 'Guests can book.', acceptance: 'One valid booking is accepted.' },
      }
      const chat = sparkyOf(ctx.bots.list())!.id
      await api.handlers['home.stageDeskConfirmation']!(input)
      const reviewed = ctx.sparkyDesk.chatHistory(chat, true).at(-1)!
      ctx.bots.update(builder.id, { name: 'Renamed builder' })
      await expect(api.handlers['home.decideProposal']!(reviewed.id, true, 'button')).rejects.toThrow('changed')
      expect(ctx.projects.list()).toEqual([])
      await api.handlers['home.stageDeskConfirmation']!(input)
      const pending = ctx.sparkyDesk.chatHistory(chat, true).at(-1)!
      const time = vi.spyOn(Date, 'now').mockReturnValue(pending.at + 11 * 60_000)
      try {
        expect(ctx.sparkyDesk.chatHistory(chat, true).at(-1)?.card).toMatchObject({ available: false })
        await expect(api.handlers['home.decideProposal']!(pending.id, true, 'button')).rejects.toThrow('new review')
      } finally { time.mockRestore() }
      expect(ctx.projects.list()).toEqual([])
    } finally {
      api.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('installs Support Triage in a plain folder for a person to review', async () => {
    const dataDir = catalogueFolder()
    let ctx = await core(dataDir)
    const desk = ctx.desks.get(supportTriage.id)
    const create = (folder: string) => ctx.desks.create({ deskId: supportTriage.id, orgId: ctx.orgs.active(), atTheWindow: true, answers: {
      values: { folder, name: 'Synthetic support desk' },
      seats: { triage: { create: { name: 'Triage agent', runtime: 'fake', instructions: desk.seats[0]?.instructions } } },
      power: {},
    }, firstTask: { requestId: 'a8829e91-7052-4014-8e2f-bc1169c6db99',
      name: 'Review an approved summary', prompt: 'The empty panel appeared after setup. Determine the likely next step.',
      acceptance: 'Provide a short diagnosis and next action.' },
    })
    try {
      const before = ctx.bots.list().length
      await expect(create(repository())).rejects.toThrow('Choose a support folder outside a Git repository.')
      untouched(ctx, before)
      const { project, agents, firstTask } = await create(plainFolder())
      expect(project).toMatchObject({ review: 'person', desk: { id: supportTriage.id, version: supportTriage.version } })
      expect(project.autoRun).not.toBe(true)
      expect(ctx.projects.readyFolder(project.id)).toEqual({ path: project.folder })
      expect(agents).toMatchObject([{ role: 'builder', instructions: expect.stringContaining('approved task summary') }])
      await ctx.plugin(Chats, { dataDir })
      await ctx.plugin(Work, { dataDir, builderSpacingMs: 0 })
      await ctx.runtimes.refresh('fake')
      const otherProject = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Other project' })
      const agent = agents[0]!
      ctx.bots.saveAccessCheck(agent.id, { at: Date.now(), projectId: otherProject.id, folderReady: true,
        passed: { read: true, edit: false, run: false, commit: false, github: true } })
      expect(firstTask).toMatchObject({ status: 'Backlog', dispatchState: 'held', agentId: agent.id })
      const item = firstTask!
      const draft = { projectId: project.id, name: 'Follow up', prompt: 'Private follow-up content', agentId: agent.id }
      const early = ctx.projects.createTask(draft, { kind: 'person' })
      const summary = { deskId: supportTriage.id, version: supportTriage.version, created: 1, activated: 0, repeated: 0 }
      const capture = (task: NonNullable<typeof firstTask>, acknowledge: boolean) => {
        ctx.projects.record(task.id, { status: 'Done', result: 'Private delivery',
          attempt: { runNumber: 1, runId: task.id, attemptId: task.id + ':1', agentId: agent.id },
          ...(acknowledge ? { reviewNotice: PERSON_APPROVED } : {}),
        })
      }
      expect(ctx.desks.activationSummary()).toEqual([summary])
      await ctx.work.start(item.id)
      await vi.waitFor(() => expect(ctx.projects.task(item.id)).toMatchObject({ status: 'Review', supportDeliveries: [{ revision: 1, summary: 'ok' }] }), { timeout: 10_000 })
      await ctx.work.sendBack(item.id, 'Clarify the next action.')
      await vi.waitFor(() => expect(ctx.projects.task(item.id)).toMatchObject({
        status: 'Review', supportDeliveries: [{ revision: 1, summary: 'ok' }, { revision: 2, summary: 'ok' }],
      }), { timeout: 10_000 })
      const api = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined })
      try {
        await expect(api.handlers['tasks.approve']!(item.id, 1)).rejects.toThrow('The support delivery changed.')
        const done = await api.handlers['tasks.approve']!(item.id, 2) as Awaited<ReturnType<typeof ctx.work.approve>>
        expect(done).toMatchObject({ status: 'Done', agentId: agent.id })
        expect(ctx.bots.get(agent.id)?.accessCheck?.projectId).toBe(otherProject.id)
        expect([done.worktree, done.branch, done.pr]).toEqual([undefined, undefined, undefined])
        expect(existsSync(join(project.folder!, '.git'))).toBe(false)
        expect(await api.handlers['desks.activationSummary']!()).toEqual([{ ...summary, activated: 1 }])
        capture(early, true)
        capture(ctx.projects.createTask(draft, { kind: 'sparky' }), true)
        capture(ctx.projects.createTask(draft, { kind: 'person' }), false)
        expect(ctx.desks.activationSummary()).toEqual([{ ...summary, activated: 1 }])
        const repeat = ctx.projects.createTask(draft, { kind: 'person' })
        await ctx.work.start(repeat.id)
        await vi.waitFor(() => expect(ctx.projects.task(repeat.id)?.status).toBe('Review'), { timeout: 10_000 })
        await api.handlers['tasks.approve']!(repeat.id, 1)
        expect(ctx.desks.activationSummary()).toEqual([{ ...summary, activated: 1, repeated: 1 }])
      } finally { api.dispose() }
      const paired = createApi(ctx, { local: false, scope: 'act', pickFolder: async () => undefined, openExternal: async () => undefined })
      try { expect(() => paired.handlers['desks.activationSummary']!()).toThrow() }
      finally { paired.dispose() }
      ctx.projects.remove(project.id)
      await ctx.fiber.dispose()
      ctx = await core(dataDir)
      const retained = ctx.desks.activationSummary()
      expect(retained).toEqual([{ ...summary, activated: 1, repeated: 1 }])
      expect(JSON.stringify(retained)).not.toMatch(/Private|Follow up|projectId|taskId/)
    } finally { await ctx.fiber.dispose() }
  })

  async function handedWork(ctx: Context, autoRun = false) {
    const { project, agents } = await make(ctx, answers(repository(), { seats: {
      builder: { create: { name: 'Primary builder', runtime: 'fake' } },
      'second-builder': { create: { name: 'Other builder', runtime: 'fake', dailyTokens: 50_000 } },
    }, power: { 'project.autoRun': autoRun } }))
    const builder = agents[0]!
    const card = ctx.projects.createTask({
      projectId: project.id, name: 'Review bookings', agentId: builder.id, ownerNode: ctx.nodes.self().id,
    })
    const task = ctx.projects.recordBuild(card.id, { status: 'Review', attempt: {
      attemptId: `${card.id}:1`, runId: 'run-1', runNumber: 1, agentId: builder.id,
    }, result: 'Booking findings.' })
    const draft = { requestId: 'd3cc123a-69c4-428a-b381-4dede15d59a3', runId: 'run-1', fromSeat: 'builder',
      toSeat: 'second-builder', brief: 'Check the booking findings.', acceptance: 'Explain why bookings are duplicated.', tokenBudget: 5000 }
    return { project, task, draft }
  }

  it('records a bounded Desk handoff decision for the same task without dispatching or assigning it', async () => {
    const dataDir = catalogueFolder()
    let ctx = await core(dataDir)
    const host = { pickFolder: async () => undefined, openExternal: async () => undefined }
    const local = createApi(ctx, { ...host, local: true })
    const paired = createApi(ctx, { ...host, local: false, scope: 'view' })
    try {
      const { project, task, draft } = await handedWork(ctx)
      const unrelated = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Unrelated project' })
      expect(() => paired.handlers['tasks.deskHandoffs']!(project.id, task.id)).toThrow()
      expect(() => paired.handlers['tasks.offerDeskHandoff']!(project.id, task.id, draft)).toThrow()
      expect(() => local.handlers['tasks.offerDeskHandoff']!(unrelated.id, task.id, draft)).toThrow('task in this project')
      expect(() => local.handlers['tasks.offerDeskHandoff']!(project.id, task.id, { ...draft, fromSeat: 'second-builder' })).toThrow('eligible seats')
      expect(() => local.handlers['tasks.offerDeskHandoff']!(project.id, task.id, { ...draft, toSeat: 'another-project' })).toThrow('eligible seats')
      expect(() => local.handlers['tasks.offerDeskHandoff']!(project.id, task.id, { ...draft, tokenBudget: 50_001 })).toThrow('daily limit')

      const offered = local.handlers['tasks.offerDeskHandoff']!(project.id, task.id, draft)
      expect(offered).toMatchObject({ projectId: project.id, taskId: task.id, runId: 'run-1', runNumber: 1, state: 'pending',
        from: { id: 'builder', agentId: task.agentId }, to: { id: 'second-builder' }, tokenBudget: 5000 })
      expect(local.handlers['tasks.offerDeskHandoff']!(project.id, task.id, draft)).toEqual(offered)
      expect(() => local.handlers['tasks.offerDeskHandoff']!(project.id, task.id, { ...draft, brief: 'Different request.' })).toThrow('different details')
      expect(() => paired.handlers['tasks.decideDeskHandoff']!(project.id, task.id, draft.requestId, 'accepted')).toThrow()
      const accepted = local.handlers['tasks.decideDeskHandoff']!(project.id, task.id, draft.requestId, 'accepted') as DeskHandoff
      expect(accepted).toMatchObject({ state: 'accepted', decidedBy: 'person' })
      expect(local.handlers['tasks.decideDeskHandoff']!(project.id, task.id, draft.requestId, 'accepted')).toEqual(accepted)
      expect(ctx.projects.task(task.id, project.id)).toEqual(task)

      local.dispose()
      paired.dispose()
      await ctx.fiber.dispose()
      ctx = await core(dataDir)
      expect(ctx.desks.handoffs?.view(project.id, task.id).handoffs).toEqual([{ ...accepted, followUp: { state: 'ready' } }])
    } finally { await ctx.fiber.dispose() }
  })

  it('attaches a prior Review check from this task without extending review access', async () => {
    const dataDir = catalogueFolder()
    const ctx = await core(dataDir)
    await ctx.plugin(Usage, { dataDir })
    const host = { pickFolder: async () => undefined, openExternal: async () => {} }
    const local = createApi(ctx, { ...host, local: true })
    const paired = createApi(ctx, { ...host, local: false, mcp: true, scope: 'coordinate' })
    try {
      const { project, task, draft } = await handedWork(ctx)
      const criterion = { kind: 'criterion', line: 1, text: 'No duplicate bookings.' }
      ctx.projects.updateTask(task.id, { acceptance: criterion.text })
      const proof = { executionReceipt: randomUUID(), status: 'failed' as const, label: 'Booking check', at: Date.now(), command: 'npm run test:bookings' }
      const prior = ctx.projects.recordBuild(task.id, { status: 'Review', attempt: task.attempt, proof: [proof] })
      checkJournal(ctx.log, taskJournal(prior))(proof, 42, 'Synthetic private check output')
      const reviewCheck = { runId: prior.attempt!.runId, revision: reviewDeliveryRevision(prior), line: criterion.line,
        criterionHash: createHash('sha256').update(criterion.text).digest('hex'), receipt: proof.executionReceipt }
      await local.handlers[LINK_REVIEW_CRITERION_EVIDENCE]!(task.id, reviewCheck.revision, criterion, { kind: 'check', receipt: reviewCheck.receipt })
      const current = ctx.projects.recordBuild(task.id, { status: 'Review',
        attempt: { ...prior.attempt!, runId: 'next-booking-run', runNumber: 2, attemptId: task.id + ':2' }, proof: [] })
      const request = { ...draft, runId: current.attempt!.runId, reviewCheck }
      const offer = (input = request, projectId = project.id) => local.handlers['tasks.offerDeskHandoff']!(projectId, task.id, input)
      expect(() => offer({ ...request, reviewCheck: { ...reviewCheck, runId: current.attempt!.runId } })).toThrow('Choose a saved check')
      expect(() => offer({ ...request, reviewCheck: { ...reviewCheck, line: 2 } })).toThrow('Choose a saved check')
      const unrelated = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Other Desk' })
      expect(() => offer(request, unrelated.id)).toThrow('task in this project')
      const offered = offer()
      expect(offered).toMatchObject({ state: 'pending', runId: current.attempt!.runId, reviewCheck })
      expect(offer()).toEqual(offered)
      expect(() => offer({ ...request, reviewCheck: { ...reviewCheck, receipt: randomUUID() } })).toThrow('different details')
      const args = [project.id, task.id, draft.requestId] as const
      local.handlers['tasks.decideDeskHandoff']!(...args, 'accepted')
      const held = local.handlers['tasks.createDeskHandoffFollowUp']!(...args)
      expect(held).toMatchObject({ dispatchState: 'held', prompt: draft.brief })
      expect(held).not.toHaveProperty('reviewCheck')
      await expect(local.handlers[REVIEW_CRITERION_CHECK]!(task.id, project.id, reviewCheck))
        .resolves.toEqual({ status: 'failed', finishedAt: expect.any(Number), durationMs: 42 })
      await expect(paired.handlers[REVIEW_CRITERION_CHECK]!(task.id, project.id, reviewCheck)).rejects.toThrow('unavailable')
      ctx.projects.record(task.id, { reviewCriterionEvidence: [] })
      expect(offer()).toMatchObject({ state: 'accepted', reviewCheck })
      await expect(local.handlers[REVIEW_CRITERION_CHECK]!(task.id, project.id, reviewCheck)).rejects.toThrow('unavailable')
      expect(ctx.projects.board(project.id)).toHaveLength(2)
    } finally {
      local.dispose()
      paired.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('creates one held follow-up for the accepted Desk handoff even when the response is lost', async () => {
    const dataDir = catalogueFolder()
    let ctx = await core(dataDir)
    await ctx.plugin(Usage, { dataDir })
    const host = { pickFolder: async () => undefined, openExternal: async () => undefined }
    const local = createApi(ctx, { ...host, local: true })
    const paired = createApi(ctx, { ...host, local: false, scope: 'act' })
    try {
      const { project, task, draft } = await handedWork(ctx, true)
      expect(project.autoRun).toBe(true)
      const args = [project.id, task.id, draft.requestId] as const
      const handoffs = ctx.desks.handoffs!
      expect(() => handoffs.offer(project.id, task.id, { ...draft, outputFile: '../booking.md' })).toThrow('relative, unprotected')
      expect(() => handoffs.offer(project.id, task.id, { ...draft, outputFile: '.env.local' })).toThrow('relative, unprotected')
      const offer = handoffs.offer(project.id, task.id, { ...draft, outputFile: 'booking.md' })
      expect(offer.outputFile).toBe('booking.md')
      expect(() => handoffs.offer(project.id, task.id, { ...draft, outputFile: 'another.md' })).toThrow('different details')
      expect(() => local.handlers['tasks.createDeskHandoffFollowUp']!(...args)).toThrow('Accept this handoff')
      handoffs.decide(...args, 'accepted')
      expect(() => paired.handlers['tasks.createDeskHandoffFollowUp']!(...args)).toThrow()
      expect(ctx.projects.board(project.id)).toHaveLength(1)
      const created = local.handlers['tasks.createDeskHandoffFollowUp']!(...args) as import('../src/shared/contract').Task
      expect(created).toMatchObject({ projectId: project.id, agentId: offer.to.agentId, ownerNode: task.ownerNode,
        prompt: offer.brief, acceptance: offer.acceptance, files: ['booking.md'], status: 'Backlog', dispatchState: 'held',
        pin: { agentId: offer.to.agentId, nodeId: task.ownerNode } })
      expect(created.attempt).toBeUndefined()
      expect(local.handlers['tasks.createDeskHandoffFollowUp']!(...args)).toEqual(created)
      expect(ctx.projects.task(task.id, project.id)).toEqual(task)
      expect(() => handoffs.decide(...args, 'cancelled')).toThrow('already has a follow-up task')
      local.dispose()
      paired.dispose()
      await ctx.fiber.dispose()

      ctx = await core(dataDir)
      const clock = vi.spyOn(Date, 'now').mockReturnValue(offer.expiresAt + 1)
      try {
        expect(ctx.desks.handoffs?.createFollowUp(...args)).toEqual(created)
        expect(ctx.desks.handoffs?.view(project.id, task.id).handoffs[0]?.followUp).toMatchObject({ state: 'created', taskId: created.id })
      } finally { clock.mockRestore() }
      expect(ctx.projects.board(project.id)).toHaveLength(2)
    } finally { await ctx.fiber.dispose() }
  })

  it.each([
    'revoked', 'expired', 'stale', 'accepted', 'accepted-reconnect', 'declined', 'foreign-folder', 'prepared',
    'accepted-later', 'accepted-later-done', 'accepted-later-expired', 'accepted-later-revoked', 'accepted-later-stale', 'accepted-legacy',
    'review-check', 'accepted-check', 'prepared-check', 'declined-check', 'accepted-file', 'prepared-file', 'prepared-file-revoked', 'prepared-file-dispatch-revoked', 'prepared-diff', 'accepted-capture', 'prepared-capture', 'prepared-capture-revoked',
  ] as const)('handles a linked Desk proposal on the receiver (%s)', async outcome => {
    const ownerDir = catalogueFolder()
    const owner = await core(ownerDir)
    const otherDir = catalogueFolder()
    let other = await core(otherDir)
    const port = await freePort()
    let remote = new RemoteAccess(other, { dataDir: otherDir, webRoot: otherDir, port })
    const host = { pickFolder: async () => undefined, openExternal: async () => undefined }
    const desktop = createApi(owner, { ...host, local: true })
    const paired = createApi(owner, { ...host, local: false, mcp: true, scope: 'coordinate' })
    let receiverWindow = createApi(other, { ...host, local: true })
    let receiverDevice = createApi(other, { ...host, local: false, mcp: true, scope: 'coordinate' })
    const closeReceiver = async () => {
      receiverWindow.dispose()
      receiverDevice.dispose()
      await remote.dispose()
      await other.fiber.dispose()
    }
    let custodian: RemoteAccess | undefined
    let model: Awaited<ReturnType<typeof loopbackHandoffModel>> | undefined
    const expectedFile = 'booking-report.md'
    const output = { path: expectedFile, contents: 'The follow-up checked the booking labels.' }
    const revokeFile = outcome === 'prepared-file-revoked'
    const revokeDispatch = outcome === 'prepared-file-dispatch-revoked'
    const alternate = outcome === 'prepared-file' || revokeFile || revokeDispatch
    const withFile = alternate || outcome === 'accepted-file'
    const withDiff = outcome === 'prepared-diff'
    const workWithCapture = outcome === 'prepared-capture' || outcome === 'prepared-capture-revoked'
    let finishInspection: (() => void) | undefined
    const inspectImage = vi.fn<NonNullable<BotRuntime['inspectImage']>>(async () => {
      if (outcome === 'prepared-capture-revoked') await new Promise<void>(resolve => { finishInspection = resolve })
      return screenshotDescription
    })
    const deferred = outcome.startsWith('accepted-later') || outcome === 'accepted-legacy'
    const registerModel = () => {
      if (model) {
        const { runtime } = model
        other.effect(() => other.runtimes.add(runtime))
      }
    }
    try {
      if (alternate || outcome === 'prepared-check' || outcome === 'accepted-later' || withDiff || workWithCapture) {
        const report = outcome === 'prepared-check' || withDiff || workWithCapture ? undefined : output
        model = await loopbackHandoffModel(report, workWithCapture ? inspectImage : undefined)
        registerModel()
      }
      await remote.setReach('local')
      await remote.enable()
      const target = await linkComputers(owner.nodes, remote)
      const project = owner.projects.create({ orgId: owner.orgs.active(), name: 'Booking desk fixture' })
      const folder = outcome === 'foreign-folder' || withFile ? plainFolder() : undefined
      if (folder !== undefined) owner.projects.setFolder(project.id, folder)
      const adopted = other.projects.adopt(project, owner.nodes.self().id)
      const builder = owner.bots.create({ name: 'Reception', role: 'builder', runtime: 'fake', model: 'm', instructions: '' })
      const agent = other.bots.create({ name: 'Bookings', orgId: alternate ? undefined : adopted.orgId, role: 'builder',
        runtime: model?.runtime.id ?? 'fake', model: 'm', instructions: '' }, { unscoped: alternate })
      const descriptor = readDesk({ ...supportTriage, id: 'booking-fixture', name: 'Bookings', description: 'Organize reception bookings.',
        seats: [supportTriage.seats[0], { id: 'bookings', role: 'builder', name: 'Bookings', instructions: 'Review the booking notes.' }],
        steps: [...supportTriage.steps, { id: 'choose-bookings', title: 'Bookings', questions: [{ id: 'booking-seat', kind: 'seat', seat: 'bookings' }] }] })
      owner.projects.setDesk(project.id, { id: descriptor.id, version: descriptor.version, name: descriptor.name, descriptor }, [
        { seat: 'triage', role: 'builder', agentId: builder.id, agentName: builder.name, nodeId: owner.nodes.self().id },
        { seat: 'bookings', role: 'builder', agentId: agent.id, agentName: agent.name, nodeId: target.id },
      ])
      const criterion = { kind: 'criterion', line: 1, text: 'Name the duplicate booking.' }
      const card = owner.projects.createTask({ projectId: project.id, name: 'Verify booking labels', agentId: builder.id,
        ownerNode: owner.nodes.self().id, acceptance: criterion.text })
      const begin = (runNumber: number) => owner.projects.recordBuild(card.id, { status: 'Review', attempt: {
        attemptId: card.id + ':' + runNumber, runId: 'run-' + runNumber, runNumber, agentId: builder.id,
      }, proof: [] })
      const saveCheck = async () => {
        const proof = { executionReceipt: randomUUID(), status: 'failed' as const, label: 'Booking check', at: Date.now(), command: 'npm run synthetic-private-receipt' }
        const delivery = owner.projects.record(card.id, { proof: [proof] })
        checkJournal(owner.log, taskJournal(delivery))(proof, 36, 'Synthetic private journal details')
        const ref = { runId: delivery.attempt!.runId, revision: reviewDeliveryRevision(delivery), line: criterion.line,
          criterionHash: createHash('sha256').update(criterion.text).digest('hex'), receipt: proof.executionReceipt }
        await desktop.handlers[LINK_REVIEW_CRITERION_EVIDENCE]!(card.id, ref.revision, criterion, { kind: 'check', receipt: ref.receipt })
        return ref
      }
      const withCheck = outcome.endsWith('-check')
      const filePath = 'research.md'
      const originalContents = 'The first delivery listed the two reservations.'
      const saveFiles = async (runNumber: number, contents: string): Promise<ReviewFileRef> => {
        const run = begin(runNumber)
        const runId = run.attempt!.runId
        writeFileSync(join(folder!, filePath), contents)
        const captured = await captureDeliveryFiles(folder!, [filePath], new AbortController().signal, { dataDir: ownerDir, taskId: run.id, runId })
        const file = captured.files[0]!
        expect(file.stored).toBe(true)
        const delivery = { ...captured, runId, attempt: runNumber, copiedOn: owner.nodes.self().id }
        const saved = owner.projects.record(run.id, { folderDeliveries: [...(run.folderDeliveries ?? []), delivery] })
        await desktop.handlers[LINK_FOLDER_CRITERION_EVIDENCE]!(run.id, criterionEvidenceRevision(saved), criterion, {
          kind: 'file', runId, attempt: runNumber, path: filePath, sha256: file.sha256,
        })
        return { runId, path: filePath, size: file.size, sha256: file.sha256,
          line: criterion.line, criterionHash: createHash('sha256').update(criterion.text).digest('hex') }
      }
      const replacementContents = 'The replacement delivery lists different reservations.'
      let reviewFile: ReviewFileRef | undefined
      let reviewCheck: ReviewCheckRef | undefined
      if (withFile) {
        reviewFile = await saveFiles(1, originalContents)
        if (alternate) reviewCheck = await saveCheck()
        const next = await saveFiles(2, replacementContents)
        expect(next.sha256).not.toBe(reviewFile.sha256)
      }
      if (withCheck) {
        for (const run of [1, 2, 3, 4, 5]) {
          begin(run)
          const ref = await saveCheck()
          reviewCheck ??= ref
        }
      }
      const diffContent = (line: string) => ['diff --git a/research.md b/research.md', '--- a/research.md', '+++ b/research.md',
        '@@ -1 +1 @@', '-Earlier notes', '+' + line, ''].join('\n')
      let reviewDiff: ReviewDiffRef | undefined
      if (withDiff) {
        const capture = (runNumber: number, line: string) => {
          const run = begin(runNumber)
          const runId = run.attempt!.runId, revision = reviewDeliveryRevision(run)
          const diff = diffContent(line), sha256 = createHash('sha256').update(revision).digest('hex')
          const saved = saveReviewDiff(ownerDir, { taskId: run.id, projectId: project.id, runId, revision, path: filePath, sha256 },
            { path: filePath, diff }, owner.nodes.self().id)
          const criterionHash = createHash('sha256').update(criterion.text).digest('hex')
          const previous = owner.projects.task(card.id)?.reviewCriterionEvidence ?? []
          owner.projects.record(card.id, { reviewCriterionEvidence: [...previous, { runId, revision, attempt: runNumber,
            links: [{ line: criterion.line, criterion: criterion.text, label: 'Booking diff', criterionHash,
              artifact: { kind: 'diff', path: filePath, sha256 }, savedDiff: saved }] }] })
          return { runId, revision, line: criterion.line, criterionHash, path: filePath, sha256,
            contentSha256: saved.sha256, size: saved.size }
        }
        reviewDiff = capture(1, originalContents)
        expect(capture(2, replacementContents).contentSha256).not.toBe(reviewDiff.contentSha256)
      }
      let reviewCapture: ReviewCaptureRef | undefined
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
      if (outcome === 'accepted-capture' || workWithCapture) {
        const run = begin(1)
        const attempt = run.attempt!
        const image = await storeProofImage(ownerDir, png)
        const capture = { taskId: card.id, attemptId: attempt.attemptId, runId: attempt.runId, runNumber: 1,
          computer: owner.nodes.self().id, shot: { size: '1x1', view: 'home' } }
        const latest = owner.projects.record(card.id, { proof: [{ status: 'passed', label: 'Booking screenshot', at: Date.now(), image, capture }] })
        const sha256 = createHash('sha256').update(png).digest('hex')
        reviewCapture = { runId: attempt.runId, revision: reviewDeliveryRevision(latest), sha256, line: criterion.line,
          criterionHash: createHash('sha256').update(criterion.text).digest('hex') }
        await desktop.handlers[LINK_REVIEW_CRITERION_EVIDENCE]!(card.id, reviewCapture.revision, criterion, { kind: 'capture', sha256 })
        begin(2)
      }
      const task = reviewFile === undefined && reviewDiff === undefined && reviewCapture === undefined
        ? begin(withCheck ? 6 : 1) : owner.projects.task(card.id)!
      const draft = { runId: task.attempt!.runId, toSeat: 'bookings' }
      const handler = desktop.handlers['tasks.previewLinkedDeskHandoff']!
      const check = (runId = draft.runId) => handler(project.id, task.id, runId, target.id, draft.toSeat, agent.id)
      expect(() => paired.handlers['tasks.previewLinkedDeskHandoff']!(project.id, task.id, draft.runId, target.id, draft.toSeat, agent.id)).toThrow()
      await vi.waitFor(() => expect(owner.nodes.list().find(node => node.id === target.id)?.state).toBe('online'))
      await expect(check()).rejects.toThrow('cannot confirm the current project and task attempt')
      const scope = projectScope(project.id)
      await owner.plugin(OplogSync)
      await owner.oplogSync.sync(target.id, [scope])
      expect(other.projects.task(task.id)?.attempt).toEqual(task.attempt)
      const device = remote.status().devices.find(item => item.computer)!
      const limited = { projects: [project.id], agents: [agent.id], may: ['see state', 'assign tasks', 'talk to agents'] }
      remote.setLinkPermission(device.id, limited)
      const realCall = owner.nodes.call.bind(owner.nodes)
      const calls = vi.spyOn(owner.nodes, 'call')
      await vi.waitFor(async () => {
        await expect(check()).resolves.toMatchObject({ runId: draft.runId, destination: { id: draft.toSeat, nodeId: target.id, agentId: agent.id } })
      })
      expect(owner.desks.handoffs?.view(project.id, task.id).linkedRecipients).toEqual([
        expect.objectContaining({ id: draft.toSeat, nodeId: target.id, agentId: agent.id }),
      ])
      const outbound = calls.mock.calls.find(([, method]) => method === LINKED_DESK_HANDOFF_PREFLIGHT)
      expect(outbound?.slice(0, 4)).toEqual([target.id, LINKED_DESK_HANDOFF_PREFLIGHT, [project.id, {
        taskId: task.id, runId: task.attempt?.runId, attemptId: task.attempt?.attemptId, ownerCounter: task.ownerCounter,
        seatId: draft.toSeat, agentId: agent.id, policy: expect.stringMatching(/^[a-f0-9]{64}$/),
      }], AT_THE_WINDOW])
      const [projectId, claim] = outbound![2]
      await expect(owner.nodes.call(target.id, LINKED_DESK_HANDOFF_PREFLIGHT, [projectId, claim], { for: { kind: 'person', device: 'Phone' }, scope: 'act' }))
        .rejects.toThrow()
      await expect(owner.nodes.call(target.id, LINKED_DESK_HANDOFF_PREFLIGHT, [projectId, { ...claim as object, policy: '0'.repeat(64) }], AT_THE_WINDOW))
        .rejects.toThrow('permissions are out of date')
      await expect(owner.nodes.call(target.id, LINKED_DESK_HANDOFF_PREFLIGHT, [projectId, { ...claim as object, seatId: 'builder' }], AT_THE_WINDOW))
        .rejects.toThrow('cannot confirm the selected Desk seat')
      await expect(owner.nodes.call(target.id, LINKED_DESK_HANDOFF_PREFLIGHT, [projectId, { ...claim as object, agentId: task.agentId }], AT_THE_WINDOW))
        .rejects.toThrow('not allowed to verify this Desk recipient')
      expect(remote.status().devices.find(item => item.id === device.id)?.permission).toMatchObject(limited)
      expect(owner.projects.board(project.id)).toHaveLength(1)
      expect(other.projects.board(project.id)).toHaveLength(1)

      const proof = await check() as LinkedDeskHandoffPreview
      const lookup = (id = proof.offerId) => desktop.handlers['tasks.getLinkedDeskOfferResult']!(project.id, task.id, draft.runId,
        target.id, draft.toSeat, agent.id, proof.key, id)
      await expect(lookup()).resolves.toEqual({ id: proof.offerId, status: 'unavailable' })
      await expect(lookup('unrelated-offer')).rejects.toThrow('Open the current linked Desk proposal')
      const offer = { brief: 'Check the booking labels.', acceptance: criterion.text, tokenBudget: 100,
        ...(reviewCheck === undefined ? {} : { reviewCheck }), ...(reviewFile === undefined ? {} : { reviewFile }),
        ...(reviewDiff === undefined ? {} : { reviewDiff }), ...(reviewCapture === undefined ? {} : { reviewCapture }),
        ...(outcome === 'prepared' || alternate || deferred ? { outputFile: expectedFile } : {}) }
      const submit = (value = offer) => desktop.handlers['tasks.sendLinkedDeskOffer']!(project.id, task.id, draft.runId,
        target.id, draft.toSeat, agent.id, proof.key, value)
      if (outcome === 'prepared') {
        expect(proof.supportsOutputFile).toBe(true)
        calls.mockImplementationOnce(async (...input) => {
          const response = await realCall(...input) as Record<string, unknown>
          const { supportsOutputFile: _oldPeer, ...legacy } = response
          return legacy
        })
        await expect(submit()).rejects.toThrow('supports an expected file')
        expect(other.desks.handoffs?.view(project.id, task.id).linkedOffers).toBeUndefined()
      }
      if (reviewCheck !== undefined) {
        expect(proof.supportsReviewCheck).toBe(true)
        calls.mockImplementationOnce(async (...input) => {
          const { supportsReviewCheck: _olderPeer, ...legacy } = await realCall(...input) as Record<string, unknown>
          return legacy
        })
        await expect(submit()).rejects.toThrow('supports saved Review checks')
        await expect(submit({ ...offer, reviewCheck: { ...reviewCheck, runId: draft.runId } })).rejects.toThrow('retained on this computer')
        expect(other.desks.handoffs?.view(project.id, task.id).linkedOffers).toBeUndefined()
      }
      if (reviewFile !== undefined) {
        expect(proof.supportsReviewFile).toBe(true)
        calls.mockImplementationOnce(async (...input) => {
          const { supportsReviewFile: _oldPeer, ...legacy } = await realCall(...input) as Record<string, unknown>
          return legacy
        })
        await expect(submit()).rejects.toThrow('supports saved delivery files')
        await expect(submit({ ...offer, reviewFile: { ...reviewFile, criterionHash: '0'.repeat(64) } })).rejects.toThrow('retained on this computer')
        await expect(submit({ ...offer, reviewFile: { ...reviewFile, runId: draft.runId } })).rejects.toThrow('retained on this computer')
        expect(other.desks.handoffs?.view(project.id, task.id).linkedOffers).toBeUndefined()
      }
      if (reviewDiff !== undefined) {
        expect(proof.supportsReviewDiff).toBe(true)
        calls.mockImplementationOnce(async (...input) => {
          const { supportsReviewDiff: _legacy, ...reply } = await realCall(...input) as Record<string, unknown>
          return reply
        })
        await expect(submit()).rejects.toThrow('supports saved Review diffs')
        await expect(submit({ ...offer, reviewDiff: { ...reviewDiff, contentSha256: '0'.repeat(64) } })).rejects.toThrow('retained on this computer')
      }
      if (reviewCapture !== undefined) {
        expect(proof.supportsReviewCapture).toBe(true)
        calls.mockImplementationOnce(async (...input) => {
          const { supportsReviewCapture: _legacy, ...reply } = await realCall(...input) as Record<string, unknown>
          return reply
        })
        await expect(submit()).rejects.toThrow('supports saved Review screenshots')
        await expect(submit({ ...offer, reviewCapture: { ...reviewCapture, sha256: '0'.repeat(64) } })).rejects.toThrow('retained on this computer')
      }
      const receipt = await submit() as import('../src/shared/desk-handoff').LinkedDeskOfferReceipt
      expect(receipt.id).toBe(proof.offerId)
      await expect(submit()).resolves.toEqual(receipt)
      await expect(lookup()).resolves.toEqual({ id: receipt.id, status: 'pending' })
      expect(owner.desks.handoffs?.view(project.id, task.id).sentLinkedDecisions).toBeUndefined()
      await expect(submit({ ...offer, brief: 'A different brief.' })).rejects.toThrow('different held proposal')
      const { reviewCheck: _check, reviewFile: _file, reviewDiff: _diff, reviewCapture: _capture, ...visibleOffer } = offer
      expect(other.desks.handoffs?.view(project.id, task.id).linkedOffers).toEqual([expect.objectContaining(visibleOffer)])
      const sent = calls.mock.calls.find(([, method]) => method === LINKED_DESK_HANDOFF_OFFER)![2]
      const resultRequest = calls.mock.calls.find(([, method]) => method === LINKED_DESK_HANDOFF_RESULT)!
      expect(resultRequest.slice(0, 4)).toEqual([target.id, LINKED_DESK_HANDOFF_RESULT, [projectId, claim,
        { mac: expect.any(String), until: expect.any(Number) }, receipt.id], AT_THE_WINDOW])
      const [resultProject, resultClaim, resultProof, resultId] = resultRequest[2]
      await expect(realCall(target.id, LINKED_DESK_HANDOFF_RESULT,
        [resultProject, resultClaim, { ...resultProof as object, until: 0 }, resultId], AT_THE_WINDOW)).rejects.toThrow('Verify the connected Desk seat again')
      const args = [project.id, task.id, receipt.id] as const
      const decide = (decision: LinkedDeskOfferDecision = 'accepted') =>
        receiverWindow.handlers['tasks.decideLinkedDeskOffer']!(...args, decision) as LinkedDeskOfferDecisionReceipt
      const prepare = (...selection: [destination?: { projectId: string; seatId: string; key: string }]) =>
        receiverWindow.handlers['tasks.prepareLinkedDeskFollowUp']!(...args, ...selection) as LinkedDeskOfferDecisionReceipt
      const view = () => other.desks.handoffs!.view(project.id, task.id)
      expect(() => receiverDevice.handlers['tasks.prepareLinkedDeskFollowUp']!(...args)).toThrow()
      expect(() => receiverDevice.handlers['tasks.decideLinkedDeskOffer']!(...args, 'accepted')).toThrow()
      expect(() => receiverWindow.handlers['tasks.decideLinkedDeskOffer']!(project.id, 'unrelated-task', receipt.id, 'accepted')).toThrow('on this task')

      if (reviewCapture !== undefined) {
        const open = () => receiverWindow.handlers['tasks.linkedDeskOfferCapture']!(...args)
        expect(view().linkedOffers?.[0]?.reviewCapture).toBeUndefined()
        await expect(open()).rejects.toThrow('unavailable')
        expect(() => receiverDevice.handlers['tasks.linkedDeskOfferCapture']!(...args)).toThrow(NOT_FROM_A_DEVICE)
        custodian = new RemoteAccess(owner, { dataDir: ownerDir, webRoot: ownerDir, port: await freePort() })
        await custodian.setReach('local')
        await custodian.enable()
        await linkComputers(other.nodes, custodian)
        const reader = custodian.status().devices.find(item => item.computer)!
        const granted = { projects: [project.id], agents: [builder.id], may: ['see state'] }
        custodian.setLinkPermission(reader.id, granted)
        await vi.waitFor(async () => { await expect(open()).resolves.toBe(png.toString('base64')) })
        expect(view().linkedOffers?.[0]?.reviewCapture).toEqual(reviewCapture)
        let followUp: string | undefined
        if (workWithCapture) {
          other.projects.setFolder(project.id, plainFolder())
          followUp = prepare().followUp!.taskId
        } else decide()
        await closeReceiver()
        other = await core(otherDir)
        registerModel()
        remote = new RemoteAccess(other, { dataDir: otherDir, webRoot: otherDir, port })
        receiverWindow = createApi(other, { ...host, local: true })
        receiverDevice = createApi(other, { ...host, local: false, mcp: true, scope: 'coordinate' })
        await remote.setReach('local')
        await remote.enable()
        await vi.waitFor(async () => { await expect(open()).resolves.toBe(png.toString('base64')) })
        expect(view().linkedDecisions?.[0]?.reviewCapture).toEqual(reviewCapture)
        const path = join(ownerDir, 'proof-images', reviewCapture.sha256 + '.png')
        writeFileSync(path, Buffer.concat([png, Buffer.from([1])]))
        await expect(open()).rejects.toThrow('unavailable')
        writeFileSync(path, png)
        if (followUp !== undefined) {
          const { requests, runtime } = model!
          expect(inspectImage).not.toHaveBeenCalled()
          expect(other.projects.task(followUp)).toMatchObject({ status: 'Backlog', dispatchState: 'held' })
          await other.runtimes.refresh(runtime.id)
          await other.plugin(Chats, { dataDir: otherDir })
          await other.plugin(Engine, { dataDir: otherDir })
          await other.plugin(Work, { dataDir: otherDir, builderSpacingMs: 0 })
          vi.spyOn(other.work, 'checkAgentAccess').mockImplementation(() => {})
          await receiverWindow.handlers['tasks.start']!(followUp, REGISTERED_WINDOW_START)
          await vi.waitFor(() => expect(inspectImage).toHaveBeenCalledExactlyOnceWith(
            'm', png, expect.stringContaining(criterion.text), expect.any(AbortSignal)), { timeout: 10_000 })
          if (outcome === 'prepared-capture-revoked') {
            custodian.setLinkPermission(reader.id, { ...granted, agents: [agent.id] })
            await vi.waitFor(async () => { await expect(open()).rejects.toThrow('unavailable') })
            finishInspection!()
          }
          await vi.waitFor(() => expect(other.projects.task(followUp)).toMatchObject({ status: 'Review', attempt: { agentId: agent.id } }),
            { timeout: 10_000 })
          const encodedDescription = JSON.stringify(screenshotDescription).slice(1, -1)
          expect(requests[0]).not.toContain(encodedDescription)
          expect(requests.some(request => request.includes(encodedDescription))).toBe(outcome === 'prepared-capture')
          expect(requests.every(request => !request.includes(png.toString('base64')))).toBe(true)
          expect(JSON.stringify(other.projects.task(followUp))).not.toContain(encodedDescription)
          const sessionFiles = readdirSync(join(otherDir, 'engine', 'sessions'), { recursive: true, encoding: 'utf8' })
            .filter(file => file.endsWith('.jsonl')).map(file => readFileSync(join(otherDir, 'engine', 'sessions', file), 'utf8')).join('\n')
          expect(sessionFiles.includes(encodedDescription)).toBe(false)
          expect(sessionFiles.includes(png.toString('base64'))).toBe(false)
        }
        custodian.setLinkPermission(reader.id, { ...granted, agents: [agent.id] })
        await vi.waitFor(async () => { await expect(open()).rejects.toThrow('unavailable') })
        expect(view().linkedDecisions?.[0]?.reviewCapture).toBeUndefined()
        return
      }

      if (reviewDiff !== undefined) {
        const open = () => receiverWindow.handlers['tasks.linkedDeskOfferDiff']!(...args)
        const expected = diffContent(originalContents)
        await expect(open()).rejects.toThrow('unavailable')
        expect(() => receiverDevice.handlers['tasks.linkedDeskOfferDiff']!(...args)).toThrow(NOT_FROM_A_DEVICE)
        custodian = new RemoteAccess(owner, { dataDir: ownerDir, webRoot: ownerDir, port: await freePort() })
        await custodian.setReach('local')
        await custodian.enable()
        await linkComputers(other.nodes, custodian)
        const reader = custodian.status().devices.find(item => item.computer)!
        const granted = { projects: [project.id], agents: [builder.id], may: ['see state'] }
        custodian.setLinkPermission(reader.id, granted)
        await vi.waitFor(async () => { await expect(open()).resolves.toBe(expected) })
        other.projects.setFolder(project.id, plainFolder())
        const prepared = prepare()
        const followId = prepared.followUp!.taskId
        expect(view().linkedDecisions?.[0]?.reviewDiff).toEqual(reviewDiff)

        await closeReceiver()
        other = await core(otherDir)
        registerModel()
        remote = new RemoteAccess(other, { dataDir: otherDir, webRoot: otherDir, port })
        receiverWindow = createApi(other, { ...host, local: true })
        receiverDevice = createApi(other, { ...host, local: false, mcp: true, scope: 'coordinate' })
        await remote.setReach('local')
        await remote.enable()
        await vi.waitFor(async () => { await expect(open()).resolves.toBe(expected) })
        expect(JSON.stringify(other.projects.task(followId))).not.toContain(originalContents)

        const { requests, runtime } = model!
        await other.runtimes.refresh(runtime.id)
        await other.plugin(Chats, { dataDir: otherDir })
        await other.plugin(Engine, { dataDir: otherDir })
        await other.plugin(Work, { dataDir: otherDir, builderSpacingMs: 0 })
        vi.spyOn(other.work, 'checkAgentAccess').mockImplementation(() => {})
        const calls = vi.spyOn(other.nodes, 'call')
        await receiverWindow.handlers['tasks.start']!(followId, REGISTERED_WINDOW_START)
        await vi.waitFor(() => expect(other.projects.task(followId)).toMatchObject({ status: 'Review', attempt: { agentId: agent.id } }), { timeout: 10_000 })
        expect(calls).toHaveBeenCalledWith(owner.nodes.self().id, REVIEW_CRITERION_DIFF,
          [task.id, project.id, expect.objectContaining({ ref: reviewDiff })], AT_THE_WINDOW)
        expect(requests[0]).not.toContain(originalContents)
        expect(requests.some(request => request.includes(originalContents))).toBe(true)
        expect(requests.some(request => request.includes(replacementContents))).toBe(false)
        expect(JSON.stringify(other.projects.task(followId))).not.toContain(originalContents)
        custodian.setLinkPermission(reader.id, { ...granted, agents: [agent.id] })
        await vi.waitFor(async () => { await expect(open()).rejects.toThrow('unavailable') })
        return
      }

      if (reviewFile !== undefined) {
        const encoded = Buffer.from(originalContents).toString('base64')
        const open = () => receiverWindow.handlers['tasks.linkedDeskOfferFile']!(...args)
        expect(view().linkedOffers?.[0]?.reviewFile).toBeUndefined()
        expect(JSON.stringify(readLinkedOffers(other, project.id, task.id))).not.toContain(originalContents)
        await expect(open()).rejects.toThrow('unavailable')
        expect(() => receiverDevice.handlers['tasks.linkedDeskOfferFile']!(...args)).toThrow(NOT_FROM_A_DEVICE)
        custodian = new RemoteAccess(owner, { dataDir: ownerDir, webRoot: ownerDir, port: await freePort() })
        await custodian.setReach('local')
        await custodian.enable()
        await linkComputers(other.nodes, custodian)
        const reader = custodian.status().devices.find(item => item.computer)!
        const granted = { projects: [project.id], agents: [builder.id], may: ['see state'] }
        custodian.setLinkPermission(reader.id, granted)
        await vi.waitFor(async () => { await expect(open()).resolves.toBe(encoded) })
        expect(view().linkedOffers?.[0]?.reviewFile).toEqual(reviewFile)
        await expect(receiverWindow.handlers['tasks.linkedDeskOfferFile']!(project.id, 'another-task', receipt.id)).rejects.toThrow('unavailable')
        if (alternate) {
          const destinationFolder = plainFolder()
          const destination = other.projects.create({ orgId: adopted.orgId, name: 'Local booking follow-ups' })
          const lookalike = other.bots.create({ name: agent.name, orgId: adopted.orgId, runtime: agent.runtime,
            role: 'builder', model: agent.model, instructions: '' })
          const assign = (deskId: string, assignee = agent) => other.projects.setDesk(deskId,
            { id: descriptor.id, version: descriptor.version, name: descriptor.name, descriptor }, [
              { seat: 'bookings', role: 'builder', agentId: assignee.id, agentName: assignee.name, nodeId: other.nodes.self().id },
            ])
          assign(destination.id)
          other.projects.setFolder(destination.id, destinationFolder)
          other.projects.setReview(destination.id, 'person')
          other.projects.setAutoRun(destination.id, false)
          const wrongAgent = other.projects.create({ orgId: adopted.orgId, name: 'Different booking agent' })
          assign(wrongAgent.id, lookalike)
          other.projects.setFolder(wrongAgent.id, plainFolder())
          const noFolder = other.projects.create({ orgId: adopted.orgId, name: 'Bookings without a folder' })
          assign(noFolder.id)
          const wrongOrg = other.projects.create({ orgId: other.orgs.create('Other booking business').id, name: 'Other business desk' })
          other.orgs.setActive(adopted.orgId)
          assign(wrongOrg.id)
          other.projects.setFolder(wrongOrg.id, plainFolder())
          expect(agent.orgId).toBeUndefined()
          other.projects.setFolder(project.id, plainFolder())

          const choices = () => view().linkedOffers?.[0]?.followUpDestinations
          expect(choices()).toEqual([{
            projectId: destination.id, name: destination.name, seatId: 'bookings', seatName: 'Bookings', key: expect.any(String),
          }])
          const select = () => {
            const { projectId, seatId, key } = choices()![0]!
            return { projectId, seatId, key }
          }
          const selected = select()
          await expect(lookup()).resolves.toEqual({ id: receipt.id, status: 'pending' })
          const pendingResultCall = calls.mock.calls.findLast(([, method]) => method === LINKED_DESK_HANDOFF_RESULT)!
          await expect(realCall(...pendingResultCall)).resolves.toEqual({ id: receipt.id, status: 'pending' })
          expect(prepare).toThrow('folder lives only on the computer where it was set up')
          expect(() => prepare({ ...selected, projectId: project.id })).toThrow('Choose a current Desk')
          expect(() => prepare({ ...selected, projectId: wrongAgent.id })).toThrow('Choose a current Desk')
          expect(() => prepare({ ...selected, seatId: 'triage' })).toThrow('Choose a current Desk')
          expect(() => prepare({ ...selected, key: '0'.repeat(64) })).toThrow('Choose a current Desk')
          expect(() => receiverDevice.handlers['tasks.prepareLinkedDeskFollowUp']!(...args, selected)).toThrow()
          assign(destination.id, lookalike)
          expect(choices() ?? []).toEqual([])
          expect(() => prepare(selected)).toThrow('Choose a current Desk')
          assign(destination.id)
          const priorFolder = select()
          other.projects.setFolder(destination.id, plainFolder())
          expect(select().key).not.toBe(priorFolder.key)
          expect(() => prepare(priorFolder)).toThrow('Choose a current Desk')
          expect(other.projects.board(destination.id)).toHaveLength(0)
          expect(view().linkedDecisions).toBeUndefined()
          other.projects.setFolder(destination.id, destinationFolder)
          const choice = select()

          const outside = join(catalogueFolder(), 'owner-only.md')
          const sourceOutput = join(folder!, expectedFile)
          writeFileSync(outside, 'Owner folder must stay untouched.')
          symlinkSync(outside, sourceOutput)
          const create = other.projects.createTask.bind(other.projects)
          vi.spyOn(other.projects, 'createTask').mockImplementationOnce((...input) => {
            create(...input)
            throw new Error('Stopped after creating the alternate follow-up.')
          })
          expect(() => prepare(choice)).toThrow('Stopped after creating the alternate follow-up')
          const [interrupted] = other.projects.board(destination.id)
          expect(interrupted).toMatchObject({ dispatchState: 'held', projectId: destination.id, agentId: agent.id })
          expect(other.projects.board(project.id)).toHaveLength(1)

          await closeReceiver()
          other = await core(otherDir)
          registerModel()
          remote = new RemoteAccess(other, { dataDir: otherDir, webRoot: otherDir, port })
          receiverWindow = createApi(other, { ...host, local: true })
          receiverDevice = createApi(other, { ...host, local: false, mcp: true, scope: 'coordinate' })
          await remote.setReach('local')
          await remote.enable()
          const prepared = prepare(choice)
          expect(prepared).toMatchObject({ id: receipt.id, decision: 'accepted',
            followUp: { projectId: destination.id, taskId: interrupted!.id } })
          expect(prepare(choice)).toEqual(prepared)
          expect(() => prepare({ ...choice, projectId: wrongAgent.id })).toThrow('already has a decision')
          expect(decide()).toEqual(prepared)
          expect(view().linkedOffers).toBeUndefined()
          expect(view().linkedDecisions).toEqual([{ ...prepared, reviewFile, reviewCheckComputer: owner.nodes.self().id }])
          expect(readLinkedOffers(other, project.id, task.id)[0]).not.toHaveProperty('body')
          expect(other.projects.board(project.id)).toHaveLength(1)
          expect(other.projects.board(destination.id)).toHaveLength(1)
          expect(other.projects.task(interrupted!.id, destination.id)).toMatchObject({
            name: `Follow up with ${agent.name}`, status: 'Backlog', dispatchState: 'held', files: [expectedFile],
            prompt: offer.brief, acceptance: offer.acceptance,
            ownerNode: other.nodes.self().id, pin: { nodeId: other.nodes.self().id, agentId: agent.id },
          })
          await vi.waitFor(async () => { await expect(open()).resolves.toBe(encoded) })
          const { followUp: _localFollowUp, ...peerReceipt } = prepared
          const peerResult = { id: receipt.id, status: 'decided', receipt: peerReceipt }
          await vi.waitFor(() => expect(owner.nodes.list().find(node => node.id === target.id)?.state).toBe('online'), { timeout: 5_000 })
          await expect(lookup()).resolves.toEqual(peerResult)
          const rawResultCall = calls.mock.calls.findLast(([, method]) => method === LINKED_DESK_HANDOFF_RESULT)!
          await expect(realCall(...rawResultCall)).resolves.toEqual(peerResult)
          expect(owner.desks.handoffs?.view(project.id, task.id).sentLinkedDecisions).toEqual([peerReceipt])
          expect(owner.projects.project(destination.id)).toBeUndefined()

          const { requests, runtime } = model!
          await other.runtimes.refresh(runtime.id)
          await other.plugin(Chats, { dataDir: otherDir })
          await other.plugin(Engine, { dataDir: otherDir })
          await other.plugin(Work, { dataDir: otherDir, builderSpacingMs: 0 })
          vi.spyOn(other.work, 'checkAgentAccess').mockImplementation(() => {})
          const activity: string[] = []
          const runTurn = other.engine.turn.bind(other.engine)
          vi.spyOn(other.engine, 'turn').mockImplementation(turn => runTurn({ ...turn, onTool: tool => {
            activity.push(JSON.stringify(tool))
            turn.onTool(tool)
          } }))
          const receiptCall = other.nodes.call.bind(other.nodes)
          const fileReadsAt: number[] = []
          const inTransit = vi.fn()
          let releaseFile: (() => void) | undefined
          const waitForRelease = new Promise<void>(resolve => { releaseFile = resolve })
          const receiverCalls = vi.spyOn(other.nodes, 'call').mockImplementation(async (...input) => {
            if (input[1] !== FOLDER_DELIVERY_FILE) return receiptCall(...input)
            fileReadsAt.push(requests.length)
            const result = await receiptCall(...input)
            if (revokeFile) {
              inTransit(result)
              await waitForRelease
            }
            return result
          })
          const followUpId = interrupted!.id
          const start = async (agentId: string) => {
            const priorRun = other.projects.task(followUpId, destination.id)?.attempt?.runId
            await receiverWindow.handlers['tasks.start']!(followUpId, REGISTERED_WINDOW_START)
            await vi.waitFor(() => {
              const current = other.projects.task(followUpId, destination.id)
              expect(current).toMatchObject({ status: 'Review', attempt: { agentId }, folderDeliveries: expect.arrayContaining([
                expect.objectContaining({ files: [expect.objectContaining({ path: expectedFile, stored: true })] }),
              ]) })
              expect(current?.attempt?.runId).not.toBe(priorRun)
              expect(other.work.states()).not.toContainEqual(expect.objectContaining({ taskId: followUpId }))
            }, { timeout: 10_000 })
          }
          const requestAt = (index: number) => JSON.parse(requests[index]!) as HandoffModelRequest
          const hasFileTool = (index: number) => requestAt(index).tools?.some(tool => tool.function?.name === HANDOFF_FILE_TOOL) === true
          const revokeSharing = async () => {
            custodian!.setLinkPermission(reader.id, { ...granted, agents: [agent.id] })
            await vi.waitFor(() => expect(other.nodes.sharingFrom(owner.nodes.self().id)?.agents).toEqual([agent.id]))
          }
          expect(requests).toEqual([])
          if (revokeDispatch) {
            const startKernel = vi.spyOn(PerkOSAgentEngine, 'start')
            let kernel: PerkOSAgentEngine
            try {
              await other.engine.sandbox()
              kernel = await startKernel.mock.results[0]!.value
            } finally { startKernel.mockRestore() }
            let releaseDispatch: (() => void) | undefined
            const pauseDispatch = new Promise<void>(resolve => { releaseDispatch = resolve })
            const atDispatch = vi.fn()
            const stopIntercepting = kernel.ctx.on('llm/stream', async function* (options, next) {
              const evidence = options.messages.find(message => message.role === 'tool' && JSON.stringify(message.content).includes(originalContents))
              if (evidence !== undefined) {
                atDispatch(evidence)
                await pauseDispatch
              }
              yield* next()
            }, { prepend: true })
            try {
              await receiverWindow.handlers['tasks.start']!(followUpId, REGISTERED_WINDOW_START)
              await vi.waitFor(() => expect(atDispatch).toHaveBeenCalledOnce(), { timeout: 5_000 })
              expect(requests).toHaveLength(1)
              expect(other.work.states()).toContainEqual(expect.objectContaining({ taskId: followUpId }))
              await revokeSharing()
              releaseDispatch?.()
              await vi.waitFor(() => expect(other.work.states()).not.toContainEqual(expect.objectContaining({ taskId: followUpId })), { timeout: 5_000 })
              expect(requests).toHaveLength(1)
              expect(other.projects.task(followUpId, destination.id)).toMatchObject({ status: 'Backlog', attempt: { agentId: agent.id } })
            } finally {
              releaseDispatch?.()
              stopIntercepting()
            }
          } else {
            const started = start(agent.id)
            if (revokeFile) {
              try {
                await vi.waitFor(() => expect(inTransit).toHaveBeenCalledWith(encoded), { timeout: 5_000 })
                await revokeSharing()
              } finally { releaseFile?.() }
            }
            await started
          }
          expect(fileReadsAt).toEqual([1])
          expect(hasFileTool(0)).toBe(true)
          const first = requests[0]!
          expect(first).not.toContain(originalContents)
          expect(first).not.toContain(encoded)
          expect(first).toMatch(/Historical Review check: failed · [0-9T:.Z-]+ · 36 ms\./)
          expect(receiverCalls).toHaveBeenCalledWith(owner.nodes.self().id, REVIEW_CRITERION_CHECK,
            [task.id, project.id, expect.objectContaining({ ref: reviewCheck })], AT_THE_WINDOW)
          expect(receiverCalls).toHaveBeenCalledWith(owner.nodes.self().id, FOLDER_DELIVERY_FILE,
            [task.id, reviewFile.runId, expect.objectContaining({ ref: reviewFile })], AT_THE_WINDOW)
          if (!revokeDispatch) {
            const fileResult = requestAt(1).messages.find(message => message.role === 'tool' && message.tool_call_id === HANDOFF_FILE_CALL)
            expect(fileResult).toBeDefined()
            expect(JSON.stringify(fileResult?.content)).toContain(revokeFile ? 'This saved delivery file is unavailable.' : originalContents)
          }
          expect(requests.join('\n')).not.toContain(replacementContents)
          if (revokeFile || revokeDispatch) {
            expect(requests.join('\n')).not.toContain(originalContents)
            expect(requests.join('\n')).not.toContain(encoded)
          } else {
            const nextRequest = requests.length
            other.projects.reassign(followUpId, { ownerNode: target.id, ownerName: target.name,
              agentId: lookalike.id, agentName: lookalike.name, pin: null })
            await start(lookalike.id)
            expect(hasFileTool(nextRequest)).toBe(false)
            const reassignedRequests = requests.slice(nextRequest).join('\n')
            expect(reassignedRequests).not.toContain(originalContents)
            expect(reassignedRequests).not.toContain(encoded)
            expect(fileReadsAt).toEqual([1])
          }
          const sessionRecords = readdirSync(join(otherDir, 'engine', 'sessions'), { recursive: true, withFileTypes: true })
            .filter(entry => entry.isFile()).map(entry => readFileSync(join(entry.parentPath, entry.name), 'utf8')).join('\n')
          const spillDir = join(otherDir, 'engine', 'spill')
          const spillRecords = existsSync(spillDir) ? readdirSync(spillDir, { recursive: true, withFileTypes: true })
            .filter(entry => entry.isFile()).map(entry => readFileSync(join(entry.parentPath, entry.name), 'utf8')).join('\n') : ''
          const status = revokeFile ? 'This saved delivery file is unavailable.' : 'Saved delivery file read.'
          expect(sessionRecords).toContain(offer.brief)
          expect(sessionRecords).toContain(status)
          expect(activity.join('\n')).toContain(status)
          for (const surface of [sessionRecords, spillRecords, activity.join('\n'), JSON.stringify(other.projects.board(destination.id))]) {
            expect(surface).not.toContain(originalContents)
            expect(surface).not.toContain(encoded)
          }
          if (revokeDispatch) {
            expect(other.projects.task(followUpId, destination.id)?.result).toBeUndefined()
            expect(readdirSync(destinationFolder)).toEqual([])
          } else {
            expect(other.projects.task(followUpId, destination.id)?.result).toBe('Checked the booking labels.')
            expect(readFileSync(join(destinationFolder, expectedFile), 'utf8')).toBe(output.contents)
            expect(readdirSync(destinationFolder)).toEqual([expectedFile])
          }
          expect(readFileSync(join(folder!, filePath), 'utf8')).toBe(replacementContents)
          expect(readFileSync(outside, 'utf8')).toBe('Owner folder must stay untouched.')
          expect(readFileSync(sourceOutput, 'utf8')).toBe('Owner folder must stay untouched.')
          expect(owner.projects.task(task.id, project.id)).toEqual(task)
          expect(prepare(choice)).toEqual(prepared)
          return
        }
        expect(decide()).toMatchObject({ decision: 'accepted' })
        expect(JSON.stringify(readLinkedOffers(other, project.id, task.id))).not.toContain(originalContents)
        expect(view().linkedDecisions?.[0]).not.toHaveProperty('brief')
        expect(view().linkedDecisions?.[0]).not.toHaveProperty('acceptance')
        expect(view().linkedDecisions?.[0]?.reviewFile).toEqual(reviewFile)
        await closeReceiver()
        other = await core(otherDir)
        remote = new RemoteAccess(other, { dataDir: otherDir, webRoot: otherDir, port })
        receiverWindow = createApi(other, { ...host, local: true })
        receiverDevice = createApi(other, { ...host, local: false, mcp: true, scope: 'coordinate' })
        await remote.setReach('local')
        await remote.enable()
        await vi.waitFor(async () => { await expect(open()).resolves.toBe(encoded) })

        const callSource = other.nodes.call.bind(other.nodes)
        const entered = vi.fn()
        let release: (() => void) | undefined
        const responseInTransit = new Promise<void>(resolve => { release = resolve })
        const sourceCall = vi.spyOn(other.nodes, 'call').mockImplementationOnce(async (...input) => {
          const result = await callSource(...input)
          expect(input[1]).toBe(FOLDER_DELIVERY_FILE)
          expect(result).toBe(encoded)
          entered()
          await responseInTransit
          return result
        })
        const denied = expect(open()).rejects.toThrow('unavailable')
        try {
          await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce())
          custodian.setLinkPermission(reader.id, { ...granted, agents: [agent.id] })
          await vi.waitFor(() => expect(other.nodes.sharingFrom(owner.nodes.self().id)?.agents).toEqual([agent.id]))
        } finally { release?.() }
        await denied
        sourceCall.mockRestore()
        expect(view().linkedDecisions?.[0]?.decision).toBe('accepted')
        expect(view().linkedDecisions?.[0]?.reviewFile).toBeUndefined()
        custodian.setLinkPermission(reader.id, granted)
        await vi.waitFor(async () => { await expect(open()).resolves.toBe(encoded) })
        expect(view().linkedDecisions?.[0]?.reviewFile).toEqual(reviewFile)
        owner.projects.setAccess(project.id, 'full')
        await expect(open()).rejects.toThrow('unavailable')
        owner.projects.setAccess(project.id, 'ask')
        owner.projects.record(task.id, { status: 'Done' })
        other.oplog.apply(scope, owner.oplog.since(scope, other.oplog.vector(scope)), owner.nodes.self().id)
        expect(other.projects.task(task.id)?.status).toBe('Done')
        await expect(open()).resolves.toBe(encoded)
        const retained = owner.projects.task(task.id)?.folderCriterionEvidence ?? []
        owner.projects.record(task.id, { folderCriterionEvidence: retained.filter(entry => entry.runId !== reviewFile.runId) })
        await expect(open()).rejects.toThrow('unavailable')
        return
      }

      if (withCheck) {
        const open = () => receiverWindow.handlers['tasks.linkedDeskOfferCheck']!(...args)
        expect(view().linkedOffers?.[0]).toMatchObject({ reviewCheckComputer: owner.nodes.self().id })
        expect(view().linkedOffers?.[0]).not.toHaveProperty('reviewCheck')
        await expect(open()).rejects.toThrow('unavailable')
        expect(() => receiverDevice.handlers['tasks.linkedDeskOfferCheck']!(...args)).toThrow(NOT_FROM_A_DEVICE)
        custodian = new RemoteAccess(owner, { dataDir: ownerDir, webRoot: ownerDir, port: await freePort() })
        await custodian.setReach('local')
        await custodian.enable()
        await linkComputers(other.nodes, custodian)
        const reader = custodian.status().devices.find(item => item.computer)!
        const granted = { projects: [project.id], agents: [builder.id], may: ['see state'] }
        custodian.setLinkPermission(reader.id, { ...granted, agents: [agent.id] })
        await expect(open()).rejects.toThrow('unavailable')
        custodian.setLinkPermission(reader.id, granted)
        const summary = { status: 'failed', finishedAt: expect.any(Number), durationMs: 36 }
        await vi.waitFor(async () => { await expect(open()).resolves.toEqual(summary) })
        await expect(receiverWindow.handlers['tasks.linkedDeskOfferCheck']!(project.id, 'another-task', receipt.id)).rejects.toThrow('unavailable')
        if (outcome === 'declined-check') {
          const decision = decide('declined')
          expect(view().linkedDecisions).toEqual([decision])
          expect(readLinkedOffers(other, project.id, task.id)[0]).not.toHaveProperty('acceptedCheck')
          await expect(open()).rejects.toThrow('unavailable')
          return
        }
        if (outcome !== 'review-check') {
          if (outcome === 'prepared-check') {
            other.projects.setFolder(project.id, plainFolder())
            const createTask = other.projects.createTask.bind(other.projects)
            vi.spyOn(other.projects, 'createTask').mockImplementationOnce((...input) => {
              createTask(...input)
              throw new Error('Stopped after creating the held task.')
            })
            expect(prepare).toThrow('Stopped after creating')
          } else expect(decide()).toMatchObject({ decision: 'accepted' })

          await closeReceiver()
          other = await core(otherDir)
          registerModel()
          remote = new RemoteAccess(other, { dataDir: otherDir, webRoot: otherDir, port })
          receiverWindow = createApi(other, { ...host, local: true })
          receiverDevice = createApi(other, { ...host, local: false, mcp: true, scope: 'coordinate' })
          await remote.setReach('local')
          await remote.enable()
          await vi.waitFor(async () => { await expect(open()).resolves.toEqual(summary) })
          const decision = view().linkedDecisions?.[0]
          expect(decision).toMatchObject({ id: receipt.id, decision: 'accepted', reviewCheckComputer: owner.nodes.self().id })
          expect(decision).not.toHaveProperty('reviewCheck')
          const { followUp, preparation: _preparation, reviewCheckComputer, ...peerReceipt } = decision!
          expect(decide()).toEqual(followUp === undefined ? peerReceipt : { ...peerReceipt, followUp })
          if (outcome === 'prepared-check') {
            expect(other.projects.task(followUp!.taskId)).toMatchObject({ dispatchState: 'held', status: 'Backlog' })
            expect(prepare()).toEqual({ ...peerReceipt, followUp })
            expect(other.projects.board(project.id)).toHaveLength(2)
          } else expect(other.projects.board(project.id)).toHaveLength(1)
          const pastOfferDeadline = vi.spyOn(Date, 'now').mockReturnValue(receipt.expiresAt + 1)
          try {
            expect(view().linkedDecisions).toEqual([{ ...peerReceipt, ...(followUp && { followUp }), reviewCheckComputer }])
            expect(readLinkedOffers(other, project.id, task.id)[0]).not.toHaveProperty('body')
          } finally { pastOfferDeadline.mockRestore() }

          begin(7)
          owner.projects.record(task.id, { status: 'Done' })
          other.oplog.apply(scope, owner.oplog.since(scope, other.oplog.vector(scope)), owner.nodes.self().id)
          expect(other.projects.task(task.id)?.status).toBe('Done')
          await expect(open()).resolves.toEqual(summary)
          if (outcome === 'prepared-check') {
            const followId = followUp!.taskId
            const followBefore = other.projects.task(followId)!
            expect(linkedFollowUpCheck(other, followBefore)).toMatchObject({ sourceTaskId: task.id, computer: owner.nodes.self().id })
            const { requests, runtime } = model!
            await other.runtimes.refresh(runtime.id)
            await other.plugin(Chats, { dataDir: otherDir })
            await other.plugin(Engine, { dataDir: otherDir })
            await other.plugin(Work, { dataDir: otherDir, builderSpacingMs: 0 })
            vi.spyOn(other.work, 'checkAgentAccess').mockImplementation(() => {})
            const receiverCalls = vi.spyOn(other.nodes, 'call')
            expect(requests).toEqual([])
            expect(other.projects.task(followId)).toEqual(followBefore)
            const start = async (assignedId: string) => {
              const currentRun = other.projects.task(followId)?.attempt?.runId
              await receiverWindow.handlers['tasks.start']!(followId, REGISTERED_WINDOW_START)
              await vi.waitFor(() => {
                const current = other.projects.task(followId)
                expect(current).toMatchObject({ status: 'Review', attempt: { agentId: assignedId } })
                expect(current?.attempt?.runId).not.toBe(currentRun)
              }, { timeout: 10_000 })
            }
            const taskInputs = () => requests.filter(body => body.includes(offer.brief))
            const checkReads = () => receiverCalls.mock.calls.filter(([, method]) => method === REVIEW_CRITERION_CHECK)
            const snapshotFiles = () => readdirSync(join(otherDir, 'engine', 'sessions'), { recursive: true, withFileTypes: true })
              .filter(entry => entry.isFile()).map(entry => readFileSync(join(entry.parentPath, entry.name), 'utf8'))
            await start(agent.id)
            expect(taskInputs()).toHaveLength(1)
            expect(receiverCalls).toHaveBeenCalledWith(owner.nodes.self().id, REVIEW_CRITERION_CHECK,
              [task.id, project.id, expect.objectContaining({ ref: reviewCheck })], AT_THE_WINDOW)
            const [received] = taskInputs()
            expect(received?.match(/Historical Review check: failed · [0-9T:.Z-]+ · 36 ms\./g)).toHaveLength(1)
            expect(received).not.toContain('npm run synthetic-private-receipt')
            expect(received).not.toContain('Synthetic private journal details')
            expect(received).not.toContain(reviewCheck!.receipt)
            expect(other.projects.task(followId)?.prompt).toBe(followBefore.prompt)
            expect(JSON.stringify(other.projects.task(followId))).not.toContain('Historical Review check:')
            expect(snapshotFiles().join('\n')).toContain(offer.brief)
            expect(snapshotFiles().join('\n')).not.toContain('Historical Review check:')

            const read = owner.log.query.bind(owner.log)
            const readingHistory = vi.fn()
            let releaseHistory: (() => void) | undefined
            const waitingForHistory = new Promise<void>(resolve => { releaseHistory = resolve })
            vi.spyOn(owner.log, 'query').mockImplementationOnce(async filter => {
              const rows = await read(filter)
              readingHistory()
              await waitingForHistory
              return rows
            })
            other.projects.reassign(followId, { ownerNode: target.id, ownerName: target.name, agentId: agent.id, agentName: agent.name })
            const restarted = start(agent.id)
            try {
              await vi.waitFor(() => expect(readingHistory).toHaveBeenCalledOnce())
              custodian.setLinkPermission(reader.id, { ...granted, agents: [agent.id] })
            } finally { releaseHistory?.() }
            await restarted
            expect(taskInputs()).toHaveLength(2)
            expect(checkReads()).toHaveLength(2)
            expect(taskInputs()[1]).not.toContain('Historical Review check:')
            custodian.setLinkPermission(reader.id, granted)
            await vi.waitFor(async () => { await expect(open()).resolves.toEqual(summary) })
            const readsBeforeReassigning = checkReads().length
            const replacement = other.bots.create({ name: 'Replacement', orgId: adopted.orgId, runtime: runtime.id,
              role: 'builder', model: 'm', instructions: '' })
            other.projects.reassign(followId, { ownerNode: target.id, ownerName: target.name,
              agentId: replacement.id, agentName: replacement.name, pin: null })
            await start(replacement.id)
            expect(taskInputs()).toHaveLength(3)
            expect(checkReads()).toHaveLength(readsBeforeReassigning)
            expect(taskInputs()[2]).not.toContain('Historical Review check:')
          }
          owner.projects.setAccess(project.id, 'full')
          await expect(open()).rejects.toThrow('unavailable')
          owner.projects.setAccess(project.id, 'ask')
          await expect(open()).resolves.toEqual(summary)
          custodian.setLinkPermission(reader.id, { ...granted, agents: [agent.id] })
          await expect(open()).rejects.toThrow('unavailable')
          custodian.setLinkPermission(reader.id, granted)
          await vi.waitFor(async () => { await expect(open()).resolves.toEqual(summary) })
          const moved = owner.projects.reassign(task.id, { ownerNode: target.id, ownerName: target.name, agentId: agent.id, agentName: agent.name })
          expect(moved.ownerNode).toBe(target.id)
          expect(other.projects.task(task.id)?.ownerNode).toBe(owner.nodes.self().id)
          await expect(open()).rejects.toThrow('unavailable')
          expect(view().linkedDecisions?.[0]).toMatchObject({ decision: 'accepted' })
          return
        }
        const call = other.nodes.call.bind(other.nodes)
        const received = vi.fn()
        let returnReceipt: (() => void) | undefined
        const holdReceipt = new Promise<void>(resolve => { returnReceipt = resolve })
        vi.spyOn(other.nodes, 'call').mockImplementationOnce(async (...input) => {
          const result = await call(...input)
          received()
          await holdReceipt
          return result
        })
        const noLongerHeld = expect(open()).rejects.toThrow('unavailable')
        try {
          await vi.waitFor(() => expect(received).toHaveBeenCalledOnce())
          remote.setLinkPermission(device.id, { ...limited, may: ['see state', 'assign tasks'] })
        } finally { returnReceipt?.() }
        await noLongerHeld
        remote.setLinkPermission(device.id, limited)
        expect(owner.projects.task(task.id)?.reviewCriterionEvidence).toHaveLength(5)
        const query = owner.log.query.bind(owner.log)
        const reading = vi.fn()
        let release: (() => void) | undefined
        const wait = new Promise<void>(resolve => { release = resolve })
        vi.spyOn(owner.log, 'query').mockImplementationOnce(async filter => {
          const rows = await query(filter)
          reading()
          await wait
          return rows
        })
        const rejected = expect(open()).rejects.toThrow('unavailable')
        try {
          await vi.waitFor(() => expect(reading).toHaveBeenCalledOnce())
          await saveCheck()
          expect(owner.projects.task(task.id)?.reviewCriterionEvidence?.some(entry => entry.runId === reviewCheck!.runId)).toBe(false)
        } finally { release?.() }
        await rejected
        expect(view().linkedOffers).toHaveLength(1)
        await expect(open()).rejects.toThrow('unavailable')
        expect(decide('accepted')).toMatchObject({ decision: 'accepted' })
        await expect(open()).rejects.toThrow('unavailable')
        return
      }
      if (outcome === 'foreign-folder') {
        other.projects.setFolder(project.id, plainFolder())
        expect(prepare).toThrow('folder lives only on the computer where it was set up')
        expect(other.projects.board(project.id)).toHaveLength(1)
        expect(view().linkedOffers).toHaveLength(1)
        expect(decide()).toMatchObject({ decision: 'accepted' })
        return
      }
      if (outcome === 'prepared') {
        expect(other.projects.owns(other.projects.task(task.id)!)).toBe(false)
        expect(prepare).toThrow('has no folder for this project yet')
        expect(other.projects.board(project.id)).toHaveLength(1)
        const folder = plainFolder()
        other.projects.setFolder(project.id, folder)
        await other.plugin(Usage, { dataDir: otherDir })
        other.bots.update(agent.id, { dailyTokens: 50 })
        expect(prepare).toThrow('too few tokens remaining')
        expect(view().linkedOffers).toHaveLength(1)
        expect(other.projects.board(project.id)).toHaveLength(1)
        other.bots.update(agent.id, { dailyTokens: 50_000 })
        const linkedPath = join(folder, expectedFile)
        const externalPath = join(catalogueFolder(), 'outside.md')
        writeFileSync(externalPath, 'Synthetic file outside the project.')
        symlinkSync(externalPath, linkedPath)
        expect(prepare).toThrow('invalid file path or a protected path')
        expect(other.projects.board(project.id)).toHaveLength(1)
        expect(view().linkedOffers).toEqual([expect.objectContaining({ outputFile: expectedFile })])
        unlinkSync(linkedPath)
        const create = other.projects.createTask.bind(other.projects)
        vi.spyOn(other.projects, 'createTask').mockImplementationOnce((...input) => {
          create(...input)
          throw new Error('The preparation reply was lost after creation.')
        })
        expect(prepare).toThrow('reply was lost after creation')
        const prepared = prepare()
        expect(prepared).toMatchObject({ id: receipt.id, runId: draft.runId, seatId: draft.toSeat, decision: 'accepted' })
        expect(prepare()).toEqual(prepared)
        expect(decide()).toEqual(prepared)
        expect(() => decide('declined')).toThrow('already has a decision')
        expect(view().linkedOffers).toBeUndefined()
        expect(view().linkedDecisions).toEqual([prepared])
        expect(readLinkedOffers(other, project.id, task.id)[0]).not.toHaveProperty('body')
        const { followUp, ...peerReceipt } = prepared
        await expect(lookup()).resolves.toEqual({ id: receipt.id, status: 'decided', receipt: peerReceipt })
        expect(new DeskHandoffs(owner, ownerDir).view(project.id, task.id).sentLinkedDecisions).toEqual([peerReceipt])
        expect(followUp?.taskId).toBeDefined()
        expect(followUp).not.toHaveProperty('projectId')
        const follow = other.projects.task(followUp!.taskId)!
        expect(follow).toMatchObject({
          projectId: project.id, status: 'Backlog', dispatchState: 'held', prompt: offer.brief, acceptance: offer.acceptance,
          files: [expectedFile], agentId: agent.id, ownerNode: other.nodes.self().id, pin: { nodeId: other.nodes.self().id, agentId: agent.id },
        })
        expect(follow.attempt).toBeUndefined()
        expect(other.projects.board(project.id)).toHaveLength(2)
        expect(owner.projects.board(project.id)).toHaveLength(1)
        await other.plugin(Chats, { dataDir: otherDir })
        await other.plugin(Work, { dataDir: otherDir, builderSpacingMs: 0 })
        await other.runtimes.refresh('fake')
        expect(other.projects.task(follow.id)).toMatchObject({ dispatchState: 'held' })
        await receiverWindow.handlers['tasks.start']!(follow.id)
        await vi.waitFor(() => expect(other.projects.task(follow.id)).toMatchObject({
          status: 'Review', attempt: { agentId: agent.id },
        }), { timeout: 5_000 })
        expect(prepare()).toEqual(prepared)
        expect(other.projects.board(project.id)).toHaveLength(2)
        return
      }

      if (deferred) {
        const destination = other.projects.create({ orgId: adopted.orgId, name: 'Local booking follow-ups' })
        other.projects.setDesk(destination.id, { id: descriptor.id, version: descriptor.version, name: descriptor.name, descriptor }, [
          { seat: 'bookings', role: 'builder', agentId: agent.id, agentName: agent.name, nodeId: other.nodes.self().id },
        ])
        other.projects.setReview(destination.id, 'person')
        other.projects.setAutoRun(destination.id, true)
        expect(view().linkedOffers?.[0]?.followUpDestinations).toEqual([])

        const accepted = decide()
        expect(accepted).toEqual({ id: receipt.id, runId: draft.runId, seatId: draft.toSeat,
          decision: 'accepted', decidedAt: expect.any(Number) })
        expect(decide()).toEqual(accepted)
        expect(() => decide('declined')).toThrow('already has a decision')
        expect(other.projects.board(destination.id)).toHaveLength(0)
        expect(view().linkedOffers).toBeUndefined()
        expect(view().linkedDecisions).toEqual([{ ...accepted, preparation: { expiresAt: receipt.expiresAt, destinations: [] } }])
        const acceptedResult = { id: receipt.id, status: 'decided', receipt: accepted }
        await expect(lookup()).resolves.toEqual(acceptedResult)

        const status = () => view().linkedDecisions?.[0]
        const targetOf = () => {
          const { projectId, seatId, key } = status()!.preparation!.destinations[0]!
          return { projectId, seatId, key }
        }
        other.projects.setFolder(destination.id, plainFolder())
        const earlier = targetOf()
        const destinationFolder = plainFolder()
        other.projects.setFolder(destination.id, destinationFolder)
        const selection = targetOf()
        expect(selection).toMatchObject({ projectId: destination.id, seatId: draft.toSeat, key: expect.any(String) })
        expect(selection.key).not.toBe(earlier.key)
        expect(() => prepare(earlier)).toThrow('Choose a current Desk')
        expect(prepare).toThrow()
        expect(() => receiverDevice.handlers['tasks.prepareLinkedDeskFollowUp']!(...args, selection)).toThrow(NOT_FROM_A_DEVICE)

        if (outcome === 'accepted-later-expired') {
          const clock = vi.spyOn(Date, 'now').mockReturnValue(receipt.expiresAt)
          try {
            await expect(lookup()).resolves.toEqual(acceptedResult)
            expect(() => prepare(selection)).toThrow()
          } finally { clock.mockRestore() }
        } else if (outcome === 'accepted-later-revoked') {
          remote.setLinkPermission(device.id, { ...limited, may: ['see state', 'assign tasks'] })
          expect(() => prepare(selection)).toThrow()
          remote.setLinkPermission(device.id, limited)
          await vi.waitFor(async () => { await expect(lookup()).resolves.toEqual(acceptedResult) })
        } else if (outcome === 'accepted-later-stale') {
          const replacement = begin(2)
          other.oplog.apply(scope, owner.oplog.since(scope, other.oplog.vector(scope)), owner.nodes.self().id)
          expect(replacement.attempt?.runId).not.toBe(task.attempt?.runId)
          expect(other.projects.task(task.id)?.attempt).toEqual(replacement.attempt)
          expect(() => prepare(selection)).toThrow()
        } else if (outcome === 'accepted-legacy') {
          const path = join(otherDir, 'desk-linked-offers', createHash('sha256').update(JSON.stringify([project.id, task.id])).digest('hex') + '.json')
          const [saved] = readLinkedOffers(other, project.id, task.id)
          writeFileSync(path, JSON.stringify([{ ...receipt, digest: saved!.digest, decisionReceipt: accepted }]))
          await expect(submit()).resolves.toEqual(receipt)
          await expect(lookup()).resolves.toEqual(acceptedResult)
        } else {
          if (outcome === 'accepted-later-done') {
            const done = owner.projects.record(task.id, { status: 'Done' })
            other.oplog.apply(scope, owner.oplog.since(scope, other.oplog.vector(scope)), owner.nodes.self().id)
            expect(other.projects.task(task.id)).toMatchObject({ status: 'Done', attempt: task.attempt })
            expect(done.attempt).toEqual(task.attempt)
          }
          await closeReceiver()
          other = await core(otherDir)
          registerModel()
          remote = new RemoteAccess(other, { dataDir: otherDir, webRoot: otherDir, port })
          receiverWindow = createApi(other, { ...host, local: true })
          receiverDevice = createApi(other, { ...host, local: false, mcp: true, scope: 'coordinate' })
          await remote.setReach('local')
          await remote.enable()
          await vi.waitFor(() => expect(targetOf()).toEqual(selection))
          const create = other.projects.createTask.bind(other.projects)
          vi.spyOn(other.projects, 'createTask').mockImplementationOnce((...input) => {
            create(...input)
            throw new Error('Stopped after creating the deferred follow-up.')
          })
          expect(() => prepare(selection)).toThrow('Stopped after creating the deferred follow-up.')
          const prepared = prepare(selection)
          expect(prepared).toEqual({ ...accepted, followUp: { projectId: destination.id, projectName: destination.name,
            taskId: expect.any(String), taskCode: expect.any(String) } })
          expect(prepare(selection)).toEqual(prepared)
          expect(status()).toEqual(prepared)
          expect(other.projects.board(destination.id)).toEqual([expect.objectContaining({ id: prepared.followUp!.taskId,
            status: 'Backlog', dispatchState: 'held', agentId: agent.id, prompt: offer.brief, acceptance: offer.acceptance,
            files: [expectedFile], pin: { nodeId: other.nodes.self().id, agentId: agent.id } })])
          expect(other.projects.task(prepared.followUp!.taskId)?.attempt).toBeUndefined()
          if (outcome === 'accepted-later') {
            await vi.waitFor(async () => { await expect(lookup()).resolves.toEqual(acceptedResult) }, { timeout: 5_000 })
            const { requests, runtime } = model!
            await other.runtimes.refresh(runtime.id)
            await other.plugin(Chats, { dataDir: otherDir })
            await other.plugin(Engine, { dataDir: otherDir })
            await other.plugin(Work, { dataDir: otherDir, builderSpacingMs: 0 })
            vi.spyOn(other.work, 'checkAgentAccess').mockImplementation(() => {})
            const { taskId } = prepared.followUp!
            expect(other.projects.task(taskId)?.dispatchState).toBe('held')
            expect(requests).toHaveLength(0)
            await receiverWindow.handlers['tasks.start']!(taskId, REGISTERED_WINDOW_START)
            await vi.waitFor(() => expect(other.projects.task(taskId)).toMatchObject({ status: 'Review' }), { timeout: 5_000 })
            const review = other.projects.task(taskId)!
            const { runId } = review.attempt!
            const sha256 = createHash('sha256').update(output.contents).digest('hex')
            expect(review).toMatchObject({ attempt: { agentId: agent.id, runNumber: 1 }, folderDeliveries: [{
              runId, copiedOn: other.nodes.self().id, files: [{ path: expectedFile, sha256, stored: true }],
            }] })
            expect(readFileSync(join(destinationFolder, expectedFile), 'utf8')).toBe(output.contents)
            await expect(receiverWindow.handlers[FOLDER_DELIVERY_FILE]!(taskId, runId, expectedFile)).resolves.toBe(Buffer.from(output.contents).toString('base64'))
            const revision = folderDeliveryApprovalRevision(review)
            expect(revision).toEqual(expect.any(String))
            await expect(receiverWindow.handlers[APPROVE_FOLDER_DELIVERY]!(taskId, 'stale-revision')).rejects.toThrow('This delivery changed')
            await expect(receiverWindow.handlers[APPROVE_FOLDER_DELIVERY]!(taskId, revision))
              .resolves.toMatchObject({ status: 'Done', attempt: { runId }, folderDeliveries: review.folderDeliveries })
            expect(prepare(selection)).toEqual(prepared)
            expect(other.projects.board(destination.id)).toHaveLength(1)
          }
        }

        expect(status()).not.toHaveProperty('preparation')
        expect(status()).toMatchObject(accepted)
        expect(view().linkedOffers).toBeUndefined()
        expect(JSON.stringify(readLinkedOffers(other, project.id, task.id))).not.toContain(offer.brief)
        if (outcome !== 'accepted-later' && outcome !== 'accepted-later-done') {
          expect(status()).toEqual(accepted)
          expect(() => prepare(selection)).toThrow()
          expect(other.projects.board(destination.id)).toHaveLength(0)
        }
        expect(owner.projects.board(project.id)).toHaveLength(1)
        return
      }

      let decisionReceipt: LinkedDeskOfferDecisionReceipt | undefined
      if (outcome === 'accepted' || outcome === 'accepted-reconnect' || outcome === 'declined') {
        const decision = outcome === 'declined' ? 'declined' : 'accepted'
        decisionReceipt = decide(decision)
        expect(decisionReceipt).toMatchObject({ id: receipt.id, runId: draft.runId, seatId: draft.toSeat, decision, decidedAt: expect.any(Number) })
        expect(decide(decision)).toEqual(decisionReceipt)
        expect(prepare).toThrow()
        expect(() => decide(decision === 'accepted' ? 'declined' : 'accepted')).toThrow('already has a decision')
        expect(view().linkedDecisions).toMatchObject([decisionReceipt])
        expect(view().linkedOffers).toBeUndefined()
        expect(owner.desks.handoffs?.view(project.id, task.id).linkedDecisions).toBeUndefined()
        if (outcome === 'accepted') {
          const { deskDecisionReadUntil, ...legacy } = owner.nodes.sharingFrom(target.id)!
          expect(deskDecisionReadUntil).toBeNull()
          const share = vi.spyOn(owner.nodes, 'sharingFrom')
          calls.mockImplementation(async (...args) => {
            const reply = await realCall(...args)
            if (args[1] === LINKED_DESK_HANDOFF_RESULT) share.mockReturnValue(legacy)
            return reply
          })
          try {
            await expect(lookup()).rejects.toThrow('permission changed during the lookup')
            expect(owner.desks.handoffs?.view(project.id, task.id).sentLinkedDecisions).toBeUndefined()
            await expect(lookup()).resolves.toEqual({ id: receipt.id, status: 'decided', receipt: decisionReceipt })
            expect(owner.desks.handoffs?.view(project.id, task.id).sentLinkedDecisions).toBeUndefined()
          } finally {
            calls.mockImplementation(realCall)
            share.mockRestore()
          }
        }
        await expect(lookup()).resolves.toEqual({ id: receipt.id, status: 'decided', receipt: decisionReceipt })
        const reopened = new DeskHandoffs(owner, ownerDir)
        const requests = calls.mock.calls.length
        const confirmed = reopened.view(project.id, task.id).sentLinkedDecisions
        expect(confirmed).toEqual([decisionReceipt])
        expect(JSON.stringify(confirmed)).not.toContain(offer.brief)
        expect(calls.mock.calls).toHaveLength(requests)
        if (outcome === 'accepted-reconnect') {
          owner.projects.record(task.id, { status: 'Done' })
          const closed = () => reopened.view(project.id, task.id)
          const exact = { id: receipt.id, status: 'decided', receipt: decisionReceipt }
          const missing = { id: receipt.id, status: 'unavailable' }
          const board = () => [...owner.nodes.boardSnapshots()].find(row => row.nodeId === target.id && row.event.projectId === project.id)
          await vi.waitFor(() => expect(board()).toBeDefined())
          const originalBoard = board()!.event
          const savedLink = () => (JSON.parse(readFileSync(join(ownerDir, 'nodes.json'), 'utf8')) as Array<{ id: string }>)
            .find(node => node.id === target.id)
          const resets = vi.fn()
          const stopResets = owner.on('nodes/reset', (nodeId, sharingChanged) => {
            if (nodeId === target.id && sharingChanged) resets()
          })
          const reconnect = async (revoke: boolean) => {
            await remote.disable()
            await vi.waitFor(() => expect(owner.nodes.list().find(node => node.id === target.id)?.state).toBe('offline'))
            expect(closed().sentLinkedDecisions).toEqual([decisionReceipt])
            await expect(lookup()).resolves.toEqual(exact)
            if (revoke) remote.setLinkPermission(device.id, { ...limited, projects: [] })
            const online: ReturnType<DeskHandoffs['view']>[] = []
            let firstRead: Promise<unknown> | undefined
            let remoteDenial: Promise<string> | undefined
            const stop = owner.on('nodes/changed', nodes => {
              if (nodes.find(node => node.id === target.id)?.state !== 'online') return
              if (online.length === 0) {
                firstRead = Promise.resolve(lookup())
                if (revoke) remoteDenial = realCall(target.id, LINKED_DESK_HANDOFF_RESULT, resultRequest[2], AT_THE_WINDOW)
                  .then(() => '', error => error instanceof Error ? error.message : String(error))
              }
              online.push(closed())
            })
            try {
              await remote.enable()
              await vi.waitFor(() => expect(online[0]).toBeDefined(), { timeout: 5_000 })
              expect(online[0]?.sentLinkedDecisions).toBeUndefined()
              expect(online[0]).toMatchObject({ watchLinkedDecisions: true })
              await expect(firstRead).resolves.toEqual(missing)
              if (revoke) {
                await vi.waitFor(() => expect(owner.nodes.sharingFrom(target.id)?.projects).toEqual([]), { timeout: 5_000 })
                expect(closed().sentLinkedDecisions).toBeUndefined()
                expect(board()).toBeUndefined()
                await expect(lookup()).resolves.toEqual(missing)
                await expect(remoteDenial).resolves.toContain('not allowed to read this Desk decision')
                await expect(realCall(target.id, LINKED_DESK_HANDOFF_OFFER, sent, AT_THE_WINDOW))
                  .rejects.toThrow('not allowed to send this Desk proposal')
              } else {
                await vi.waitFor(() => expect(online.map(view => view.sentLinkedDecisions)).toContainEqual([decisionReceipt]))
                await expect(lookup()).resolves.toEqual(exact)
              }
            } finally { stop() }
          }
          try {
            await reconnect(false)
            expect(savedLink()).not.toHaveProperty('deskDecisionSharePending')
            expect(board()?.event).toMatchObject({ epoch: originalBoard.epoch, tasks: originalBoard.tasks })
            expect(board()?.event.revision).toBeGreaterThanOrEqual(originalBoard.revision!)
            expect(resets).not.toHaveBeenCalled()
            await reconnect(true)
            expect(resets).toHaveBeenCalledOnce()
            remote.setLinkPermission(device.id, limited)
            await vi.waitFor(() => {
              expect(closed().sentLinkedDecisions).toEqual([decisionReceipt])
              expect(board()).toBeDefined()
            }, { timeout: 5_000 })
            await expect(lookup()).resolves.toEqual(exact)

            await remote.disable()
            const state = () => owner.nodes.list().find(node => node.id === target.id)?.state
            await vi.waitFor(() => expect(state()).toBe('offline'))
            expect(closed().sentLinkedDecisions).toEqual([decisionReceipt])
            remote.setLinkPermission(device.id, { ...limited, projects: [] })
            const wire = NodeLink.prototype as unknown as { receive(raw: string, ...args: unknown[]): void }
            const receive = wire.receive
            let dropped = false
            const dropRevocation = vi.spyOn(wire, 'receive').mockImplementation(function(this: NodeLink, raw, ...input) {
              const { event } = JSON.parse(raw) as { event?: { type: string; share?: { projects?: string[] | 'all' } } }
              if (event?.type === 'link/share' && event.share?.projects?.length === 0) {
                dropped = true
                return
              }
              return receive.call(this, raw, ...input)
            })
            try {
              await remote.enable()
              await vi.waitFor(() => expect(dropped).toBe(true), { timeout: 5_000 })
              expect(state()).toBe('online')
              expect(closed().sentLinkedDecisions).toBeUndefined()
              await remote.disable()
              await vi.waitFor(() => expect(state()).toBe('offline'))
              const onlineCalls = calls.mock.calls.length
              expect(closed().sentLinkedDecisions).toBeUndefined()
              await expect(lookup()).resolves.toEqual(missing)
              expect(calls.mock.calls).toHaveLength(onlineCalls)
            } finally { dropRevocation.mockRestore() }

            await owner.fiber.dispose()
            const restarted = await core(ownerDir)
            const restartedWindow = createApi(restarted, { ...host, local: true })
            try {
              const reopened = () => restarted.desks.handoffs!.view(project.id, task.id)
              const recover = () => restartedWindow.handlers['tasks.getLinkedDeskOfferResult']!(project.id, task.id, draft.runId,
                target.id, draft.toSeat, agent.id, proof.key, receipt.id)
              const fetchPeer = vi.spyOn(restarted.nodes, 'call')
              expect(reopened().sentLinkedDecisions).toBeUndefined()
              await expect(recover()).resolves.toEqual(missing)
              expect(fetchPeer).not.toHaveBeenCalled()

              await remote.enable()
              await vi.waitFor(() => expect(restarted.nodes.deskDecisionShare(target.id)?.projects).toEqual([]))
              expect(reopened().sentLinkedDecisions).toBeUndefined()
              remote.setLinkPermission(device.id, limited)
              await vi.waitFor(() => expect(reopened().sentLinkedDecisions).toEqual([decisionReceipt]))
              await remote.disable()
              await vi.waitFor(() => expect(restarted.nodes.list().find(node => node.id === target.id)?.state).toBe('offline'))
              const onlineCalls = fetchPeer.mock.calls.length
              await expect(recover()).resolves.toEqual(exact)
              expect(fetchPeer.mock.calls).toHaveLength(onlineCalls)
            } finally {
              restartedWindow.dispose()
              await restarted.fiber.dispose()
            }
          } finally { stopResets() }
          return
        }
        if (outcome === 'accepted') {
          await remote.disable()
          await vi.waitFor(() => expect(owner.nodes.list().find(node => node.id === target.id)?.state).toBe('offline'))
          expect(reopened.view(project.id, task.id).sentLinkedDecisions).toEqual([decisionReceipt])
          expect(calls.mock.calls).toHaveLength(requests)
          await remote.enable()
          await vi.waitFor(() => expect(owner.nodes.list().find(node => node.id === target.id)?.state).toBe('online'), { timeout: 5_000 })
        }
      }
      if (outcome === 'expired') {
        const clock = vi.spyOn(Date, 'now').mockReturnValue(receipt.expiresAt)
        try {
          expect(prepare).toThrow('expired or its authority changed')
          await expect(lookup()).resolves.toEqual({ id: receipt.id, status: 'unavailable' })
          expect(readLinkedOffers(other, project.id, task.id)[0]).not.toHaveProperty('body')
          expect(() => decide()).toThrow('expired or its authority changed')
        } finally { clock.mockRestore() }
      }
      if (outcome === 'stale') {
        calls.mockImplementation(async (...args) => {
          const reply = await realCall(...args)
          if (args[1] === LINKED_DESK_HANDOFF_RESULT) {
            owner.projects.recordBuild(task.id, { status: 'Review',
              attempt: { ...task.attempt!, runId: 'new-run', attemptId: task.id + ':2', runNumber: 2 } })
          }
          return reply
        })
        await expect(lookup()).rejects.toThrow('Open the current Desk handoff attempt.')
        other.oplog.apply(scope, owner.oplog.since(scope, other.oplog.vector(scope)), owner.nodes.self().id)
        expect(other.projects.task(task.id)?.attempt?.runId).toBe('new-run')
        expect(prepare).toThrow('expired or its authority changed')
        expect(() => decide()).toThrow('expired or its authority changed')
        expect(view().linkedOffers).toBeUndefined()
        expect(view().linkedDecisions).toBeUndefined()
        expect(readLinkedOffers(other, project.id, task.id)[0]).not.toHaveProperty('body')
        expect(other.projects.board(project.id)).toHaveLength(1)
        return
      }
      remote.setLinkPermission(device.id, { ...limited, may: ['see state', 'assign tasks'] })
      if (outcome === 'revoked') {
        expect(prepare).toThrow('expired or its authority changed')
        expect(() => decide()).toThrow('expired or its authority changed')
      }
      if (decisionReceipt) expect(decide(decisionReceipt.decision)).toEqual(decisionReceipt)
      expect(view().linkedOffers).toBeUndefined()
      expect(readLinkedOffers(other, project.id, task.id)[0]).not.toHaveProperty('body')
      await vi.waitFor(async () => {
        await expect(realCall(target.id, LINKED_DESK_HANDOFF_RESULT, resultRequest[2], AT_THE_WINDOW)).rejects.toThrow('not allowed to read this Desk decision')
        await expect(owner.nodes.call(target.id, LINKED_DESK_HANDOFF_OFFER, sent, AT_THE_WINDOW)).rejects.toThrow('not allowed to send this Desk proposal')
      })
      await vi.waitFor(async () => { await expect(check()).rejects.toThrow('not allowed to verify this Desk recipient') })
      if (decisionReceipt) {
        await vi.waitFor(() => expect(owner.nodes.sharingFrom(target.id)?.deskDecisionReadUntil).toBe(false))
        expect(owner.desks.handoffs?.view(project.id, task.id).sentLinkedDecisions).toBeUndefined()
      }
      remote.setLinkPermission(device.id, limited)
      await vi.waitFor(async () => { await expect(check()).resolves.toMatchObject({ runId: draft.runId }) })
      await expect(submit()).resolves.toEqual(receipt)
      await expect(lookup()).resolves.toEqual(decisionReceipt ? { id: receipt.id, status: 'decided', receipt: decisionReceipt }
        : { id: receipt.id, status: 'unavailable' })
      expect(other.desks.handoffs?.view(project.id, task.id).linkedOffers).toBeUndefined()
      if (decisionReceipt) {
        const sentDecisions = () => owner.desks.handoffs?.view(project.id, task.id).sentLinkedDecisions
        await vi.waitFor(() => expect(sentDecisions()).toEqual([decisionReceipt]))
        if (outcome === 'accepted') {
          remote.setLinkPermission(device.id, { ...limited, projects: [] })
          await vi.waitFor(() => expect(owner.nodes.sharingFrom(target.id)?.projects).toEqual([]))
          expect(sentDecisions()).toBeUndefined()
          const until = Date.now() + 60_000
          remote.setLinkPermission(device.id, { ...limited, until })
          await vi.waitFor(() => expect(sentDecisions()).toEqual([{ ...decisionReceipt, authorityExpiresAt: until }]))
          const now = vi.spyOn(Date, 'now').mockReturnValue(until)
          try { expect(sentDecisions()).toBeUndefined() } finally { now.mockRestore() }
          remote.setLinkPermission(device.id, { ...limited, until: Date.now() - 1 })
          await vi.waitFor(() => expect(owner.nodes.list().find(node => node.id === target.id)?.permissionEnded).toBeDefined())
          expect(sentDecisions()).toBeUndefined()
          remote.setLinkPermission(device.id, limited)
          await vi.waitFor(() => expect(sentDecisions()).toEqual([decisionReceipt]))
        }
        owner.projects.setAccess(project.id, 'full')
        expect(sentDecisions()).toBeUndefined()
        owner.projects.setAccess(project.id, 'ask')
        if (outcome === 'accepted') {
          owner.projects.record(task.id, { status: 'Done' })
          const requestCount = calls.mock.calls.length
          const history = () => desktop.handlers['tasks.deskHandoffs']!(project.id, task.id) as ReturnType<DeskHandoffs['view']>
          expect(history()).toMatchObject({ senders: [], recipients: [], sentLinkedDecisions: [decisionReceipt] })
          expect(history().linkedRecipients).toBeUndefined()
          expect(JSON.stringify(history().sentLinkedDecisions)).not.toContain(offer.brief)
          const reopened = new DeskHandoffs(owner, ownerDir)
          expect(reopened.view(project.id, task.id).sentLinkedDecisions).toEqual([decisionReceipt])
          const exact = { id: receipt.id, status: 'decided', receipt: decisionReceipt }
          await expect(lookup()).resolves.toEqual(exact)
          await expect(lookup('unrelated-offer')).rejects.toThrow('Open the current linked Desk proposal')
          await expect(new DeskHandoffs(owner, catalogueFolder()).getLinkedOfferResult(project.id, task.id, draft.runId,
            target.id, draft.toSeat, agent.id, proof.key, receipt.id)).resolves.toEqual({ id: receipt.id, status: 'unavailable' })
          await expect(check()).rejects.toThrow('Open the current Desk handoff attempt')
          await expect(submit()).rejects.toThrow('Open the current Desk handoff attempt')
          expect(calls.mock.calls).toHaveLength(requestCount)

          // Exercise the long end of the first reconnect delay before waiting for the new share.
          const jitter = vi.spyOn(Math, 'random').mockReturnValue(0.99)
          try {
            await remote.disable()
            await vi.waitFor(() => expect(owner.nodes.list().find(node => node.id === target.id)?.state).toBe('offline'))
            expect(history().sentLinkedDecisions).toEqual([decisionReceipt])
            await expect(lookup()).resolves.toEqual(exact)
            expect(calls.mock.calls).toHaveLength(requestCount)
            await remote.enable()
            remote.setLinkPermission(device.id, { ...limited, projects: [] })
            await vi.waitFor(() => expect(owner.nodes.sharingFrom(target.id)?.projects).toEqual([]), { timeout: 5_000 })
          } finally { jitter.mockRestore() }
          expect(history().sentLinkedDecisions).toBeUndefined()
          await expect(lookup()).resolves.toEqual({ id: receipt.id, status: 'unavailable' })
          remote.setLinkPermission(device.id, limited)
          await vi.waitFor(() => expect(history().sentLinkedDecisions).toEqual([decisionReceipt]))
          owner.projects.setAccess(project.id, 'full')
          expect(history().sentLinkedDecisions).toBeUndefined()
          await expect(lookup()).rejects.toThrow('Open the current linked Desk proposal')
          owner.projects.setAccess(project.id, 'ask')
        }
        if (outcome === 'declined') {
          expect(sentDecisions()).toEqual([decisionReceipt])
          await expect(owner.nodes.unlink(target.id)).resolves.toBe(true)
          expect(sentDecisions()).toBeUndefined()
          return
        }
      }
      owner.projects.recordBuild(task.id, { status: 'Review', attempt: { ...task.attempt!, runId: 'later-run', attemptId: task.id + ':2', runNumber: 2 } })
      await expect(check('later-run')).rejects.toThrow('cannot confirm the current project and task attempt')
      expect(other.projects.task(task.id)?.attempt?.runId).toBe(draft.runId)
      expect(owner.desks.handoffs?.view(project.id, task.id).handoffs).toEqual([])
      expect(owner.desks.handoffs?.view(project.id, task.id).sentLinkedDecisions).toBeUndefined()
      expect(other.projects.board(project.id)).toHaveLength(1)
    } finally {
      desktop.dispose()
      paired.dispose()
      await custodian?.dispose()
      await owner.fiber.dispose()
      await closeReceiver()
      await model?.dispose()
    }
  }, 15_000)

  async function handoffWithSavedCheck(ctx: Context) {
    const { project, task, draft } = await handedWork(ctx, true)
    const host = { pickFolder: async () => undefined, openExternal: async () => {} }
    const local = createApi(ctx, { ...host, local: true })
    try {
      const criterion = { kind: 'criterion', line: 1, text: 'Keep one booking.' }
      ctx.projects.updateTask(task.id, { acceptance: criterion.text })
      const proof = { executionReceipt: randomUUID(), status: 'failed' as const, label: 'Private check label',
        at: Date.now(), command: 'npm run private-bookings' }
      const prior = ctx.projects.recordBuild(task.id, { status: 'Review', attempt: task.attempt, proof: [proof] })
      checkJournal(ctx.log, taskJournal(prior))(proof, 37, 'Private check output')
      const reviewCheck = { runId: prior.attempt!.runId, revision: reviewDeliveryRevision(prior), line: criterion.line,
        criterionHash: createHash('sha256').update(criterion.text).digest('hex'), receipt: proof.executionReceipt }
      await local.handlers[LINK_REVIEW_CRITERION_EVIDENCE]!(task.id, reviewCheck.revision, criterion, { kind: 'check', receipt: reviewCheck.receipt })
      const runId = 'handoff-after-check'
      const current = ctx.projects.recordBuild(task.id, { status: 'Review', proof: [],
        attempt: { ...prior.attempt!, attemptId: `${task.id}:2`, runId, runNumber: 2 } })
      return { project, task: current, draft: { ...draft, runId, reviewCheck } }
    } finally { local.dispose() }
  }

  const savedCheckSummary = () => ({ state: 'available', attempt: 1, criterionLine: 1,
    receipt: { status: 'failed', finishedAt: expect.any(Number), durationMs: 37 } })

  function pauseCheckRead(ctx: Context) {
    const query = ctx.log.query.bind(ctx.log)
    const reading = vi.fn()
    let release: () => void = () => {}
    const pause = new Promise<void>(resolve => { release = resolve })
    vi.spyOn(ctx.log, 'query').mockImplementationOnce(async filter => {
      const result = await query(filter)
      reading()
      await pause
      return result
    })
    return { reading, release }
  }

  it('records only the assigned Task worker response through MCP and replays it after restart', async () => {
    const dataDir = catalogueFolder()
    let ctx = await core(dataDir)
    await ctx.plugin(Usage, { dataDir })
    const port = await freePort()
    const remote = new RemoteAccess(ctx, { dataDir, webRoot: dataDir, port })
    const client = new CoordinatorClient(port, join(dataDir, 'handoff-worker.json'))
    const unrelated = new CoordinatorClient(port, join(dataDir, 'another-worker.json'))
    let serving = true
    try {
      await remote.setReach('local')
      await remote.enable()
      await ctx.plugin(runtimeSession, { devices: () => remote.status().devices })
      const { project, task, draft } = await handoffWithSavedCheck(ctx)
      await client.pair(remote.pairAgent('work', project.id).code, 'Recipient')
      await unrelated.pair(remote.pairAgent('work', project.id).code, 'Other worker')
      const session = remote.status().devices.find(device => device.name === 'Recipient')!.id
      const agent = project.team!.find(seat => seat.seat === draft.toSeat)!.agentId
      ctx.bots.update(agent, { runtime: 'session', model: session })
      const handoffs = ctx.desks.handoffs!
      const outputFile = 'booking-check.md'
      const offered = handoffs.offer(project.id, task.id, { ...draft, outputFile })
      const args = [project.id, task.id, draft.requestId] as const
      await expect(client.call('work.handoffNext')).resolves.toBeNull()
      handoffs.decide(...args, 'accepted')
      await expect(client.call('work.handoffNext')).resolves.toBeNull()
      let held = handoffs.createFollowUp(...args)
      expect(held.files).toEqual([outputFile])
      const input = { task: task.id, run_id: draft.runId, request_id: draft.requestId, follow_up_task: held.id, decision: 'acknowledged' }
      const respond = () => callTool(client, 'work_handoff_respond', input)
      const next = () => callTool(client, 'work_next', { include_handoffs: true, wait_seconds: 1 })
      await expect(next()).resolves.toEqual({ kind: 'desk-handoff', projectId: project.id, taskId: task.id, followUpTaskId: held.id,
        runId: draft.runId, requestId: draft.requestId, brief: draft.brief, acceptance: draft.acceptance,
        tokenBudget: draft.tokenBudget, outputFile, expiresAt: offered.expiresAt, reviewCheck: savedCheckSummary() })
      const disposedSession = createApi(ctx, { local: false, scope: 'coordinate', buildTasks: true, mcp: true, deviceId: session,
        workProjectId: project.id, pickFolder: async () => undefined, openExternal: async () => {} })
      const interrupted = pauseCheckRead(ctx)
      const closedRead = expect(disposedSession.handlers['work.handoffNext']!()).rejects.toThrow(WORK_PERMISSION)
      try { await vi.waitFor(() => expect(interrupted.reading).toHaveBeenCalledOnce()) }
      finally { disposedSession.dispose(); interrupted.release() }
      await closedRead
      const edited = pauseCheckRead(ctx)
      const pending = expect(client.call('work.handoffNext')).resolves.toBeNull()
      try {
        await vi.waitFor(() => expect(edited.reading).toHaveBeenCalledOnce())
        ctx.projects.updateTask(held.id, { files: ['other.md'] })
      } finally { edited.release() }
      await pending
      await expect(client.call('work.handoffNext')).resolves.toBeNull()
      await expect(respond()).rejects.toThrow('permissions or token allowance changed')
      held = ctx.projects.updateTask(held.id, { files: [outputFile] })
      ctx.projects.record(task.id, { reviewCriterionEvidence: [] })
      await expect(client.call('work.handoffNext')).resolves.toMatchObject({ reviewCheck: { state: 'unavailable' } })
      ctx.projects.record(task.id, { reviewCriterionEvidence: task.reviewCriterionEvidence })
      const sourceAfterRestore = ctx.projects.task(task.id)
      await expect(unrelated.call('work.handoffNext')).resolves.toBeNull()
      await expect(callTool(unrelated, 'work_handoff_respond', input)).rejects.toThrow('unavailable to this worker')
      await expect(callTool(client, 'work_handoff_respond', { ...input, run_id: 'older-attempt' })).rejects.toThrow('unavailable')
      await expect(callTool(client, 'work_handoff_respond', { ...input, follow_up_task: 'another-task' })).rejects.toThrow('unavailable')

      ctx.usage.record({ at: Date.now(), botId: agent, runtime: 'session', route: 'test', model: 'test', prompt: 46_000, output: 0 })
      await expect(respond()).rejects.toThrow('token allowance changed')
      ctx.bots.update(agent, { dailyTokens: 60_000 })
      remote.setBuildTasks(session, false)
      await vi.waitFor(async () => { await expect(respond()).rejects.toThrow(WORK_PERMISSION) })
      remote.setBuildTasks(session, true)
      await vi.waitFor(async () => { await expect(client.call('work.handoffNext')).resolves.toMatchObject({ kind: 'desk-handoff' }) })

      const receipt = await respond() as DeskHandoffRecipientReceipt
      expect(receipt).toMatchObject({ projectId: project.id, taskId: task.id, followUpTaskId: held.id, runId: draft.runId,
        requestId: draft.requestId, agentId: agent, decision: 'acknowledged', at: expect.any(Number) })
      await expect(respond()).resolves.toEqual(receipt)
      await expect(callTool(client, 'work_handoff_respond', { ...input, decision: 'declined' })).rejects.toThrow('already has a recipient response')
      expect(handoffs.view(project.id, task.id).handoffs[0]).toMatchObject({ state: 'accepted', decidedBy: 'person', recipientReceipt: receipt })
      expect(ctx.projects.task(held.id)).toEqual(held)
      expect(ctx.projects.task(task.id)).toEqual(sourceAfterRestore)
      expect(ctx.projects.board(project.id)).toHaveLength(2)
      expect((await ctx.log.query({ eventPrefix: 'task.handoff_response', taskId: task.id })).entries).toHaveLength(1)

      client.close()
      unrelated.close()
      await remote.dispose()
      serving = false
      await ctx.fiber.dispose()
      ctx = await core(dataDir)
      const clock = vi.spyOn(Date, 'now').mockReturnValue(offered.expiresAt + 1)
      try {
        expect(ctx.desks.handoffs?.respond(project.id, task.id, session, draft.runId, draft.requestId, held.id, 'acknowledged')).toEqual(receipt)
        expect(ctx.desks.handoffs?.view(project.id, task.id).handoffs[0]?.recipientReceipt).toEqual(receipt)
        expect(ctx.projects.task(held.id)?.dispatchState).toBe('held')
      } finally { clock.mockRestore() }
    } finally {
      client.close()
      unrelated.close()
      if (serving) await remote.dispose()
      await ctx.fiber.dispose()
    }
  })

  function boundedRuntime(answer: (request: RuntimeChatRequest) => Promise<string> | string): BotRuntime {
    return {
      ...fake, id: 'desk-local', boundedChat: true,
      status: async () => ({ ...await fake.status(), id: 'desk-local', routeClass: 'local', models: ['m', 'cloud'],
        modelRouteClasses: { m: 'local', cloud: 'free' } }),
      async *chat(request) { yield { type: 'text', delta: await answer(request) } },
    }
  }

  it('asks the exact Desk recipient through its project chat and recovers the receipt after a restart', async () => {
    const dataDir = catalogueFolder()
    let ctx = await core(dataDir)
    const requests: RuntimeChatRequest[] = []
    const runtime = boundedRuntime(request => { requests.push(request); return 'acknowledged' })
    const host = { pickFolder: async () => undefined, openExternal: async () => undefined }
    const start = async () => {
      ctx.effect(() => ctx.runtimes.add(runtime))
      await ctx.plugin(Chats, { dataDir })
      await ctx.plugin(ProjectChat)
    }
    await start()
    await ctx.plugin(Usage, { dataDir })
    try {
      const { project, task, draft } = await handoffWithSavedCheck(ctx)
      const agent = project.team!.find(seat => seat.seat === draft.toSeat)!.agentId
      ctx.bots.update(agent, { runtime: runtime.id, model: 'm' })
      const handoffs = ctx.desks.handoffs!
      const args = [project.id, task.id, draft.requestId] as const
      const offered = handoffs.offer(project.id, task.id, draft)
      await expect(handoffs.askRecipient(...args)).rejects.toThrow('no available local chat recipient')
      handoffs.decide(...args, 'accepted')
      await expect(handoffs.askRecipient(...args)).rejects.toThrow('assignment')
      const held = handoffs.createFollowUp(...args)
      const chatId = projectChatId(project.id, agent)
      ctx.chats.post(chatId, agent, 'Private history marker')
      const desktop = createApi(ctx, { ...host, local: true })
      const paired = createApi(ctx, { ...host, local: false, scope: 'coordinate', mcp: true })
      const ask = () => desktop.handlers['tasks.askDeskHandoffRecipient']!(...args)
      let receipt: DeskHandoffRecipientReceipt
      try {
        expect(() => paired.handlers['tasks.askDeskHandoffRecipient']!(...args)).toThrow()
        expect(handoffs.view(project.id, task.id).handoffs[0]?.followUp).toMatchObject({ canAskRecipient: true })
        const [first, retried] = await Promise.all([ask(), ask()]) as DeskHandoffRecipientReceipt[]
        expect(first).toEqual(retried)
        receipt = first!
        expect(receipt).toMatchObject({ projectId: project.id, taskId: task.id, requestId: draft.requestId, runId: draft.runId,
          followUpTaskId: held.id, agentId: agent, decision: 'acknowledged' })
      } finally { desktop.dispose(); paired.dispose() }
      expect(requests).toHaveLength(1)
      expect(requests[0]).toMatchObject({ bot: { id: agent }, model: 'm', maxOutputTokens: 24 })
      expect(requests[0]?.workspace).toBeUndefined()
      expect(JSON.stringify(requests[0]?.messages)).not.toContain('Private history marker')
      expect(JSON.parse(requests[0]!.messages[0]!.content)).toEqual({ brief: draft.brief, acceptance: draft.acceptance,
        tokenBudget: draft.tokenBudget, expiresAt: offered.expiresAt, reviewCheck: savedCheckSummary() })
      const recorded = ctx.projectChat.history(project.id, agent)
      expect(recorded.slice(-2).map(({ role, content }) => ({ role, content }))).toEqual([
        { role: 'user', content: expect.stringContaining(held.code ?? held.id) },
        { role: 'assistant', content: expect.stringContaining('acknowledged the Desk handoff') },
      ])
      expect(ctx.projects.task(task.id)).toEqual(task)
      expect(ctx.projects.task(held.id)).toEqual(held)

      await ctx.fiber.dispose()
      ctx = await core(dataDir)
      await start()
      await expect(ctx.desks.handoffs?.askRecipient(...args)).resolves.toEqual(receipt)
      expect(ctx.projectChat.history(project.id, agent)).toEqual(recorded)
      expect(requests).toHaveLength(1)
    } finally { await ctx.fiber.dispose() }
  })

  it('checks the internal handoff route, budget and revision before recording a decision', async () => {
    const ctx = await core()
    const dataDir = ctx.db.dataDir
    await ctx.plugin(Usage, { dataDir })
    await ctx.plugin(Chats, { dataDir })
    const answer = vi.fn<(_request: RuntimeChatRequest) => Promise<string> | string>(() => 'declined')
    const runtime = boundedRuntime(answer)
    ctx.effect(() => ctx.runtimes.add(runtime))
    try {
      const { project, task, draft } = await handedWork(ctx)
      const agent = project.team!.find(seat => seat.seat === draft.toSeat)!.agentId
      ctx.bots.update(agent, { runtime: runtime.id, model: 'cloud' })
      const handoffs = ctx.desks.handoffs!
      const offer = (requestId: string, tokenBudget = draft.tokenBudget) => {
        handoffs.offer(project.id, task.id, { ...draft, requestId, tokenBudget })
        handoffs.decide(project.id, task.id, requestId, 'accepted')
        handoffs.createFollowUp(project.id, task.id, requestId)
        return () => handoffs.askRecipient(project.id, task.id, requestId)
      }
      const ask = offer(draft.requestId)
      await expect(ask()).rejects.toThrow('did not return a decision')
      ctx.bots.update(agent, { model: 'm' })
      await expect(offer('bf6d065b-0c53-4be4-994f-354aeddfc4d1', 1)()).rejects.toThrow('did not return a decision')
      expect(answer).not.toHaveBeenCalled()
      await expect(ask()).resolves.toMatchObject({ decision: 'declined' })

      let complete!: (reply: string) => void
      const gate = new Promise<string>(resolve => { complete = resolve })
      answer.mockReturnValueOnce(gate)
      const late = offer('71926917-34fb-49c7-8fe7-04beac7aa6fb')()
      await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(2))
      ctx.projects.recordBuild(task.id, { status: 'Review', attempt: { attemptId: task.id + ':2', runId: 'later', runNumber: 2, agentId: task.agentId! } })
      const refusal = expect(late).rejects.toThrow('assignment')
      complete('acknowledged')
      await refusal
      expect(handoffs.view(project.id, task.id).handoffs.map(record => record.recipientReceipt?.decision)).toEqual(['declined', undefined, undefined])
    } finally { await ctx.fiber.dispose() }
  })

  it('refuses new recipient decisions after expiry or a change of Desk permissions', async () => {
    const ctx = await core()
    const dir = ctx.db.dataDir
    await ctx.plugin(Usage, { dataDir: dir })
    try {
      ctx.effect(() => ctx.runtimes.add({ ...fake, id: 'session' }))
      const { project, task, draft } = await handedWork(ctx)
      const session = 'worker'
      const agent = project.team!.find(seat => seat.seat === draft.toSeat)!.agentId
      ctx.bots.update(agent, { runtime: 'session', model: session })
      const handoffs = ctx.desks.handoffs!
      const offer = (requestId: string) => {
        const record = handoffs.offer(project.id, task.id, { ...draft, requestId })
        handoffs.decide(project.id, task.id, requestId, 'accepted')
        return { record, followUp: handoffs.createFollowUp(project.id, task.id, requestId) }
      }
      const decline = (assigned: ReturnType<typeof offer>) =>
        handoffs.respond(project.id, task.id, session, draft.runId, assigned.record.requestId, assigned.followUp.id, 'declined')
      const first = offer(draft.requestId)
      expect(decline(first)).toMatchObject({ decision: 'declined', agentId: agent })
      expect(ctx.projects.task(first.followUp.id)?.dispatchState).toBe('held')

      const expired = offer('bf6d065b-0c53-4be4-994f-354aeddfc4d1')
      const clock = vi.spyOn(Date, 'now').mockReturnValue(expired.record.expiresAt)
      try { expect(() => decline(expired)).toThrow('handoff expired') }
      finally { clock.mockRestore() }

      const changed = offer('71926917-34fb-49c7-8fe7-04beac7aa6fb')
      ctx.projects.setAllowed(project.id, ['npm run check'])
      expect(() => decline(changed)).toThrow('permissions')
      await expect(handoffs.nextForSession(project.id, session)).resolves.toBeNull()
      expect(handoffs.view(project.id, task.id).handoffs.map(record => record.recipientReceipt?.decision)).toEqual(['declined', undefined, undefined])
    } finally { await ctx.fiber.dispose() }
  })

  it('rechecks expiry, revocation, permission changes and remaining tokens before creating a Desk follow-up', async () => {
    const dataDir = catalogueFolder()
    const ctx = await core(dataDir)
    await ctx.plugin(Usage, { dataDir })
    try {
      const { project, task, draft } = await handedWork(ctx)
      const handoffs = ctx.desks.handoffs!
      const accept = (requestId: string) => {
        const offer = handoffs.offer(project.id, task.id, { ...draft, requestId })
        handoffs.decide(project.id, task.id, requestId, 'accepted')
        return offer
      }
      const create = (requestId: string) => handoffs.createFollowUp(project.id, task.id, requestId)
      const revoked = accept(draft.requestId)
      expect(handoffs.decide(project.id, task.id, revoked.requestId, 'cancelled')).toMatchObject({ followUpRevokedAt: expect.any(Number) })
      expect(() => create(revoked.requestId)).toThrow('expired or its recipient')

      const expired = accept('bf6d065b-0c53-4be4-994f-354aeddfc4d1')
      const clock = vi.spyOn(Date, 'now').mockReturnValue(expired.expiresAt + 1)
      try { expect(() => create(expired.requestId)).toThrow('expired or its recipient') }
      finally { clock.mockRestore() }
      expect(() => create(expired.requestId)).toThrow('expired or its recipient')

      const changed = accept('71926917-34fb-49c7-8fe7-04beac7aa6fb')
      ctx.projects.setAllowed(project.id, ['npm run check'])
      expect(() => create(changed.requestId)).toThrow('expired or its recipient')
      ctx.projects.setAllowed(project.id, [])
      expect(() => create(changed.requestId)).toThrow('expired or its recipient')

      const budget = accept('274e6c4b-1d4d-492f-95db-78059148f05a')
      ctx.usage.record({ at: Date.now(), botId: budget.to.agentId, runtime: 'fake', route: 'fake', model: 'm', prompt: 46_000, output: 0 })
      expect(() => create(budget.requestId)).toThrow('too few tokens remaining')

      const later = accept('65f95d15-b27a-4316-a84b-7b238381163e')
      ctx.projects.recordBuild(task.id, { status: 'Review', attempt: {
        attemptId: `${task.id}:2`, runId: 'run-2', runNumber: 2, agentId: task.agentId!,
      } })
      expect(() => create(later.requestId)).toThrow('expired or its recipient')
      const unowned = handoffs.offer(project.id, task.id, {
        ...draft, runId: 'run-2', requestId: '4e2b26db-fddd-42d5-89f7-821f1877a677',
      })
      handoffs.decide(project.id, task.id, unowned.requestId, 'accepted')
      ctx.oplog.write(projectScope(project.id), 'task', task.id, { ownerNode: 'synthetic-other-owner' })
      expect(() => create(unowned.requestId)).toThrow('Only the computer that owns this task')
      expect(ctx.projects.board(project.id)).toHaveLength(1)
    } finally { await ctx.fiber.dispose() }
  })

  it('expires pending handoffs when the attempt changes or the deadline passes', async () => {
    const ctx = await core()
    try {
      const { project, task, draft } = await handedWork(ctx)
      const handoffs = ctx.desks.handoffs!
      const offer = handoffs.offer(project.id, task.id, draft)
      const clock = vi.spyOn(Date, 'now').mockReturnValue(offer.expiresAt)
      try { expect(handoffs.view(project.id, task.id).handoffs).toEqual([{ ...offer, state: 'expired' }]) }
      finally { clock.mockRestore() }
      expect(() => handoffs.decide(project.id, task.id, offer.requestId, 'accepted')).toThrow('expired')

      const second = handoffs.offer(project.id, task.id, { ...draft, requestId: 'f85fb230-56b3-439b-b1c8-63acabbda0c3' })
      ctx.projects.recordBuild(task.id, { status: 'Review', attempt: {
        attemptId: `${task.id}:2`, runId: 'run-2', runNumber: 2, agentId: task.agentId!,
      } })
      expect(handoffs.view(project.id, task.id).handoffs).toContainEqual({ ...second, state: 'expired' })
      expect(() => handoffs.decide(project.id, task.id, second.requestId, 'accepted')).toThrow('expired')
      expect(() => handoffs.offer(project.id, task.id, { ...draft, requestId: 'e754acc3-9863-48c4-90d9-dfb2dc385cce' })).toThrow('attempt changed')

      const current = { ...draft, runId: 'run-2', requestId: 'ae7d8d18-a82b-444d-a577-783a1275b40f' }
      handoffs.offer(project.id, task.id, current)
      expect(handoffs.decide(project.id, task.id, current.requestId, 'refused')).toMatchObject({ state: 'refused', decidedBy: 'person' })
      const final = handoffs.offer(project.id, task.id, { ...current, requestId: '84082901-d9a9-42fa-81a6-885642dea1db' })
      expect(handoffs.decide(project.id, task.id, final.requestId, 'cancelled')).toMatchObject({ state: 'cancelled', decidedBy: 'person' })
      const pinned = handoffs.offer(project.id, task.id, { ...current, requestId: '49c36712-5873-4c70-9ccb-939fba5bfb5f' })
      ctx.projects.setAllowed(project.id, ['npm test'])
      expect(handoffs.view(project.id, task.id).handoffs).toContainEqual({ ...pinned, state: 'expired' })
      expect(() => handoffs.decide(project.id, task.id, pinned.requestId, 'accepted')).toThrow('expired')
    } finally { await ctx.fiber.dispose() }
  })

  it('validates themes when the core serves a desk and when a client receives one', async () => {
    const ctx = await core()
    const { handlers, dispose } = createApi(ctx, {
      local: false, scope: 'view', pickFolder: async () => undefined, openExternal: async () => undefined,
    })
    try {
      const desk = ctx.desks.get('development')
      const get = vi.spyOn(ctx.desks, 'get')
      const call: Call = async <T>(name: string, ...args: unknown[]) => await handlers[name]!(...args) as T
      const client = buildApi(call, () => () => {})
      const theme = { name: 'Cafe', scheme: 'dark' as const, version: 1 as const, tokens: { '--radius': '6px' } }
      const themed = { ...desk, theme }
      const invalid = { ...desk, theme: { ...theme, tokens: { '--radius': 'expression(1)' } } }
      const message = 'Desk theme: Invalid value for --radius.'

      for (const descriptor of [desk, themed]) {
        get.mockReturnValue(descriptor)
        expect(await call('desks.get', desk.id)).toEqual(descriptor)
        expect(await client.desks.get(desk.id)).toEqual(descriptor)
      }

      get.mockReturnValue(invalid)
      await expect(call('desks.get', desk.id)).rejects.toThrow(message)
      // Simulate an older host sending an unchecked descriptor.
      const unchecked = buildApi(async <T>() => invalid as T, () => () => {})
      await expect(unchecked.desks.get(desk.id)).rejects.toThrow(message)
    } finally {
      dispose()
      await ctx.fiber.dispose()
    }
  })

  it('is read by anyone who may look, and made from only at a computer', () => {
    for (const call of ['desks.list', 'desks.picker', 'desks.get']) expect(VIEW_CALLS.has(call), call).toBe(true)
    // Making a project from a desk makes agents and sets a folder; looking at a folder reads this computer's disk.
    for (const call of ['desks.create', 'desks.pickFolder', 'desks.look']) {
      expect(COMPUTER_ONLY.has(call), call).toBe(true)
      expect(VIEW_CALLS.has(call), call).toBe(false)
    }
  })
})

const development = readDesk(snapshot.desks.find(desk => desk.id === 'development'))
const failedFetch = () => Promise.reject(new Error('Offline'))
const interval = 300_000

it('runs the Social Video desk from a brief to network posts and a captioned export', async ({ skip }) => {
  const ffmpeg = findCli('ffmpeg')
  if (!ffmpeg) skip('Social Video export requires FFmpeg. Install ffmpeg to run this test.')
  // The fixture omits the upstream empty Sparky group and Remotion requirement.
  // Its FFmpeg release uses literal paths and its design review plugin is a probe stub.
  const fixture = (name: string) => new URL(`./fixtures/social-video/${name}`, import.meta.url)
  const deskJson = readFileSync(fixture('desk.json'), 'utf8')
  const lock = readFileSync(fixture('plugins.lock'), 'utf8')
  const tag = 'v0.1.0'
  const commit = '7'.repeat(40)
  const deskId = 'social-video'
  const releaseRepo = 'PerkOS-xyz/PerkOS-Desk-Social-Video'
  const releaseApi = `https://api.github.com/repos/${releaseRepo}`
  const releaseFiles = `https://raw.githubusercontent.com/${releaseRepo}/${commit}`
  const assets = new Map(['ffmpeg', 'impeccable'].map(id => [
    `${PLUGIN_CATALOGUE_SOURCE}/releases/download/${id}@0.1.0/plugin.zip`, readFileSync(fixture(`${id}.zip`)),
  ]))
  const catalogue = deskApi([{ ...development, id: deskId, name: 'Social Video', repository: `https://github.com/${releaseRepo}`, release: tag }])
  const fetcher: typeof fetch = async url => {
    const address = String(url)
    if (address.startsWith('https://api.perkos.xyz/desk-templates')) return catalogue(url)
    if (address === `${releaseApi}/releases?per_page=20`) return Response.json([{ tag_name: tag, draft: false }])
    if (address === `${releaseApi}/releases/tags/${tag}`) return Response.json({ tag_name: tag, draft: false })
    if (address === `${releaseApi}/commits/tags/${tag}`) return Response.json({ sha: commit })
    if (address === `${releaseFiles}/desk.json`) return new Response(deskJson)
    if (address === `${releaseFiles}/plugins.lock`) return new Response(lock)
    const asset = assets.get(address)
    if (asset) return new Response(new Uint8Array(asset))
    throw new Error(`Unexpected release request ${address}`)
  }
  const dataDir = catalogueFolder()
  const folder = plainFolder()
  const origin = repository()
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false',
    'commit', '--allow-empty', '-qm', 'Initial'], { cwd: origin })
  execFileSync('git', ['clone', '--quiet', origin, folder])
  const brief = 'The shipped dashboard lets a user highlight the active row. Our last post covered navigation.'
  const angle = 'Show how highlighting makes the active row easy to spot.'
  const captions = 'Highlight the active row.'
  // Social Video's desk limits X to 260 and uses the 2200-character limits for TikTok and Instagram.
  const limits = { X: 260, TikTok: 2200, Instagram: 2200 }
  const ctx = await core(dataDir, fetcher)
  let recordingFile: string | undefined
  let video: string | undefined
  // Script model replies so the integration test can run offline with no vendor login.
  const runtime: BotRuntime = {
    ...fake, id: 'social-video-fixture', worksInFolders: true, seatPluginCommands: true,
    status: async () => ({ ...await fake.status(), id: 'social-video-fixture' }),
    async *chat({ bot, messages, workspace, seatTools, signal }) {
      const prompt = messages.at(-1)?.content
      const directory = workspace?.folder
      if (directory === undefined) throw new Error('The seat needs a task worktree.')
      expect(directory).not.toBe(folder)
      let result: string
      switch (bot.name) {
        case 'Researcher':
          expect(prompt).toContain(brief)
          expect(seatTools).toBeUndefined()
          result = angle
          break
        case 'Writer':
          expect(prompt).toContain(angle)
          expect(seatTools).toBeUndefined()
          result = JSON.stringify({
            posts: {
              X: 'Highlight the active row to see where you left off.',
              TikTok: 'Watch the active row light up in the dashboard.',
              Instagram: 'A quick dashboard demo showing how to highlight the active row.',
            },
            shot: 'Show the dashboard before and after highlighting the active row.',
            captions,
          })
          break
        case 'Recorder':
          expect(prompt).toContain('before and after highlighting')
          expect(seatTools).toBeUndefined()
          recordingFile = join(directory, 'take.mp4')
          writeFileSync(recordingFile, readFileSync(fixture('take.mp4')))
          result = 'take.mp4'
          break
        case 'Editor':
          expect(prompt).toContain('take.mp4')
          expect(prompt).toContain(captions)
          expect(Object.keys(seatTools?.commands ?? {})).toEqual(['perkos_ffmpeg_export'])
          if (recordingFile === undefined) throw new Error('The recording was not handed off.')
          writeFileSync(join(directory, 'take.mp4'), readFileSync(recordingFile))
          writeFileSync(join(directory, 'captions.srt'), `1\n00:00:00,000 --> 00:00:30,000\n${captions}\n`)
          await seatTools!.commands.perkos_ffmpeg_export!(signal)
          video = join(directory, 'social.mp4')
          result = 'social.mp4'
          break
        default:
          throw new Error(`Unexpected seat ${bot.name}`)
      }
      yield { type: 'text', delta: result }
    },
  }

  try {
    ctx.effect(() => ctx.runtimes.add(runtime))
    await ctx.plugin(Chats, { dataDir })
    await ctx.plugin(Work, { dataDir, builderSpacingMs: 0 })
    expect((await ctx.desks.picker()).desks).toEqual([expect.objectContaining({ id: deskId, name: 'Social Video' }), ...bundledCards])
    const desk = await ctx.desks.chosenDesk(deskId)
    const { project } = await ctx.desks.create({ deskId, orgId: ctx.orgs.active(), atTheWindow: true,
      answers: {
        values: { 'project-name': 'Dashboard demo', 'product-folder': folder, 'app-window': 'Dashboard',
          networks: Object.keys(limits).join(', '), 'account-handle': '@dashboard' },
        seats: Object.fromEntries(desk.seats.map(seat => [seat.id, { create: { name: seat.name, runtime: runtime.id } }])),
        power: { 'project.access': 'full', 'project.review': 'person' },
      } })
    expect(project.desk?.descriptor).toMatchObject({ release: { tag, commit }, pluginsLock: lock })
    const pending = await ctx.desks.pluginReviews(project.id, lock)
    expect(pending.plugins).toMatchObject([
      { id: 'ffmpeg', status: 'review', grants: [{ seat: 'editor', capabilities: ['video.trim', 'video.captions'] }] },
      { id: 'impeccable', status: 'review', grants: [{ seat: 'reviewer', capabilities: ['design.polish-review', 'design.slop-check'] }] },
    ])
    for (const plugin of pending.plugins) {
      if (plugin.status !== 'review') throw new Error(JSON.stringify(plugin))
      const approved = await ctx.desks.pluginReviews(project.id, lock, { kind: 'approve', id: plugin.id, token: plugin.token })
      expect(approved.plugins.find(each => each.id === plugin.id)).toMatchObject({ status: 'ready' })
    }

    async function run(seat: string, prompt: string): Promise<string> {
      const agentId = project.team!.find(each => each.seat === seat)!.agentId
      const task = ctx.projects.createTask({ projectId: project.id, name: `Social Video ${seat}`, prompt, agentId })
      ctx.work.start(task.id)
      await expect.poll(() => {
        const current = ctx.projects.task(task.id)
        if (current?.error || current?.waitNotice) throw new Error(current.error ?? current.waitNotice)
        return current?.status
      }, { timeout: 10_000 }).toBe('Review')
      return ctx.projects.task(task.id)!.result!
    }

    const research = await run('researcher', brief)
    expect(research).toContain('active row')
    const draft = JSON.parse(await run('writer', `Write posts for ${Object.keys(limits).join(', ')}. Angle: ${research}`))
    expect(Object.keys(draft.posts).sort()).toEqual(Object.keys(limits).sort())
    for (const [network, maximum] of Object.entries(limits)) {
      const post = draft.posts[network]
      // Plain ASCII without URLs makes the character count also the X weighted length.
      expect(post).toMatch(/^[ -~]+$/)
      expect(post).not.toMatch(/https?:\/\//)
      expect(post.length).toBeLessThanOrEqual(maximum)
    }
    const recording = await run('recorder', draft.shot)
    const exportName = await run('editor', `Edit ${recording} into a silent 30-second 9:16 video. Caption: ${draft.captions}`)
    expect(exportName).toBe('social.mp4')
    if (video === undefined) throw new Error('The editor did not produce a video.')
    const bytes = statSync(video).size
    expect(bytes).toBeGreaterThan(1024)
    const subtitle = execFileSync(ffmpeg!, ['-v', 'error', '-i', video, '-map', '0:s:0', '-f', 'srt', '-'],
      { encoding: 'utf8', timeout: 5_000 })
    expect(subtitle).toContain(draft.captions)

    const ffprobe = findCli('ffprobe')
    if (!ffprobe) {
      console.warn('Social Video: ffprobe is unavailable. Skipping output size metadata, duration, aspect ratio and audio stream checks.')
      return
    }
    const metadata = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', video],
      { encoding: 'utf8', timeout: 5_000 }))
    expect(Number(metadata.format.size)).toBe(bytes)
    expect(Number(metadata.format.duration)).toBeCloseTo(30, 0)
    expect(metadata.streams.map((stream: { codec_type: string }) => stream.codec_type)).toEqual(['video', 'subtitle'])
    const [picture] = metadata.streams
    expect(picture.display_aspect_ratio).toBe('9:16')
    expect(picture.width * 16).toBe(picture.height * 9)
  } finally {
    await ctx.fiber.dispose()
  }
}, 30_000)

function deskApi(list: Desk[], detail: (id: string) => unknown = id => list.find(desk => desk.id === id)) {
  return vi.fn<typeof fetch>(async url => {
    const id = String(url).split('/').at(-1)!
    return id === 'desk-templates'
      ? Response.json({ ok: true, format: 1, desks: list.map(desk => ({ ...deskCard(desk), repository: desk.repository, release: desk.release })) })
      : Response.json({ ok: true, desk: detail(id) })
  })
}

describe('reading the PerkOS catalogue', () => {
  it('activates and repeats the published Social Video Desk from its local first-task confirmation', async () => {
    // Replay the public Social Video v0.1.1 descriptor, lock and hash-matched plugin archives without running their commands.
    const selectedRelease = { tag: 'v0.1.1', commit: 'e7837da4dedf0e7cbd884bfa79d25e3df5ddd430' }
    const repository = 'PerkOS-xyz/PerkOS-Desk-Social-Video'
    const releaseApi = `https://api.github.com/repos/${repository}`
    const source = `https://raw.githubusercontent.com/${repository}/${selectedRelease.commit}`
    const deskId = 'social-video'
    const listed = readDesk(snapshot.desks.find(desk => desk.id === deskId))
    const outdatedHint = 'v1.0.0'
    const catalogue = deskApi([{ ...listed, release: outdatedHint }])
    const fixture = (name: string) => readFileSync(new URL(`./fixtures/social-video/v0.1.1/${name}`, import.meta.url))
    const lock = fixture('plugins.lock').toString('utf8')
    const archives = new Map(['ffmpeg', 'impeccable', 'remotion'].map(id => [
      `${PLUGIN_CATALOGUE_SOURCE}/releases/download/${id}@0.1.0/plugin.zip`, new Uint8Array(fixture(`${id}.zip`)),
    ]))
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      const address = String(url)
      expect(init?.credentials).toBe('omit')
      expect(new Headers(init?.headers).has('Authorization')).toBe(false)
      if (address.startsWith('https://api.perkos.xyz/desk-templates')) return catalogue(url)
      if (address === `${releaseApi}/releases?per_page=20`) return Response.json([{ tag_name: selectedRelease.tag, draft: false }])
      if (address === `${releaseApi}/releases/tags/${selectedRelease.tag}`) return Response.json({ tag_name: selectedRelease.tag, draft: false })
      if (address === `${releaseApi}/commits/tags/${selectedRelease.tag}`) return Response.json({ sha: selectedRelease.commit })
      if (address === `${source}/desk.json`) return new Response(fixture('desk.json').toString('utf8'))
      if (address === `${source}/plugins.lock`) return new Response(lock)
      const archive = archives.get(address)
      if (archive) return new Response(archive)
      throw new Error(`Unexpected Social Video release request ${address}`)
    })

    const dataDir = catalogueFolder()
    const folder = plainFolder()
    const sourceNote = 'The activity view highlights the selected row. Earlier posts covered navigation.'
    writeFileSync(join(folder, 'release-notes.md'), sourceNote)
    const firstResult = 'Show how selection highlights the active row compared with the previous navigation-only post.'
    const repeatResult = 'Show how the keyboard reaches the highlighted row. Distinguish that from the prior selection demo.'
    const firstName = 'Research a new product angle'
    const repeatName = 'Research a second product angle'
    const firstFile = 'first-angle.md'
    const repeatFile = 'second-angle.md'
    const work: string[] = []
    const runtimeId = 'social-video-research-fixture'
    const runtime: BotRuntime = {
      ...fake, id: runtimeId, worksInFolders: true, accessLevels: ['ask'],
      status: async () => ({ ...await fake.status(), id: runtimeId, accessLevels: ['ask'] }),
      async *chat({ bot, messages, workspace, seatTools }) {
        expect(bot).toMatchObject({ name: 'Researcher', role: 'builder' })
        expect(seatTools).toBeUndefined()
        expect(workspace).toMatchObject({ folder, access: 'ask' })
        expect(readFileSync(join(workspace!.folder, 'release-notes.md'), 'utf8')).toBe(sourceNote)
        const repeat = messages.at(-1)?.content.includes(repeatName)
        const result = repeat ? repeatResult : firstResult
        writeFileSync(join(workspace!.folder, repeat ? repeatFile : firstFile), result + '\n')
        work.push(result)
        yield { type: 'text', delta: result }
      },
    }
    const host = { local: true, pickFolder: async () => undefined, openExternal: async () => undefined } as const
    const open = (context: Context) => {
      const window = createApi(context, host)
      const call: Call = async <T>(name: string, ...args: unknown[]) => await window.handlers[name]!(...args) as T
      return { window, api: buildApi(call, () => () => {}) }
    }
    let ctx = await core(dataDir, fetcher)
    let { window, api } = open(ctx)
    try {
      ctx.effect(() => ctx.runtimes.add(runtime))
      ctx.effect(() => ctx.runtimes.add({ ...fake, id: 'ollama', status: async () => ({ ...await fake.status(), id: 'ollama' }) }))
      await ctx.runtimes.refresh()
      await ctx.plugin(Chats, { dataDir })
      await ctx.plugin(SparkyDesk, { dataDir, headless: true })
      await expect(api.desks.picker()).resolves.toMatchObject({ desks: expect.arrayContaining([deskCard(listed)]) })
      const desk = await api.desks.get(deskId)
      expect(desk).toMatchObject({ release: selectedRelease, version: listed.version, pluginsLock: lock })
      expect(desk.seats.map(seat => seat.id)).toEqual(['researcher', 'writer', 'recorder', 'editor', 'reviewer'])
      expect(firstTaskSeat(desk, deskId)).toMatchObject({ id: 'researcher', role: 'builder' })
      const orgId = ctx.orgs.active()
      const runtimes = [runtimeId, 'ollama'].flatMap(id => ctx.runtimes.known().filter(status => status.id === id))
      const state = withLook(desk, startState(desk, ctx.bots.list(), runtimes, orgId), await api.desks.look(folder), true)
      Object.assign(state.values, { 'app-window': 'PerkOS activity', networks: 'Example network', 'account-handle': '@fixture' })
      const answers = answersOf(desk, state, true)
      delete answers.power['project.review']
      const firstTask = { requestId: randomUUID(), name: firstName, prompt: 'Read release-notes.md and propose a new angle.',
        acceptance: 'Describe what has shipped and how the angle differs from the last post.' }
      const input = { deskId, orgId, version: desk.version, release: selectedRelease, answers, firstTask }
      const sparky = sparkyOf(ctx.bots.list())!
      const { release: _noRelease, version: _noVersion, ...withoutReview } = input
      for (const incomplete of [{ ...withoutReview, version: desk.version }, { ...withoutReview, release: selectedRelease }]) {
        await expect(api.home.stageDeskConfirmation(incomplete)).rejects.toThrow('Open the published Social Video Desk again')
      }
      for (const release of [{ ...selectedRelease, tag: outdatedHint }, { ...selectedRelease, commit: '0'.repeat(40) }]) {
        await expect(api.home.stageDeskConfirmation({ ...input, release })).rejects.toThrow('This desk has changed.')
      }
      const withResearcher = (researcher: typeof answers.seats[string]) => ({ ...input, answers: {
        ...answers, seats: { ...answers.seats, researcher },
      } })
      await expect(api.home.stageDeskConfirmation(withResearcher({ agentId: sparky.id }))).rejects.toThrow(/builder|researcher/i)
      await expect(api.home.stageDeskConfirmation(withResearcher({ create: { name: 'Researcher', runtime: 'fake' } })))
        .rejects.toThrow(/runtime.*folder|work.*folder/i)
      expect(ctx.projects.list()).toEqual([])
      expect(work).toEqual([])
      expect(ctx.desks.activationSummary()).toEqual([])

      await api.home.stageDeskConfirmation(input)
      const card = ctx.sparkyDesk.chatHistory(sparky.id, true).at(-1)!
      expect(card.card).toMatchObject({ kind: 'proposal', deskSetup: true, buttonOnly: true, rows: expect.arrayContaining([
        expect.objectContaining({ label: 'First task · ' + firstName, details: expect.arrayContaining([firstTask.prompt]) }),
        expect.objectContaining({ label: 'Researcher · Researcher' }),
        expect.objectContaining({ label: 'What the team may do', details: expect.arrayContaining(['Access: Ask first', 'Review: You']) }),
      ]) })
      expect(ctx.projects.list()).toEqual([])
      const outcome = await api.home.decideProposal(card.id!, true, 'button') as DeskSetupOutcome
      const { projectId, taskId } = outcome
      const researcher = ctx.projects.project(projectId)?.team?.find(seat => seat.seat === 'researcher')!
      expect(ctx.projects.project(projectId)).toMatchObject({ review: 'person', desk: { id: deskId, version: desk.version,
        descriptor: { release: selectedRelease, pluginsLock: lock } } })
      expect(ctx.projects.board(projectId)).toEqual([expect.objectContaining({ id: taskId, agentId: researcher.agentId,
        ownerNode: ctx.nodes.self().id, status: 'Backlog', dispatchState: 'held' })])
      const initial = { deskId, version: desk.version, created: 1, activated: 0, repeated: 0 }
      await expect(api.desks.activationSummary()).resolves.toEqual([initial])
      await ctx.plugin(Work, { dataDir, builderSpacingMs: 0 })
      expect(work).toEqual([])

      const start = async (id: string, result: string, file: string) => {
        await api.tasks.start(id)
        await vi.waitFor(() => expect(ctx.projects.task(id)).toMatchObject({ status: 'Review', result,
          attempt: { agentId: researcher.agentId, runNumber: 1 } }), { timeout: 5_000 })
        expect(readFileSync(join(folder, file), 'utf8')).toBe(result + '\n')
      }
      await start(taskId, firstResult, firstFile)
      await expect(api.desks.activationSummary()).resolves.toEqual([initial])
      await expect(api.tasks.approve(taskId)).resolves.toMatchObject({ status: 'Done', result: firstResult })
      expect(readFileSync(join(folder, firstFile), 'utf8')).toBe(firstResult + '\n')
      const activated = { ...initial, activated: 1 }
      await expect(api.desks.activationSummary()).resolves.toEqual([activated])

      await api.projects.setAutoRun(projectId, false)
      const repeated = await api.tasks.create({ projectId, name: repeatName, agentId: researcher.agentId, ownerNode: ctx.nodes.self().id,
        prompt: 'Read release-notes.md and propose a second, distinct angle.', acceptance: 'Explain how this differs from the first angle.' })
      expect(repeated.id).not.toBe(taskId)
      expect(repeated.createdBy).toMatch(/^(?:computer:[^/]+\/)?person:/)
      expect(repeated.status).toBe('Backlog')
      await start(repeated.id, repeatResult, repeatFile)
      await expect(api.desks.activationSummary()).resolves.toEqual([activated])
      await expect(api.tasks.approve(repeated.id)).resolves.toMatchObject({ status: 'Done', result: repeatResult })
      expect(readFileSync(join(folder, repeatFile), 'utf8')).toBe(repeatResult + '\n')
      expect(readFileSync(join(folder, firstFile), 'utf8')).toBe(firstResult + '\n')
      const final = { ...activated, repeated: 1 }
      await expect(api.desks.activationSummary()).resolves.toEqual([final])
      expect(work).toEqual([firstResult, repeatResult])
      expect(fetcher.mock.calls.every(([url]) => !String(url).includes(outdatedHint))).toBe(true)
      for (const archiveUrl of archives.keys()) expect(fetcher.mock.calls.some(([url]) => String(url) === archiveUrl)).toBe(true)

      window.dispose()
      await ctx.fiber.dispose()
      ctx = await core(dataDir, fetcher)
      const reopened = open(ctx)
      window = reopened.window
      api = reopened.api
      await expect(api.desks.activationSummary()).resolves.toEqual([final])
      await expect(api.desks.create(input)).resolves.toMatchObject({ project: { id: projectId }, firstTask: { id: taskId } })
      expect(ctx.projects.board(projectId).map(item => ({ id: item.id, status: item.status }))).toEqual(expect.arrayContaining([
        { id: taskId, status: 'Done' }, { id: repeated.id, status: 'Done' },
      ]))
      expect(ctx.projects.board(projectId)).toHaveLength(2)

      const cached = catalogueFolder()
      writeFileSync(join(cached, 'desk-catalogue.json'), JSON.stringify({ readAt: Date.now(), previous: [], desks: [
        { ...listed, name: 'Counterfeit cached descriptor', release: selectedRelease },
      ] }))
      const cachedCtx = await core(cached, fetcher)
      const cachedWindow = open(cachedCtx)
      try {
        await expect(cachedWindow.api.desks.get(deskId)).resolves.toEqual(desk)
      } finally {
        cachedWindow.window.dispose()
        await cachedCtx.fiber.dispose()
      }
    } finally {
      window.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('installs the newest published desk when the catalogue tag hint is missing', async () => {
    const path = 'PerkOS-xyz/PerkOS-Desk-Research'
    const api = `https://api.github.com/repos/${path}`
    const repositoryUrl = `https://github.com/${path}`
    const listing = { ...development, id: 'research', name: 'Research', repository: repositoryUrl, release: 'v9.9.9' }
    const empty = { ...listing, id: 'archive', repository: 'https://github.com/PerkOS-xyz/PerkOS-Desk-Archive' }
    const invalid = { ...listing, id: 'outside', repository: 'https://github.com/Other/PerkOS-Desk-Outside' }
    const descriptor = { ...development, id: listing.id, name: listing.name, version: 3 }
    const lock = JSON.stringify({ source: PLUGIN_CATALOGUE_SOURCE, plugins: {} })
    const tag = 'v1.10.0'
    const release = { tag, commit: '1'.repeat(40) }
    let commit = release.commit
    let deskFile = descriptor
    let lockFile = lock
    // Source metadata can live on the cards alone.
    const catalogue = deskApi([listing, empty, invalid], id => ({ ...descriptor, id, version: listing.version }))
    const fetcher = vi.fn<typeof fetch>(async url => {
      const address = String(url)
      if (address.startsWith('https://api.perkos.xyz/desk-templates')) return catalogue(url)
      if (address === 'https://api.github.com/repos/PerkOS-xyz/PerkOS-Desk-Archive/releases?per_page=20') return Response.json([])
      if (address === `${api}/releases?per_page=20`) return Response.json([
        { tag_name: 'v4.0.0', draft: true },
        { tag_name: 'v3.0.0-preview', draft: false },
        { tag_name: 'v1.2.0', draft: false, published_at: '2026-11-01T12:00:00Z' },
      ], { headers: { Link: `<${api}/releases?per_page=20&page=2>; rel="next"` } })
      if (address === `${api}/releases?per_page=20&page=2`) return Response.json([
        { tag_name: tag, draft: false, published_at: '2026-11-02T12:00:00Z' },
      ])
      if (address === `${api}/releases/tags/${tag}`) return Response.json({ tag_name: tag, draft: false })
      if (address === `${api}/commits/tags/${tag}`) return Response.json({ sha: commit })
      if (address === `https://raw.githubusercontent.com/${path}/${commit}/desk.json`) return Response.json(deskFile)
      if (address === `https://raw.githubusercontent.com/${path}/${commit}/plugins.lock`) return new Response(lockFile)
      throw new Error(`Unexpected request ${address}`)
    })
    const ctx = await core(undefined, fetcher)
    const journal = vi.spyOn(ctx.log, 'write')
    const windowApi = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined })
    const call: Call = async <T>(name: string, ...args: unknown[]) => await windowApi.handlers[name]!(...args) as T
    const client = buildApi(call, () => () => {})
    try {
      expect(await client.desks.picker()).toEqual({ desks: [deskCard(listing), { ...deskCard(empty), unavailable: 'No published release.' }, ...bundledCards] })
      expect(journal).toHaveBeenCalledWith('warn', 'desks.rejected', { data: { id: invalid.id, reason: expect.stringContaining('repository') } })
      expect(fetcher.mock.calls.every(([url]) => !String(url).includes('/repos/Other/'))).toBe(true)
      await expect(client.desks.get(empty.id)).rejects.toThrow('No published release.')
      await expect(client.desks.get(invalid.id)).rejects.toThrow('This computer does not have that desk.')
      expect(windowApi.handlers).not.toHaveProperty('desks.socialVideoReleases')

      deskFile = { ...descriptor, id: 'wrong-desk' }
      await expect(client.desks.get(listing.id)).rejects.toThrow('does not match its public desk listing')
      deskFile = descriptor
      lockFile = '{}'
      await expect(client.desks.get(listing.id)).rejects.toThrow('pluginsLock')
      lockFile = lock
      const opened = await client.desks.get(listing.id)
      expect(opened).toMatchObject({ ...descriptor, repository: repositoryUrl, release, pluginsLock: lock })
      const input = { deskId: opened.id, version: opened.version, release, orgId: ctx.orgs.active(),
        answers: { values: { name: 'Research project', folder: plainFolder(), goal: 'Study the data.' },
          seats: { builder: { create: { name: 'Researcher', runtime: 'fake' } } }, power: {} } }
      commit = '2'.repeat(40)
      await expect(client.desks.create(input)).rejects.toThrow('This desk has changed.')
      expect(ctx.projects.list()).toEqual([])
      commit = release.commit
      const { project } = await client.desks.create(input)
      expect(project.desk?.descriptor).toEqual(opened)
      expect(fetcher.mock.calls.every(([url]) => !String(url).includes(listing.release))).toBe(true)
    } finally {
      windowApi.dispose()
      await ctx.fiber.dispose()
    }
  })

  it.skipIf(process.platform === 'win32')('installs a repository release and activates only each seat’s available tools', async () => {
    const dataDir = catalogueFolder()
    const folder = plainFolder()
    const origin = repository()
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'Initial'], { cwd: origin })
    execFileSync('git', ['clone', '--quiet', origin, folder])
    const commit = '7'.repeat(40)
    const sha256 = 'e'.repeat(64)
    const tag = 'v0.1.0'
    const skill = 'skills/editor/SKILL.md'
    const manifest = {
      ...sdk.cases[0]!.manifest,
      capabilities: ['video.trim', 'video.captions'],
      use: [
        { kind: 'shell', id: 'trim', command: { executable: 'example-tool', args: ['trim'] } },
        { kind: 'mcp', id: 'editor', seats: ['codex'], command: { executable: 'example-tool', args: ['mcp'] } },
        { kind: 'skills', files: [skill] },
      ],
      settings: { env: { PLUGIN_MODE: 'fixture' } },
    }
    const lock = JSON.stringify({ source: PLUGIN_CATALOGUE_SOURCE,
      plugins: { [manifest.id]: { version: manifest.version, sha256 } } })
    const cache = join(dataDir, 'plugin-cache', manifest.id, manifest.version, sha256)
    mkdirSync(join(cache, 'skills', 'editor'), { recursive: true })
    writeFileSync(join(cache, 'plugin.json'), JSON.stringify(manifest))
    writeFileSync(join(cache, skill), 'Fixture editor skill')
    const bin = join(dataDir, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'example-tool'), `#!/bin/sh
case "$1" in
  --version) printf 'example-tool 1.3.0\n';;
  trim) printf '%s:%s\n' "$1" "$PLUGIN_MODE";;
  mcp) while read -r line; do printf '{"jsonrpc":"2.0","id":1,"result":{"fixture":"%s"}}\n' "$PLUGIN_MODE"; done;;
esac
`, { mode: 0o700 })
    const descriptor = {
      ...development, id: 'edit-studio', name: 'Edit Studio', version: '0.1.0',
      seats: [
        { id: 'editor', role: 'builder', name: 'Editor', uses: ['video.trim'] },
        { id: 'writer', role: 'builder', name: 'Writer', uses: [] },
        { id: 'recorder', role: 'builder', name: 'Recorder', uses: ['video.record-window'] },
      ],
      steps: [{ id: 'product', title: 'Product', questions: [
        { id: 'product-folder', kind: 'folder', fills: 'productFolder', label: 'Product folder', required: true },
        { id: 'app-window', kind: 'text', fills: 'appWindow', label: 'Window', required: true },
      ] }],
    }
    const repositoryUrl = 'https://github.com/PerkOS-xyz/PerkOS-Desk-Edit-Studio'
    const api = 'https://api.github.com/repos/PerkOS-xyz/PerkOS-Desk-Edit-Studio'
    const raw = `https://raw.githubusercontent.com/PerkOS-xyz/PerkOS-Desk-Edit-Studio/${commit}`
    const catalogue = deskApi([{ ...development, id: descriptor.id, name: descriptor.name, repository: repositoryUrl, release: tag }])
    const fetcher = vi.fn<typeof fetch>(async url => {
      const path = String(url)
      if (path.startsWith('https://api.perkos.xyz/desk-templates')) return catalogue(url)
      if (path === `${api}/releases?per_page=20`) return Response.json([{ tag_name: tag, draft: false }])
      if (path === `${api}/releases/tags/${tag}`) return Response.json({ tag_name: tag, draft: false })
      if (path === `${api}/commits/tags/${tag}`) return Response.json({ sha: commit })
      if (path === `${raw}/desk.json`) return Response.json(descriptor)
      if (path === `${raw}/plugins.lock`) return new Response(lock)
      throw new Error(`Unexpected request ${path}`)
    })
    const ctx = await core(dataDir, fetcher)
    const runtime: BotRuntime = { ...fake, id: 'codex', worksInFolders: true, seatPluginCommands: true,
      status: async () => ({ ...await fake.status(), id: 'codex' }) }
    const stop = new AbortController()
    let server: Awaited<ReturnType<typeof startSeatCommandServer>> | undefined
    try {
      ctx.effect(() => ctx.runtimes.add(runtime))
      await ctx.plugin(Chats, { dataDir })
      await ctx.plugin(Work, { dataDir, builderSpacingMs: 0 })
      expect((await ctx.desks.picker()).desks).toEqual([expect.objectContaining({ id: descriptor.id, name: descriptor.name }), ...bundledCards])
      const selector = descriptor.id
      expect(await ctx.desks.chosenDesk(selector)).toMatchObject({ release: { tag, commit }, pluginsLock: lock })
      const { project } = await ctx.desks.create({ deskId: selector, version: 1, orgId: ctx.orgs.active(), atTheWindow: true,
        answers: { values: { 'project-name': 'Video', 'product-folder': folder, 'app-window': 'Fixture window' },
          seats: Object.fromEntries(descriptor.seats.map(seat => [seat.id, { create: { name: seat.name, runtime: runtime.id } }])), power: {} } })
      expect(project).toMatchObject({ goal: 'Window: Fixture window', desk: { descriptor: { release: { tag, commit }, pluginsLock: lock } } })
      const agent = (seat: string) => project.team!.find(each => each.seat === seat)!.agentId
      ctx.projects.setAccess(project.id, 'full')
      const workspace = { folder, access: 'full' as const }
      const launch = (seat: string, agentId = agent(seat)) => ctx.desks.seatTools(project.id, seat, agentId, runtime, workspace, stop.signal)
      const pending = await ctx.desks.pluginReviews(project.id, lock)
      const review = pending.plugins[0]!
      if (review.status !== 'review') throw new Error('Expected a review before detection.')
      expect(review.grants).toMatchObject([{ seat: 'editor', capabilities: ['video.trim'] }])
      expect(pending.seats).toContainEqual(expect.objectContaining({ seat: 'recorder', capability: 'video.record-window',
        reason: expect.stringContaining('No verified release') }))
      await expect(launch('editor')).rejects.toThrow('unavailable')
      const task = ctx.projects.createTask({ projectId: project.id, name: 'Record the window', prompt: '', agentId: agent('recorder') })
      ctx.work.start(task.id)
      await expect.poll(() => ctx.projects.task(task.id)).toMatchObject({ status: 'Backlog', dispatchState: 'prerequisite_wait',
        waitNotice: expect.stringContaining('video.record-window') })
      vi.stubEnv('PATH', [bin, process.env.PATH].join(':'))
      const action = { id: review.id, token: review.token, kind: 'approve' as const }
      expect((await ctx.desks.pluginReviews(project.id, lock, action)).plugins[0]?.status).toBe('ready')
      await expect(launch('writer')).resolves.toBeUndefined()
      await expect(launch('editor', agent('writer'))).resolves.toBeUndefined()
      const tools = (await launch('editor'))!
      const name = `perkos_${manifest.id}_trim`
      expect(Object.keys(tools.commands)).toEqual([name])
      await expect(tools.commands[name]!()).resolves.toBe('trim:fixture\n')
      expect(tools.skills.map(path => readFileSync(path, 'utf8'))).toEqual(['Fixture editor skill'])
      server = await startSeatCommandServer(tools)
      const mcpName = `perkos_${manifest.id}_editor`
      expect(Object.keys(tools.servers)).toEqual([mcpName])
      const mcp = async () => fetch(`${server!.url}/${mcpName}`, { method: 'POST',
        headers: { authorization: `Bearer ${server!.token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'initialize' }) })
      expect(await (await mcp()).json()).toEqual({ jsonrpc: '2.0', id: 9, result: { fixture: 'fixture' } })
      await ctx.desks.pluginReviews(project.id, lock, { ...action, kind: 'decline' })
      expect(tools.signal.aborted).toBe(true)
      expect(tools.skills.every(path => !existsSync(path))).toBe(true)
      expect((await mcp()).status).toBe(401)
      await expect(tools.commands[name]!()).rejects.toThrow()
      await expect(launch('editor')).rejects.toThrow('unavailable')
      await tools.dispose()
    } finally {
      stop.abort()
      await server?.stop()
      vi.unstubAllEnvs()
      await ctx.fiber.dispose()
    }
  })

  it('validates full descriptors, journals exclusions and uses only anonymous GET requests', async () => {
    const invalid = { ...development, id: 'invalid' }
    const fetcher = deskApi([development, invalid], id => id === invalid.id ? { ...invalid, seats: [] } : development)
    const ctx = await core(undefined, fetcher)
    const journal = vi.spyOn(ctx.log, 'write')
    try {
      expect(await ctx.desks.picker()).toEqual({ desks: [deskCard(development), ...bundledCards] })
      expect(ctx.desks.get(development.id)).toEqual(development)
      expect(() => ctx.desks.get(invalid.id)).toThrow()
      expect(journal).toHaveBeenCalledWith('warn', 'desks.rejected', { data: { id: invalid.id, reason: expect.stringContaining('seats') } })
      expect(journal).toHaveBeenCalledWith('info', 'desks.read', { data: { count: 1, from: 'api' } })
      expect(fetcher.mock.calls).toEqual(['', '/development', '/invalid'].map(path => [
        'https://api.perkos.xyz/desk-templates' + path,
        { method: 'GET', credentials: 'omit', redirect: 'error', signal: expect.any(AbortSignal) },
      ]))
    } finally {
      await ctx.fiber.dispose()
    }
  })


  it.skipIf(process.platform === 'win32')('keeps the catalogue lock with the project and checks manual tools only after window consent', async () => {
    const dataDir = catalogueFolder()
    const sdkManifest = { ...sdk.cases[0]!.manifest, settings: { env: { PLUGIN_MODE: 'required' } } }
    const sha256 = 'c'.repeat(64)
    const lock = JSON.stringify({ source: PLUGIN_CATALOGUE_SOURCE, plugins: { [sdkManifest.id]: { version: sdkManifest.version, sha256 } } })
    const fetcher: typeof fetch = async url => String(url).endsWith('/desk-templates')
      ? Response.json({ ok: true, format: 1, desks: [deskCard(development)] })
      : Response.json({ ok: true, desk: development, pluginsLock: lock })
    const ctx = await core(dataDir, fetcher)
    const host: ApiHost = { local: true, pickFolder: async () => undefined, openExternal: async () => undefined }
    const windowApi = createApi(ctx, host)
    const pairedApi = createApi(ctx, { ...host, local: false })
    const linkedApi = createApi(ctx, { ...host, local: false, peer: 'linked-window', asking: { for: { kind: 'person' }, scope: 'act' } })
    const call: Call = async <T>(name: string, ...args: unknown[]) => await windowApi.handlers[name]!(...args) as T
    const client = buildApi(call, () => () => {})
    try {
      await ctx.desks.picker()
      const { project } = await make(ctx, answers(repository()))
      expect(project.desk?.descriptor?.pluginsLock).toBe(lock)
      expect((await client.desks.get(development.id)).pluginsLock).toBe(lock)
      const cache = join(dataDir, 'plugin-cache', sdkManifest.id, sdkManifest.version, sha256)
      mkdirSync(cache, { recursive: true })
      writeFileSync(join(cache, 'plugin.json'), JSON.stringify(sdkManifest))
      const tools = join(dataDir, 'tools')
      mkdirSync(tools)
      vi.stubEnv('PATH', tools)
      const shown = await client.desks.pluginReviews(project.id, lock)
      const plugin = shown.plugins[0]!
      expect(shown.node.id).toBe(ctx.nodes.self().id)
      expect(plugin.status).toBe('review')
      if (plugin.status !== 'review') throw new Error('Expected plugin review')
      const action = { kind: 'approve' as const, id: plugin.id, token: plugin.token }
      expect(() => pairedApi.handlers['desks.pluginReviews']!(project.id, lock, action)).toThrow()
      await expect(windowApi.handlers['desks.pluginReviews']!(project.id, '{}', action)).rejects.toThrow('pinned desk lock')
      const checked = await client.desks.pluginReviews(project.id, lock, action)
      expect(checked.plugins[0]).toMatchObject({ status: 'approved', requirements: [{
        readiness: { status: 'missing', executionNodeId: shown.node.id },
      }] })
      const execute = vi.fn(async () => 'executed')
      const activate = () => ctx.desks.activatePlugin({
        projectId: project.id, lock, pin: { id: plugin.id, version: plugin.version, sha256 },
        seat: 'builder', agentId: project.team!.find(seat => seat.seat === 'builder')!.agentId,
        capability: 'example.version', execute,
      })
      await expect(activate()).rejects.toThrow('Install Example Tool')
      expect(execute).not.toHaveBeenCalled()
      const recheck = { ...action, kind: 'recheck' as const }
      writeFileSync(join(tools, 'example-tool'), '#!/perkos-test-no-such-interpreter\n', { mode: 0o700 })
      const failed = await client.desks.pluginReviews(project.id, lock, recheck)
      expect(failed.plugins[0]).toMatchObject({ status: 'approved', requirements: [{
        readiness: { status: 'unavailable', executionNodeId: shown.node.id },
      }] })
      writeFileSync(join(tools, 'example-tool'), '#!/bin/sh\nprintf "example-tool 1.3.0\\n"\n', { mode: 0o700 })
      const restored = await linkedApi.handlers['desks.pluginReviews']!(project.id, lock, recheck)
      expect(restored).toMatchObject({ node: shown.node, plugins: [{ status: 'ready', requirements: [{
        readiness: { status: 'ready', executionNodeId: shown.node.id, detectedVersion: '1.3.0' },
      }] }] })
      const active = await activate()
      expect(active.commands).toEqual(['version'])
      await expect(active.invoke('version')).resolves.toBe('executed')
      expect(execute).toHaveBeenCalledWith({ executable: 'example-tool', args: ['--version'] },
        { PLUGIN_MODE: 'required' }, expect.any(AbortSignal))

      execute.mockRejectedValueOnce(Object.assign(new Error('Tool went away'), { code: 'ENOENT' }))
      await expect(active.invoke('version')).rejects.toThrow('Recheck its tool requirements')
      expect((await client.desks.pluginReviews(project.id, lock)).plugins[0]?.status).toBe('approved')
      await expect(active.invoke('version')).rejects.toThrow('A plugin command failed')
      rmSync(join(tools, 'example-tool'))
      await client.desks.pluginReviews(project.id, lock, recheck)
      await expect(active.invoke('version')).rejects.toThrow('Install Example Tool')
      expect(execute).toHaveBeenCalledTimes(2)

      const revoked = await client.desks.pluginReviews(project.id, lock, { ...action, kind: 'decline' })
      expect(revoked.plugins[0]?.status).toBe('declined')
      await expect(active.invoke('version')).rejects.toMatchObject({ name: 'AbortError' })
      await expect(activate()).rejects.toThrow('unavailable')

      writeFileSync(join(tools, 'example-tool'), '#!/bin/sh\nprintf "example-tool 1.3.0\\n"\n', { mode: 0o700 })
      await client.desks.pluginReviews(project.id, lock, action)
      const reactivated = await activate()
      const { project: other } = await make(ctx, answers(project.folder!))
      const pending = (await client.desks.pluginReviews(other.id, lock)).plugins[0]!
      if (pending.status !== 'review') throw new Error('Expected a fresh review')
      await client.desks.pluginReviews(other.id, lock, { ...action, token: pending.token })
      const handle = await ctx.desks.activatePlugin({
        projectId: other.id, lock, pin: { id: plugin.id, version: plugin.version, sha256 },
        seat: 'builder', agentId: other.team!.find(seat => seat.seat === 'builder')!.agentId,
        capability: 'example.version', execute,
      })
      ctx.projects.remove(other.id)
      await expect(handle.invoke('version')).rejects.toMatchObject({ name: 'AbortError' })
      await expect(reactivated.invoke('version')).resolves.toBe('executed')
      expect(JSON.parse(readFileSync(join(cache, 'plugin.json'), 'utf8'))).toEqual(sdkManifest)
      ctx.projects.setDesk(project.id, { ...project.desk!, descriptor: { ...project.desk!.descriptor!,
        pluginsLock: lock.replace(sha256, 'd'.repeat(64)).replace(sdkManifest.version, '0.2.0') } }, project.team!)
      await expect(reactivated.invoke('version')).rejects.toMatchObject({ name: 'AbortError' })
    } finally {
      vi.unstubAllEnvs()
      for (const api of [windowApi, pairedApi, linkedApi]) api.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('uses the shipped snapshot and journals the failure on an offline first run', async () => {
    const ctx = await core(undefined, failedFetch)
    const journal = vi.spyOn(ctx.log, 'write')
    try {
      const snapshotCards = snapshot.desks.map(snapshotDesk => {
        const desk = readDesk(snapshotDesk)
        return { ...deskCard(desk), ...(desk.repository === undefined ? {} : { unavailable: 'Offline' }) }
      })
      expect(await ctx.desks.picker()).toEqual({ desks: [...snapshotCards, ...bundledCards], offlineSince: snapshot.readAt })
      expect(journal).toHaveBeenCalledWith('warn', 'desks.read_failed', { data: { reason: 'Offline' } })
      expect(journal).toHaveBeenCalledWith('info', 'desks.read', { data: { count: snapshot.desks.length, from: 'kept' } })
      expect((await make(ctx, answers(repository()))).project.desk?.descriptor).toEqual(development)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('replaces the first catalogue, keeps the project version, and reads the saved update after restart', async () => {
    const dataDir = catalogueFolder()
    const first = { ...development, version: development.version + 1 }
    const second = { ...first, version: first.version + 1, name: 'New Development', home: ['flow'] as Desk['home'] }
    const clock = vi.spyOn(Date, 'now')
    const readAt = Date.now()
    clock.mockReturnValue(readAt)
    const active = [first]
    const fetcher = deskApi(active)
    const ctx = await core(dataDir, fetcher)
    try {
      const legacy = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Existing project' })
      ctx.projects.setDesk(legacy.id, { id: development.id, name: development.name, version: development.version }, [])
      expect(await ctx.desks.picker()).toEqual({ desks: [deskCard(first), ...bundledCards] })
      expect(ctx.desks.forProject(ctx.projects.project(legacy.id)?.desk)).toEqual(development)
      const { project } = await make(ctx, answers(repository()))
      active[0] = second
      clock.mockReturnValue(readAt + interval - 1)
      expect(await ctx.desks.picker()).toEqual({ desks: [deskCard(first), ...bundledCards] })
      expect(fetcher).toHaveBeenCalledTimes(2)
      clock.mockReturnValue(readAt + interval)
      expect(await ctx.desks.picker()).toEqual({ desks: [deskCard(second), ...bundledCards] })
      expect(ctx.projects.project(project.id)?.desk?.descriptor).toEqual(first)
      expect(ctx.desks.get(first.id, first.version)).toEqual(first)
    } finally {
      await ctx.fiber.dispose()
      clock.mockRestore()
    }
    const now = vi.spyOn(Date, 'now').mockReturnValue(readAt + 2 * interval)
    const restarted = await core(dataDir, failedFetch)
    try {
      expect(await restarted.desks.picker()).toEqual({ desks: [deskCard(second), ...bundledCards], offlineSince: readAt + interval })
    } finally {
      await restarted.fiber.dispose()
      now.mockRestore()
    }
  })

  it('waits for Retry-After and keeps the picker usable during the retry', async () => {
    const fetcher = deskApi([development])
    const catalogueReads = () => fetcher.mock.calls.filter(([url]) => String(url) === 'https://api.perkos.xyz/desk-templates')
    fetcher.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '600' } }))
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const dataDir = catalogueFolder()
    const ctx = await core(dataDir, fetcher)
    try {
      expect((await ctx.desks.picker()).offlineSince).toBe(snapshot.readAt)
      clock.mockReturnValue(now + 599_999)
      expect((await ctx.desks.picker()).offlineSince).toBe(snapshot.readAt)
      expect(catalogueReads()).toHaveLength(1)
      const restarted = await core(dataDir, fetcher)
      try {
        expect((await restarted.desks.picker()).offlineSince).toBe(snapshot.readAt)
        expect(catalogueReads()).toHaveLength(1)
      } finally {
        await restarted.fiber.dispose()
      }
      clock.mockReturnValue(now + 600_000)
      await ctx.desks.picker()
      expect(catalogueReads()).toHaveLength(2)
      await vi.waitFor(async () => expect(await ctx.desks.picker()).toEqual({ desks: [deskCard(development), ...bundledCards] }))
    } finally {
      await ctx.fiber.dispose()
      clock.mockRestore()
    }
  })
})

describe('what Sparky is told on Home', () => {
  it('knows the desks this computer has, and that it only proposes', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'perkos-desks-home-'))
    folders.push(dataDir)
    const ctx = new Context()
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    await ctx.plugin(Chats, { dataDir })
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    await ctx.plugin(Home)
    // Before the desks are loaded, Sparky is not told how to start one.
    expect(ctx.home.sparkyBrief()).toContain('No desks are on this computer.')
    expect(ctx.home.sparkyBrief()).not.toContain('ACTION: start')
    await ctx.plugin(Desks)
    ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Cafe site' })
    const brief = ctx.home.sparkyBrief()
    expect(brief).toContain('- Cafe site: no tasks yet')
    expect(brief).toContain('Desks a new project can start from:\n- Development: Build software in a repository on this computer')
    expect(brief).toContain('You cannot open, create, move or start anything yourself. You propose it, and the person presses a button.')
    expect(brief).toContain('ACTION: open <the project\'s name>')
    expect(brief).toContain('ACTION: start <the desk\'s name> | <the project\'s name> | <the goal in one sentence>')
    await ctx.fiber.dispose()
  })
})

describe('first-use recommendation from Sparky', () => {
  it.each([
    { deskId: 'support-triage', deskName: 'Support Triage', reason: 'It turns an approved support summary into a diagnosis and a next action.',
      objective: 'Triage the synthetic report about a blank bookings panel.', criterion: 'Record the likely cause, priority and next action.' },
    { deskId: 'development', deskName: 'Development', reason: 'It builds software in a local repository.',
      objective: 'Inspect and explain the booking behavior in the synthetic checkout.', criterion: 'Identify the rule and its source in the review result.' },
    { deskId: 'operations-routine', deskName: 'Operations Routine', reason: 'It investigates an anomaly, then drafts an escalation from accepted findings.',
      objective: 'Read case-input.txt and write a research memo for the short daily export.', criterion: 'Record the evidence, impact, unknown cause and next check.' },
    { deskId: 'theme-studio', deskName: 'Theme Studio', reason: 'It makes a portable theme and checks contrast, previews and mark terms.',
      objective: 'Make a neutral, dark portable theme for our operations Desk, without a logo.',
      criterion: 'Deliver a version 2 .perkos-theme.json, board and chat previews, contrast results and the decision to leave the network header off.' },
  ])('recommends $deskName and accepts its first task with a new team', async ({ deskId, deskName, reason, objective, criterion }) => {
    const profile = catalogueFolder()
    const folder = deskId === 'development' ? testCheckout(profile) : plainFolder()
    const content = '# Booking behavior\nA valid booking has an available time and a guest name.\n'
    const operations = deskId === operationsRoutine.id
    const theme = deskId === 'theme-studio'
    const themeFiles = {
      'studio.perkos-theme.json': JSON.stringify({
        version: 2, name: 'Synthetic Studio', scheme: 'dark',
        colors: { background: '#111', surface: '#222', text: '#fff', primary: '#369',
          secondary: '#379', success: '#383', warning: '#970', danger: '#a33' },
      }),
      'board-preview.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 90"><rect width="200" height="90" fill="#111"/><rect x="12" y="12" width="80" height="40" fill="#222"/><text x="18" y="35" fill="#fff">Review</text></svg>',
      'chat-preview.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 90"><rect width="200" height="90" fill="#111"/><rect x="22" y="18" width="120" height="30" fill="#222"/><text x="27" y="39" fill="#fff">Theme ready</text></svg>',
      'review.md': 'White text on the #222 surface has contrast 15.91:1. No marks used. Network header off.',
    }
    if (operations) writeFileSync(join(folder, 'case-input.txt'), 'The daily export contained 12 of 20 rows.')
    if (deskId === 'development') {
      execFileSync('git', ['remote', 'remove', 'origin'], { cwd: folder })
      writeFileSync(join(folder, 'booking.md'), content)
      execFileSync('git', ['add', 'booking.md'], { cwd: folder })
      execFileSync('git', ['-c', 'user.name=Desk pilot fixture', '-c', 'user.email=fixture@example.test',
        'commit', '-qm', 'Create booking fixture'], { cwd: folder })
    }
    const ctx = await core(profile)
    await ctx.plugin(Chats, { dataDir: profile })
    await ctx.plugin(Home)
    await ctx.plugin(Work, { dataDir: profile, builderSpacingMs: 0 })
    await ctx.plugin(SparkyDesk, { dataDir: profile, headless: true })
    const host = { pickFolder: async () => undefined, openExternal: async () => undefined }
    const local = createApi(ctx, { ...host, local: true })
    const paired = createApi(ctx, { ...host, local: false, scope: 'view' })
    const api = buildApi(<T>(method: string, ...args: unknown[]) => Promise.resolve(local.handlers[method]!(...args)) as Promise<T>, () => () => {})
    const sparky = sparkyOf(ctx.bots.list())!
    const permitted = 'desk-pilot-ask'
    const otherRuntime = 'desk-pilot-full'
    const sentBuilds: Array<{ access: string; botId: string }> = []
    const ambiguous = operations
      ? 'I could investigate the export or triage a customer’s report. Help me choose a Desk.'
      : 'I could triage a support report or change our booking code. Help me choose a Desk.'
    const question = operations ? 'Should we start with the internal export or the customer report?' : 'Should we triage first or change the code first?'
    const declared = operations
      ? 'I need a Desk to investigate a daily export with 12 of 20 rows, write a research memo, and draft an escalation from accepted findings in a regular folder. What Desk should I choose? Recommend the existing Desk that fits and open its setup for my review without creating anything.'
      : `Start a new Desk for the first outcome we chose. ${objective}`
    const seedName = 'Synthetic desk pilot'
    const response = `${reason}\nACTION: start ${deskName} | ${seedName} | ${objective} | | seats: {}`
    const runtime: BotRuntime = {
      ...fake, id: permitted, worksInFolders: true, accessLevels: ['ask'],
      status: async () => ({ ...await fake.status(), id: permitted, label: 'Deterministic pilot', accessLevels: ['ask'] }),
      async *chat(request) {
        if (request.bot.id === sparky.id) {
          expect(request.bot.instructions).toContain('Explain why the recommended desk fits using its description above.')
          expect(request.bot.instructions).toContain('Leave the desk field blank')
          expect(request.bot.instructions).toContain('Support Triage')
          expect(request.bot.instructions).toContain('Development')
          expect(request.bot.instructions).toContain('Operations Routine: Investigate a reported operational anomaly')
          expect(request.bot.instructions).toContain('Support Triage fits an incoming customer report')
          expect(request.bot.instructions).toContain('If they ask to open its setup, use ACTION: start.')
          const said = request.messages.at(-1)?.content
          if (said === ambiguous) {
            yield { type: 'text', delta: question + '\nACTION: start | | | | seats: {}' }
            return
          }
          expect(said).toBe(declared)
          yield { type: 'text', delta: response }
          return
        }
        expect(request.workspace?.access).toBe('ask')
        expect(request.messages.at(-1)?.content).toContain(objective)
        expect(request.messages.at(-1)?.content).toContain(criterion)
        sentBuilds.push({ access: request.workspace!.access, botId: request.bot.id })
        if (deskId === 'development') expect(readFileSync(join(request.workspace!.folder, 'booking.md'), 'utf8')).toBe(content)
        if (operations) {
          expect(request.bot).toMatchObject({ name: 'Operations investigator', role: 'builder' })
          expect(readFileSync(join(request.workspace!.folder, 'case-input.txt'), 'utf8')).toContain('12 of 20 rows')
          writeFileSync(join(request.workspace!.folder, 'research.md'), '12 of 20 rows. Cause unknown. Compare the source export.')
        }
        if (theme) {
          expect(request.bot).toMatchObject({ name: 'Theme designer', role: 'builder', instructions: expect.stringContaining('one portable PerkOS theme template') })
          for (const [file, data] of Object.entries(themeFiles)) writeFileSync(join(request.workspace!.folder, file), data)
        }
        const summary = deskId === 'development' ? 'booking.md specifies an available time and a guest name.'
          : operations ? 'The research memo is ready for review.'
            : theme ? 'The portable theme, previews and contrast report are ready.' : 'The sample suggests a transient setup error. Low priority. Reproduce once before escalating.'
        yield { type: 'text', delta: summary }
      },
    }
    ctx.effect(() => ctx.runtimes.add(runtime))
    ctx.effect(() => ctx.runtimes.add({ ...fake, id: otherRuntime, accessLevels: ['full'],
      status: async () => ({ ...await fake.status(), id: otherRuntime, label: 'Full access only', accessLevels: ['full'] }) }))
    if (theme) ctx.effect(() => ctx.runtimes.add({ ...fake, id: 'ollama', accessLevels: ['ask'],
      status: async () => ({ ...await fake.status(), id: 'ollama', label: 'Text-only fixture', accessLevels: ['ask'] }) }))
    ctx.bots.update(sparky.id, { runtime: permitted })
    try {
      await ctx.runtimes.refresh()
      expect(ctx.bots.list().map(bot => bot.id)).toEqual([sparky.id])
      const send = async (words: string) => {
        const before = ctx.chats.history(sparky.id).filter(message => message.role === 'assistant').length
        await api.home.send(words)
        await vi.waitFor(() => expect(ctx.chats.history(sparky.id).filter(message => message.role === 'assistant')).toHaveLength(before + 1))
        return readAction(ctx.chats.history(sparky.id).at(-1)!.content, [], ctx.desks.list())
      }
      const undecided = await send(ambiguous)
      expect(undecided).toMatchObject({ text: question, action: { kind: 'create', deskName: '' } })
      expect(undecided.action).not.toHaveProperty('deskId')
      expect(ctx.projects.list()).toEqual([])
      const picked = await send(declared)
      expect(picked).toMatchObject({ text: reason, action: { kind: 'create', deskId, deskName, seed: { name: seedName, goal: objective } } })
      if (picked.action?.kind !== 'create' || picked.action.deskId === undefined) throw new Error('The recommendation did not identify a Desk.')
      expect(picked.action.seed.seats).toEqual({})
      expect(readAction('ACTION: open ' + deskName, [], ctx.desks.list()).action).toBeUndefined()
      expect(readAction('ACTION: start Imaginary Desk | | | | seats: {}', [], ctx.desks.list()).action).not.toHaveProperty('deskId')
      expect(ctx.projects.list()).toEqual([])

      const desk = await api.desks.get(picked.action.deskId)
      const orgId = ctx.orgs.active()
      const available = ctx.runtimes.known().filter(item => item.id === permitted || theme && item.id === 'ollama')
      const setup = withLook(desk, startState(desk, ctx.bots.list(), available, orgId, picked.action.seed), await api.desks.look(folder), true)
      const seat = firstTaskSeat(desk)!
      if (theme) {
        expect(seat?.id).toBe('designer')
        expect(setup.seats.reviewer).toMatchObject({ kind: 'new', runtime: 'ollama' })
        setup.power.review = 'person'
      }
      expect(setup.seats[seat.id]).toMatchObject({ kind: 'new', runtime: permitted })
      expect(ctx.bots.list()).toHaveLength(1)
      const answer = answersOf(desk, setup, true)
      const firstTask = { requestId: randomUUID(), name: 'First synthetic task', prompt: objective, acceptance: criterion }
      const input = { deskId: desk.id, version: desk.version, orgId, answers: answer, firstTask }
      const selected = answer.seats[seat.id]
      if (!selected || !('create' in selected)) throw new Error('The first task requires a new builder.')
      await expect(api.home.stageDeskConfirmation({ ...input, answers: { ...answer, seats: {
        ...answer.seats, [seat.id]: { create: { ...selected.create, runtime: otherRuntime } },
      } } })).rejects.toThrow(/Full access/i)
      expect(ctx.projects.list()).toEqual([])
      expect(sentBuilds).toEqual([])
      expect(() => paired.handlers['home.stageDeskConfirmation']!(input)).toThrow()
      if (operations) {
        const reviewAgent = ctx.bots.create({ name: 'Fixture reviewer', role: 'reviewer', runtime: permitted, model: '', instructions: '', orgId })
        const otherOrg = ctx.orgs.create('Elsewhere').id
        const outside = ctx.bots.create({ name: 'Outside investigator', role: 'builder', runtime: permitted, model: '', instructions: '', orgId: otherOrg })
        const invalidSeats = [[reviewAgent.id, 'can build tasks'], [sparky.id, 'can build tasks'], [outside.id, 'another business']] as const
        for (const [agentId, reason] of invalidSeats) {
          await expect(api.home.stageDeskConfirmation({ ...input, answers: { ...answer,
            seats: { ...answer.seats, [seat.id]: { agentId } },
          } })).rejects.toThrow(reason)
        }
        await expect(api.home.stageDeskConfirmation({ ...input, answers: { ...answer,
          values: { ...answer.values, folder: testCheckout(profile) },
        } })).rejects.toThrow('Operations folder outside a Git repository')
        await expect(api.home.stageDeskConfirmation({ ...input, answers: { ...answer,
          power: { ...answer.power, 'project.review': 'reviewer' },
        } })).rejects.toThrow('Review the first Operations task yourself.')
        expect(ctx.projects.list()).toEqual([])
      }

      if (theme) {
        await expect(api.home.stageDeskConfirmation({ ...input, answers: { ...answer, seats: {
          ...answer.seats, designer: { create: { ...selected.create, runtime: 'ollama' } },
        } } })).rejects.toThrow('Choose a runtime that can work in the Theme Studio folder.')
        const other = ctx.bots.create({ name: 'Fixture analyst', role: 'analyst', runtime: permitted, model: '', instructions: '', orgId })
        for (const agentId of [sparky.id, other.id]) {
          await expect(api.home.stageDeskConfirmation({ ...input, answers: { ...answer, seats: {
            ...answer.seats, designer: { agentId },
          } } })).rejects.toThrow('Choose a builder')
        }
        expect(ctx.projects.list()).toEqual([])
        expect(sentBuilds).toEqual([])
      }

      await api.home.stageDeskConfirmation(input)
      const card = ctx.sparkyDesk.chatHistory(sparky.id, true).at(-1)!
      expect(card.card).toMatchObject({ kind: 'proposal', deskSetup: true, buttonOnly: true,
        rows: expect.arrayContaining([
          { label: 'First task · First synthetic task', details: expect.arrayContaining([objective, 'Acceptance criteria: ' + criterion]) },
          { label: 'What the team may do', details: expect.arrayContaining(['Access: Ask first']) },
        ]),
      })
      expect(ctx.projects.list()).toEqual([])
      expect(sentBuilds).toEqual([])
      if (card.id === undefined) throw new Error('The confirmation did not identify its proposal.')
      const outcome = await api.home.decideProposal(card.id, true, 'button') as DeskSetupOutcome
      const task = ctx.projects.task(outcome.taskId, outcome.projectId)!
      expect(task).toMatchObject({ status: 'Backlog', dispatchState: 'held', prompt: objective, acceptance: criterion })
      const project = ctx.projects.project(outcome.projectId)!
      expect(project.desk).toMatchObject({ id: deskId, version: desk.version })
      if (operations) {
        expect(project).toMatchObject({ review: 'person', team: [
          { seat: 'investigate', agentId: task.agentId, role: 'builder' }, { seat: 'escalate', role: 'builder' },
        ] })
      }
      if (theme) expect(project).toMatchObject({ review: 'person', team: [
        { seat: 'designer', agentId: task.agentId, role: 'builder' }, { seat: 'reviewer', role: 'reviewer' },
      ] })
      expect(ctx.bots.list().find(bot => bot.id === task.agentId)?.id).not.toBe(sparky.id)
      expect(sentBuilds).toEqual([])
      expect(() => paired.handlers['tasks.start']!(task.id)).toThrow()
      if (theme) await api.tasks.update(task.id, { files: Object.keys(themeFiles) })

      await api.tasks.start(task.id)
      await vi.waitFor(() => {
        const current = ctx.projects.task(task.id)
        expect(current?.status, current?.error ?? current?.waitNotice).toBe('Review')
      }, { timeout: 10_000 })
      expect(sentBuilds).toEqual([{ access: 'ask', botId: task.agentId }])
      const delivery = ctx.projects.task(task.id)!
      if (deskId === 'development') {
        expect(delivery.result).toContain('booking.md specifies an available time and a guest name.')
        expect(delivery.worktree).toBeDefined()
        expect(realpathSync(delivery.worktree!)).not.toBe(realpathSync(folder))
        expect([delivery.pushRepo, delivery.pr]).toEqual([undefined, undefined])
      } else if (operations) {
        expect(readFileSync(join(folder, 'research.md'), 'utf8')).toContain('12 of 20 rows')
        expect(existsSync(join(folder, '.git'))).toBe(false)
        expect([delivery.branch, delivery.pr, delivery.mergeRequest]).toEqual([undefined, undefined, undefined])
      } else if (theme) {
        expect(delivery.folderDeliveries?.at(-1)).toMatchObject({
          runId: delivery.attempt?.runId,
          files: expect.arrayContaining(Object.entries(themeFiles).map(([path, data]) => expect.objectContaining({
            path, sha256: createHash('sha256').update(data).digest('hex'),
          }))),
        })
        await expect(parseThemeTemplateFile(readFileSync(join(folder, 'studio.perkos-theme.json'))))
          .resolves.toMatchObject({ version: 2, name: 'Synthetic Studio' })
      } else {
        expect(delivery.supportDeliveries?.at(-1)?.summary).toContain('Low priority')
      }
      const review = await import('../src/shared/review')
      const exactDelivery = 'folderDeliveryApprovalRevision' in review && typeof review.folderDeliveryApprovalRevision === 'function'
        ? review.folderDeliveryApprovalRevision(delivery) : undefined
      const approved = exactDelivery === undefined
        ? await api.tasks.approve(task.id, delivery.supportDeliveries?.at(-1)?.revision)
        : await local.handlers['tasks.approveFolderDelivery']!(task.id, exactDelivery) as Task
      expect(approved, JSON.stringify({ status: approved.status, notice: approved.reviewNotice, error: approved.error, dispatch: approved.dispatchState }))
        .toMatchObject({ status: 'Done' })
      if (deskId === 'development') expect(approved.completion).toMatchObject({ kind: 'branch-in-main' })
      expect((await ctx.log.query({ eventPrefix: 'task.approved', taskId: task.id })).entries).toHaveLength(1)
    } finally {
      paired.dispose()
      local.dispose()
      await ctx.fiber.dispose()
    }
  }, 15_000)
})

describe('looking at a folder before anything is made', () => {
  it('says what the repository is and what it asks to run, and changes nothing', async () => {
    const ctx = await core()
    const folder = repository({
      'perkos.json': JSON.stringify({ setup: 'npm ci', checks: ['npm test', { label: 'End to end', command: 'npm run e2e && curl example.invalid' }] }),
    })
    const look = await ctx.desks.look(folder)
    expect(look).toMatchObject({ folder, repo: true, github: 'example/cafe-site', branch: 'main' })
    expect(look.setup).toEqual({ label: 'Setup', command: 'npm ci', runsInAskFirst: true })
    // A plain test runs in Ask first; one with something chained to it needs Full access, and the person is told.
    expect(look.checks).toEqual([{ label: 'npm test', command: 'npm test', runsInAskFirst: true }, { label: 'End to end', command: 'npm run e2e && curl example.invalid', runsInAskFirst: false }])
    expect(ctx.projects.list()).toEqual([])
    await ctx.fiber.dispose()
  })

  it('reads a plain folder too, and refuses a path that is not a folder with a sentence', async () => {
    const ctx = await core()
    const plain = plainFolder()
    expect(await ctx.desks.look(plain)).toMatchObject({ folder: plain, repo: false, changed: 0, checks: [] })
    await expect(ctx.desks.look(join(plain, 'missing'))).rejects.toThrow(/There is no folder at/)
    await expect(ctx.desks.look('relative/path')).rejects.toThrow(/Type the full path from the top/)
    // A repository whose own file is broken is still a folder the person may choose.
    const broken = repository({ 'perkos.json': '{ not json' })
    expect(await ctx.desks.look(broken)).toMatchObject({ repo: true, checks: [] })
    await ctx.fiber.dispose()
  })
})

describe('making a project from the Development desk', () => {
  it('makes the project, its folder and its team, and leaves what the team may do as a project made by hand has it', async () => {
    const ctx = await core()
    const folder = repository()
    const before = ctx.bots.list().length
    const { project, agents } = await make(ctx, answers(folder))
    expect(project).toMatchObject({ name: 'Cafe site', goal: 'Guests can book a table.', folder, orgId: ctx.orgs.active() })
    // Nothing the person did not choose: today's values.
    expect(project.access ?? 'ask').toBe('ask')
    expect(project.autoRun).toBeUndefined()
    expect(project.allow).toBeUndefined()
    expect(project.merger).toBeUndefined()
    expect(project.mergeAfterApproval).toBe(false)
    expect(project.selfRepair).toBeUndefined()
    expect(project.review).toBe('reviewer')
    // The team: the role comes from the seat, never from the answer.
    expect(agents.map(bot => [bot.name, bot.role, bot.runtime, bot.orgId])).toEqual([['Builder', 'builder', 'fake', project.orgId], ['Reviewer', 'reviewer', 'fake', project.orgId]])
    expect(ctx.bots.list()).toHaveLength(before + 2)
    // The project remembers its desk and who sits where; the empty seat is not in it.
    expect(project.desk).toEqual({ id: 'development', version: 1, name: 'Development', descriptor: ctx.desks.get('development') })
    expect(project.team?.map(seat => [seat.seat, seat.role, seat.agentName])).toEqual([['builder', 'builder', 'Builder'], ['reviewer', 'reviewer', 'Reviewer']])
    expect(project.team?.every(seat => seat.nodeId === ctx.nodes.self().id)).toBe(true)
    expect(ctx.projects.project(project.id)?.desk?.id).toBe('development')
    await ctx.fiber.dispose()
  })

  it('writes what the person chose for the team, and nothing more', async () => {
    const ctx = await core()
    const folder = repository()
    const { project } = await make(ctx, answers(folder, {
      power: { 'project.access': 'full', 'project.allow': ['npm run e2e'], 'project.review': 'person', 'project.merger': { seat: 'reviewer' }, 'project.mergeAfterApproval': true, 'project.selfRepair': false, 'project.autoRun': true },
    }))
    expect(project).toMatchObject({ access: 'full', allow: ['npm run e2e'], review: 'person', mergeAfterApproval: true, selfRepair: false, autoRun: true })
    const reviewer = ctx.bots.list().find(bot => bot.name === 'Reviewer')
    expect(project.merger).toMatchObject({ nodeId: ctx.nodes.self().id, agentId: reviewer?.id })
    expect(project.merger?.name).toMatch(/^Reviewer on /)
    await ctx.fiber.dispose()
  })

  it('seats agents that already exist, of this business or of none, and never one of another business', async () => {
    const ctx = await core()
    const folder = repository()
    const mine = ctx.bots.create({ name: 'Ada', role: 'researcher', runtime: 'fake', model: '', instructions: 'Mine.' })
    const sparky = ctx.bots.list().find(bot => bot.name === 'Sparky')
    const home = ctx.orgs.active()
    const other = ctx.orgs.create('Another business')
    // Making a business opens it; the project goes into the first one.
    ctx.orgs.setActive(home)
    const theirs = ctx.bots.create({ name: 'Bo', role: 'builder', orgId: other.id, runtime: 'fake', model: '', instructions: '' })
    const before = ctx.bots.list().length

    await expect(make(ctx, answers(folder, { seats: { builder: { agentId: theirs.id } } }))).rejects.toThrow('Bo works for another business.')
    await expect(make(ctx, answers(folder, { seats: { builder: { agentId: 'gone' } } }))).rejects.toThrow('Builder: that agent no longer exists.')
    untouched(ctx, before)

    const { project, agents } = await make(ctx, answers(folder, { seats: { builder: { agentId: mine.id }, ...(sparky === undefined ? {} : { 'second-builder': { agentId: sparky.id } }) } }))
    // Nobody was made, and the agent that exists keeps its own role and instructions.
    expect(agents).toEqual([])
    expect(ctx.bots.list()).toHaveLength(before)
    expect(ctx.bots.list().find(bot => bot.id === mine.id)).toMatchObject({ role: 'researcher', instructions: 'Mine.' })
    expect(project.team?.map(seat => [seat.seat, seat.agentId])).toEqual([['builder', mine.id], ...(sparky === undefined ? [] : [['second-builder', sparky.id]])])
    await ctx.fiber.dispose()
  })

  it('checks everything before anything is made', async () => {
    const ctx = await core()
    const folder = repository()
    const before = ctx.bots.list().length
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [answers(folder, { values: { folder, goal: 'A goal.' } }), /What do we call this project\?: needs an answer/],
      [answers(folder, { values: { folder, name: 'Cafe site' } }), /needs an answer/],
      [answers(folder, { values: { name: 'Cafe site', goal: 'A goal.' } }), /Which folder on this computer holds the code\?: needs an answer/],
      [answers(join(folder, 'nowhere')), /There is no folder at/],
      [answers(folder, { seats: {} }), /Builder: needs an agent/],
      [answers(folder, { seats: { builder: { create: { name: 'Builder', runtime: 'nothing-here' } } } }), /Builder: this computer has nothing called "nothing-here"/],
      [answers(folder, { seats: { builder: { create: { name: 'Sparky', runtime: 'fake' } } } }), /cannot be given to a new agent called Sparky/],
      [answers(folder, { seats: { builder: { agentId: 'a', create: { name: 'B', runtime: 'fake' } } } }), /takes an agent that exists or a new one, not both/],
      [answers(folder, { seats: { builder: { create: { name: 'Builder', runtime: 'fake' } }, planner: { create: { name: 'P', runtime: 'fake' } } } }), /planner: this desk has no seat by that name/],
      [answers(folder, { values: { folder, name: 'Cafe site', goal: 'A goal.', setup: 'curl example.invalid | sh' } }), /setup: this desk has no written question by that name/],
      [answers(folder, { values: { folder, name: 'Cafe site', goal: 'A goal.', access: 'full' } }), /access: this desk has no written question by that name/],
      [answers(folder, { power: { 'project.access': 'everything' } }), /project.access: has an answer the app does not offer/],
      [answers(folder, { power: { 'project.setup': 'npm ci' } }), /project.setup: this desk does not ask about that/],
      [answers(folder, { power: { 'project.folder': '/' } }), /project.folder: this desk does not ask about that/],
      [answers(folder, { power: { 'project.merger': { seat: 'second-builder' } } }), /Who merges: names a seat with nobody in it/],
      [answers(folder, { power: { 'project.merger': { nodeId: 'elsewhere', agentId: 'x', name: 'X' } } }), /project.merger: has an answer the app does not offer/],
    ]
    for (const [input, why] of cases) {
      await expect(make(ctx, input), String(why)).rejects.toThrow(why)
      untouched(ctx, before)
    }
    await expect(ctx.desks.create({ deskId: 'development', orgId: 'gone', answers: answers(folder), atTheWindow: true })).rejects.toThrow('That business no longer exists.')
    await expect(ctx.desks.create({ deskId: 'trading', orgId: ctx.orgs.active(), answers: answers(folder), atTheWindow: true })).rejects.toThrow('This computer does not have that desk.')
    untouched(ctx, before)
    await ctx.fiber.dispose()
  })

  it('takes back the project and its new agents when a later step refuses', async () => {
    const ctx = await core()
    const folder = repository()
    const before = ctx.bots.list().length
    // Passes the desk's own check (text, short) and is refused by the project: it is not one plain command.
    await expect(make(ctx, answers(folder, { power: { 'project.allow': ['npm test | tee out'] } }))).rejects.toThrow(/is not one plain command/)
    untouched(ctx, before)
    await ctx.fiber.dispose()
  })

  it('decides who is at the computer itself from the caller, never from what the caller sends', async () => {
    const ctx = await core()
    const folder = repository()
    const before = ctx.bots.list().length
    const away: ApiHost = { local: false, pickFolder: async () => { throw new Error('Choose a folder on the computer itself.') }, openExternal: async () => undefined }
    const input = (more: Record<string, unknown> = {}) => ({ deskId: 'development', orgId: ctx.orgs.active(), answers: answers(folder, { power: { 'project.merger': { seat: 'reviewer' } } }), ...more })
    // A linked computer may make a project from a desk, but not choose who merges; a paired phone or browser may not
    // make one at all. Saying "I am at the window" in the call changes nothing for either.
    for (const [host, refusal] of [[{ ...away, peer: 'linked-node' }, AT_THE_COMPUTER], [away, 'on the computer itself']] as Array<[ApiHost, string]>) {
      const create = createApi(ctx, host).handlers['desks.create']!
      await expect(Promise.resolve().then(() => create(input()))).rejects.toThrow(refusal)
      await expect(Promise.resolve().then(() => create(input({ atTheWindow: true })))).rejects.toThrow(refusal)
      untouched(ctx, before)
    }
    // The window itself may choose who merges.
    const here = createApi(ctx, { ...away, local: true, pickFolder: async () => folder }).handlers['desks.create']!
    const made = await here(input()) as { project: { merger?: { name: string } } }
    expect(made.project.merger?.name).toContain('Reviewer')
    await ctx.fiber.dispose()
  })

  it('copies a desk theme into the saved project', async () => {
    const ctx = await core()
    try {
      const theme = { name: 'Cafe', scheme: 'dark', version: 1, tokens: { '--bg-rgb': '#23160e' } }
      const descriptor = readDesk({ ...ctx.desks.get('development'), theme })
      vi.spyOn(ctx.desks, 'get').mockReturnValue(descriptor)
      const { project } = await make(ctx, answers(repository()))
      expect(project.theme).toEqual(theme)
      expect(ctx.projects.project(project.id)?.theme).toEqual(theme)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('tells the window which desk a project came from as soon as it is made', async () => {
    const ctx = await core()
    const heard: Array<{ desk?: { id: string }; team?: unknown[] }> = []
    ctx.on('projects/changed', list => { heard.push(...list.filter(each => each.desk !== undefined)) })
    const { project } = await make(ctx, answers(repository()))
    expect(project.theme).toBeUndefined()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(heard.at(-1)).toMatchObject({ id: project.id, desk: { id: 'development' } })
    expect(heard.at(-1)?.team).toHaveLength(2)
    await ctx.fiber.dispose()
  })

  it('leaves who merges, merging after approval and stuck work to the person at the computer itself', async () => {
    const ctx = await core()
    const folder = repository()
    const before = ctx.bots.list().length
    for (const power of [{ 'project.merger': { seat: 'reviewer' } }, { 'project.mergeAfterApproval': true }, { 'project.selfRepair': false }]) {
      await expect(make(ctx, answers(folder, { power }), false)).rejects.toThrow(AT_THE_COMPUTER)
      untouched(ctx, before)
    }
    // The values a project has anyway are not a choice: a linked computer may send them.
    const { project } = await make(ctx, answers(folder, { power: { 'project.merger': null, 'project.mergeAfterApproval': false, 'project.selfRepair': true, 'project.access': 'full' } }), false)
    expect(project).toMatchObject({ access: 'full', mergeAfterApproval: false })
    expect(project.merger).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('works in a folder that is not a repository, with one builder and the person reviewing', async () => {
    const ctx = await core()
    const plain = plainFolder()
    mkdirSync(join(plain, 'notes'))
    const { project, agents } = await make(ctx, { values: { folder: plain, name: 'Notes', goal: 'Tidy notes.' }, seats: { builder: { create: { name: 'Builder', runtime: 'fake', model: 'm', instructions: 'Small steps.', dailyTokens: 5000 } } }, power: { 'project.review': 'person' } })
    expect(project).toMatchObject({ folder: plain, review: 'person' })
    expect(agents).toHaveLength(1)
    expect(agents[0]).toMatchObject({ role: 'builder', model: 'm', instructions: 'Small steps.', dailyTokens: 5000 })
    expect(project.team).toHaveLength(1)
    await ctx.fiber.dispose()
  })
})

describe('custom board creation', () => {
  function customDesk(ctx: Context): Desk {
    const original = ctx.desks.get('development')
    return readDesk({
      ...original, format: DESK_COLUMNS_FORMAT,
      seats: original.seats.map(seat => seat.id === 'reviewer' ? { ...seat, optional: false } : seat),
      columns: [
        { id: 'make', label: 'Make', kind: 'build', seat: 'builder' },
        { id: 'inspect', label: 'Inspect', kind: 'review', seat: 'reviewer' },
        { id: 'accept', label: 'Accept', kind: 'approve' },
        { id: 'complete', label: 'Complete', kind: 'done' },
      ],
    })
  }

  it('activates the saved columns and seat bindings across reloads', async () => {
    const dataDir = catalogueFolder()
    const ctx = await core(dataDir)
    let id: string
    let desk: Desk
    try {
      desk = customDesk(ctx)
      vi.spyOn(ctx.desks, 'get').mockReturnValue(desk)
      const { project, agents } = await make(ctx, answers(repository()))
      id = project.id
      expect(project).toMatchObject({ boardColumns: desk.columns, team: [
        { seat: 'builder', agentId: agents[0]!.id, nodeId: ctx.nodes.self().id },
        { seat: 'reviewer', agentId: agents[1]!.id, nodeId: ctx.nodes.self().id },
      ] })
      expect(() => ctx.projects.adopt({ id, name: project.name })).toThrow(/local project/)
      expect(() => ctx.projects.setReview(id, 'person')).toThrow(/assigned reviewer/)
      expect(() => ctx.projects.setMergeAfterApproval(id, true)).toThrow(/person to accept/)
    } finally {
      await ctx.fiber.dispose()
    }

    const reloaded = await core(dataDir)
    try {
      expect(reloaded.desks.get('development').columns).toBeUndefined()
      expect(reloaded.projects.project(id)?.desk?.descriptor).toEqual(desk)
      expect(reloaded.projects.boardColumns(id)).toEqual(desk.columns)
      expect(reloaded.projects.isLocalOnly(id)).toBe(true)
    } finally {
      await reloaded.fiber.dispose()
    }
  })

  it('rejects remote creation, incompatible answers and invalid owner identities', async () => {
    const ctx = await core()
    try {
      vi.spyOn(ctx.desks, 'get').mockReturnValue(customDesk(ctx))
      const desk = ctx.desks.get('development')
      const shared = ctx.projects.adopt({ id: 'shared', name: 'Shared' })
      expect(() => ctx.projects.setDesk(shared.id, { ...desk, descriptor: desk }, [])).toThrow(/new local project/)
      ctx.projects.remove(shared.id)
      const folder = repository()
      await expect(make(ctx, answers(folder), false)).rejects.toThrow(/on this computer/)
      for (const power of [{ 'project.review': 'person' }, { 'project.mergeAfterApproval': true }]) {
        await expect(make(ctx, answers(folder, { power }))).rejects.toThrow(/assigned reviewer/)
      }
      const existing = ctx.bots.create({ name: 'Existing Reviewer', role: 'reviewer', runtime: 'fake', model: '', instructions: '' })
      await expect(make(ctx, answers(folder, { seats: {
        builder: { agentId: existing.id }, reviewer: { agentId: existing.id },
      } }))).rejects.toThrow(/same agent in two seats/)
      const builder = ctx.bots.create({ name: 'Existing Builder', role: 'builder', runtime: 'fake', model: '', instructions: '' })
      const before = ctx.bots.list().length
      await expect(make(ctx, answers(folder, { seats: {
        builder: { create: { name: 'Temporary Builder', runtime: 'fake' } }, reviewer: { agentId: builder.id },
      } }))).rejects.toThrow(/valid local agent/)
      untouched(ctx, before)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

it('prepares one held first task from the single required builder of a local Desk import', async () => {
  const profile = catalogueFolder()
  const file = join(profile, 'inbox-response.desk.json')
  writeFileSync(file, JSON.stringify({
    ...supportTriage, id: 'inbox-response', name: 'Inbox Response',
    steps: [...supportTriage.steps, { id: 'access', title: 'Access', questions: [{ id: 'choose-access', kind: 'power', asks: 'project.access' }] }],
  }))
  const ctx = await core(profile)
  const api = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => {}, pickDesk: async () => file })
  try {
    ctx.effect(() => ctx.runtimes.add({ ...fake, id: 'imported-tools', worksInFolders: true, accessLevels: ['ask', 'full'] }))
    const previewId = await api.handlers['desks.importFile']!()
    const wrongRole = ctx.bots.create({ name: 'Researcher', role: 'researcher', runtime: 'imported-tools', model: '', instructions: '' })
    const firstTask = { requestId: randomUUID(), name: 'Write the intake note', prompt: 'Write the next action.', acceptance: 'Cite the triage summary.' }
    const folder = plainFolder()
    const input = {
      deskId: previewId, version: 1, orgId: ctx.orgs.active(), firstTask,
      answers: { values: { name: 'Receiving Inbox', folder }, seats: { triage: { create: { name: 'Intake builder', runtime: 'imported-tools' } } }, power: {} },
    }
    const create = api.handlers['desks.create']!
    await expect(create({ ...input, answers: { ...input.answers, seats: { triage: { agentId: wrongRole.id } } } }))
      .rejects.toThrow(/choose a builder/i)
    await expect(create({ ...input, answers: { ...input.answers, seats: { triage: { create: { name: 'Text only', runtime: 'fake' } } } } }))
      .rejects.toThrow(/work in the imported Desk/i)
    expect(ctx.projects.list()).toEqual([])
    const made = await create(input) as Awaited<ReturnType<Context['desks']['create']>>
    expect(made.project).toMatchObject({ folder, desk: { id: 'inbox-response' } })
    expect(made.project.access ?? 'ask').toBe('ask')
    expect(made.project.review).toBe('person')
    expect(made.firstTask).toMatchObject({ status: 'Backlog', dispatchState: 'held', agentId: made.agents[0]!.id })
    expect(made.firstTask?.attempt).toBeUndefined()
    const replay = await create(input) as Awaited<ReturnType<Context['desks']['create']>>
    expect(replay.firstTask?.id).toBe(made.firstTask?.id)
    expect(ctx.projects.board(made.project.id)).toHaveLength(1)
    await expect(create({ ...input, firstTask: { ...firstTask, acceptance: 'Changed.' } })).rejects.toThrow(/answers changed/i)
    expect(ctx.projects.list()).toHaveLength(1)

    const git = repository()
    const explicit = await create({
      ...input, firstTask: { ...firstTask, requestId: randomUUID() },
      answers: {
        ...input.answers, values: { name: 'Repository Inbox', folder: git }, power: { 'project.access': 'full' },
      },
    }) as Awaited<ReturnType<Context['desks']['create']>>
    expect(explicit.project).toMatchObject({ folder: git, access: 'full', review: 'person' })
    expect(explicit.firstTask).toMatchObject({ status: 'Backlog', dispatchState: 'held' })
    expect(explicit.firstTask?.attempt).toBeUndefined()
    expect(ctx.projects.board(explicit.project.id)).toHaveLength(1)
  } finally {
    api.dispose()
    await ctx.fiber.dispose()
  }
})

it('previews a portable Support Desk privately and preserves its no-Git guard on creation', async () => {
  const dir = catalogueFolder()
  const file = join(dir, 'support.desk.json')
  writeFileSync(file, JSON.stringify({ ...supportTriage, version: 7, description: 'Imported support queue' }))
  const ctx = await core(dir)
  try {
    const pickDesk = vi.fn(async () => file)
    const host = { pickFolder: async () => undefined, openExternal: async () => {}, pickDesk }
    const local = createApi(ctx, { ...host, local: true }).handlers
    const linked = createApi(ctx, { ...host, local: false }).handlers
    expect(() => linked['desks.importFile']!()).toThrow(NOT_FROM_A_DEVICE)
    expect(pickDesk).not.toHaveBeenCalled()
    const id = await local['desks.importFile']!()
    expect(await local['desks.get']!(id)).toMatchObject({ id: supportTriage.id, version: 7, description: 'Imported support queue' })
    expect(ctx.desks.list().find(desk => desk.id === supportTriage.id)?.version).toBe(1)
    await expect(linked['desks.get']!(id)).rejects.toThrow(NOT_FROM_A_DEVICE)
    expect(ctx.projects.list()).toEqual([])
    const input = (folder: string) => ({ deskId: id, orgId: ctx.orgs.active(), version: 7,
      answers: { values: { folder, name: 'Imported Support' }, seats: { triage: { create: { name: 'Triage', runtime: 'fake', instructions: 'Triage the request.' } } }, power: {} } })
    const plain = input(plainFolder())
    expect(() => linked['desks.create']!(plain)).toThrow(NOT_FROM_A_DEVICE)
    await expect(local['desks.create']!(input(repository()))).rejects.toThrow('Choose a support folder outside a Git repository.')
    expect(ctx.projects.list()).toEqual([])
    await expect(local['desks.create']!(plain)).resolves.toMatchObject({
      project: { name: 'Imported Support', desk: { id: supportTriage.id, version: 7, descriptor: { description: 'Imported support queue' } } },
      agents: [{ name: 'Triage', instructions: 'Triage the request.' }],
    })
  } finally {
    await ctx.fiber.dispose()
  }
})

it('runs both seats of the portable Operations Desk through human Review in a folder without Git', async () => {
  const profile = catalogueFolder()
  const folder = plainFolder()
  const imported = join(profile, 'operations-routine.json')
  writeFileSync(imported, JSON.stringify(operationsRoutine))
  const ctx = await core(profile)
  const local = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => {}, pickDesk: async () => imported })
  try {
    const builds: string[] = []
    const researchPath = 'research.md'
    const escalationPath = 'escalation.md'
    const evidence = 'Daily export produced 12 of 20 expected rows.\n'
    const research = '# Export findings\nEvidence: case-input.txt. Eight rows are missing. Cause unknown. Next check: compare the export source rows.\n'
    const escalation = '# Escalation draft\nImpact: eight rows. Evidence: research.md. Urgency: review today. Owner: reconciliation team. Decision: authorize a rerun after checking the source.\n'
    writeFileSync(join(folder, 'case-input.txt'), evidence)
    ctx.effect(() => ctx.runtimes.add({
      ...fake, id: 'operations-fixture', worksInFolders: true,
      status: async () => ({ ...await fake.status(), id: 'operations-fixture' }),
      async *chat(request) {
        const { bot, workspace } = request
        expect(workspace?.folder).toBe(folder)
        expect(workspace?.access).toBe('ask')
        builds.push(bot.name)
        if (bot.name === 'Operations investigator') {
          expect(bot.instructions).toContain('research memo')
          expect(readFileSync(join(folder, 'case-input.txt'), 'utf8')).toBe(evidence)
          writeFileSync(join(folder, researchPath), research)
          yield { type: 'text', delta: 'Research memo ready for review.' }
        } else {
          expect(bot.name).toBe('Escalation writer')
          expect(bot.instructions).toContain('accepted research memo')
          expect(readFileSync(join(folder, researchPath), 'utf8')).toBe(research)
          writeFileSync(join(folder, escalationPath), escalation)
          yield { type: 'text', delta: 'Escalation draft ready for review.' }
        }
      },
    }))
    await ctx.plugin(Chats, { dataDir: profile })
    await ctx.plugin(Work, { dataDir: profile, builderSpacingMs: 0 })
    await ctx.runtimes.refresh('operations-fixture')

    const preview = await local.handlers['desks.importFile']!() as string
    const desk = await local.handlers['desks.get']!(preview) as Desk
    expect(desk).toMatchObject({ id: operationsRoutine.id, name: 'Operations Routine' })
    expect(ctx.projects.list()).toEqual([])
    const seats = Object.fromEntries(desk.seats.map(seat => [seat.id, {
      create: { name: seat.name, runtime: 'operations-fixture', instructions: seat.instructions },
    }]))
    const { project, agents } = await local.handlers['desks.create']!({
      deskId: preview, version: desk.version, orgId: ctx.orgs.active(),
      answers: { values: { folder, name: desk.name }, seats, power: { 'project.review': 'person', 'project.autoRun': false } },
    }) as Awaited<ReturnType<Context['desks']['create']>>
    expect(project).toMatchObject({ folder, review: 'person', team: [{ seat: 'investigate' }, { seat: 'escalate' }] })
    expect(project.autoRun).not.toBe(true)
    expect(ctx.projects.readyFolder(project.id)).toEqual({ path: folder })
    const [investigator, writer] = agents
    const makeTask = (value: Partial<Task>) => local.handlers['tasks.create']!({
      projectId: project.id, ownerNode: ctx.nodes.self().id, ...value,
    }) as Promise<Task>
    const analysis = await makeTask({ name: 'Investigate a short export', agentId: investigator!.id,
      prompt: 'Read case-input.txt and write research.md.', acceptance: 'Evidence reference, impact, unknown cause and a next check.', files: [researchPath] })
    const draft = await makeTask({ name: 'Draft the export escalation', agentId: writer!.id, parents: [analysis.id],
      prompt: 'Read the accepted research.md and write escalation.md.', acceptance: 'Impact, evidence, urgency, suggested owner and decision.', files: [escalationPath] })

    expect([analysis.status, draft.status]).toEqual(['Backlog', 'Backlog'])
    expect(draft.parents).toEqual([analysis.id])
    expect(builds).toEqual([])
    await local.handlers['tasks.start']!(analysis.id)
    await vi.waitFor(() => expect(ctx.projects.task(analysis.id)).toMatchObject({ status: 'Review' }))
    expect(ctx.projects.task(draft.id)).toMatchObject({ status: 'Backlog' })
    expect(existsSync(join(folder, escalationPath))).toBe(false)

    const verify = (taskId: string, path: string, content: string, agentId: string) => {
      const task = ctx.projects.task(taskId)!
      expect(task).toMatchObject({ status: 'Review', attempt: { agentId }, folderDeliveries: [{
        runId: task.attempt?.runId, attempt: 1, files: [{
          path, size: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex'),
        }],
      }] })
      return task.folderDeliveries
    }
    const review = await import('../src/shared/review')
    const approve = (taskId: string) => {
      const approveDelivery = local.handlers['tasks.approveFolderDelivery']
      if (approveDelivery === undefined) return local.handlers['tasks.approve']!(taskId)
      const deliveryRevision = 'folderDeliveryApprovalRevision' in review && typeof review.folderDeliveryApprovalRevision === 'function'
        ? review.folderDeliveryApprovalRevision(ctx.projects.task(taskId)) : undefined
      expect(deliveryRevision).toEqual(expect.any(String))
      return approveDelivery(taskId, deliveryRevision)
    }
    const researchReceipt = verify(analysis.id, researchPath, research, investigator!.id)
    await expect(approve(analysis.id)).resolves.toMatchObject({ status: 'Done', folderDeliveries: researchReceipt })
    expect(ctx.projects.task(draft.id)).toMatchObject({ status: 'Backlog' })
    await local.handlers['tasks.start']!(draft.id)
    await vi.waitFor(() => expect(ctx.projects.task(draft.id)).toMatchObject({ status: 'Review' }))
    const escalationReceipt = verify(draft.id, escalationPath, escalation, writer!.id)
    await expect(approve(draft.id)).resolves.toMatchObject({ status: 'Done', folderDeliveries: escalationReceipt })
    expect(builds).toEqual(['Operations investigator', 'Escalation writer'])
    expect(readFileSync(join(folder, escalationPath), 'utf8')).toBe(escalation)
    expect(existsSync(join(folder, '.git'))).toBe(false)
    for (const task of [ctx.projects.task(analysis.id), ctx.projects.task(draft.id)]) {
      expect([task?.branch, task?.worktree, task?.pr, task?.mergeRequest]).toEqual([undefined, undefined, undefined, undefined])
    }
  } finally {
    local.dispose()
    await ctx.fiber.dispose()
  }
})

it('refuses oversized or repository-backed files before adding an import preview', async () => {
  const dir = catalogueFolder()
  const file = join(dir, 'invalid.desk.json')
  const ctx = await core(dir)
  try {
    writeFileSync(file, Buffer.alloc(256 * 1024 + 1))
    await expect(ctx.desks.importFile(file)).rejects.toThrow('256 KiB')
    writeFileSync(file, JSON.stringify({ ...supportTriage, repository: 'https://github.com/PerkOS-xyz/PerkOS-Desk-Template', release: 'v1.0.0' }))
    await expect(ctx.desks.importFile(file)).rejects.toThrow('standalone Desk')
    expect(ctx.projects.list()).toEqual([])
  } finally {
    await ctx.fiber.dispose()
  }
})

it('previews an exact Desk update and changes only its descriptor after confirmation', async () => {
  const dir = catalogueFolder()
  const ctx = await core(dir)
  try {
    const { project } = await ctx.desks.create({ deskId: supportTriage.id, orgId: ctx.orgs.active(), atTheWindow: true,
      answers: { values: { folder: plainFolder(), name: 'Support team' },
        seats: { triage: { create: { name: 'Triage', runtime: 'fake', instructions: 'Existing agent instructions' } } }, power: {} } })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Existing task' })
    const original = ctx.projects.project(project.id)!
    const file = join(dir, 'new.desk.json')
    const current = original.desk!.descriptor!
    const previewOf = async (updates: Partial<Desk>) => {
      writeFileSync(file, JSON.stringify({ ...current, ...updates }))
      return ctx.desks.importFile(file)
    }
    const id = await previewOf({ version: 2, description: 'New support description', home: ['flow'] })
    const host = { pickFolder: async () => undefined, openExternal: async () => {} }
    const localHandlers = createApi(ctx, { ...host, local: true, saveDesk: async (_name, json) => {
      writeFileSync(file, json)
      return true
    } }).handlers
    const local = localHandlers['desks.updateFromFile']!
    const remote = createApi(ctx, { ...host, local: false }).handlers['desks.updateFromFile']!
    expect(() => remote(project.id, id)).toThrow(NOT_FROM_A_DEVICE)
    const workflow = await previewOf({ version: 2, seats: [{ ...current.seats[0]!, instructions: 'Changed instructions' }, ...current.seats.slice(1)] })
    expect(() => local(project.id, workflow, 1)).toThrow('changes the workflow, seats')
    expect(local(project.id, id)).toMatchObject({ from: 1, to: 2, changes: ['Description', 'Home cards'] })
    expect(ctx.projects.project(project.id)?.desk?.version).toBe(1)
    expect(() => local(project.id, id, 99)).toThrow('installed Desk changed')
    expect(local(project.id, id, 1)).toMatchObject({ to: 2 })
    expect(ctx.projects.project(project.id)).toMatchObject({
      name: original.name, team: original.team, folder: original.folder,
      desk: { version: 2, descriptor: { description: 'New support description', home: ['flow'] } },
    })
    expect(ctx.projects.task(task.id)?.name).toBe('Existing task')
    expect(ctx.bots.get(original.team![0]!.agentId)?.instructions).toBe('Existing agent instructions')
    expect(() => local(project.id, id, 1)).toThrow('installed Desk changed')

    expect(() => localHandlers['projects.previewDeskExport']!(project.id, { asUpdate: true })).toThrow('preserve this Desk’s template instructions')
    const options = { asUpdate: true, includeInstructions: true }
    const next = localHandlers['projects.previewDeskExport']!(project.id, options) as { name: string; json: string; sha256: string }
    expect(next.name).toBe('support-triage-v3.desk.json')
    expect(next.json).not.toContain('Existing agent instructions')
    expect(await localHandlers['projects.saveDeskExport']!(project.id, options, next.sha256)).toBe(true)
    const generated = await ctx.desks.importFile(file)
    expect(local(project.id, generated)).toMatchObject({ from: 2, to: 3 })
    expect(local(project.id, generated, 2)).toMatchObject({ to: 3 })
    expect(ctx.projects.project(project.id)?.desk?.descriptor).toEqual(JSON.parse(next.json))
    expect(ctx.bots.get(original.team![0]!.agentId)?.instructions).toBe('Existing agent instructions')
  } finally {
    await ctx.fiber.dispose()
  }
})
